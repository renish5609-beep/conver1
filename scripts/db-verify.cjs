// Validates supabase/migrations on a disposable local PostgreSQL.
//
//   node scripts/db-verify.cjs            # starts a throwaway cluster (needs initdb/pg_ctl)
//   DATABASE_URL=postgres://... node scripts/db-verify.cjs   # use an existing EMPTY local DB
//
// Refuses any DATABASE_URL whose host is not localhost/127.0.0.1/a socket,
// so it can never touch a hosted (staging or production) database.
// Checks: migrations apply cleanly twice; RLS isolates users; anon sees
// nothing; scores are bounded; unmeasured skills store NULL; client_id makes
// saves idempotent; increment_stat is atomic and service-role only; deleting
// the auth user cascades; and a legacy schema with NOT NULL skill columns
// keeps its historical values when migrated.
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { runner } = require('./fixtures/boot.cjs');

const root = path.resolve(__dirname, '..');
const MIG_DIR = process.env.DB_VERIFY_MIGRATIONS_DIR || path.join(root, 'supabase/migrations');
const MIGRATIONS = fs.readdirSync(MIG_DIR).filter(f => f.endsWith('.sql')).sort().map(f => path.join(MIG_DIR, f));
const STUB = path.join(root, 'supabase/tests/local-supabase-stub.sql');
const A = '00000000-0000-0000-0000-00000000000a';
const B = '00000000-0000-0000-0000-00000000000b';

function pgBin(name) {
  for (const dir of ['/usr/lib/postgresql/17/bin', '/usr/lib/postgresql/16/bin', '/usr/lib/postgresql/15/bin']) if (fs.existsSync(path.join(dir, name))) return path.join(dir, name);
  return name;
}

let cluster = null;
function startCluster() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conver-pg-'));
  const asUser = process.getuid && process.getuid() === 0 ? ['runuser', '-u', 'postgres', '--'] : [];
  if (asUser.length) execFileSync('chown', ['postgres', dir]);
  const run = (bin, args) => execFileSync(asUser[0] || pgBin(bin), asUser.length ? [...asUser.slice(1), pgBin(bin), ...args] : args, { stdio: 'pipe' });
  run('initdb', ['-D', path.join(dir, 'data'), '-A', 'trust', '-U', 'postgres', '--no-instructions']);
  run('pg_ctl', ['-D', path.join(dir, 'data'), '-o', `-k ${dir} -c listen_addresses='' -p 54329`, '-l', path.join(dir, 'log'), '-w', 'start']);
  cluster = { dir, stop: () => run('pg_ctl', ['-D', path.join(dir, 'data'), '-m', 'fast', '-w', 'stop']) };
  return `host=${dir} port=54329 user=postgres dbname=postgres`;
}

function assertLocal(url) {
  let host;
  if (/^postgres(ql)?:\/\//.test(url)) {
    const u = new URL(url.replace(/@\//, '@localhost/'));
    host = u.searchParams.get('host') || u.hostname;
  } else {
    host = (url.match(/(?:^|\s)host=(\S+)/) || [])[1] || '';
  }
  if (!(host === '' || host === 'localhost' || host === '127.0.0.1' || host.startsWith('/'))) {
    throw new Error(`Refusing to run against non-local database host "${host}". Use a disposable local database.`);
  }
}

let BASE;
function psql(db, sql, { asRole, sub, expectError } = {}) {
  const prefix = asRole ? `set role ${asRole}; ${sub ? `set request.jwt.claim.sub = '${sub}';` : 'reset request.jwt.claim.sub;'} ` : '';
  const r = spawnSync('psql', [db, '-v', 'ON_ERROR_STOP=1', '-qtA', '-c', prefix + sql], { encoding: 'utf8' });
  if (expectError) {
    assert.notEqual(r.status, 0, `expected an error from: ${sql}\n${r.stdout}`);
    return r.stderr;
  }
  if (r.status !== 0) throw new Error(`psql failed: ${sql}\n${r.stderr}`);
  return r.stdout.trim();
}
function psqlFile(db, file) {
  const r = spawnSync('psql', [db, '-v', 'ON_ERROR_STOP=1', '-q', '-f', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${path.basename(file)} failed:\n${r.stderr}`);
}
function freshDb(name) {
  psql(BASE, `drop database if exists ${name}`);
  psql(BASE, `create database ${name}`);
  if (!/^postgres(ql)?:\/\//.test(BASE)) return BASE.replace(/dbname=\S+/, 'dbname=' + name);
  const u = new URL(BASE);
  u.pathname = '/' + name;
  return u.toString();
}

const { check, summary } = runner();

(async () => {
  BASE = process.env.DATABASE_URL || startCluster();
  assertLocal(BASE);
  try {
    const db = freshDb('conver_verify');
    psqlFile(db, STUB);
    psql(db, `insert into auth.users (id, email) values ('${A}', 'a@example.test'), ('${B}', 'b@example.test')`);

    await check('migrations apply cleanly, and again (idempotent)', async () => {
      for (const f of MIGRATIONS) psqlFile(db, f);
      for (const f of MIGRATIONS) psqlFile(db, f);
      assert.equal(psql(db, `select count(*) from pg_tables where schemaname='public' and tablename in ('profiles','user_stats','sessions','app_stats')`), '4');
      assert.equal(psql(db, `select bool_and(rowsecurity) from pg_tables where schemaname='public'`), 't');
    });

    await check('supabase/verify_schema.sql runs (read-only) on the migrated schema', async () => {
      const r = spawnSync('psql', [db, '-v', 'ON_ERROR_STOP=1', '-qtA', '-c', 'begin read only', '-f', path.join(root, 'supabase/verify_schema.sql'), '-c', 'rollback'], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /sessions_select_own/);
    });

    psql(db, `insert into public.profiles (id, email) values ('${A}', 'a@example.test'), ('${B}', 'b@example.test')`);
    psql(db, `insert into public.sessions (user_id, scenario, clarity) values ('${B}', 'Interview', 7)`);

    await check('a signed-in user can write and read only their own rows', async () => {
      psql(db, `insert into public.sessions (user_id, scenario, clarity, confidence, persuasion) values ('${A}', 'Debate', 6.5, 7, 8)`, { asRole: 'authenticated', sub: A });
      assert.equal(psql(db, 'select count(*) from public.sessions', { asRole: 'authenticated', sub: A }), '1');
      assert.equal(psql(db, `select count(*) from public.sessions where user_id = '${B}'`, { asRole: 'authenticated', sub: A }), '0');
      psql(db, `insert into public.sessions (user_id, scenario) values ('${B}', 'forged')`, { asRole: 'authenticated', sub: A, expectError: true });
      psql(db, `insert into public.user_stats (user_id, xp) values ('${A}', 10)`, { asRole: 'authenticated', sub: A });
      psql(db, `update public.user_stats set xp = 999 where user_id = '${B}'`, { asRole: 'authenticated', sub: A });
      assert.equal(psql(db, `select count(*) from public.user_stats where xp = 999`), '0');
    });

    await check('one user cannot delete another user\'s history', async () => {
      psql(db, `delete from public.sessions where user_id = '${B}'`, { asRole: 'authenticated', sub: A });
      assert.equal(psql(db, `select count(*) from public.sessions where user_id = '${B}'`), '1');
    });

    await check('the anon role sees no rows and cannot touch counters', async () => {
      assert.equal(psql(db, 'select count(*) from public.sessions', { asRole: 'anon' }), '0');
      assert.equal(psql(db, 'select count(*) from public.profiles', { asRole: 'anon' }), '0');
      psql(db, 'select * from public.app_stats', { asRole: 'anon', expectError: true });
      psql(db, `select public.increment_stat('guest_visits')`, { asRole: 'anon', expectError: true });
      psql(db, `select public.increment_stat('guest_visits')`, { asRole: 'authenticated', sub: A, expectError: true });
    });

    await check('scores are bounded 0–10, and unmeasured skills store NULL (no placeholder)', async () => {
      psql(db, `insert into public.sessions (user_id, clarity) values ('${A}', 11)`, { expectError: true });
      psql(db, `insert into public.sessions (user_id, scenario, clarity, storytelling, conciseness) values ('${A}', 'Cold Open', 6, null, null)`);
      assert.equal(psql(db, `select count(*) from public.sessions where scenario = 'Cold Open' and storytelling is null and conciseness is null`), '1');
    });

    await check('client_id makes a retried save a no-op', async () => {
      const ins = `insert into public.sessions (user_id, scenario, client_id) values ('${A}', 'Pitch', 'retry-0001') on conflict (user_id, client_id) do nothing`;
      psql(db, ins); psql(db, ins); psql(db, ins);
      assert.equal(psql(db, `select count(*) from public.sessions where client_id = 'retry-0001'`), '1');
      psql(db, `insert into public.sessions (user_id, client_id) values ('${B}', 'retry-0001')`); // another user may reuse it
      psql(db, `insert into public.sessions (user_id, client_id) values ('${A}', 'bad id!')`, { expectError: true });
    });

    await check('increment_stat is atomic under concurrency', async () => {
      const before = Number(psql(db, `select value from public.app_stats where key = 'guest_visits'`));
      const N = 40;
      await Promise.all(Array.from({ length: N }, () => new Promise((resolve, reject) => {
        const p = require('node:child_process').spawn('psql', [db, '-qtA', '-c', `set role service_role; select public.increment_stat('guest_visits')`]);
        p.on('exit', code => (code === 0 ? resolve() : reject(new Error('psql ' + code))));
      })));
      assert.equal(Number(psql(db, `select value from public.app_stats where key = 'guest_visits'`)), before + N);
    });

    await check('deleting the auth user removes the profile, stats and sessions (cascade)', async () => {
      psql(db, `delete from auth.users where id = '${A}'`);
      for (const [t, c] of [['profiles', 'id'], ['user_stats', 'user_id'], ['sessions', 'user_id']]) {
        assert.equal(psql(db, `select count(*) from public.${t} where ${c} = '${A}'`), '0', t);
      }
      assert.equal(psql(db, `select count(*) from public.sessions where user_id = '${B}'`), '2', 'the other user\'s rows survive');
    });

    await check('a save still in flight after deletion cannot recreate the account\'s data', async () => {
      // The server's stats route re-creates a missing profile once (23503 self-heal);
      // after deletion that, and every direct write, must fail on the auth.users key.
      for (const sql of [
        `insert into public.profiles (id, email) values ('${A}', 'a@example.test')`,
        `insert into public.user_stats (user_id, xp) values ('${A}', 10)`,
        `insert into public.sessions (user_id, scenario, clarity) values ('${A}', 'Interview', 7)`,
      ]) assert.match(psql(db, sql, { expectError: true }), /foreign key/);
      assert.equal(psql(db, `select count(*) from public.profiles where id = '${A}'`), '0');
    });

    // A database shaped like the original (NOT NULL skill columns, rows
    // that already hold 5s): migrating must keep every value.
    const legacy = freshDb('conver_legacy');
    psqlFile(legacy, STUB);
    await check('legacy NOT NULL skill columns become nullable and historical values are preserved', async () => {
      psql(legacy, `insert into auth.users (id) values ('${A}')`);
      psql(legacy, `create table public.profiles (id uuid primary key references auth.users(id), email text)`);
      psql(legacy, `create table public.sessions (id bigint generated always as identity primary key, user_id uuid references public.profiles(id), scenario text, clarity numeric not null, confidence numeric not null, persuasion numeric not null, storytelling numeric not null, conciseness numeric not null, created_at timestamptz default now())`);
      psql(legacy, `insert into public.profiles (id) values ('${A}')`);
      psql(legacy, `insert into public.sessions (user_id, scenario, clarity, confidence, persuasion, storytelling, conciseness) values ('${A}', 'Interview', 8, 7, 6, 5, 5), ('${A}', 'Debate', 6, 6, 6, 5, 5)`);
      for (const f of MIGRATIONS) psqlFile(legacy, f);
      assert.equal(psql(legacy, `select string_agg(storytelling::text || '/' || conciseness::text, ',' order by id) from public.sessions`), '5/5,5/5');
      psql(legacy, `insert into public.sessions (user_id, scenario, clarity, confidence, persuasion) values ('${A}', 'Cold Open', 7, 7, 7)`);
      assert.equal(psql(legacy, `select count(*) from public.sessions where storytelling is null`), '1');
      assert.equal(psql(legacy, `select count(*) from information_schema.columns where table_name='sessions' and column_name='client_id'`), '1');
    });

    // Production (2026-12-17, read-only probe) already has an increment_stat
    // that the anon role may execute. Its definition is unknown, so model an
    // older one with a different return type and SECURITY DEFINER, which
    // `create or replace` alone cannot change.
    const legacyFn = freshDb('conver_legacy_fn');
    psqlFile(legacyFn, STUB);
    await check('an older anon-executable increment_stat is replaced and locked to the service role', async () => {
      psql(legacyFn, `create table public.app_stats (key text primary key, value bigint not null default 0)`);
      psql(legacyFn, `insert into public.app_stats values ('guest_visits', 41)`);
      psql(legacyFn, `create function public.increment_stat(stat_key text) returns integer language sql security definer as $$ update public.app_stats set value = value + 1 where key = stat_key returning value::int $$`);
      psql(legacyFn, `grant execute on function public.increment_stat(text) to anon`);
      assert.equal(psql(legacyFn, `select public.increment_stat('guest_visits')`, { asRole: 'anon' }), '42', 'precondition: anon can run the old function');
      for (const f of MIGRATIONS) psqlFile(legacyFn, f);
      psql(legacyFn, `select public.increment_stat('guest_visits')`, { asRole: 'anon', expectError: true });
      psql(legacyFn, `select public.increment_stat('guest_visits')`, { asRole: 'authenticated', sub: A, expectError: true });
      assert.equal(psql(legacyFn, `select public.increment_stat('guest_visits')`, { asRole: 'service_role' }), '43', 'the count carries over');
      assert.equal(psql(legacyFn, `select pg_get_function_result('public.increment_stat(text)'::regprocedure) || '/' || (select prosecdef::text from pg_proc where oid = 'public.increment_stat(text)'::regprocedure)`), 'bigint/false');
    });

    // supabase/production_apply.sql is what the owner pastes into the SQL
    // editor. Apply that exact file to a database shaped like production as
    // probed on 2026-12-17: all tables and columns except sessions.client_id,
    // NOT NULL skill columns with history, RLS on, an anon-executable counter.
    const BUNDLE = path.join(root, 'supabase/production_apply.sql');
    const prodShape = (name, { dependent = false } = {}) => {
      const db = freshDb(name);
      psqlFile(db, STUB);
      psql(db, `insert into auth.users (id) values ('${A}')`);
      psql(db, `create table public.profiles (id uuid primary key references auth.users(id) on delete cascade, email text, created_at timestamptz default now())`);
      psql(db, `create table public.user_stats (user_id uuid primary key references public.profiles(id) on delete cascade, total_sessions int default 0, streak int default 0, xp int default 0, conver_score numeric, skills jsonb, scores_clarity jsonb, scores_confidence jsonb, scores_persuasion jsonb, briefing jsonb, selected_coach text, coach_notes jsonb, daily_data jsonb, settings jsonb, updated_at timestamptz default now())`);
      psql(db, `create table public.sessions (id bigint generated always as identity primary key, user_id uuid references public.profiles(id) on delete cascade, scenario text, coach text, question text, response text, clarity numeric not null, confidence numeric not null, persuasion numeric not null, storytelling numeric not null, conciseness numeric not null, strengths jsonb, improvements jsonb, rewrite text, overall text, created_at timestamptz default now())`);
      psql(db, `create table public.app_stats (key text primary key, value bigint not null default 0)`);
      psql(db, `insert into public.app_stats values ('guest_visits', 7)`);
      psql(db, `insert into public.profiles (id) values ('${A}')`);
      psql(db, `insert into public.sessions (user_id, scenario, clarity, confidence, persuasion, storytelling, conciseness) values ('${A}', 'Interview', 8, 7, 6, 5, 5)`);
      for (const t of ['profiles', 'user_stats', 'sessions', 'app_stats']) psql(db, `alter table public.${t} enable row level security`);
      psql(db, `create function public.increment_stat(stat_key text) returns void language sql security definer as $$ update public.app_stats set value = value + 1 where key = stat_key $$`);
      psql(db, `grant execute on function public.increment_stat(text) to anon`);
      // Something that depends on the old function makes 0400's drop fail,
      // after 0100–0300 have already run inside the transaction.
      if (dependent) psql(db, `create table public.counter_audit (k text check (k <> 'x' or public.increment_stat(k) is null))`);
      return db;
    };
    await check('production_apply.sql brings a production-shaped database up to date in one run', async () => {
      const db = prodShape('conver_prod_shape');
      psqlFile(db, BUNDLE);
      psqlFile(db, BUNDLE); // a second paste is harmless
      assert.equal(psql(db, `select count(*) from information_schema.columns where table_name='sessions' and column_name='client_id'`), '1');
      assert.equal(psql(db, `select string_agg(column_name || '=' || is_nullable, ',' order by column_name) from information_schema.columns where table_name='sessions' and column_name in ('storytelling','conciseness')`), 'conciseness=YES,storytelling=YES');
      assert.equal(psql(db, `select storytelling || '/' || conciseness from public.sessions`), '5/5', 'history is untouched');
      assert.equal(psql(db, `select count(*) from pg_policies where schemaname='public' and policyname like '%_own'`), '9');
      psql(db, `select public.increment_stat('guest_visits')`, { asRole: 'anon', expectError: true });
      assert.equal(psql(db, `select public.increment_stat('guest_visits')`, { asRole: 'service_role' }), '8');
    });
    await check('production_apply.sql changes nothing when one statement fails', async () => {
      const db = prodShape('conver_prod_shape_fail', { dependent: true });
      // verify_schema.sql §5 must flag this before anyone pastes the bundle.
      const v = spawnSync('psql', [db, '-v', 'ON_ERROR_STOP=1', '-qtA', '-F', '|', '-c', 'begin read only', '-f', path.join(root, 'supabase/verify_schema.sql'), '-c', 'rollback'], { encoding: 'utf8' });
      assert.equal(v.status, 0, v.stderr);
      assert.match(v.stdout, /^increment_stat\|stat_key text\|void\|t\|\|1\|/m, 'verify_schema shows the old return type, SECURITY DEFINER and one dependent');
      const r = spawnSync('psql', [db, '-v', 'ON_ERROR_STOP=1', '-q', '-f', BUNDLE], { encoding: 'utf8' });
      assert.notEqual(r.status, 0, 'precondition: the bundle fails on this database');
      assert.match(r.stderr, /cannot drop function|depend/, 'precondition: it fails in the last migration, after the others ran');
      assert.equal(psql(db, `select count(*) from information_schema.columns where table_name='sessions' and column_name='client_id'`), '0', '0300 was rolled back');
      assert.equal(psql(db, `select count(*) from pg_policies where schemaname='public'`), '0', '0200 was rolled back');
      assert.equal(psql(db, `select is_nullable from information_schema.columns where table_name='sessions' and column_name='storytelling'`), 'NO');
      assert.equal(psql(db, `select public.increment_stat('guest_visits') is null`, { asRole: 'anon' }), 't', 'the old function is still there');
    });
  } finally {
    if (cluster) cluster.stop();
  }
  summary('database migration');
})().catch(e => { console.error(e.message); if (cluster) cluster.stop(); process.exitCode = 1; });
