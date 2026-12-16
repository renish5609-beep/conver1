// Automated WCAG 2.2 A/AA scan (axe-core) of the public site, sign-in and every
// main app page at 1440px and 390px, in real Chromium. Boots server.js with no
// keys. Fails on any violation except the reviewed exception below.
//
// Usage: NODE_PATH=<dir with playwright> CONVER_LIB_DIR=<node_modules with
//        axe-core and the CDN libraries listed in scripts/browser-harness.cjs> \
//        node scripts/a11y-scan.cjs
//
// Reviewed exception: label-content-name-mismatch on #user-menu-btn. Its
// accessible name is "<account name> Account and settings"; axe also counts the
// avatar's decorative initial, which is aria-hidden. Voice-control users can
// still say the visible account name.
const ACCEPTED = [['label-content-name-mismatch', '#user-menu-btn']];
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const axeSrc = fs.readFileSync(process.env.CONVER_LIB_DIR + '/axe-core/axe.min.js', 'utf8');
const views = { home:['home'], practice:['practice','practice'], debate:['practice','debate'], qbank:['practice','qbank'], voice:['voice'], coldopen:['coldopen'], warmup:['warmup'], insights:['insights'], settings:['settings'], contact:['contact'] };
(async () => {
  const net = require('node:net');
  const port = await new Promise(resolve => { const s = net.createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); }); process.env.CONVER_URL = 'http://127.0.0.1:' + port;
  const server = spawn(process.execPath, ['server.js'], { cwd: root, env: { PATH: process.env.PATH, PORT: String(port) }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) { try { await fetch(process.env.CONVER_URL + '/api/voices'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  const { launch, newPage, enterAsGuest } = require('./browser-harness.cjs');
  const browser = await launch(); const summary = {};
  const run = async (page, name) => {
    // Scan the settled UI: a colour sampled mid-fade is not what anyone reads.
    await page.evaluate(() => Promise.race([
      Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {}))),
      new Promise(r => setTimeout(r, 2000)),
    ]));
    await page.addScriptTag({ content: axeSrc });
    const r = await page.evaluate(async () => {
      const res = await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }, exclude: [['.page:not(.active)']] });
      return res.violations.map(v => ({ id: v.id, impact: v.impact, n: v.nodes.length, t: v.nodes.map(n => n.target.join(' ') + ' :: ' + (n.failureSummary || '').split('\n').slice(1, 2).join('')) }));
    });
    summary[name] = r;
  };
  try {
    for (const [w, h] of [[1440, 900], [390, 844]]) {
      let { page, context } = await newPage(browser, { width: w, height: h, mobile: w < 768 });
      await page.goto(process.env.CONVER_URL + '/landing.html'); await page.waitForTimeout(1500); await run(page, 'landing-' + w);
      await page.goto(process.env.CONVER_URL + '/app?auth=signin'); await page.waitForTimeout(1500); await run(page, 'auth-' + w);
      await page.evaluate(() => showView('reset')); await page.waitForTimeout(200); await run(page, 'auth-reset-' + w);
      await context.close();
      ({ page, context } = await newPage(browser, { width: w, height: h, mobile: w < 768, reducedMotion: 'reduce' }));
      await enterAsGuest(page); await page.waitForTimeout(800);
      for (const [name, [pg, sub]] of Object.entries(views)) {
        await page.evaluate(([p, s]) => { navTo(p); if (s) switchPracticeTab(s); }, [pg, sub]);
        await page.waitForTimeout(600); await run(page, name + '-' + w);
      }
      // The deletion dialog only opens for members; show its markup directly.
      await page.evaluate(() => { navTo('settings'); document.getElementById('delete-account-modal').classList.remove('hidden'); });
      await page.waitForTimeout(300); await run(page, 'delete-account-' + w);
      await context.close();
    }
  } finally { await browser.close(); server.kill(); }
  const failures = [];
  for (const [view, vs] of Object.entries(summary)) for (const v of vs) {
    const targets = v.t.filter(t => !ACCEPTED.some(([id, sel]) => id === v.id && t.startsWith(sel + ' ')));
    if (targets.length) failures.push(`${view}: ${v.id} (${v.impact}) ${targets.join(' | ')}`);
  }
  failures.forEach(f => console.error('FAIL', f));
  if (failures.length) process.exitCode = 1;
  console.log(`${Object.keys(summary).length} views scanned against WCAG 2.2 A/AA: ${failures.length ? failures.length + ' violations' : 'no violations'} (1 reviewed exception).`);
})().catch(e => { console.error(e); process.exitCode = 1; });
