// Tests scripts/ai-live-check.cjs without spending anything: the "target" is a
// local server whose Anthropic endpoint is the local fake API, and every other
// outbound host is refused by the test stubs. Checks the safety refusals and
// that the four UI workflows the live run depends on still work end to end.
//   node scripts/ai-live-check-test.cjs            # refusals only (no browser)
//   node scripts/ai-live-check-test.cjs --browser  # plus the full workflow run
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { boot, runner } = require('./fixtures/boot.cjs');
const { startFakeAnthropic } = require('./fixtures/fake-anthropic.cjs');

const root = path.resolve(__dirname, '..');
const pick = (...keys) => Object.fromEntries(keys.filter(k => process.env[k]).map(k => [k, process.env[k]]));
const run = (args, env = {}) => new Promise(resolve => {
  let out = '';
  const p = spawn(process.execPath, ['scripts/ai-live-check.cjs', ...args], {
    // Only what Playwright needs to find its browser; no proxy, no provider keys.
    cwd: root, env: { ...pick('PATH', 'HOME', 'PLAYWRIGHT_BROWSERS_PATH'), ...env },
  });
  p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
  p.on('exit', code => resolve({ code, out }));
});

// One reply that satisfies every parser the four workflows use.
const REPLY = JSON.stringify({ clarity: 7, confidence: 6, persuasion: 7, storytelling: 5, conciseness: 6, composite: 6.5, overall: 'Clear and specific.', question: 'Explain your job in one minute.', tip: 'Lead with the outcome.', score: 62, focus: 'Open with the result.' });

const { check, summary } = runner();
(async () => {
  const fake = await startFakeAnthropic({ text: REPLY });
  try {
    await check('without --live nothing runs', async () => {
      const r = await run([]);
      assert.equal(r.code, 2);
      assert.match(r.out, /Refusing to run without --live/);
    });
    for (const host of ['conver.services', 'www.conver.services', 'conver-j8r1.onrender.com']) {
      await check(`production host ${host} is refused`, async () => {
        const r = await run(['--live', '--target', `https://${host}`]);
        assert.equal(r.code, 2);
        assert.match(r.out, /is production/);
      });
    }
    await check('a target with ElevenLabs configured is refused before any AI call', async () => {
      const s = await boot({ ANTHROPIC_API_KEY: 'sk-ant-fixture', ELEVENLABS_API_KEY: 'fixture', SPEECH_ENGINE_MODE: 'off' }, { anthropicUrl: fake.url });
      fake.clear();
      const r = await run(['--live', '--target', s.base]);
      await s.stop();
      assert.equal(r.code, 2);
      assert.match(r.out, /has ElevenLabs configured/);
      assert.equal(fake.state.requests.length, 0);
    });
    await check('a target without an Anthropic key is refused', async () => {
      const s = await boot({ SPEECH_ENGINE_MODE: 'off' });
      const r = await run(['--live', '--target', s.base]);
      await s.stop();
      assert.equal(r.code, 2);
      assert.match(r.out, /not configured on the target/);
    });
    if (process.argv.includes('--browser')) {
      await check('the four workflows pass against a target and usage is read from its metrics', async () => {
        const token = 'm'.repeat(32);
        const s = await boot({ ANTHROPIC_API_KEY: 'sk-ant-fixture', SPEECH_ENGINE_MODE: 'off', METRICS_TOKEN: token }, { anthropicUrl: fake.url });
        fake.clear();
        const r = await run(['--live', '--target', s.base], { METRICS_TOKEN: token });
        await s.stop();
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /LOCAL target .* not a staging verification/);
        assert.match(r.out, /6\/6 live checks passed/);
        assert.match(r.out, /"requests": \d+/);
        assert.ok(fake.state.requests.length >= 4, `AI requests: ${fake.state.requests.length}`);
      });
    }
  } finally {
    await fake.stop();
  }
  summary('live-check safety');
})();
