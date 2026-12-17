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
  const o = { leak: null, noClientId: false, notNull: [], authStatus: 200, ...opts };
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.method + ' ' + req.url);
    const send = (status, body, h = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(body)); };
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/auth/v1/health') return send(o.authStatus, { version: 'v2.test' });
    if (u.pathname === '/auth/v1/settings') return send(200, { external: { email: true, google: false }, disable_signup: false, mailer_autoconfirm: false });
    if (u.pathname === '/rest/v1/') return send(200, { definitions: { sessions: { required: ['id', 'user_id', ...o.notNull] } } });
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
    assert.ok(f.seen.filter(s => s.includes('/rest/v1/') && s !== 'GET /rest/v1/').every(s => s.includes('limit=0')), 'data reads never fetch rows');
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
