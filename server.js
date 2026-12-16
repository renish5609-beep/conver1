require('dotenv').config();
const express = require('express');
const fetch = require('node-fetch');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { ElevenLabsClient } = require('@elevenlabs/elevenlabs-js');

const config = require('./lib/config');
const { createLogger } = require('./lib/log');
const { createClientIp, bucketFor } = require('./lib/clientIp');
const { createWindowLimiter, createDailyQuota, limitMiddleware, secondsToUtcMidnight } = require('./lib/limits');
const { createAi, AiError } = require('./lib/ai');
const { createSpeechEngines, COACH_VOICES, COLD_OPEN_FEMALE, COLD_OPEN_MALE } = require('./lib/speechEngines');
const { buildMeta, createSessionStore, createHandler } = require('./lib/voiceSessions');
const { securityHeaders, originGuard } = require('./lib/security');

// ── Configuration ────────────────────────────────────────────────────────────
let cfg;
try {
  cfg = config.load();
} catch (err) {
  console.error(`Configuration error: ${err.message}`);
  process.exit(1);
}
const logger = createLogger(cfg.log);
{
  const { errors, warnings } = config.validate(cfg);
  // describe() reports presence and length only; as a list of strings so the
  // log redactor (which masks values under key-like names) keeps it readable.
  logger.info('config', { settings: Object.entries(config.describe(cfg)).map(([k, v]) => `${k}: ${v}`) });
  for (const w of warnings) logger.warn('config_warning', { detail: w });
  if (errors.length) {
    for (const e of errors) logger.error('config_error', { detail: e });
    process.exit(1);
  }
}

const app = express();
app.disable('x-powered-by');
const clientIp = createClientIp(cfg.clientIp, logger);
let shuttingDown = false;

// ── Request id + access log ──────────────────────────────────────────────────
const REQ_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;
app.use((req, res, next) => {
  const incoming = req.headers['x-request-id'];
  req.id = typeof incoming === 'string' && REQ_ID_RE.test(incoming) ? incoming : crypto.randomUUID();
  res.setHeader('X-Request-Id', req.id);
  req.log = logger.child({ req_id: req.id });
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const isApi = req.path.startsWith('/api/') || req.path.startsWith('/internal/');
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    const entry = { method: req.method, path: req.path, status: res.statusCode, ms: Math.round(ms) };
    if (res.statusCode >= 500) req.log.error('request', entry);
    else if (isApi) req.log.info('request', entry);
    else req.log.debug('request', entry);
  });
  next();
});

app.use(securityHeaders(cfg));
app.use(originGuard(cfg));
app.use(express.json({ limit: '1mb', type: ['application/json', 'application/csp-report', 'application/reports+json'] }));

// Express 4 doesn't forward rejected promises from async handlers. Route
// every handler's rejection to the JSON error handler at the bottom.
for (const method of ['get', 'post', 'delete']) {
  const register = app[method].bind(app);
  app[method] = (route, ...handlers) => {
    if (!handlers.length) return register(route); // app.get('setting')
    return register(route, ...handlers.map(h => (typeof h === 'function' && h.length < 4)
      ? (req, res, next) => {
          try {
            const out = h(req, res, next);
            if (out && typeof out.then === 'function') out.catch(next);
          } catch (err) { next(err); }
        }
      : h));
  };
}

// ── Supabase ─────────────────────────────────────────────────────────────────
// Admin client — used ONLY for .from(...) data operations and auth.admin.
// Never call .auth.signUp/.signInWithPassword/.getUser on it: those mutate
// the client's in-memory session, after which every .from() call on this
// shared instance runs as that user instead of service_role. Identity work
// uses freshAuthClient() below.
const sbKey = cfg.supabase.serviceRoleKey || cfg.supabase.anonKey;
const supabaseConfigured = Boolean(cfg.supabase.url && sbKey);
const supabaseAdmin = Boolean(cfg.supabase.url && cfg.supabase.serviceRoleKey);
const supabase = supabaseConfigured
  ? createClient(cfg.supabase.url, sbKey, { auth: { autoRefreshToken: false, persistSession: false }, db: { schema: 'public' } })
  : null;
function freshAuthClient() {
  return createClient(cfg.supabase.url, sbKey, { auth: { autoRefreshToken: false, persistSession: false } });
}

const supabaseHealth = { checkedAt: null, ok: null, error: null };
async function checkSupabase() {
  if (!supabaseConfigured) return supabaseHealth;
  try {
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('timed out after 3s')), 3_000).unref());
    const { error } = await Promise.race([supabase.from('profiles').select('id').limit(1), timeout]);
    supabaseHealth.ok = !error;
    supabaseHealth.error = error ? (error.code || 'query_failed') : null;
  } catch (e) {
    supabaseHealth.ok = false;
    supabaseHealth.error = /ENOTFOUND|getaddrinfo/.test(e.message) ? 'dns_not_found' : (e.message || 'unreachable').slice(0, 80);
  }
  supabaseHealth.checkedAt = new Date().toISOString();
  return supabaseHealth;
}

const ACCOUNT_ROUTES = /^\/api\/(auth|user)\//;
app.use((req, res, next) => {
  if (!supabaseConfigured && ACCOUNT_ROUTES.test(req.path)) {
    return res.status(503).json({ error: 'Accounts are unavailable right now. You can keep practicing as a guest.', code: 'accounts_unavailable' });
  }
  next();
});
// HTML must always be revalidated: the iOS app is a shell around /app, and a
// cached page would keep running old code after a deploy. Other assets keep
// the default caching (their URLs carry ?v= versions).
const sendPage = file => (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', file));
};
app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  setHeaders: (res, filePath) => { if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); },
}));

// ── Providers ────────────────────────────────────────────────────────────────
const ai = createAi(cfg, logger);
const el = cfg.elevenlabs.apiKey ? new ElevenLabsClient({ apiKey: cfg.elevenlabs.apiKey }) : null;
const speechEngines = createSpeechEngines({ cfg, el, logger });
const voiceStore = createSessionStore();

// Cold Open voices for the legacy /api/coldopen-voice route.
const coldOpenVoices = [...COLD_OPEN_FEMALE, ...COLD_OPEN_MALE];
const getColdOpenVoiceForGender = gender => {
  const pool = gender === 'male' ? COLD_OPEN_MALE : COLD_OPEN_FEMALE;
  return pool[Math.floor(Math.random() * pool.length)];
};

// ── Limits ───────────────────────────────────────────────────────────────────
const L = cfg.limits;
const limiters = {
  chat: createWindowLimiter({ windowMs: 60_000, max: L.chatPerMinute }),
  speak: createWindowLimiter({ windowMs: 60_000, max: L.speakPerMinute }),
  auth: createWindowLimiter({ windowMs: 15 * 60_000, max: L.authPer15Min }),
  account: createWindowLimiter({ windowMs: 15 * 60_000, max: L.authPer15Min }),
  contact: createWindowLimiter({ windowMs: 60 * 60_000, max: L.contactPerHour }),
  token: createWindowLimiter({ windowMs: 60_000, max: L.tokenPerMinute }),
  guestVisit: createWindowLimiter({ windowMs: 60 * 60_000, max: L.guestVisitPerHour }),
  csp: createWindowLimiter({ windowMs: 60_000, max: 30 }),
};
const quotas = {
  guestChat: createDailyQuota({ max: L.guestChatPerDay }),
  guestVoice: createDailyQuota({ max: L.guestVoicePerDay }),
  userVoice: createDailyQuota({ max: L.userVoicePerDay }),
};
const limit = (name, opts) => limitMiddleware(limiters[name], clientIp, { scope: name, ...opts });
const ipKey = req => bucketFor(clientIp(req));
const quotaExceeded = (res, message) => {
  res.setHeader('Retry-After', String(secondsToUtcMidnight()));
  return res.status(429).json({ error: message, code: 'daily_quota' });
};

// ── Text cleaning for TTS ─────────────────────────────────────────────────────
// Strips markdown and stage directions so speech sounds natural.
function cleanForTTS(text) {
  return text
    .replace(/\*[^*]*\*/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\([^)]{1,60}\)/g, '')
    .replace(/\*\*/g, '').replace(/\*/g, '').replace(/_/g, '')
    .replace(/#{1,6}\s/g, '').replace(/`/g, '')
    .replace(/\b(ahem|hmm+|mhm|ugh|uh+|um+|er+|heh+|haha|hehe|lol|tsk|pfft|sigh|gasp)\b/gi, '')
    .replace(/\s*,\s*,/g, ',').replace(/\s*\.\s*\./g, '.')
    .replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const validCredentials = (email, password) => typeof email === 'string' && email.length <= 254 && EMAIL_RE.test(email.trim())
  && typeof password === 'string' && password.length >= 6 && password.length <= 128;

// ── Health, readiness, public config, metrics ────────────────────────────────
// Liveness: the process is up and serving. Use this as Render's health check.
app.get('/healthz', (req, res) => res.status(shuttingDown ? 503 : 200).json({ status: shuttingDown ? 'shutting_down' : 'ok' }));

// Readiness and dependency status. Guest practice works without accounts,
// so a dependency outage reports "degraded" rather than failing the probe.
app.get('/readyz', async (req, res) => {
  if (supabaseConfigured && (!supabaseHealth.checkedAt || Date.now() - Date.parse(supabaseHealth.checkedAt) > 30_000)) await checkSupabase();
  const aiStatus = ai.status();
  const se = speechEngines.status();
  const aiFailing = aiStatus.lastError && (!aiStatus.lastSuccessAt || aiStatus.lastError.at > aiStatus.lastSuccessAt);
  const components = {
    accounts: supabaseConfigured ? (supabaseHealth.ok ? 'ok' : `down (${supabaseHealth.error || 'unknown'})`) : 'not_configured',
    ai: aiStatus.configured ? (aiFailing ? `degraded (${aiStatus.lastError.code})` : 'ok') : 'not_configured',
    voice_sessions: se.mode === 'off' ? 'not_configured' : se.phase,
    tts: cfg.elevenlabs.apiKey ? 'configured' : 'not_configured',
    deepgram: cfg.deepgram.apiKey ? 'configured' : 'not_configured',
    email: cfg.resend.apiKey ? 'configured' : 'not_configured',
  };
  const degraded = Object.values(components).some(v => /^(down|degraded|failed)/.test(v));
  res.status(shuttingDown ? 503 : 200).json({
    status: shuttingDown ? 'shutting_down' : degraded ? 'degraded' : 'ok',
    components,
    models: { chat: aiStatus.model, voice: aiStatus.voiceModel },
    uptime_s: Math.round(process.uptime()),
  });
});

// Public, non-secret client configuration. The anon key is designed to be
// public; row-level security is what protects data.
function publicConfig() {
  return {
    supabaseUrl: cfg.supabase.url || null,
    supabaseAnonKey: cfg.supabase.anonKey || null,
    authRedirectUrl: cfg.supabase.authRedirectUrl,
    features: {
      accounts: supabaseConfigured,
      ai: Boolean(cfg.anthropic.apiKey),
      voiceSessions: speechEngines.status().available > 0,
      tts: Boolean(cfg.elevenlabs.apiKey),
      deepgram: Boolean(cfg.deepgram.apiKey),
      accountDeletion: supabaseAdmin,
    },
  };
}
app.get('/api/config', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json(publicConfig());
});
// The same values as a script, loaded synchronously by /app before its own
// code runs, so the page talks to the Supabase project this server uses.
app.get('/api/config.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  const json = JSON.stringify(publicConfig()).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  res.send(`window.CONVER_CONFIG = Object.freeze(${json});\n`);
});

// Operator metrics. Answers 404 unless METRICS_TOKEN is set and presented.
app.get('/internal/metrics', (req, res) => {
  const token = cfg.security.metricsToken;
  const given = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const ok = token && given.length === token.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
  if (!ok) return res.status(404).json({ error: 'Not found' });
  res.json({
    ai: ai.metrics(),
    speechEngines: speechEngines.status(),
    voiceSessions: voiceStore.size(),
    limiterKeys: Object.fromEntries(Object.entries(limiters).map(([k, v]) => [k, v.size()])),
    memoryMb: Math.round(process.memoryUsage().rss / 1e6),
    uptime_s: Math.round(process.uptime()),
  });
});

// CSP violation reports (report-only rollout). Logs the directive and the
// blocked origin only; never page content.
app.post('/api/csp-report', limit('csp'), (req, res) => {
  const r = req.body?.['csp-report'] || (Array.isArray(req.body) ? req.body[0]?.body : req.body) || {};
  let blocked = String(r['blocked-uri'] || r.blockedURL || '');
  try { blocked = /^(https?|wss?):/.test(blocked) ? new URL(blocked).origin : blocked.slice(0, 40); } catch { blocked = 'unparseable'; }
  req.log.warn('csp_violation', { directive: r['violated-directive'] || r.effectiveDirective || null, blocked });
  res.status(204).end();
});

// ── Auth routes ───────────────────────────────────────────────────────────────
app.post('/api/auth/signup', limit('auth'), async (req, res) => {
  const { email, password } = req.body || {};
  if (!validCredentials(email, password)) return res.status(400).json({ error: 'Enter a valid email and a password of at least 6 characters.' });
  const { data, error } = await freshAuthClient().auth.signUp({ email: email.trim(), password, options: { emailRedirectTo: cfg.supabase.authRedirectUrl } });
  if (error) return res.status(400).json({ error: error.message });
  res.json({ user: data.user, session: data.session });
});

app.post('/api/auth/signin', limit('auth'), async (req, res) => {
  const { email, password } = req.body || {};
  if (!validCredentials(email, password)) return res.status(400).json({ error: 'Invalid login credentials' });
  const { data, error } = await freshAuthClient().auth.signInWithPassword({ email: email.trim(), password });
  if (error) return res.status(400).json({ error: error.message });
  res.json({ user: data.user, session: data.session });
});

// Password-reset email. The answer is the same whether or not the address
// has an account, so this cannot be used to discover who is registered.
app.post('/api/auth/recover', limit('auth'), async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  if (!EMAIL_RE.test(email) || email.length > 254) return res.status(400).json({ error: 'Please enter a valid email address.' });
  const { error } = await freshAuthClient().auth.resetPasswordForEmail(email, { redirectTo: cfg.supabase.authRedirectUrl });
  if (error) req.log.warn('password_recovery_failed', { status: error.status || null, code: error.code || null });
  res.json({ success: true, message: 'If that address has an account, a reset link is on its way.' });
});

app.post('/api/auth/signout', async (req, res) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (token && supabaseAdmin) await freshAuthClient().auth.admin.signOut(token).catch(() => {});
  res.json({ success: true });
});

// ── User data routes ──────────────────────────────────────────────────────────
async function requireAuth(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  const { data: { user }, error } = await freshAuthClient().auth.getUser(token);
  if (error || !user) {
    // Reason only — never any part of the token.
    req.log.warn('auth_rejected', { path: req.path, reason: error?.code || error?.status || 'no_user', client_build: String(req.headers['x-client-build'] || 'none').slice(0, 40) });
    return res.status(401).json({ error: 'Invalid token' });
  }
  req.user = user;
  req.token = token;
  next();
}
const perUser = req => req.user.id;

app.get('/api/user/stats', requireAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('user_stats').select('*').eq('user_id', req.user.id).single();
  if (error && error.code !== 'PGRST116') return res.status(400).json({ error: error.message });
  // total_sessions can drift behind if an increment was ever lost; the real
  // row count in `sessions` is a floor for it.
  if (data) {
    const { count } = await supabase
      .from('sessions').select('id', { count: 'exact', head: true }).eq('user_id', req.user.id);
    if (typeof count === 'number' && count > (data.total_sessions || 0)) {
      data.total_sessions = count;
      supabase.from('user_stats').update({ total_sessions: count }).eq('user_id', req.user.id).then(() => {}, () => {});
    }
  }
  res.json({ stats: data || null });
});

const STATS_COUNTERS = new Set(['total_sessions', 'streak', 'xp']);
const STATS_COLUMNS = new Set([...STATS_COUNTERS, 'conver_score', 'skills', 'scores_clarity', 'scores_confidence',
  'scores_persuasion', 'briefing', 'selected_coach', 'coach_notes', 'daily_data', 'settings']);
app.post('/api/user/stats', requireAuth, async (req, res) => {
  const { stats, allowDecrease } = req.body || {};
  if (stats !== undefined && (typeof stats !== 'object' || Array.isArray(stats) || stats === null)) {
    return res.status(400).json({ error: 'stats must be an object' });
  }
  // Only the columns the app writes are accepted; counters must be
  // non-negative 32-bit integers (the column type), so a crafted payload
  // cannot write unknown columns or fail the upsert with an overflow.
  const clean = {};
  for (const [k, v] of Object.entries(stats || {})) {
    if (!STATS_COLUMNS.has(k)) continue;
    if (STATS_COUNTERS.has(k) && !(Number.isInteger(v) && v >= 0 && v <= 2147483647)) {
      return res.status(400).json({ error: `${k} must be a non-negative integer` });
    }
    clean[k] = v;
  }
  // Server-owned fields go last so a client payload can never redirect the
  // write to another account's row.
  const payload = { ...clean, user_id: req.user.id, updated_at: new Date().toISOString() };
  // A stale tab can hold lower counters; never let an ordinary save regress
  // total_sessions, xp, or (same-day) streak. Clear History / Reset XP opt
  // out with allowDecrease.
  if (!allowDecrease && (payload.total_sessions !== undefined || payload.xp !== undefined || payload.streak !== undefined)) {
    const { data: existing } = await supabase
      .from('user_stats').select('total_sessions, xp, streak, settings').eq('user_id', req.user.id).maybeSingle();
    if (existing) {
      if (payload.total_sessions !== undefined) payload.total_sessions = Math.max(payload.total_sessions || 0, existing.total_sessions || 0);
      if (payload.xp !== undefined) payload.xp = Math.max(payload.xp || 0, existing.xp || 0);
      if (payload.streak !== undefined) {
        const incomingDate = payload.settings?.lastSessionDate;
        const existingDate = existing.settings?.lastSessionDate;
        if (incomingDate && existingDate && incomingDate === existingDate) {
          payload.streak = Math.max(payload.streak || 0, existing.streak || 0);
        }
      }
    }
  }
  let { error } = await supabase.from('user_stats').upsert(payload, { onConflict: 'user_id' });
  // Self-heal a missing profile row (FK 23503) once, then retry.
  if (error && error.code === '23503') {
    req.log.warn('stats_missing_profile', { action: 'creating profile and retrying' });
    const { error: profileErr } = await supabase.from('profiles').upsert({ id: req.user.id, email: req.user.email }, { onConflict: 'id' });
    if (!profileErr) ({ error } = await supabase.from('user_stats').upsert(payload, { onConflict: 'user_id' }));
  }
  if (error) { req.log.error('stats_save_failed', { code: error.code }); return res.status(400).json({ error: error.message }); }
  res.json({ success: true });
});

const CLIENT_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
app.post('/api/user/session', requireAuth, async (req, res) => {
  const { session } = req.body || {};
  if (!session || typeof session !== 'object' || Array.isArray(session)) {
    return res.status(400).json({ error: 'session object is required' });
  }
  // user_id last: the client must not be able to file a session under someone else.
  const { id: _ignoredId, client_id: clientId, ...fields } = session;
  const row = { ...fields, user_id: req.user.id };
  // Idempotency: a retried save carries the same client_id, and the unique
  // (user_id, client_id) index turns the repeat into a no-op. A database
  // without that column yet falls back to a plain insert, as before.
  if (typeof clientId === 'string' && CLIENT_ID_RE.test(clientId)) {
    const { error } = await supabase.from('sessions')
      .upsert({ ...row, client_id: clientId }, { onConflict: 'user_id,client_id', ignoreDuplicates: true });
    if (!error) return res.json({ success: true });
    if (!['42703', 'PGRST204', '42P10'].includes(error.code)) {
      req.log.error('session_save_failed', { code: error.code });
      return res.status(400).json({ error: error.message });
    }
  }
  const { error } = await supabase.from('sessions').insert(row);
  if (error) { req.log.error('session_save_failed', { code: error.code }); return res.status(400).json({ error: error.message }); }
  res.json({ success: true });
});

app.get('/api/user/sessions', requireAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('sessions').select('*').eq('user_id', req.user.id)
    .order('created_at', { ascending: false }).limit(500);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ sessions: data });
});

// Clear History in Settings.
app.delete('/api/user/sessions', requireAuth, async (req, res) => {
  const { error } = await supabase.from('sessions').delete().eq('user_id', req.user.id);
  if (error) { req.log.error('session_clear_failed', { code: error.code }); return res.status(400).json({ error: error.message }); }
  res.json({ success: true });
});

app.post('/api/user/profile', requireAuth, async (req, res) => {
  const { error } = await supabase.from('profiles').upsert({ id: req.user.id, email: req.user.email });
  if (error) return res.status(400).json({ error: error.message });
  res.json({ success: true });
});

// Everything stored about the caller, as one JSON download.
app.get('/api/user/export', requireAuth, limit('account', { keyFn: perUser }), async (req, res) => {
  const uid = req.user.id;
  const [profile, stats] = await Promise.all([
    supabase.from('profiles').select('*').eq('id', uid).maybeSingle(),
    supabase.from('user_stats').select('*').eq('user_id', uid).maybeSingle(),
  ]);
  for (const r of [profile, stats]) if (r.error) return res.status(400).json({ error: r.error.message });
  const sessions = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('sessions').select('*').eq('user_id', uid)
      .order('created_at', { ascending: true }).range(from, from + 999);
    if (error) return res.status(400).json({ error: error.message });
    sessions.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  res.setHeader('Content-Disposition', `attachment; filename="conver-export-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json({
    exported_at: new Date().toISOString(),
    account: { id: uid, email: req.user.email, created_at: req.user.created_at },
    profile: profile.data || null,
    stats: stats.data || null,
    sessions,
  });
});

// Permanent account deletion (App Store Guideline 5.1.1(v)). Needs the
// service-role key: removes the person's rows, then the auth user.
app.delete('/api/user/account', requireAuth, limit('account', { keyFn: perUser }), async (req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: 'Account deletion is unavailable right now. Please contact support.', code: 'deletion_unavailable' });
  if (req.body?.confirm !== 'DELETE') return res.status(400).json({ error: 'Type DELETE to confirm.', code: 'confirmation_required' });
  const uid = req.user.id;
  for (const [table, col] of [['sessions', 'user_id'], ['user_stats', 'user_id'], ['profiles', 'id']]) {
    const { error } = await supabase.from(table).delete().eq(col, uid);
    if (error) {
      req.log.error('account_delete_failed', { stage: table, code: error.code });
      return res.status(500).json({ error: 'We could not delete your account. Please try again or contact support.', code: 'deletion_failed' });
    }
  }
  const { error } = await supabase.auth.admin.deleteUser(uid);
  if (error) {
    req.log.error('account_delete_failed', { stage: 'auth_user', status: error.status || null });
    return res.status(500).json({ error: 'Your data was deleted, but closing the sign-in failed. Please try again or contact support.', code: 'deletion_incomplete' });
  }
  req.log.info('account_deleted');
  res.json({ success: true });
});

// ── Guest visit tracking ─────────────────────────────────────────────────────
// Increments one anonymous counter (increment_stat in supabase/migrations).
app.post('/api/guest-visit', limit('guestVisit'), async (req, res) => {
  if (!supabaseConfigured) return res.json({ success: false });
  try {
    const { error: rpcError } = await supabase.rpc('increment_stat', { stat_key: 'guest_visits' });
    if (rpcError) {
      // Older databases without the function: read-modify-write (not atomic).
      const { data: existing } = await supabase.from('app_stats').select('value').eq('key', 'guest_visits').maybeSingle();
      await supabase.from('app_stats').upsert({ key: 'guest_visits', value: (existing?.value || 0) + 1 }, { onConflict: 'key' });
    }
    res.json({ success: true });
  } catch (e) {
    req.log.warn('guest_visit_failed', { error: e.message });
    res.json({ success: false });
  }
});

app.get('/api/guest-visits', async (req, res) => {
  if (!supabaseConfigured) return res.json({ count: 0 });
  try {
    const { data } = await supabase.from('app_stats').select('value').eq('key', 'guest_visits').maybeSingle();
    res.json({ count: data?.value || 0 });
  } catch (e) {
    res.json({ count: 0 });
  }
});

// ── Voices API ────────────────────────────────────────────────────────────────
app.get('/api/voices', (req, res) => {
  res.json({ voices: COACH_VOICES, coldOpenVoices });
});
app.get('/api/coldopen-voice', (req, res) => {
  const gender = req.query.gender === 'male' ? 'male' : 'female';
  res.json({ voiceId: getColdOpenVoiceForGender(gender), gender });
});

// ── Claude chat ───────────────────────────────────────────────────────────────
// Open to guests (guest practice uses it), so it is bounded per client:
// a per-minute window, a daily quota, and request size limits.
const MAX_CHAT_MESSAGES = 60;
const MAX_CHAT_CHARS = 60_000;
const MAX_SPEAK_CHARS = 2_500;
const VOICE_ID_RE = /^[A-Za-z0-9]{8,40}$/;
const SPEAK_SPEEDS = { slow: 0.85, normal: 1, fast: 1.15 };

app.post('/api/chat', limit('chat'), async (req, res) => {
  const { messages, system, maxTokens } = req.body || {};
  if (!cfg.anthropic.apiKey) return res.status(503).json({ error: 'AI feedback is not configured on this server.', code: 'ai_not_configured' });
  const validMessages = Array.isArray(messages) && messages.length > 0 && messages.length <= MAX_CHAT_MESSAGES
    && messages.every(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string');
  if (!validMessages) return res.status(400).json({ error: 'messages must be a non-empty array of {role, content}' });
  if (messages[messages.length - 1].role !== 'user') return res.status(400).json({ error: 'The last message must be from the user.' });
  if (system !== undefined && system !== null && typeof system !== 'string') return res.status(400).json({ error: 'system must be a string' });
  const totalChars = messages.reduce((n, m) => n + m.content.length, 0) + (system ? system.length : 0);
  if (totalChars > MAX_CHAT_CHARS) return res.status(413).json({ error: 'That is too long to analyze in one go. Try a shorter response.' });
  if (!quotas.guestChat.take(ipKey(req))) return quotaExceeded(res, 'You have reached today\'s practice limit on this network. Please come back tomorrow.');

  // Output budget the caller may ask for (debriefs need more than 1000).
  const tokens = Math.min(Math.max(parseInt(maxTokens, 10) || 1000, 1), 4000);
  const abort = new AbortController();
  res.on('close', () => { if (!res.writableEnded) abort.abort(); });
  const result = await ai.complete({ system: system || undefined, messages, maxTokens: tokens, signal: abort.signal });
  res.json({ text: result.text });
});

// ── ElevenLabs TTS ────────────────────────────────────────────────────────────
async function fetchWithTimeout(url, init, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...init, signal: ctrl.signal }); } finally { clearTimeout(t); }
}
// Provider failures never echo the provider's response body to the client.
function providerFailure(req, res, provider, status, what) {
  req.log.warn('provider_error', { provider, upstream_status: status });
  if (status === 429) { res.setHeader('Retry-After', '10'); return res.status(503).json({ error: `${what} is busy right now. Please try again in a moment.`, code: 'provider_busy' }); }
  return res.status(503).json({ error: `${what} is temporarily unavailable.`, code: 'provider_unavailable' });
}

app.post('/api/speak', limit('speak'), async (req, res) => {
  const { text, coach, voiceId: overrideVoiceId, speed } = req.body || {};
  if (!cfg.elevenlabs.apiKey) return res.status(503).json({ error: 'Voice playback is not configured (ElevenLabs).', code: 'tts_not_configured' });
  if (typeof text !== 'string' || !text.trim()) return res.status(400).json({ error: 'No text' });
  if (text.length > MAX_SPEAK_CHARS) return res.status(413).json({ error: 'Text too long to speak' });
  // voiceId is interpolated into the upstream URL path: only a plain id.
  if (overrideVoiceId !== undefined && overrideVoiceId !== null && overrideVoiceId !== '' && !VOICE_ID_RE.test(String(overrideVoiceId))) {
    return res.status(400).json({ error: 'Invalid voice' });
  }
  const voiceId = overrideVoiceId || COACH_VOICES[coach] || COACH_VOICES.Blaze;
  const clean = cleanForTTS(text);
  if (!clean) return res.status(400).json({ error: 'No speakable text after cleaning' });

  let response;
  try {
    response = await fetchWithTimeout(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': cfg.elevenlabs.apiKey, Accept: 'audio/mpeg' },
      body: JSON.stringify({
        text: clean,
        model_id: 'eleven_flash_v2_5',
        voice_settings: { stability: 0.5, similarity_boost: 0.8, style: 0.0, use_speaker_boost: false, speed: SPEAK_SPEEDS[speed] || 1 },
        optimize_streaming_latency: 4,
      }),
    }, cfg.elevenlabs.timeoutMs);
  } catch (err) {
    return providerFailure(req, res, 'elevenlabs_tts', err.name === 'AbortError' ? 'timeout' : 'network', 'Voice playback');
  }
  if (!response.ok) return providerFailure(req, res, 'elevenlabs_tts', response.status, 'Voice playback');
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('X-Accel-Buffering', 'no');
  response.body.on('error', () => res.destroy());
  response.body.pipe(res);
});

// ── ElevenLabs STT token ──────────────────────────────────────────────────────
app.post('/api/stt-token', requireAuth, limit('token', { keyFn: perUser }), async (req, res) => {
  if (!cfg.elevenlabs.apiKey) return res.status(503).json({ error: 'Speech recognition is not configured.', code: 'stt_not_configured' });
  let response;
  try {
    response = await fetchWithTimeout('https://api.elevenlabs.io/v1/convai/tokens', {
      method: 'POST', headers: { 'xi-api-key': cfg.elevenlabs.apiKey, 'Content-Type': 'application/json' },
    }, cfg.elevenlabs.timeoutMs);
  } catch (err) {
    return providerFailure(req, res, 'elevenlabs_stt', 'network', 'Speech recognition');
  }
  if (!response.ok) return providerFailure(req, res, 'elevenlabs_stt', response.status, 'Speech recognition');
  const data = await response.json();
  res.json({ token: data.token });
});

// Deepgram temporary key, so the permanent key never reaches the browser.
// Never falls back to the permanent key on failure.
let deepgramProjectId = cfg.deepgram.projectId || null;
app.get('/api/deepgram-token', requireAuth, limit('token', { keyFn: perUser }), async (req, res) => {
  if (!cfg.deepgram.apiKey) return res.status(404).json({ error: 'Deepgram not configured', code: 'deepgram_not_configured' });
  const auth = { Authorization: `Token ${cfg.deepgram.apiKey}` };
  try {
    if (!deepgramProjectId) {
      const r = await fetchWithTimeout('https://api.deepgram.com/v1/projects', { headers: auth }, 10_000);
      if (!r.ok) return providerFailure(req, res, 'deepgram', r.status, 'Speech recognition');
      deepgramProjectId = (await r.json()).projects?.[0]?.project_id || null;
      if (!deepgramProjectId) return providerFailure(req, res, 'deepgram', 'no_project', 'Speech recognition');
    }
    const r = await fetchWithTimeout(`https://api.deepgram.com/v1/projects/${encodeURIComponent(deepgramProjectId)}/keys`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ comment: 'Conver temp key', scopes: ['usage:write'], time_to_live_in_seconds: cfg.deepgram.tokenTtlSeconds }),
    }, 10_000);
    if (!r.ok) return providerFailure(req, res, 'deepgram', r.status, 'Speech recognition');
    const key = (await r.json()).key?.key;
    if (!key) return providerFailure(req, res, 'deepgram', 'malformed', 'Speech recognition');
    res.json({ key });
  } catch (err) {
    return providerFailure(req, res, 'deepgram', err.name === 'AbortError' ? 'timeout' : 'network', 'Speech recognition');
  }
});

// ── Speech Engine tokens (Voice Session / Cold Open / Debate) ────────────────
// Members send the prompt their mode builds (bounded, allow-listed mode and
// voice); guests send only allow-listed choices and the server writes the
// prompt (lib/voiceSessions.js). Both are quota- and time-limited.
async function issueVoiceToken(req, res, user) {
  const { meta, error } = buildMeta({ body: req.body || {}, user, cfg });
  if (error) return res.status(400).json({ error });
  const engineId = speechEngines.engineFor(meta.voiceKey);
  if (!engineId) return res.status(503).json({ error: 'Live voice sessions are unavailable right now. Please try again later.', code: 'voice_unavailable' });
  const quotaOk = user ? quotas.userVoice.take(user.id) : quotas.guestVoice.take(ipKey(req));
  if (!quotaOk) {
    return quotaExceeded(res, user ? 'You have reached today\'s live voice session limit.' : 'Guest voice sessions are limited each day. Create a free account to keep practicing.');
  }
  let response;
  try {
    response = await el.conversationalAi.conversations.getWebrtcToken({
      agentId: engineId,
      // Opaque per-session label: no user id or email goes to the provider.
      participantName: (user ? 'member-' : 'guest-') + crypto.randomBytes(5).toString('hex'),
    });
  } catch (err) {
    req.log.warn('provider_error', { provider: 'elevenlabs_speech_engine', upstream_status: err?.statusCode || null });
    return res.status(503).json({ error: 'Live voice sessions are unavailable right now. Please try again later.', code: 'voice_unavailable' });
  }
  voiceStore.set(response.conversationId, meta);
  req.log.info('voice_token_issued', { mode: meta.mode, voice: meta.voiceKey, guest: meta.guest });
  res.json({ token: response.token, conversationId: response.conversationId, maxMinutes: Math.round(meta.maxMs / 60_000) });
}
app.post('/api/speech-engine-token', requireAuth, limit('token', { keyFn: perUser }), (req, res) => issueVoiceToken(req, res, req.user));
app.post('/api/speech-engine-token-guest', limit('token'), (req, res) => issueVoiceToken(req, res, null));

// ── Contact Form ─────────────────────────────────────────────
const { Resend } = require('resend');

app.post('/api/contact', limit('contact'), async (req, res) => {
  const { name, email, topic, message, website } = req.body || {};
  // Honeypot: a field people never see. Submissions that fill it are refused.
  if (website) { req.log.warn('contact_honeypot'); return res.status(400).json({ error: 'Message could not be sent.' }); }
  if (typeof name !== 'string' || typeof email !== 'string' || typeof message !== 'string' || !name.trim() || !email.trim() || !message.trim()) {
    return res.status(400).json({ error: 'Name, email, and message are required.' });
  }
  if (message.length > 2000) return res.status(400).json({ error: 'Message too long — max 2000 characters.' });
  if (name.length > 120 || email.length > 254 || (topic && String(topic).length > 80)) return res.status(400).json({ error: 'One of the fields is too long.' });
  if (!EMAIL_RE.test(email.trim())) return res.status(400).json({ error: 'Please enter a valid email address.' });
  // Everything below lands in an HTML email; escape user text.
  const esc = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const safe = { name: esc(name.trim()), email: esc(email.trim()), topic: esc(topic || 'General'), message: esc(message) };

  if (!cfg.resend.apiKey) {
    req.log.error('contact_not_configured');
    return res.status(500).json({ error: 'Email not configured.' });
  }
  try {
    const resend = new Resend(cfg.resend.apiKey);
    const { error } = await resend.emails.send({
      from: cfg.resend.from,
      to: cfg.resend.to,
      replyTo: email.trim(),
      subject: `[Conver] ${String(topic || 'General').replace(/[\r\n]/g, ' ').slice(0, 80)} — from ${name.trim().replace(/[\r\n]/g, ' ')}`,
      html: `
        <div style="font-family:sans-serif;max-width:560px">
          <h2 style="color:#2e3727">New Conver Contact Form</h2>
          <p><strong>Name:</strong> ${safe.name}</p>
          <p><strong>Email:</strong> <a href="mailto:${safe.email}">${safe.email}</a></p>
          <p><strong>Topic:</strong> ${safe.topic}</p>
          <hr/>
          <p><strong>Message:</strong></p>
          <div style="background:#f5f5f5;padding:16px;border-radius:8px;white-space:pre-wrap">${safe.message}</div>
        </div>
      `,
    });
    if (error) throw new Error(error.name || 'send_failed');
    res.json({ success: true });
  } catch (err) {
    req.log.error('contact_send_failed', { error: err.message });
    res.status(500).json({ error: 'Failed to send message.' });
  }
});

// ── Routing ───────────────────────────────────────────────────────────────────
app.get('/', sendPage('landing.html'));
app.get('/app', sendPage('index.html'));
// Unknown API paths answer JSON 404, not the app shell.
app.all('/api/*', (req, res) => res.status(404).json({ error: 'Not found' }));
app.get('*', sendPage('index.html'));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof AiError) {
    if (err.code === 'ai_aborted') { if (!res.headersSent) res.status(499).end(); return; }
    if (err.retryAfter) res.setHeader('Retry-After', String(err.retryAfter));
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  const status = err?.type === 'entity.too.large' ? 413 : (err?.status && err.status < 500 ? err.status : 500);
  (req.log || logger)[status >= 500 ? 'error' : 'warn']('route_error', { method: req.method, path: req.path, status, error: err?.message || String(err) });
  if (res.headersSent) return;
  res.status(status).json({ error: status === 500 ? 'Something went wrong on our side. Please try again.' : (err.message || 'Bad request') });
});

// ── Server lifecycle ─────────────────────────────────────────────────────────
const httpServer = http.createServer(app);
// One upgrade listener per attached voice engine.
httpServer.setMaxListeners(64);
httpServer.headersTimeout = 65_000;
httpServer.keepAliveTimeout = 61_000;

async function attachSpeechEngines() {
  await speechEngines.discover();
  if (shuttingDown) return;
  speechEngines.attach(httpServer, engineKey => createHandler({ engineKey, store: voiceStore, ai, logger: logger.child({ component: 'speech_engine' }) }));
}

function startServer() {
  httpServer.listen(cfg.port, () => {
    logger.info('listening', { port: cfg.port, origin: cfg.appOrigin });
    // Dependency checks run after the server accepts traffic, so a slow or
    // failing provider never blocks boot.
    checkSupabase().then(s => {
      if (!supabaseConfigured) logger.warn('supabase_not_configured', { effect: 'account routes answer 503; guest practice works' });
      else if (s.ok) logger.info('supabase_ok');
      else logger.error('supabase_unreachable', { error: s.error });
    });
    if (el && cfg.speechEngine.mode !== 'off') attachSpeechEngines().catch(err => logger.error('speech_engine_setup_failed', { error: err.message }));
    else logger.info('speech_engines_disabled', { reason: el ? 'SPEECH_ENGINE_MODE=off' : 'ELEVENLABS_API_KEY not set' });
  });
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutdown_started', { signal });
  const force = setTimeout(() => { logger.warn('shutdown_forced'); process.exit(0); }, cfg.shutdownGraceMs);
  force.unref();
  Promise.allSettled([
    speechEngines.close(),
    new Promise(resolve => httpServer.close(resolve)),
  ]).then(() => { logger.info('shutdown_complete'); process.exit(0); });
  httpServer.closeIdleConnections?.();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', err => logger.error('unhandled_rejection', { error: err?.message || String(err) }));

startServer();
