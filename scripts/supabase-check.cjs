// Read-only health and safety check of a Supabase project, for use after a
// restore, a recreate, or a migration.
//
//   SUPABASE_URL=https://<ref>.supabase.co SUPABASE_ANON_KEY=<public anon key> node scripts/supabase-check.cjs
//
// It uses only the PUBLIC anon key, the same one the web app ships. It sends only
// GET requests, and every data request uses limit=0 or reads as the anonymous
// role. It never writes, never signs anyone up, and needs no service-role key.
// It reports:
//   1. DNS and Auth health (is the project up, not paused or deleted?)
//   2. Auth settings: providers, whether sign-up is on and email confirmation is required
//   3. RLS: the anonymous role must see zero rows in profiles, user_stats and sessions
//   4. Migration markers visible over REST: sessions.client_id (0300),
//      nullable storytelling/conciseness (0300, via the OpenAPI schema)
//   5. Whether the anonymous role may run increment_stat (it must not: 0400).
//      Probed with GET, which PostgREST always runs in a READ ONLY transaction,
//      and with a key no counter uses: the call cannot write anything.
// Exit code: 0 if every check passed; 1 if any failed; 3 if none failed but
// some could not be checked over REST (run supabase/verify_schema.sql for
// those). A paused project fails at step 1.
const dns = require('node:dns').promises;
const { spawnSync } = require('node:child_process');

// Node's fetch honours HTTPS_PROXY and an extra CA only when set at start-up.
if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
  const fs = require('node:fs');
  const env = { ...process.env, NODE_USE_ENV_PROXY: '1', NODE_NO_WARNINGS: '1' };
  if (!env.NODE_EXTRA_CA_CERTS && fs.existsSync('/root/.ccr/ca-bundle.crt')) env.NODE_EXTRA_CA_CERTS = '/root/.ccr/ca-bundle.crt';
  const r = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit', env });
  process.exit(r.status === null ? 1 : r.status);
}

const URL_ = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const ANON = process.env.SUPABASE_ANON_KEY || '';
if (!URL_ || !ANON) {
  console.log('Set SUPABASE_URL and SUPABASE_ANON_KEY (the public anon key). Nothing was sent.');
  process.exit(2);
}
try {
  const role = JSON.parse(Buffer.from(ANON.split('.')[1], 'base64url').toString()).role;
  if (role && role !== 'anon') { console.log(`Refusing: the key's role is "${role}". Use the public anon key only.`); process.exit(2); }
} catch { /* new-style publishable keys are not JWTs */ }

const results = [];
const unverified = [];
const record = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`); };
// Not a pass and not a failure: REST cannot answer it, so say so plainly.
const notVerified = (name, detail) => { unverified.push(name); console.log(`SKIP ${name} :: NOT VERIFIED: ${detail}`); };
const warn = (name, detail = '') => console.log(`WARN ${name}${detail ? ' :: ' + detail : ''}`);
// Sign-in methods the app offers. Any other provider that is switched on is a
// way to create accounts that the app never planned for.
const APP_PROVIDERS = ['email'];
const headers = { apikey: ANON, Authorization: 'Bearer ' + ANON };
const get = async (p, extra = {}) => {
  const res = await fetch(URL_ + p, { headers: { ...headers, ...extra }, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text, headers: res.headers };
};

(async () => {
  const host = new URL(URL_).hostname;
  // Behind an HTTP proxy, local DNS is not what decides reachability (some
  // sandboxes resolve nothing locally); the proxy resolves, so skip to HTTP.
  const proxied = !!(process.env.HTTPS_PROXY || process.env.https_proxy);
  if (!proxied && !['127.0.0.1', 'localhost'].includes(host)) {
    try { await dns.lookup(host); record('DNS resolves', true, host); }
    catch (e) { record('DNS resolves', false, `${host}: ${e.code}. A paused or deleted project stops resolving; resume it in the dashboard`); return finish(); }
  }

  try {
    const h = await get('/auth/v1/health');
    record('Auth is up', h.status === 200, `HTTP ${h.status}${h.json?.version ? ', ' + h.json.version : ''}`);
    if (h.status !== 200) return finish();
  } catch (e) {
    const cause = e.cause ? ` (${e.cause.code || e.cause.message || e.cause})` : '';
    record('Auth is up', false, `unreachable: ${e.message}${cause}. A paused, deleted or still-resuming project is not served`);
    return finish();
  }

  try {
    const s = await get('/auth/v1/settings');
    const ext = s.json?.external || {};
    const on = Object.keys(ext).filter(k => ext[k] === true);
    record('Auth settings readable', s.status === 200,
      `providers on: ${on.join(', ') || 'none'}; sign-up ${s.json?.disable_signup ? 'DISABLED' : 'enabled'}; email confirmation ${s.json?.mailer_autoconfirm ? 'OFF (auto-confirm)' : 'required'}`);
    if (s.json && !ext.email) record('Email/password sign-in is enabled (the app uses it)', false);
    const extra = on.filter(k => !APP_PROVIDERS.includes(k));
    if (extra.length) warn('sign-in providers the app does not offer are on', `${extra.join(', ')}: turn them off under Authentication → Providers unless you mean to use them`);
  } catch (e) { record('Auth settings readable', false, e.message); }

  for (const table of ['profiles', 'user_stats', 'sessions']) {
    try {
      // Count only, no rows: Prefer count=exact with limit=0.
      const r = await get(`/rest/v1/${table}?select=*&limit=0`, { Prefer: 'count=exact' });
      const range = r.headers.get('content-range') || '';
      const total = Number(range.split('/')[1]);
      if (r.status === 200) record(`RLS: anonymous role sees no ${table} rows`, total === 0, `content-range ${range || 'missing'}`);
      else if (r.status === 404 || r.json?.code === '42P01' || r.json?.code === 'PGRST205') record(`table ${table} exists`, false, 'missing: apply supabase/migrations');
      else record(`RLS: anonymous role sees no ${table} rows`, r.status === 401 || r.status === 403, `HTTP ${r.status} ${r.json?.code || ''}`);
    } catch (e) { record(`RLS check on ${table}`, false, e.message); }
  }

  try {
    const r = await get('/rest/v1/sessions?select=client_id&limit=0');
    record('migration 0300: sessions.client_id exists', r.status === 200, r.status === 200 ? '' : `HTTP ${r.status} ${r.json?.message || ''}`);
  } catch (e) { record('migration 0300: sessions.client_id exists', false, e.message); }

  try {
    const r = await get('/rest/v1/', { Accept: 'application/openapi+json' });
    const def = r.json?.definitions?.sessions;
    if (!def) notVerified('migration 0300: unmeasured skills are nullable', `the schema is not exposed to the anon key (HTTP ${r.status}); run supabase/verify_schema.sql in the SQL editor`);
    else {
      const required = def.required || [];
      const bad = ['storytelling', 'conciseness'].filter(c => required.includes(c));
      record('migration 0300: unmeasured skills are nullable', bad.length === 0, bad.length ? `still NOT NULL: ${bad.join(', ')}` : '');
    }
  } catch (e) { record('migration 0300: unmeasured skills are nullable', false, e.message); }

  try {
    // Read-only probe (see the header): a GET runs in a READ ONLY transaction.
    const r = await get('/rest/v1/rpc/increment_stat?stat_key=__conver_check_readonly__');
    const code = r.json?.code;
    if (code === '25006') record('the anonymous role cannot run increment_stat', false, 'it can (the read-only transaction stopped the write): apply migration 0400');
    else if (code === '42501' || r.status === 401 || r.status === 403) record('the anonymous role cannot run increment_stat', true, `HTTP ${r.status} ${code || ''}`.trim());
    else if (code === 'PGRST202' || r.status === 404) record('migration 0400: increment_stat exists', false, 'missing: guest visits fall back to a non-atomic update; apply migration 0400');
    else record('the anonymous role cannot run increment_stat', false, `unexpected HTTP ${r.status} ${code || ''}`.trim());
  } catch (e) { record('the anonymous role cannot run increment_stat', false, e.message); }

  finish();
})();

function finish() {
  const failed = results.filter(ok => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} Supabase checks passed (read-only; nothing was written).`);
  if (unverified.length) console.log(`${unverified.length} not verified over REST: ${unverified.join('; ')}. Confirm with supabase/verify_schema.sql.`);
  process.exitCode = failed ? 1 : unverified.length ? 3 : 0;
}
