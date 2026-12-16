// Minimal LIVE verification of the Anthropic integration through the real app.
//
//   ANTHROPIC_API_KEY=... node scripts/ai-live-check.cjs --live
//
// This is not part of `npm run check` or CI: it spends real money. Without
// --live and a key it exits without making any request.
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
if (!process.env.ANTHROPIC_API_KEY) {
  console.log('ANTHROPIC_API_KEY is not set. Add it to the environment first; nothing was sent.');
  process.exit(2);
}

const ANSWER = 'I led the migration of our billing platform to a new provider, which cut processing costs by thirty percent and kind of improved reliability for every customer.';
const WARMUP_ANSWER = 'When I explain a project to a new team, I start with the problem it solves, then the one decision that matters most, and I finish by asking what they need from me this week.';
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const results = [];
const record = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`); };

(async () => {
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
  process.env.CONVER_URL = base;

  const { launch, newPage, enterAsGuest } = require('./browser-harness.cjs');
  const browser = await launch();
  try {
    const { page, errors, context } = await newPage(browser);
    // Registered last, so it runs first: anything that is not the local app
    // or the CDN (which the harness answers from disk) is aborted.
    await page.route(() => true, route => {
      const u = new URL(route.request().url());
      if (['127.0.0.1', 'localhost'].includes(u.hostname)) return route.continue();
      if (/cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com/.test(u.hostname)) return route.fallback();
      return route.abort();
    });
    // Text-to-speech is deliberately unconfigured, so /api/speak answers 503.
    // Any other failed response from the app is reported.
    const badResponses = [];
    page.on('response', r => { const u = new URL(r.url()); if (r.status() >= 400 && u.hostname === '127.0.0.1' && u.pathname !== '/api/speak') badResponses.push(`${r.status()} ${u.pathname}`); });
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
        await page.evaluate(t => { if (typeof stopWarmupVoice === 'function') try { stopWarmupVoice(); } catch {} wuTranscript = t; }, WARMUP_ANSWER);
        await page.evaluate(() => submitWarmupAnswer());
        const g = await page.evaluate(() => ({ score: document.getElementById('wu-score-num').textContent, line: document.getElementById('wu-coaching-line').textContent, shown: document.getElementById('wu-score-panel').style.display }));
        const n = Number(g.score);
        record('Warmup answer is graded', g.shown === 'block' && Number.isFinite(n) && n >= 0 && n <= 100 && g.line.length > 5, JSON.stringify(g));
      }
    } catch (e) { record('Warmup question and grading', false, e.message); }

    const pageErrors = errors.filter(e => !/Failed to load resource|favicon|net::/.test(e));
    record('no page errors and no failed app requests', pageErrors.length === 0 && badResponses.length === 0, [...pageErrors, ...badResponses].slice(0, 4).join(' | '));
    await context.close();
  } finally {
    await browser.close();
  }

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
