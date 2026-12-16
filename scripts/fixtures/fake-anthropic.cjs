// A local stand-in for the Anthropic Messages API, for tests only. Point the
// server at it with ANTHROPIC_BASE_URL=http://127.0.0.1:<port>. It records
// every request (headers and body) and answers according to `scenario`:
//
//   ok               200, a thinking block then a text block
//   refusal          200, stop_reason "refusal"
//   max_tokens       200, stop_reason "max_tokens"
//   empty            200, no text block
//   status:<code>    that HTTP status with an Anthropic-shaped error body
//   slow:<ms>        waits, then answers ok (for timeouts)
//
// Streaming requests (body.stream) get SSE events in the documented order,
// including a thinking block the voice relay must not speak.
const http = require('node:http');

const ERROR_TYPES = { 400: 'invalid_request_error', 401: 'authentication_error', 402: 'billing_error', 403: 'permission_error', 404: 'not_found_error', 413: 'request_too_large', 429: 'rate_limit_error', 500: 'api_error', 529: 'overloaded_error' };

function startFakeAnthropic({ text = 'fake reply' } = {}) {
  const state = { scenario: 'ok', requests: [], text };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', async () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { /* recorded as null */ }
      state.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const scenario = state.scenario;
      if (scenario.startsWith('slow:')) await new Promise(r => setTimeout(r, Number(scenario.slice(5))));
      if (scenario.startsWith('status:')) {
        const code = Number(scenario.slice(7));
        const headers = { 'content-type': 'application/json', 'request-id': 'req_fake' };
        if (code === 429) headers['retry-after'] = '7';
        res.writeHead(code, headers);
        return res.end(JSON.stringify({ type: 'error', error: { type: ERROR_TYPES[code] || 'api_error', message: 'fake upstream detail that must not reach clients' } }));
      }
      const model = body?.model || 'claude-test';
      const stop = scenario === 'refusal' ? 'refusal' : scenario === 'max_tokens' ? 'max_tokens' : 'end_turn';
      const usage = { input_tokens: 12, output_tokens: 34 };
      if (body?.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
        send('message_start', { message: { id: 'msg_fake', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 0 } } });
        send('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } });
        send('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'private reasoning' } });
        send('content_block_stop', { index: 0 });
        send('content_block_start', { index: 1, content_block: { type: 'text', text: '' } });
        for (const part of state.text.split(/(?<= )/)) send('content_block_delta', { index: 1, delta: { type: 'text_delta', text: part } });
        send('content_block_stop', { index: 1 });
        send('message_delta', { delta: { stop_reason: stop }, usage: { output_tokens: 34 } });
        send('message_stop', {});
        return res.end();
      }
      const content = [{ type: 'thinking', thinking: '', signature: 'sig' }];
      if (scenario !== 'empty') content.push({ type: 'text', text: state.text });
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_fake' });
      res.end(JSON.stringify({ id: 'msg_fake', type: 'message', role: 'assistant', model, content, stop_reason: stop, stop_details: stop === 'refusal' ? { category: 'test' } : null, usage }));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({
      url: `http://127.0.0.1:${port}`,
      state,
      set scenario(s) { state.scenario = s; },
      last: () => state.requests[state.requests.length - 1],
      clear: () => { state.requests.length = 0; },
      stop: () => new Promise(r => server.close(r)),
    });
  }));
}

module.exports = { startFakeAnthropic };
