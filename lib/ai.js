// Anthropic access for both AI paths:
//   complete()     — /api/chat (Practice Lab, Warmup, Companion, scoring)
//   streamVoice()  — Speech Engine replies (Voice Session, Cold Open, Debate)
//
// One SDK client, one model config, bounded time and retries, typed error
// mapping to user-safe messages, refusal and truncation checks, token usage
// and estimated cost counters, and an optional daily token budget.

const Anthropic = require('@anthropic-ai/sdk');
const { utcDay } = require('./limits');

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
// Server-side refusal fallbacks are offered on these models only.
const FALLBACK_MODELS = /^claude-(fable-5-[12]|opus-5-5|opus-5|sonnet-5-5)$/;
// output_config.effort is accepted on these families.
const EFFORT_MODELS = /^claude-(fable|mythos|opus-5|sonnet-5|haiku-5|opus-4-[678]|sonnet-4-6|opus-4-6)/;
// USD per million tokens [input, output]; used for an estimate only.
const PRICES = {
  'claude-fable-5-2': [8, 40], 'claude-opus-5-5': [4, 20], 'claude-opus-5': [5, 25],
  'claude-sonnet-5-5': [2, 10], 'claude-sonnet-5': [2, 10], 'claude-sonnet-4-6': [3, 15],
  'claude-haiku-5-5': [0.1, 0.5], 'claude-haiku-4-5': [1, 5],
};

class AiError extends Error {
  constructor(status, code, message, { retryAfter, cause } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.cause = cause;
    this.expose = true;
  }
}

const MESSAGES = {
  unavailable: 'AI feedback is temporarily unavailable. Your practice still counts — please try again later.',
  busy: 'The AI is busy right now. Please try again in a moment.',
  timeout: 'The AI took too long to respond — try again.',
  invalid: 'The AI could not process that request.',
  refusal: 'The AI could not respond to that. Try rephrasing what you said.',
  truncated: 'The AI reply was cut off. Please try again.',
  empty: 'The AI returned an empty reply. Please try again.',
  budget: 'Conver has reached today\'s AI capacity. Please try again tomorrow.',
  notConfigured: 'AI feedback is not configured on this server.',
};

function createAi(cfg, logger) {
  const a = cfg.anthropic;
  const client = a.apiKey
    ? new Anthropic({ apiKey: a.apiKey, baseURL: a.baseURL || undefined, maxRetries: a.maxRetries, timeout: a.timeoutMs })
    : null;

  const stats = { day: utcDay(), tokensToday: 0, byModel: {}, errors: {}, lastError: null, lastSuccessAt: null };
  const roll = () => { const d = utcDay(); if (d !== stats.day) { stats.day = d; stats.tokensToday = 0; } };

  function record(model, usage) {
    if (!usage) return;
    roll();
    const input = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
    const output = usage.output_tokens || 0;
    stats.tokensToday += input + output;
    const m = stats.byModel[model] || (stats.byModel[model] = { requests: 0, input: 0, output: 0, estUsd: 0 });
    m.requests++;
    m.input += input;
    m.output += output;
    const p = PRICES[model];
    if (p) m.estUsd = Math.round((m.estUsd + (input * p[0] + output * p[1]) / 1e6) * 1e6) / 1e6;
    stats.lastSuccessAt = new Date().toISOString();
  }

  function checkBudget() {
    roll();
    if (a.dailyTokenBudget && stats.tokensToday >= a.dailyTokenBudget) {
      throw new AiError(503, 'ai_budget', MESSAGES.budget);
    }
  }

  function requestBody({ model, effort, system, messages, maxTokens, stream }) {
    const body = { model, max_tokens: maxTokens, messages };
    if (system) body.system = system;
    if (EFFORT_MODELS.test(model)) body.output_config = { effort };
    if (stream) body.stream = true;
    if (a.fallbacks && FALLBACK_MODELS.test(model)) {
      body.betas = [FALLBACK_BETA];
      body.fallbacks = 'default';
    }
    return body;
  }
  const send = (body, opts) => (body.betas ? client.beta.messages.create(body, opts) : client.messages.create(body, opts));

  // Map an SDK error to a user-safe AiError; log the operational detail.
  function mapError(err, model, path) {
    if (err instanceof AiError) return err;
    const status = err?.status;
    const type = err?.error?.error?.type || err?.error?.type || err?.name;
    let out;
    if (err instanceof Anthropic.APIUserAbortError || err?.name === 'AbortError') out = new AiError(499, 'ai_aborted', 'Request cancelled.');
    else if (err instanceof Anthropic.APIConnectionTimeoutError) out = new AiError(504, 'ai_timeout', MESSAGES.timeout);
    else if (err instanceof Anthropic.APIConnectionError) out = new AiError(503, 'ai_busy', MESSAGES.busy, { retryAfter: 15 });
    else if (status === 401 || status === 403) out = new AiError(503, 'ai_unavailable', MESSAGES.unavailable);
    else if (status === 402) out = new AiError(503, 'ai_unavailable', MESSAGES.unavailable);
    else if (status === 404) out = new AiError(503, 'ai_unavailable', MESSAGES.unavailable);
    else if (status === 429) {
      const ra = Number(err?.headers?.get?.('retry-after') ?? err?.headers?.['retry-after']);
      out = new AiError(503, 'ai_busy', MESSAGES.busy, { retryAfter: Number.isFinite(ra) && ra > 0 ? Math.ceil(ra) : 30 });
    } else if (status === 400 || status === 413) out = new AiError(502, 'ai_invalid', MESSAGES.invalid);
    else if (status >= 500 || status === undefined) out = new AiError(503, 'ai_busy', MESSAGES.busy, { retryAfter: 15 });
    else out = new AiError(502, 'ai_error', MESSAGES.busy);

    if (out.code !== 'ai_aborted') {
      stats.errors[out.code] = (stats.errors[out.code] || 0) + 1;
      stats.lastError = { at: new Date().toISOString(), code: out.code, upstreamStatus: status ?? null, type: type || null, path };
      // 401/402/403/404 are configuration problems an operator must fix.
      const operator = [401, 402, 403, 404].includes(status);
      logger[operator ? 'error' : 'warn']('anthropic_error', {
        path, model, upstream_status: status ?? null, upstream_type: type || null,
        hint: status === 401 ? 'ANTHROPIC_API_KEY rejected' : status === 402 ? 'Anthropic billing problem (credits or payment method)'
          : status === 404 ? `model ${model} not found or retired: set ANTHROPIC_MODEL` : status === 403 ? 'key lacks permission for this model or feature' : undefined,
        request_id: err?.request_id || err?.headers?.get?.('request-id') || undefined,
      });
    }
    out.cause = err;
    return out;
  }

  async function complete({ system, messages, maxTokens = 1000, signal }) {
    if (!client) throw new AiError(503, 'ai_not_configured', MESSAGES.notConfigured);
    checkBudget();
    const model = a.model;
    const body = requestBody({ model, effort: a.effort, system, messages, maxTokens: Math.min(maxTokens + a.thinkingHeadroom, 64_000) });
    let res;
    try {
      res = await send(body, { signal, timeout: a.timeoutMs });
    } catch (err) {
      throw mapError(err, model, 'chat');
    }
    record(res.model || model, res.usage);
    if (res.stop_reason === 'refusal') {
      logger.warn('anthropic_refusal', { path: 'chat', model, category: res.stop_details?.category || null });
      throw new AiError(422, 'ai_refusal', MESSAGES.refusal);
    }
    const text = (res.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    if (res.stop_reason === 'max_tokens') {
      logger.warn('anthropic_truncated', { path: 'chat', model, max_tokens: body.max_tokens, output_tokens: res.usage?.output_tokens });
      throw new AiError(502, 'ai_truncated', MESSAGES.truncated);
    }
    if (!text.trim()) throw new AiError(502, 'ai_empty', MESSAGES.empty);
    return { text, model: res.model || model, usage: res.usage };
  }

  // Returns an async iterable of stream events, suitable for
  // session.sendResponse(); usage is recorded when the stream ends.
  async function streamVoice({ system, messages, signal, maxTokens = 1024 }) {
    if (!client) throw new AiError(503, 'ai_not_configured', MESSAGES.notConfigured);
    checkBudget();
    const model = a.voiceModel;
    const body = requestBody({ model, effort: a.voiceEffort, system, messages, maxTokens: maxTokens + a.thinkingHeadroom, stream: true });
    let stream;
    try {
      stream = await send(body, { signal, timeout: a.voiceTimeoutMs, maxRetries: Math.min(1, a.maxRetries) });
    } catch (err) {
      throw mapError(err, model, 'voice');
    }
    return (async function* relay() {
      const usage = {};
      let stopReason = null;
      let servedBy = model;
      try {
        for await (const event of stream) {
          if (event.type === 'message_start') { Object.assign(usage, event.message?.usage); servedBy = event.message?.model || model; }
          if (event.type === 'message_delta') { Object.assign(usage, event.usage); stopReason = event.delta?.stop_reason || stopReason; }
          yield event;
        }
      } catch (err) {
        throw mapError(err, model, 'voice');
      } finally {
        record(servedBy, usage);
        if (stopReason === 'refusal') logger.warn('anthropic_refusal', { path: 'voice', model });
        if (stopReason === 'max_tokens') logger.warn('anthropic_truncated', { path: 'voice', model });
      }
    })();
  }

  function status() {
    roll();
    return {
      configured: Boolean(client),
      model: a.model,
      voiceModel: a.voiceModel,
      tokensToday: stats.tokensToday,
      dailyTokenBudget: a.dailyTokenBudget || null,
      lastSuccessAt: stats.lastSuccessAt,
      lastError: stats.lastError,
    };
  }

  return { complete, streamVoice, status, metrics: () => ({ ...status(), byModel: stats.byModel, errors: stats.errors }), AiError };
}

module.exports = { createAi, AiError, MESSAGES, _PRICES: PRICES };
