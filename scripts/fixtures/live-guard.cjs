// Preload for scripts/ai-live-check.cjs: node -r scripts/fixtures/live-guard.cjs server.js
// The live check may reach exactly one external host, api.anthropic.com.
// Every other outbound request from the server is refused before it leaves the
// process, whatever keys the environment or its proxy may hold. That covers
// ElevenLabs, Deepgram, Supabase and Resend. Refusals go to stderr as one JSON line each.
const http = require('node:http');
const https = require('node:https');

const ALLOWED = new Set(['api.anthropic.com', 'localhost', '127.0.0.1', '::1']);
const refuse = (where, host) => {
  process.stderr.write(JSON.stringify({ live_guard: 'refused', where, host }) + '\n');
  return new Error(`live-guard: outbound request to ${host} refused (only api.anthropic.com is allowed)`);
};
const hostOf = input => {
  try { return new URL(typeof input === 'string' || input instanceof URL ? input : input.url).hostname; } catch { return '?'; }
};

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const host = hostOf(input);
  if (!ALLOWED.has(host)) throw refuse('fetch', host);
  return realFetch(input, init);
};

for (const [name, mod] of [['http', http], ['https', https]]) {
  for (const fn of ['request', 'get']) {
    const real = mod[fn];
    mod[fn] = function (...args) {
      const a = args[0];
      const host = typeof a === 'string' || a instanceof URL ? hostOf(a) : (a && (a.hostname || a.host || 'localhost')).replace(/:\d+$/, '');
      if (!ALLOWED.has(host)) throw refuse(`${name}.${fn}`, host);
      return real.apply(this, args);
    };
  }
}
