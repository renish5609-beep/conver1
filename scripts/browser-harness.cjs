// Shared Playwright harness for Conver browser checks.
// - Serves CDN libraries from a local node_modules (CONVER_LIB_DIR) so tests
//   run offline and never depend on third-party CDNs.
// - Stubs only the endpoints a test names; everything else hits the real
//   local server.
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const BASE = process.env.CONVER_URL || 'http://localhost:3100';
const LIB = process.env.CONVER_LIB_DIR || path.join(process.env.NODE_PATH || '', '');

const CDN = [
  [/supabase-js@[\d.]+\/dist\/umd\/supabase\.js/, '@supabase/supabase-js/dist/umd/supabase.js'],
  [/lottie-web\/5\.12\.2\/lottie\.min\.js/, 'lottie-web/build/player/lottie.min.js'],
  [/@elevenlabs\/client(@[\d.]+)?\/dist\/lib\.iife\.js/, '@elevenlabs/client/dist/lib.iife.js'],
  [/@mediapipe\/camera_utils(@[\d.]+)?\/camera_utils\.js/, '@mediapipe/camera_utils/camera_utils.js'],
  [/@mediapipe\/control_utils(@[\d.]+)?\/control_utils\.js/, '@mediapipe/control_utils/control_utils.js'],
  [/@mediapipe\/face_mesh(@[\d.]+)?\/face_mesh\.js/, '@mediapipe/face_mesh/face_mesh.js'],
];

async function launch() {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  return chromium.launch({
    proxy: proxy ? { server: proxy, bypass: 'localhost,127.0.0.1' } : undefined,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
}

async function newPage(browser, { width = 1440, height = 900, mobile = false, scale = 1, stubs = {}, reducedMotion } = {}) {
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: scale, isMobile: mobile, hasTouch: mobile,
    ignoreHTTPSErrors: true, reducedMotion,
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.route(/cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com/, async route => {
    const url = route.request().url();
    const hit = CDN.find(([re]) => re.test(url));
    if (hit) {
      const file = path.join(LIB, hit[1]);
      if (fs.existsSync(file)) return route.fulfill({ path: file, contentType: 'application/javascript' });
    }
    return route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* offline stub */' });
  });
  for (const [pattern, handler] of Object.entries(stubs)) {
    await page.route(u => new URL(u).pathname === pattern, handler);
  }
  return { context, page, errors };
}

async function enterAsGuest(page) {
  await page.goto(BASE + '/app?auth=signin', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.auth-btn-guest', { state: 'visible', timeout: 15000 });
  await page.click('.auth-btn-guest');
  await page.waitForTimeout(900);
}

module.exports = { BASE, launch, newPage, enterAsGuest };
