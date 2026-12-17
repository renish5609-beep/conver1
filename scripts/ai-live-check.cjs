// Minimal LIVE verification of the Anthropic integration through the real app.
//
// Two ways to run it; neither is part of `npm run check` or CI, because it
// spends real money. Without --live it exits before sending anything.
//
//   Against a deployed STAGING service. The key stays on the host and
//   never touches this machine:
//     npm run test:live:ai -- --target https://<staging-host>
//     (optional: METRICS_TOKEN=<staging's METRICS_TOKEN> to read usage and cost)
//   The script refuses production hosts. It refuses a target whose /readyz
//   shows text-to-speech or voice sessions configured, so ElevenLabs cannot be
//   reached through it. It refuses a target whose AI is not configured.
//
//   Locally, with the key in this machine's environment:
//     ANTHROPIC_API_KEY=... npm run test:live:ai
//
// The script boots server.js with only the Anthropic key. The server's own
// default model is used unless ANTHROPIC_MODEL is set. A daily token budget
// caps the spend. scripts/fixtures/live-guard.cjs refuses every outbound host
// except api.anthropic.com, so ElevenLabs, Deepgram, Supabase and Resend
// cannot be reached. Chromium may load only the local app. The CDN libraries
// are served from tests/node_modules, as in the other suites.
//
// Four real workflows run as a guest, with synthetic content:
//   1. Practice Lab analysis: prompt, JSON parsing and skill scores
//   2. Companion chat reply
//   3. Warmup question generation
//   4. Warmup grading (the answer text is typed, not spoken; speech-to-text
//      is out of scope)
// The script then reads the server's own usage metrics and estimated cost.
// A workflow passes only on a real model response that the app rendered.
// Nothing is stubbed on the AI path.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
// Test-only libraries (Playwright, the CDN copies) live in tests/node_modules.
const testLibs = path.join(root, 'tests', 'node_modules');
if (!process.env.CONVER_LIB_DIR) process.env.CONVER_LIB_DIR = testLibs;
if (!(process.env.NODE_PATH || '').includes(testLibs)) {
  process.env.NODE_PATH = [testLibs, process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  require('node:module').Module._initPaths();
}
if (!process.argv.includes('--live')) {
  console.log('Refusing to run without --live (this makes paid Anthropic API calls).');
  process.exit(2);
}
const targetArg = process.argv.indexOf('--target');
const TARGET = targetArg > 0 ? String(process.argv[targetArg + 1] || '').replace(/\/+$/, '') : '';
const PRODUCTION_HOSTS = ['conver.services', 'www.conver.services', 'conver-j8r1.onrender.com'];
if (TARGET) {
  let u;
  try { u = new URL(TARGET); } catch { console.log(`--target is not a URL: ${TARGET}`); process.exit(2); }
  if (PRODUCTION_HOSTS.includes(u.hostname)) {
    console.log(`Refusing: ${u.hostname} is production. Run this against a staging deployment.`);
    process.exit(2);
  }
  // Node's fetch honours HTTPS_PROXY and an extra CA only when set at start-up.
  if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
    const env = { ...process.env, NODE_USE_ENV_PROXY: '1', NODE_NO_WARNINGS: '1' };
    if (!env.NODE_EXTRA_CA_CERTS && fs.existsSync('/root/.ccr/ca-bundle.crt')) env.NODE_EXTRA_CA_CERTS = '/root/.ccr/ca-bundle.crt';
    const r = require('node:child_process').spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit', env });
    process.exit(r.status === null ? 1 : r.status);
  }
} else if (!process.env.ANTHROPIC_API_KEY) {
  console.log('ANTHROPIC_API_KEY is not set, and no --target was given. Nothing was sent.');
  process.exit(2);
}

const ANSWER = 'I led the migration of our billing platform to a new provider, which cut processing costs by thirty percent and kind of improved reliability for every customer.';
const WARMUP_ANSWER = 'When I explain a project to a new team, I start with the problem it solves, then the one decision that matters most, and I finish by asking what they need from me this week.';
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const results = [];
const record = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`); };

async function preflightRemote() {
  let ready;
  try {
    const res = await fetch(TARGET + '/readyz', { signal: AbortSignal.timeout(60000) });
    ready = await res.json();
  } catch (e) {
    console.log(`Cannot read ${TARGET}/readyz (${e.message}). Is this branch deployed there? A free instance can take a minute to wake.`);
    process.exit(2);
  }
  const c = ready.components || {};
  console.log(`target ${TARGET}: ai ${c.ai}, model ${ready.models && ready.models.chat}, tts ${c.tts}, voice_sessions ${c.voice_sessions}, accounts ${c.accounts}`);
  if (!c.ai || c.ai === 'not_configured') { console.log('Refusing: ANTHROPIC_API_KEY is not configured on the target.'); process.exit(2); }
  if (c.tts !== 'not_configured' || c.voice_sessions !== 'not_configured') {
    console.log('Refusing: the target has ElevenLabs configured (tts or voice sessions). Remove ELEVENLABS_API_KEY or set SPEECH_ENGINE_MODE=off on staging first.');
    process.exit(2);
  }
  return ready;
}

async function runWorkflows(base) {
  process.env.CONVER_URL = base;
  const appOrigin = new URL(base).origin;
  const { launch, newPage, enterAsGuest } = require('./browser-harness.cjs');
  const browser = await launch();
  try {
    const { page, errors, context } = await newPage(browser);
    // Registered last, so it runs first: anything that is not the app
    // or the CDN (which the harness answers from disk) is aborted.
    await page.route(() => true, route => {
      const u = new URL(route.request().url());
      if (u.origin === appOrigin) return route.continue();
      if (/cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com/.test(u.hostname)) return route.fallback();
      return route.abort();
    });
    // Speech is out of scope: text-to-speech is deliberately unconfigured (503),
    // and guests get no speech-to-text token (401). Any other failed response
    // from the app is reported.
    const SPEECH_ROUTES = ['/api/speak', '/api/stt-token', '/api/deepgram-token'];
    const badResponses = [];
    page.on('response', r => { const u = new URL(r.url()); if (r.status() >= 400 && u.origin === appOrigin && !SPEECH_ROUTES.includes(u.pathname)) badResponses.push(`${r.status()} ${u.pathname}`); });
    await enterAsGuest(page);

    // 1. Practice Lab
    try {
      await page.evaluate(() => navTo('practice'));
      await page.fill('#p-text', ANSWER);
      await page.click('#analyze-btn');
      await page.waitForFunction(() => !document.querySelector('.ds-result-loading'), null, { timeout: 120000 });
      const r = await page.evaluate(() => {
        const a = (S.history[0] || {}).analysis || {};
        const skills = ['clarity', 'confidence', 'persuasion', 'storytelling', 'conciseness'];
        return { rendered: !!document.querySelector('.ds-result'), scores: Object.fromEntries(skills.filter(k => a[k] != null).map(k => [k, a[k]])), sessions: S.sessions, xp: S.xp };
      });
      const vals = Object.values(r.scores);
      const ok = r.rendered && vals.length >= 3 && vals.every(v => typeof v === 'number' && v >= 0 && v <= 10) && r.sessions === 1;
      record('Practice Lab analysis renders real scores', ok, JSON.stringify(r));
    } catch (e) { record('Practice Lab analysis renders real scores', false, e.message); }

    // 2. Companion
    try {
      await page.evaluate(() => navTo('companion'));
      await page.fill('#chat-input', 'I freeze when someone senior asks me a question I did not expect. What is one thing I can do in the moment?');
      await page.evaluate(() => sendChat());
      await page.waitForFunction(() => !document.getElementById('send-btn').disabled, null, { timeout: 120000 });
      const r = await page.evaluate(() => { const els = document.querySelectorAll('#chat-messages .msg-ai'); const last = els[els.length - 1]; return { error: !!last?.querySelector('.ds-msg-error'), text: (last?.textContent || '').trim() }; });
      record('Companion replies in character', !r.error && r.text.length > 20 && !/\*[a-z]/i.test(r.text), r.text.slice(0, 160));
    } catch (e) { record('Companion replies in character', false, e.message); }

    // 3 and 4. Warmup
    try {
      await page.evaluate(() => navTo('warmup'));
      await page.evaluate(() => generateVoiceWarmup());
      const q = await page.evaluate(() => wuCurrentQuestion);
      record('Warmup question is generated', !!(q && q.question), q ? q.question : 'no question');
      if (q && q.question) {
        await page.evaluate(t => { if (typeof stopWarmupListening === 'function') try { stopWarmupListening(); } catch {} wuTranscript = t; }, WARMUP_ANSWER);
        await page.evaluate(() => submitWarmupAnswer());
        await page.waitForTimeout(1200); // let the score count-up finish
        const g = await page.evaluate(() => ({ score: document.getElementById('wu-score-num').textContent, line: document.getElementById('wu-coaching-line').textContent, shown: document.getElementById('wu-score-panel').style.display }));
        const n = Number(g.score);
        record('Warmup answer is graded', g.shown === 'block' && Number.isFinite(n) && n >= 0 && n <= 100 && g.line.length > 5, JSON.stringify(g));
      }
    } catch (e) { record('Warmup question and grading', false, e.message); }

    // Speech-to-text is out of scope here: a guest cannot get an STT token, and
    // the app logs that, then falls back to the browser's own recognition.
    const pageErrors = errors.filter(e => !/Failed to load resource|favicon|net::|Failed to start Scribe STT/.test(e));
    record('no page errors and no failed app requests', pageErrors.length === 0 && badResponses.length === 0, [...pageErrors, ...badResponses].slice(0, 4).join(' | '));
    await context.close();
  } finally {
    await browser.close();
  }

}

async function runRemote() {
  const ready = await preflightRemote();
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(new URL(TARGET).hostname);
  console.log(loopback
    ? `Run against a LOCAL target (${TARGET}): this is not a staging verification.\n`
    : `LIVE run against ${TARGET}. Spend is capped by the target's AI_DAILY_TOKEN_BUDGET.\n`);
  await runWorkflows(TARGET);
  const after = await fetch(TARGET + '/readyz').then(r => r.json()).catch(() => null);
  record('target AI is healthy after the run', !!after && after.components && after.components.ai === 'ok', after ? `ai ${after.components.ai}` : 'readyz unreadable');
  if (process.env.METRICS_TOKEN) {
    const m = await fetch(TARGET + '/internal/metrics', { headers: { Authorization: 'Bearer ' + process.env.METRICS_TOKEN } }).then(r => r.ok ? r.json() : null).catch(() => null);
    console.log('\nAI usage since the target started (server metrics):', m ? JSON.stringify(m.ai.byModel, null, 2) : 'unavailable (check METRICS_TOKEN)');
  } else {
    console.log('\nSet METRICS_TOKEN to the target\'s value to print usage and estimated cost; otherwise see the Anthropic Console usage page.');
  }
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} live checks passed against ${TARGET} (model ${ready.models && ready.models.chat}).`);
  process.exitCode = failed.length ? 1 : 0;
}

(async () => {
  if (TARGET) return runRemote();
  const port = await freePort();
  const metricsToken = crypto.randomBytes(24).toString('hex');
  const pass = ['PATH', 'HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'ANTHROPIC_VOICE_MODEL', 'ANTHROPIC_EFFORT'];
  const env = { PORT: String(port), LOG_FORMAT: 'json', METRICS_TOKEN: metricsToken,
    AI_DAILY_TOKEN_BUDGET: process.env.LIVE_TOKEN_BUDGET || '60000', AI_MAX_RETRIES: '1' };
  for (const k of pass) if (process.env[k]) env[k] = process.env[k];
  // A base-URL override (e.g. the local fake API) is only a plumbing self-test.
  const selfTest = !!process.env.ANTHROPIC_BASE_URL;
  if (selfTest) {
    env.ANTHROPIC_BASE_URL = process.env.ANTHROPIC_BASE_URL;
    console.log(`SELF-TEST against ${process.env.ANTHROPIC_BASE_URL}: these results are NOT live verification.\n`);
  }
  // Node's fetch ignores HTTPS_PROXY unless asked; a sandbox CA may be needed.
  if (env.HTTPS_PROXY || env.https_proxy) env.NODE_USE_ENV_PROXY = '1';
  for (const ca of [process.env.NODE_EXTRA_CA_CERTS, '/root/.ccr/ca-bundle.crt']) if (ca && fs.existsSync(ca)) { env.NODE_EXTRA_CA_CERTS = ca; break; }

  let serverLog = '';
  const server = spawn(process.execPath, ['-r', path.join(__dirname, 'fixtures', 'live-guard.cjs'), 'server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', d => { serverLog += d; });
  server.stderr.on('data', d => { serverLog += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { await fetch(base + '/healthz'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  await runWorkflows(base);

  const metrics = await fetch(base + '/internal/metrics', { headers: { Authorization: 'Bearer ' + metricsToken } }).then(r => r.json()).catch(() => null);
  const ready = await fetch(base + '/readyz').then(r => r.json()).catch(() => null);
  server.kill('SIGTERM');
  await new Promise(r => setTimeout(r, 500));

  const refused = serverLog.split('\n').filter(l => l.includes('"live_guard"'));
  const aiErrors = serverLog.split('\n').filter(l => /anthropic_(error|truncated|refusal)/.test(l)).map(l => l.slice(0, 300));
  record('server made no request outside api.anthropic.com', refused.length === 0, refused.slice(0, 3).join(' | '));
  console.log('\nAI usage (server metrics):', JSON.stringify(metrics && metrics.ai && metrics.ai.byModel, null, 2));
  if (ready) console.log('readyz ai:', JSON.stringify(ready.components ? ready.components.ai : ready));
  if (aiErrors.length) console.log('AI log lines:\n  ' + aiErrors.join('\n  '));
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} ${selfTest ? 'SELF-TEST (not live)' : 'live'} checks passed.`);
  process.exitCode = failed.length ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; });
