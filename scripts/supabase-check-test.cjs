// Tests scripts/supabase-check.cjs against a local fake of the Supabase
// Auth and REST endpoints. Nothing leaves the machine.
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { runner } = require('./fixtures/boot.cjs');

const SCRIPT = path.join(__dirname, 'supabase-check.cjs');
const jwt = role => ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify({ role })).toString('base64url'), 'sig'].join('.');

function fakeSupabase(opts = {}) {
  const o = { leak: null, noClientId: false, notNull: [], authStatus: 200, rpc: 'revoked', openapi: true, providers: {}, ...opts };
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.method + ' ' + req.url);
    const send = (status, body, h = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(body)); };
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/auth/v1/health') return send(o.authStatus, { version: 'v2.test' });
    if (u.pathname === '/auth/v1/settings') return send(200, { external: { email: true, google: false, ...o.providers }, disable_signup: false, mailer_autoconfirm: false });
    if (u.pathname === '/rest/v1/') return o.openapi ? send(200, { definitions: { sessions: { required: ['id', 'user_id', ...o.notNull] } } }) : send(401, { message: 'Access to schema is forbidden' });
    if (u.pathname === '/rest/v1/rpc/increment_stat') {
      // PostgREST's answers, as seen from the anon role on a GET.
      if (o.rpc === 'granted') return send(405, { code: '25006', message: 'cannot execute UPDATE in a read-only transaction' });
      if (o.rpc === 'missing') return send(404, { code: 'PGRST202', message: 'Could not find the function' });
      return send(401, { code: '42501', message: 'permission denied for function increment_stat' });
    }
    const table = u.pathname.replace('/rest/v1/', '');
    if (table === 'sessions' && u.searchParams.get('select') === 'client_id' && o.noClientId) return send(400, { code: '42703', message: 'column sessions.client_id does not exist' });
    if (['profiles', 'user_stats', 'sessions'].includes(table)) return send(200, [], { 'content-range': `*/${o.leak === table ? 3 : 0}` });
    send(404, {});
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() })));
}

function run(env) {
  return new Promise(resolve => {
    const clean = { PATH: process.env.PATH, ...env };
    const p = spawn(process.execPath, [SCRIPT], { env: clean });
    let out = '';
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
    p.on('exit', code => resolve({ code, out }));
  });
}

const { check, summary } = runner();
(async () => {
  await check('a healthy, migrated project with RLS passes, using only GET requests', async () => {
    const f = await fakeSupabase();
    const r = await run({ SUPABASE_URL: f.url, SUPABASE_ANON_KEY: jwt('anon') });
    f.close();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /email confirmation required/);
    assert.ok(f.seen.every(s => s.startsWith('GET ')), f.seen.join(', '));
    assert.ok(f.seen.filter(s => s.includes('/rest/v1/') && s !== 'GET /rest/v1/' && !s.includes('/rpc/')).every(s => s.includes('limit=0')), 'data reads never fetch rows');
    assert.ok(f.seen.some(s => s.startsWith('GET /rest/v1/rpc/increment_stat?stat_key=__conver_check_readonly__')), 'the counter probe uses GET and a key no counter uses');
    assert.doesNotMatch(r.out, /WARN|SKIP/);
  });
  await check('rows visible to the anonymous role fail the RLS check', async () => {
    const f = await fakeSupabase({ leak: 'sessions' });
    const r = await run({ SUPABASE_URL: f.url, SUPABASE_ANON_KEY: jwt('anon') });
    f.close();
    assert.equal(r.code, 1);
    assert.match(r.out, /FAIL RLS: anonymous role sees no sessions rows/);
  });
  await check('a project without migration 0300 is reported', async () => {
    const f = await fakeSupabase({ noClientId: true, notNull: ['storytelling', 'conciseness'] });
    const r = await run({ SUPABASE_URL: f.url, SUPABASE_ANON_KEY: jwt('anon') });
    f.close();
    assert.equal(r.code, 1);
    assert.match(r.out, /FAIL migration 0300: sessions.client_id exists/);
    assert.match(r.out, /still NOT NULL: storytelling, conciseness/);
  });
  await check('an increment_stat the anonymous role can run fails; a missing one is reported', async () => {
    let f = await fakeSupabase({ rpc: 'granted' });
    let r = await run({ SUPABASE_URL: f.url, SUPABASE_ANON_KEY: jwt('anon') });
    f.close();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /FAIL the anonymous role cannot run increment_stat :: it can/);
    f = await fakeSupabase({ rpc: 'missing' });
    r = await run({ SUPABASE_URL: f.url, SUPABASE_ANON_KEY: jwt('anon') });
    f.close();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /FAIL migration 0400: increment_stat exists/);
  });
  await check('a schema hidden from the anon key is NOT VERIFIED (exit 3), never passed', async () => {
    const f = await fakeSupabase({ openapi: false });
    const r = await run({ SUPABASE_URL: f.url, SUPABASE_ANON_KEY: jwt('anon') });
    f.close();
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /SKIP migration 0300: unmeasured skills are nullable :: NOT VERIFIED/);
    assert.doesNotMatch(r.out, /ok {2}migration 0300: unmeasured/);
    assert.doesNotMatch(r.out, /FAIL/);
  });
  await check('a sign-in provider the app does not offer is a warning', async () => {
    const f = await fakeSupabase({ providers: { github: true } });
    const r = await run({ SUPABASE_URL: f.url, SUPABASE_ANON_KEY: jwt('anon') });
    f.close();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /WARN sign-in providers the app does not offer are on :: github/);
  });
  await check('Auth down stops the run with a clear failure', async () => {
    const f = await fakeSupabase({ authStatus: 503 });
    const r = await run({ SUPABASE_URL: f.url, SUPABASE_ANON_KEY: jwt('anon') });
    f.close();
    assert.equal(r.code, 1);
    assert.match(r.out, /FAIL Auth is up :: HTTP 503/);
  });
  await check('a service-role key is refused before any request', async () => {
    const f = await fakeSupabase();
    const r = await run({ SUPABASE_URL: f.url, SUPABASE_ANON_KEY: jwt('service_role') });
    f.close();
    assert.equal(r.code, 2);
    assert.deepEqual(f.seen, []);
  });
  await check('an unresolvable project (paused or deleted) fails at DNS', async () => {
    const r = await run({ SUPABASE_URL: 'https://does-not-exist.invalid', SUPABASE_ANON_KEY: jwt('anon') });
    assert.equal(r.code, 1);
    assert.match(r.out, /FAIL DNS resolves/);
  });
  summary('Supabase check');
})();
