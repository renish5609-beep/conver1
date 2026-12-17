// Test-only preload: node -r scripts/fixtures/server-stubs.cjs server.js
if (process.platform === 'win32' && process.send) {
  process.on('message', message => {
    if (message === 'test:terminate') process.emit('SIGTERM');
  });
}
// Replaces the network boundaries of server.js with in-process doubles so the
// routes' own logic (auth, ownership, validation, limits, error mapping) runs
// without credentials or live services. Never loaded by the app itself.
//
//   @supabase/supabase-js  -> createClient() returning a recorder. Tokens
//                             "token-a" / "token-b" resolve to users A / B.
//                             STUB_SUPABASE_FAIL=<table>:<op>:<code> makes one
//                             table operation fail with that error code.
//   node-fetch             -> ElevenLabs TTS/STT and Deepgram are recorded and
//                             answered locally (STUB_PROVIDER_STATUS sets the
//                             status); every other host fails.
//   @elevenlabs/elevenlabs-js -> the REAL SDK class (so engine.attach() and
//                             its JWT verification run for real), with every
//                             method that would call the API replaced:
//                             speechEngine.list answers STUB_SPEECH_ENGINES
//                             (JSON) or fails when it is "fail"; create /
//                             update / delete / get throw; getWebrtcToken
//                             returns a fixture token.
//   global fetch           -> refuses every non-local host. The Anthropic
//                             SDK uses it, so tests point ANTHROPIC_BASE_URL
//                             at a local fake (scripts/fixtures/fake-anthropic.cjs).
//
// Every recorded call is appended as one JSON line to process.env.STUB_LOG.
const Module = require('node:module');
const fs = require('node:fs');
const log = entry => { if (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(entry) + '\n'); };
const USERS = {
  'token-a': { id: 'user-a', email: 'a@example.test', created_at: '2026-01-01T00:00:00Z' },
  'token-b': { id: 'user-b', email: 'b@example.test', created_at: '2026-01-02T00:00:00Z' },
};
const fail = (() => {
  const [table, op, code] = String(process.env.STUB_SUPABASE_FAIL || '').split(':');
  return table ? { table, op, code } : null;
})();

function query(table) {
  const op = { table, filters: [] };
  const result = () => {
    log(op);
    if (fail && fail.table === table && fail.op === op.action) return { data: null, error: { code: fail.code, message: `stub ${fail.code}` } };
    if (op.action === 'select' && op.head) return { count: 0, error: null };
    return { data: op.action === 'select' && op.range ? [] : null, error: op.single ? { code: 'PGRST116' } : null };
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
    range(a, b) { op.range = [a, b]; return chain; },
    single() { op.single = true; return Promise.resolve(result()); },
    maybeSingle() { return Promise.resolve(result()); },
    then(resolve, reject) { return Promise.resolve(result()).then(resolve, reject); },
  };
  return chain;
}
// Browser tests need a JWT-shaped token (supabase-js stores and sends it).
// An unsigned test token whose payload says {"stub":true,"sub":"user-a"}
// resolves to user A here; nothing outside this stub accepts it.
function stubJwtUser(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (payload.stub !== true) return null;
    return Object.values(USERS).find(u => u.id === payload.sub) || null;
  } catch { return null; }
}
const supabaseStub = {
  createClient() {
    return {
      from: query,
      rpc: async (fn, args) => { log({ rpc: fn, args }); return { error: null }; },
      auth: {
        getUser: async token => {
          const user = USERS[token] || stubJwtUser(token);
          return user ? { data: { user }, error: null } : { data: { user: null }, error: { message: 'invalid token', code: 'bad_jwt' } };
        },
        signUp: async ({ email, options }) => { log({ auth: 'signUp', email, redirect: options?.emailRedirectTo }); return { data: { user: null, session: null }, error: null }; },
        signInWithPassword: async ({ email }) => { log({ auth: 'signIn', email }); return { data: null, error: { message: 'Invalid login credentials' } }; },
        resetPasswordForEmail: async (email, opts) => { log({ auth: 'resetPasswordForEmail', email, redirectTo: opts?.redirectTo }); return { error: null }; },
        admin: {
          signOut: async () => ({}),
          deleteUser: async id => { log({ auth: 'deleteUser', id }); return { error: fail && fail.table === 'auth' ? { status: 500 } : null }; },
        },
      },
    };
  },
};

async function fetchStub(url, init = {}) {
  const status = Number(process.env.STUB_PROVIDER_STATUS || 200);
  const { Readable } = require('node:stream');
  if (/^https:\/\/api\.elevenlabs\.io\/v1\/text-to-speech\//.test(String(url))) {
    log({ fetch: String(url), body: JSON.parse(init.body) });
    return { ok: status < 400, status, body: Readable.from([Buffer.from('stub-audio')]), text: async () => 'upstream secret detail', json: async () => ({}) };
  }
  if (String(url) === 'https://api.elevenlabs.io/v1/convai/tokens') {
    log({ fetch: String(url) });
    return { ok: status < 400, status, json: async () => ({ token: 'stub-stt-token' }), text: async () => 'upstream secret detail' };
  }
  if (String(url).startsWith('https://api.deepgram.com/')) {
    log({ fetch: String(url), body: init.body ? JSON.parse(init.body) : undefined });
    const body = String(url).endsWith('/projects') ? { projects: [{ project_id: 'proj-1' }] } : { key: { key: 'stub-deepgram-temp' } };
    return { ok: status < 400, status, json: async () => body, text: async () => 'upstream secret detail' };
  }
  log({ fetch: String(url), refused: true });
  throw new Error('network disabled in tests');
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url || String(input));
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return realFetch(input, init);
  log({ globalFetch: url.origin, refused: true });
  throw new Error('network disabled in tests');
};

const load = Module._load;
let elevenLabsStub;
function makeElevenLabsStub(parent) {
  const real = load.call(Module, '@elevenlabs/elevenlabs-js', parent, false);
  class StubClient extends real.ElevenLabsClient {
    constructor(opts) {
      super(opts);
      const se = this.speechEngine;
      // STUB_SPEECH_ENGINES_FILE makes the account stateful for the
      // provisioning script tests: list reads it, create appends to it.
      // STUB_APPEARS_AFTER_FIRST_LIST=<key> simulates another run creating
      // that engine between the first listing and the create.
      const file = process.env.STUB_SPEECH_ENGINES_FILE;
      let lists = 0;
      const current = () => file ? JSON.parse(fs.readFileSync(file, 'utf8')) : JSON.parse(process.env.STUB_SPEECH_ENGINES || '[]');
      se.list = async () => {
        lists++;
        log({ elevenlabsSdk: 'list' });
        if (process.env.STUB_SPEECH_ENGINES === 'fail') throw Object.assign(new Error('stub list failure'), { statusCode: 503 });
        const all = current();
        const late = process.env.STUB_APPEARS_AFTER_FIRST_LIST;
        if (late && lists > 1) all.push({ speechEngineId: `seng_${late}_other_run`, name: `Conver Speech Engine — ${late}`, createdAtUnixSecs: 1_900_000_000, tags: [] });
        return { speechEngines: all, hasMore: false };
      };
      se.create = async req => {
        log({ elevenlabsSdk: 'create', req });
        if (!file || process.env.STUB_CREATE_FAIL === req.name) throw new Error('speechEngine.create is disabled in tests');
        const all = current();
        const id = `seng_new_${all.length}`;
        all.push({ speechEngineId: id, name: req.name, createdAtUnixSecs: Math.floor(Date.now() / 1000), tags: req.tags || [] });
        fs.writeFileSync(file, JSON.stringify(all));
        return { speechEngineId: id };
      };
      se.get = async id => {
        log({ elevenlabsSdk: 'get', id });
        if (!process.env.STUB_SPEECH_ENGINE_WSURL) throw new Error('speechEngine.get is disabled in tests');
        return { config: { speechEngine: { wsUrl: process.env.STUB_SPEECH_ENGINE_WSURL + String(id).replace(/^seng_/, '').toLowerCase() } } };
      };
      for (const m of ['update', 'delete']) se[m] = async () => { log({ elevenlabsSdk: m }); throw new Error(`speechEngine.${m} is disabled in tests`); };
      const conv = this.conversationalAi.conversations;
      let n = 0;
      conv.getWebrtcToken = async req => { n++; log({ elevenlabsSdk: 'getWebrtcToken', req }); return { token: 'stub-webrtc-token', conversationId: `conv_stub_${n}` }; };
    }
  }
  return { ...real, ElevenLabsClient: StubClient };
}

Module._load = function (request, parent, isMain) {
  if (request === '@supabase/supabase-js') return supabaseStub;
  if (request === '@elevenlabs/elevenlabs-js') return (elevenLabsStub ||= makeElevenLabsStub(parent));
  if (request === 'node-fetch') return fetchStub;
  return load.apply(this, arguments);
};
