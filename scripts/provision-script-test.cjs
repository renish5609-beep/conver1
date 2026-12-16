// Tests scripts/provision-speech-engines.cjs against the stubbed ElevenLabs
// SDK (scripts/fixtures/server-stubs.cjs). No network.
// Usage: node scripts/provision-script-test.cjs
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runner } = require('./fixtures/boot.cjs');
const { VOICE_DEFS } = require('../lib/speechEngines');

const { check, summary } = runner();
const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conver-prov-'));
const NS = 'Conver Speech Engine';

function run(args, env = {}) {
  const log = path.join(dir, `calls-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(log, '');
  const r = spawnSync(process.execPath, ['-r', path.join(__dirname, 'fixtures/server-stubs.cjs'), 'scripts/provision-speech-engines.cjs', ...args], {
    cwd: root, encoding: 'utf8',
    env: { PATH: process.env.PATH, STUB_LOG: log, ELEVENLABS_API_KEY: 'el-fixture-key', APP_ORIGIN: 'https://staging.example', ...env },
  });
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  return { code: r.status, out: r.stdout + r.stderr, calls, sdk: calls.filter(c => c.elevenlabsSdk).map(c => c.elevenlabsSdk) };
}
function account(keys, extra = []) {
  const file = path.join(dir, `account-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify([...keys.map((k, i) => ({ speechEngineId: `seng_${k}`, name: `${NS} — ${k}`, createdAtUnixSecs: 1_765_000_000 + i, tags: [] })), ...extra]));
  return file;
}
const ALL = VOICE_DEFS.map(d => d.key);

(async () => {
  await check('default run is read-only and reports missing engines', async () => {
    const file = account(ALL.slice(0, 15));
    const r = run([], { STUB_SPEECH_ENGINES_FILE: file });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual([...new Set(r.sdk)], ['list']);
    assert.match(r.out, /Missing:\s+coldopen_cm4, coldopen_cm5, coldopen_cm6, coldopen_cm7/);
    assert.match(r.out, /Dry run: 4 engine\(s\) would be created/);
  });
  await check('--apply without the matching --confirm refuses and makes no calls', async () => {
    const r = run(['--apply'], { STUB_SPEECH_ENGINES_FILE: account([]) });
    assert.equal(r.code, 1);
    assert.equal(r.sdk.length, 0);
    assert.match(r.out, /--confirm "Conver Speech Engine"/);
  });
  await check('a listing failure never creates anything', async () => {
    const r = run(['--apply', '--confirm', NS], { STUB_SPEECH_ENGINES: 'fail' });
    assert.equal(r.code, 1);
    assert.ok(!r.sdk.includes('create'));
    assert.match(r.out, /Nothing was created/);
  });
  await check('--apply creates exactly the missing engines with the deployment\'s wss URL and a duration cap', async () => {
    const file = account(ALL.slice(0, 17));
    const r = run(['--apply', '--confirm', NS], { STUB_SPEECH_ENGINES_FILE: file, VOICE_SESSION_MAX_MINUTES: '15' });
    assert.equal(r.code, 0, r.out);
    const creates = r.calls.filter(c => c.elevenlabsSdk === 'create').map(c => c.req);
    assert.deepEqual(creates.map(c => c.name), [`${NS} — coldopen_cm6`, `${NS} — coldopen_cm7`]);
    assert.equal(creates[0].speechEngine.wsUrl, 'wss://staging.example/speech-engine/ws/coldopen_cm6');
    assert.equal(creates[0].conversation.maxDurationSeconds, 900);
    assert.equal(creates[0].tts.voiceId, VOICE_DEFS.find(d => d.key === 'coldopen_cm6').voiceId);
    const again = run(['--apply', '--confirm', NS], { STUB_SPEECH_ENGINES_FILE: file });
    assert.ok(!again.sdk.includes('create'), 'a second run created duplicates');
  });
  await check('an engine created by a concurrent run between listing and creating is skipped', async () => {
    const file = account(ALL.filter(k => k !== 'Echo'));
    const r = run(['--apply', '--confirm', NS], { STUB_SPEECH_ENGINES_FILE: file, STUB_APPEARS_AFTER_FIRST_LIST: 'Echo' });
    assert.equal(r.code, 0);
    assert.ok(!r.sdk.includes('create'));
    assert.match(r.out, /skip\s+Echo \(now exists\)/);
  });
  await check('partial failures continue, are reported, and exit non-zero', async () => {
    const file = account(ALL.slice(0, 17));
    const r = run(['--apply', '--confirm', NS], { STUB_SPEECH_ENGINES_FILE: file, STUB_CREATE_FAIL: `${NS} — coldopen_cm6` });
    assert.equal(r.code, 2);
    assert.match(r.out, /failed\s+coldopen_cm6/);
    assert.match(r.out, /created coldopen_cm7/);
  });
  await check('staging namespace never matches production engines', async () => {
    const r = run([], { STUB_SPEECH_ENGINES_FILE: account(ALL), SPEECH_ENGINE_NAMESPACE: 'Conver Staging Speech Engine' });
    assert.match(r.out, /Found:\s+0/);
  });
  await check('refuses to create engines that point at a non-wss URL', async () => {
    const r = run(['--apply', '--confirm', NS], { STUB_SPEECH_ENGINES_FILE: account([]), APP_ORIGIN: 'http://localhost:3000' });
    assert.equal(r.code, 1);
    assert.equal(r.sdk.length, 0);
  });
  await check('duplicates are listed with the one in use, and --created-on lists that day', async () => {
    const extra = [{ speechEngineId: 'seng_Blaze_dup', name: `${NS} — Blaze`, createdAtUnixSecs: Date.UTC(2026, 11, 16, 10) / 1000, tags: [] }];
    const r = run(['--created-on', '2026-12-16'], { STUB_SPEECH_ENGINES_FILE: account(ALL, extra) });
    assert.match(r.out, /Blaze\s+seng_Blaze\s+created .*<- in use/);
    assert.match(r.out, /Created on 2026-12-16 \(UTC\), any namespace: 1\n\s+2026-12-16T10:00:00Z\s+seng_Blaze_dup/);
  });
  await check('--check-drift flags engines pointing at another server', async () => {
    const r = run(['--check-drift'], { STUB_SPEECH_ENGINES_FILE: account(['Blaze']), STUB_SPEECH_ENGINE_WSURL: 'wss://conver.services/speech-engine/ws/' });
    assert.match(r.out, /Blaze\s+DRIFT wss:\/\/conver\.services\/speech-engine\/ws\/blaze\s+\(expected wss:\/\/staging\.example/);
    assert.ok(!r.sdk.some(m => ['create', 'update', 'delete'].includes(m)));
  });
  summary('provisioning script');
})();
