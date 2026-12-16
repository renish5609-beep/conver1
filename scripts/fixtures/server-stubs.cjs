// Test-only preload for scripts/server-smoke.cjs (node -r this-file server.js).
// Replaces the two network boundaries of server.js with in-process doubles so
// the routes' own logic (auth, ownership, validation, limits) can be exercised
// without credentials or live services. Never loaded by the app itself.
//
//   @supabase/supabase-js  -> createClient() returning a recorder. Tokens
//                             "token-a" / "token-b" resolve to users A / B.
//   node-fetch             -> api.anthropic.com answers a fixed body and
//                             records the request; ElevenLabs text-to-speech
//                             is recorded and answered with stub bytes; every
//                             other host fails. Nothing leaves the process.
//
//   @elevenlabs/elevenlabs-js -> inert client; global fetch refuses any
//                             non-local host.
//
// Every recorded call is appended as one JSON line to process.env.STUB_LOG.
const Module = require('node:module');
const fs = require('node:fs');
const log = entry => fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(entry) + '\n');
const USERS = { 'token-a': { id: 'user-a', email: 'a@example.test' }, 'token-b': { id: 'user-b', email: 'b@example.test' } };

function query(table) {
  const op = { table, filters: [] };
  const result = () => {
    log(op);
    if (op.action === 'select' && op.head) return { count: 0, error: null };
    return { data: op.action === 'select' ? null : null, error: op.single ? { code: 'PGRST116' } : null };
  };
  const chain = {
    select(cols, opts) { op.action = op.action || 'select'; op.cols = cols; if (opts && opts.head) op.head = true; return chain; },
    insert(row) { op.action = 'insert'; op.row = row; return chain; },
    upsert(row, opts) { op.action = 'upsert'; op.row = row; op.opts = opts; return chain; },
    update(row) { op.action = 'update'; op.row = row; return chain; },
    delete() { op.action = 'delete'; return chain; },
    eq(col, val) { op.filters.push([col, val]); return chain; },
    order() { return chain; },
    limit() { return chain; },
    single() { op.single = true; return Promise.resolve(result()); },
    maybeSingle() { return Promise.resolve(result()); },
    then(resolve, reject) { return Promise.resolve(result()).then(resolve, reject); },
  };
  return chain;
}
const supabaseStub = {
  createClient() {
    return {
      from: query,
      rpc: async () => ({ error: null }),
      auth: {
        getUser: async token => USERS[token] ? { data: { user: USERS[token] }, error: null } : { data: { user: null }, error: { message: 'invalid token' } },
        admin: { signOut: async () => ({}) },
      },
    };
  },
};
async function fetchStub(url, init = {}) {
  if (String(url).startsWith('https://api.anthropic.com/')) {
    log({ fetch: String(url), body: JSON.parse(init.body) });
    const body = { content: [{ type: 'text', text: 'stubbed reply' }] };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  }
  if (/^https:\/\/api\.elevenlabs\.io\/v1\/text-to-speech\//.test(String(url))) {
    // Recorded, never sent: the TTS request body is checked, the audio is a stub.
    log({ fetch: String(url), body: JSON.parse(init.body) });
    const { Readable } = require('node:stream');
    return { ok: true, status: 200, body: Readable.from([Buffer.from('stub-audio')]), text: async () => '' };
  }
  log({ fetch: String(url), refused: true });
  throw new Error('network disabled in tests');
}

// The ElevenLabs SDK talks to the network through global fetch at boot
// (Speech Engine provisioning). Replace the SDK with an inert client and
// refuse every non-local request made through global fetch, so a test run
// can never reach a third-party service, whatever keys are set.
const elevenLabsStub = {
  ElevenLabsClient: class {
    constructor() {
      this.speechEngine = {
        list: async () => { log({ elevenlabsSdk: 'list' }); return { speechEngines: [], hasMore: false }; },
        create: async () => { log({ elevenlabsSdk: 'create' }); throw new Error('Speech Engine disabled in tests'); },
        get: async () => { throw new Error('Speech Engine disabled in tests'); },
      };
    }
  },
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return realFetch(input, init);
  log({ globalFetch: url.origin, refused: true });
  throw new Error('network disabled in tests');
};

const load = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@supabase/supabase-js') return supabaseStub;
  if (request === '@elevenlabs/elevenlabs-js') return elevenLabsStub;
  if (request === 'node-fetch') return fetchStub;
  return load.apply(this, arguments);
};
