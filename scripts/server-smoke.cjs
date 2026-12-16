// Route-level regression tests for server.js. Boots the real server twice on
// free ports with scripts/fixtures/server-stubs.cjs preloaded (Supabase and
// outbound fetch replaced by recorders; no credentials, no network):
//   1. accounts configured   -> auth, ownership, validation, limits, errors
//   2. accounts unconfigured -> account routes answer 503, guest routes work
// Usage: node scripts/server-smoke.cjs
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const { startFakeAnthropic } = require('./fixtures/fake-anthropic.cjs');
let fake;

const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

async function boot(extraEnv) {
  const port = await freePort();
  const logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'conver-smoke-')), 'calls.jsonl');
  fs.writeFileSync(logFile, '');
  const env = { PATH: process.env.PATH, PORT: String(port), STUB_LOG: logFile, ANTHROPIC_BASE_URL: fake.url, AI_MAX_RETRIES: '0', ...extraEnv };
  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'fixtures/server-stubs.cjs'), 'server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { await fetch(base + '/api/voices'); break; } catch { await new Promise(r => setTimeout(r, 100)); }
    if (i === 99) throw new Error('server did not start:\n' + output);
  }
  const calls = () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  const clear = () => fs.writeFileSync(logFile, '');
  const req = async (method, url, { body, token, headers = {}, raw } = {}) => {
    if (method === 'GET' || method === 'HEAD') body = undefined;
    const h = { ...headers };
    if (body !== undefined || raw !== undefined) h['Content-Type'] = 'application/json';
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + url, { method, headers: h, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };
  return { req, calls, clear, stop: () => child.kill(), output: () => output };
}

let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; }
  catch (e) { console.error('FAIL', name, '\n ', e.message); process.exitCode = 1; }
}

(async () => {
  fake = await startFakeAnthropic({ text: 'stubbed reply' });
  const s = await boot({ SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'svc-role-secret-fixture', ANTHROPIC_API_KEY: 'sk-ant-secret-fixture', CONTACT_RATE_PER_HOUR: '100' });
  try {
    // ── Authentication ────────────────────────────────────────────────────
    for (const [method, url] of [['GET', '/api/user/stats'], ['POST', '/api/user/stats'], ['POST', '/api/user/session'], ['GET', '/api/user/sessions'], ['DELETE', '/api/user/sessions'], ['POST', '/api/user/profile']]) {
      await check(`${method} ${url} requires a token`, async () => {
        assert.equal((await s.req(method, url, { body: {} })).status, 401);
        assert.equal((await s.req(method, url, { body: {}, token: 'forged' })).status, 401);
      });
    }

    // ── Ownership: the client can never write as another user ────────────
    await check('stats upsert is filed under the caller, whatever the payload says', async () => {
      s.clear();
      const r = await s.req('POST', '/api/user/stats', { token: 'token-a', body: { stats: { user_id: 'user-b', xp: 5 }, allowDecrease: true } });
      assert.equal(r.status, 200);
      const up = s.calls().find(c => c.table === 'user_stats' && c.action === 'upsert');
      assert.equal(up.row.user_id, 'user-a');
      assert.equal(up.row.xp, 5);
    });
    await check('stats upsert keeps only known columns and rejects bad counters', async () => {
      s.clear();
      const r = await s.req('POST', '/api/user/stats', { token: 'token-a', body: { stats: { xp: 12, streak: 2, is_admin: true, updated_at: '1999-01-01' }, allowDecrease: true } });
      assert.equal(r.status, 200);
      const up = s.calls().find(c => c.table === 'user_stats' && c.action === 'upsert');
      assert.equal(up.row.is_admin, undefined);
      assert.notEqual(up.row.updated_at, '1999-01-01');
      assert.equal(up.row.xp, 12);
      for (const xp of [-1, 1.5, '9', 2 ** 31, null]) {
        assert.equal((await s.req('POST', '/api/user/stats', { token: 'token-a', body: { stats: { xp } } })).status, 400, `xp=${xp}`);
      }
    });
    await check('session insert is filed under the caller and drops a client id', async () => {
      s.clear();
      const r = await s.req('POST', '/api/user/session', { token: 'token-b', body: { session: { user_id: 'user-a', id: 99, mode: 'practice', score: 7 } } });
      assert.equal(r.status, 200);
      const ins = s.calls().find(c => c.table === 'sessions' && c.action === 'insert');
      assert.deepEqual(ins.row, { mode: 'practice', score: 7, user_id: 'user-b' });
    });
    await check('session insert rejects a missing or non-object session', async () => {
      for (const body of [{}, { session: 'x' }, { session: [1] }]) assert.equal((await s.req('POST', '/api/user/session', { token: 'token-a', body })).status, 400);
    });
    await check('clearing history deletes only the caller\'s rows', async () => {
      s.clear();
      assert.equal((await s.req('DELETE', '/api/user/sessions', { token: 'token-a' })).status, 200);
      const del = s.calls().find(c => c.table === 'sessions' && c.action === 'delete');
      assert.deepEqual(del.filters, [['user_id', 'user-a']]);
    });
    await check('history reads are scoped to the caller', async () => {
      s.clear();
      await s.req('GET', '/api/user/sessions', { token: 'token-b' });
      const sel = s.calls().find(c => c.table === 'sessions' && c.action === 'select');
      assert.deepEqual(sel.filters, [['user_id', 'user-b']]);
    });

    // ── /api/chat validation and forwarding ──────────────────────────────
    const ip = n => ({ 'X-Forwarded-For': '203.0.113.' + n });
    await check('chat rejects malformed message lists', async () => {
      for (const body of [{}, { messages: [] }, { messages: 'hi' }, { messages: [{ role: 'system', content: 'x' }] }, { messages: [{ role: 'user', content: 5 }] }, { messages: Array.from({ length: 61 }, () => ({ role: 'user', content: 'x' })) }]) {
        const r = await s.req('POST', '/api/chat', { body, headers: ip(1) });
        assert.equal(r.status, 400, JSON.stringify(body).slice(0, 60));
      }
    });
    await check('chat refuses oversized prompts with 413', async () => {
      const r = await s.req('POST', '/api/chat', { body: { messages: [{ role: 'user', content: 'x'.repeat(60_001) }] }, headers: ip(2) });
      assert.equal(r.status, 413);
    });
    await check('chat forwards a valid request and caps max_tokens', async () => {
      fake.clear();
      const r = await s.req('POST', '/api/chat', { body: { messages: [{ role: 'user', content: 'hello' }], system: 'be brief', maxTokens: 99999 }, headers: ip(3) });
      assert.equal(r.status, 200);
      assert.equal(r.json.text, 'stubbed reply');
      const sent = fake.last().body;
      // The caller's output budget is capped at 4000; on current models
      // thinking tokens count toward max_tokens, so fixed headroom is added.
      assert.equal(sent.max_tokens, 4000 + 4000);
      assert.equal(sent.system, 'be brief');
      assert.deepEqual(sent.messages, [{ role: 'user', content: 'hello' }]);
    });
    await check('chat rate limit: 40 per minute per client, then 429 with Retry-After', async () => {
      const body = { messages: [{ role: 'user', content: 'x' }] };
      for (let i = 0; i < 40; i++) assert.equal((await s.req('POST', '/api/chat', { body, headers: ip(4) })).status, 200, 'request ' + (i + 1));
      const r = await s.req('POST', '/api/chat', { body, headers: ip(4) });
      assert.equal(r.status, 429);
      assert.equal(r.headers.get('retry-after'), '60');
      assert.equal((await s.req('POST', '/api/chat', { body, headers: ip(5) })).status, 200, 'another client is unaffected');
    });

    // ── /api/speak without a voice provider ──────────────────────────────
    await check('speak answers a clear error when no voice provider is configured', async () => {
      const r = await s.req('POST', '/api/speak', { body: { text: 'hello' }, headers: ip(6) });
      assert.equal(r.status, 503);
      assert.match(r.json.error, /ElevenLabs/);
      assert.equal(s.calls().filter(c => c.fetch && c.fetch.includes('elevenlabs')).length, 0, 'no outbound voice call');
    });

    // ── Contact form validation (no email provider in tests) ─────────────
    await check('contact validates required fields, lengths and email format', async () => {
      const ok = { name: 'Ada', email: 'ada@example.test', message: 'Hi' };
      for (const body of [{}, { ...ok, name: ' ' }, { ...ok, message: 'x'.repeat(2001) }, { ...ok, email: 'not-an-email' }, { ...ok, name: 'x'.repeat(121) }]) {
        assert.equal((await s.req('POST', '/api/contact', { body })).status, 400, JSON.stringify(body).slice(0, 60));
      }
      const r = await s.req('POST', '/api/contact', { body: ok });
      assert.equal(r.status, 500);
      assert.equal(r.json.error, 'Email not configured.');
    });

    // ── Error surface ─────────────────────────────────────────────────────
    await check('unknown API paths answer JSON 404, not the app shell', async () => {
      const r = await s.req('GET', '/api/does-not-exist');
      assert.equal(r.status, 404);
      assert.deepEqual(r.json, { error: 'Not found' });
    });
    await check('bodies over 1 MB answer JSON 413', async () => {
      const r = await s.req('POST', '/api/contact', { raw: JSON.stringify({ message: 'x'.repeat(1_100_000) }) });
      assert.equal(r.status, 413);
      assert.ok(r.json && r.json.error);
    });
    await check('malformed JSON answers JSON 400', async () => {
      const r = await s.req('POST', '/api/contact', { raw: '{"name":' });
      assert.equal(r.status, 400);
      assert.ok(r.json && r.json.error);
    });
    await check('server never logs the Supabase or Anthropic key', async () => {
      assert.ok(!s.output().includes('svc-role-secret-fixture'), 'the service-role key value appears in the logs');
      assert.ok(!s.output().includes('sk-ant-secret-fixture'), 'the Anthropic key value appears in the logs');
      assert.match(s.output(), /SUPABASE_SERVICE_ROLE_KEY: set \(23 chars\)/);
    });
  } finally { s.stop(); }

  const g = await boot({});
  try {
    await check('without Supabase, account routes answer 503 with a guest hint', async () => {
      for (const [method, url] of [['POST', '/api/auth/signin'], ['GET', '/api/user/stats'], ['POST', '/api/user/session']]) {
        const r = await g.req(method, url, { body: {} });
        assert.equal(r.status, 503, url);
        assert.match(r.json.error, /guest/);
      }
    });
    await check('without Supabase, guest visit tracking degrades quietly', async () => {
      const r = await g.req('POST', '/api/guest-visit');
      assert.equal(r.status, 200);
      assert.deepEqual(r.json, { success: false });
    });
    await check('without an Anthropic key, chat says so instead of pretending', async () => {
      const r = await g.req('POST', '/api/chat', { body: { messages: [{ role: 'user', content: 'x' }] } });
      assert.equal(r.status, 503);
      assert.equal(r.json.code, 'ai_not_configured');
      assert.equal(fake.state.requests.filter(q => !q.headers['x-api-key']).length, 0, 'nothing was sent without a key');
    });
    await check('app and landing routes still serve pages', async () => {
      assert.match((await g.req('GET', '/')).text, /<html/i);
      assert.match((await g.req('GET', '/app')).text, /<html/i);
    });
  } finally { g.stop(); }

  const v = await boot({ ELEVENLABS_API_KEY: 'fixture' });
  try {
    await check('boot with a voice key uses the inert SDK and sends nothing out', async () => {
      const calls = v.calls();
      assert.ok(calls.some(c => c.elevenlabsSdk === 'list'), 'Speech Engine provisioning ran against the stub');
      assert.equal(calls.filter(c => c.globalFetch || c.refused).length, 0, JSON.stringify(calls.filter(c => c.globalFetch || c.refused)));
    });
    await check('speak honours the voice speed setting and rejects unsafe voice ids', async () => {
      for (const [speed, expected] of [['slow', 0.85], ['normal', 1], ['fast', 1.15], [undefined, 1], ['warp', 1]]) {
        v.clear();
        const r = await v.req('POST', '/api/speak', { body: { text: 'Hello there.', coach: 'Sage', speed } });
        assert.equal(r.status, 200, String(speed));
        const sent = v.calls().find(c => c.fetch && c.fetch.includes('text-to-speech'));
        assert.equal(sent.body.voice_settings.speed, expected, String(speed));
      }
      assert.equal((await v.req('POST', '/api/speak', { body: { text: 'Hi', voiceId: '../v1/user' } })).status, 400);
      assert.equal((await v.req('POST', '/api/speak', { body: { text: 'x'.repeat(2501) } })).status, 413);
    });
  } finally { v.stop(); }

  const t = await boot({ SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture', ANTHROPIC_API_KEY: 'fixture', RATE_LIMIT_TRUSTED_HOPS: '1' });
  try {
    await check('with RATE_LIMIT_TRUSTED_HOPS=1, a spoofed leftmost X-Forwarded-For cannot reset the budget', async () => {
      const body = { messages: [{ role: 'user', content: 'x' }] };
      for (let i = 0; i < 40; i++) assert.equal((await t.req('POST', '/api/chat', { body, headers: { 'X-Forwarded-For': `198.51.100.${i}, 192.0.2.7` } })).status, 200);
      assert.equal((await t.req('POST', '/api/chat', { body, headers: { 'X-Forwarded-For': '198.51.100.250, 192.0.2.7' } })).status, 429);
    });
  } finally { t.stop(); await fake.stop(); }

  console.log(`${passed} server checks ${process.exitCode ? 'ran with failures' : 'passed'}: authentication, per-user ownership, chat validation and limits, contact validation, JSON errors, and graceful degradation without Supabase or AI keys.`);
})().catch(e => { console.error(e); process.exitCode = 1; });
