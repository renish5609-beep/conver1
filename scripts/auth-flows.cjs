// Browser checks for the account lifecycle, in real Chromium against the real
// server.js. Supabase on the server side is the in-process stub from
// scripts/fixtures/server-stubs.cjs; on the browser side the real supabase-js
// talks to a fake project host answered by page.route (no network).
//
//   - /app reads its Supabase project from /api/config.js (staging host, not
//     the hardcoded production one)
//   - a password-reset link opens the new-password form; mismatched and short
//     passwords are refused; a valid one calls updateUser and signs in
//   - an expired email link explains itself on the sign-in screen
//   - "Forgot password" goes through /api/auth/recover with the configured
//     redirect URL
//   - session saves carry a stable client_id and no placeholder scores
//   - Export downloads the server's account export
//   - Delete needs the typed DELETE, calls the deletion route, then signs out
//
// Usage: source the env that sets NODE_PATH / CONVER_LIB_DIR, then
//        node scripts/auth-flows.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { boot, runner } = require('./fixtures/boot.cjs');

const PROJECT = 'https://staging-ref.supabase.co';
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const JWT = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ stub: true, sub: 'user-a', email: 'a@example.test', exp: Math.floor(Date.now() / 1000) + 3600, aud: 'authenticated', role: 'authenticated' })}.c2ln`;
const USER = { id: 'user-a', aud: 'authenticated', role: 'authenticated', email: 'a@example.test', created_at: '2026-01-01T00:00:00Z', app_metadata: {}, user_metadata: {} };

const { check, summary } = runner();

(async () => {
  const srv = await boot({
    SUPABASE_URL: PROJECT, SUPABASE_ANON_KEY: 'anon-test-key', SUPABASE_SERVICE_ROLE_KEY: 'service-test-key',
    AUTH_REDIRECT_URL: 'https://staging.example.test/app',
  });
  process.env.CONVER_URL = srv.base;
  const { launch, newPage } = require('./browser-harness.cjs');
  const browser = await launch();
  const gotrue = [];
  const hosts = new Set();
  const realErrors = errors => [...new Set(errors)].filter(e => !/Failed to load resource|status of (4|5)\d\d/.test(e));

  async function page() {
    const p = await newPage(browser, {});
    p.page.on('request', r => { try { hosts.add(new URL(r.url()).host); } catch { /* ignore */ } });
    await p.page.route(u => new URL(u).host === new URL(PROJECT).host, async route => {
      const r = route.request();
      const url = new URL(r.url());
      gotrue.push({ method: r.method(), path: url.pathname, body: r.postData() });
      if (url.pathname === '/auth/v1/user') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(USER) });
      if (url.pathname === '/auth/v1/logout') return route.fulfill({ status: 204, body: '' });
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
    });
    return p;
  }

  try {
    await check('/api/config.js publishes the server\'s Supabase project, safely encoded', async () => {
      const r = await srv.req('GET', '/api/config.js');
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type'), /javascript/);
      assert.match(r.text, /^window\.CONVER_CONFIG = Object\.freeze\(\{/);
      assert.ok(r.text.includes(PROJECT) && r.text.includes('https://staging.example.test/app'));
      assert.ok(!r.text.includes('service-test-key'), 'never the service-role key');
    });

    const { page: p, errors } = await page();
    await check('a reset link opens the new-password form and refuses bad input', async () => {
      const hash = `#access_token=${JWT}&expires_at=${Math.floor(Date.now() / 1000) + 3600}&expires_in=3600&refresh_token=refresh-test&token_type=bearer&type=recovery`;
      await p.goto(srv.base + '/app' + hash, { waitUntil: 'domcontentloaded' });
      await p.waitForSelector('#view-reset', { state: 'visible', timeout: 15000 });
      assert.equal(await p.isVisible('#auth-screen'), true);
      assert.equal(await p.evaluate(() => SUPABASE_URL), PROJECT);
      assert.equal(await p.evaluate(() => SUPABASE_STORAGE_KEY), 'sb-staging-ref-auth-token');
      await p.fill('#reset-password', 'short');
      await p.fill('#reset-password-confirm', 'short');
      await p.click('#reset-btn');
      assert.match(await p.textContent('#reset-error'), /at least 8/);
      await p.fill('#reset-password', 'a-good-password');
      await p.fill('#reset-password-confirm', 'a-different-one');
      await p.click('#reset-btn');
      assert.match(await p.textContent('#reset-error'), /do not match/);
      assert.equal(gotrue.filter(g => g.method === 'PUT').length, 0, 'nothing sent for invalid input');
    });

    await check('a valid new password is saved with updateUser and signs the person in', async () => {
      await p.fill('#reset-password', 'a-good-password');
      await p.fill('#reset-password-confirm', 'a-good-password');
      await p.click('#reset-btn');
      await p.waitForSelector('#auth-screen.hidden', { state: 'attached', timeout: 10000 });
      const put = gotrue.find(g => g.method === 'PUT' && g.path === '/auth/v1/user');
      assert.ok(put, 'updateUser called');
      assert.equal(JSON.parse(put.body).password, 'a-good-password');
      assert.equal(await p.evaluate(() => location.hash), '', 'the token is removed from the address bar');
      assert.equal(await p.evaluate(() => currentUser && currentUser.email), 'a@example.test');
      assert.ok(!hosts.has('cxvxiljzaldufonioiyt.supabase.co'), 'the production project is never contacted');
    });

    await check('eligible first-time members see onboarding on Home', async () => {
      await p.waitForSelector('#page-home.active');
      await p.waitForSelector('#onboarding-overlay', { state: 'visible' });
      await p.click('#onboarding-overlay .ob-skip');
      await p.waitForSelector('#onboarding-overlay', { state: 'hidden' });
    });

    await check('session saves carry one stable client_id and no invented scores', async () => {
      srv.clear();
      await p.evaluate(async () => {
        const s = { scenario: 'Cold Open', coach: 'Sage', text: 'Hello there', analysis: { clarity: 7, confidence: 6, persuasion: 5 } };
        await saveSessionToCloud(s);
        await saveSessionToCloud(s);
      });
      const saves = srv.calls().filter(c => c.table === 'sessions' && (c.action === 'upsert' || c.action === 'insert'));
      assert.equal(saves.length, 2);
      assert.ok(saves[0].row.client_id && saves[0].row.client_id === saves[1].row.client_id);
      assert.equal(saves[0].opts.onConflict, 'user_id,client_id');
      assert.ok(!('storytelling' in saves[0].row) && !('conciseness' in saves[0].row));
    });

    await check('delayed onboarding never covers account settings', async () => {
      await p.clock.install();
      await p.evaluate(() => {
        localStorage.removeItem('conver_onboarded');
        navTo('home');
        checkOnboarding();
        navTo('settings');
      });
      await p.clock.runFor(1000);
      assert.equal(await p.isVisible('#onboarding-overlay'), false);
      // Confirm the same fixture can show onboarding if the member stays on Home.
      await p.evaluate(() => { navTo('home'); checkOnboarding(); });
      await p.clock.runFor(1000);
      assert.equal(await p.isVisible('#onboarding-overlay'), true);
      await p.click('#onboarding-overlay .ob-skip');
    });

    await check('Export downloads the account export from the server', async () => {
      await p.evaluate(() => navTo('settings'));
      const [download] = await Promise.all([
        p.waitForEvent('download', { timeout: 10000 }),
        p.evaluate(() => exportUserData()),
      ]);
      const data = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
      assert.equal(data.account.id, 'user-a');
      assert.ok(Array.isArray(data.sessions));
      assert.match(download.suggestedFilename(), /^conver-export-\d{4}-\d{2}-\d{2}\.json$/);
    });

    await check('Delete needs the typed DELETE, deletes server-side, then signs out', async () => {
      srv.clear();
      await p.evaluate(() => showDeleteAccountModal());
      await p.waitForSelector('#delete-account-modal:not(.hidden)');
      assert.equal(await p.isDisabled('#delete-account-btn'), true);
      await p.fill('#delete-account-input', 'delete');
      assert.equal(await p.isDisabled('#delete-account-btn'), true, 'lower-case does not count');
      await p.fill('#delete-account-input', 'DELETE');
      assert.equal(await p.isDisabled('#delete-account-btn'), false);
      await Promise.all([
        p.waitForURL(/auth=signin/, { timeout: 15000, waitUntil: 'commit' }),
        p.click('#delete-account-btn'),
      ]).catch(async e => { throw new Error(e.message.split('\n')[0] + ' | modal error: ' + await p.textContent('#delete-account-error').catch(() => '?') + ' | calls: ' + JSON.stringify(srv.calls().slice(-6))); });
      const calls = srv.calls();
      assert.ok(calls.some(c => c.auth === 'deleteUser' && c.id === 'user-a'), 'auth user deleted');
      for (const t of ['sessions', 'user_stats', 'profiles']) assert.ok(calls.some(c => c.table === t && c.action === 'delete'), t + ' deleted');
      assert.equal(await p.evaluate(k => localStorage.getItem(k), 'sb-staging-ref-auth-token'), null, 'local session cleared');
    });
    assert.deepEqual(realErrors(errors), []);
    await p.context().close();

    const { page: q } = await page();
    await check('an expired email link explains itself on the sign-in screen', async () => {
      await q.goto(srv.base + '/app#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired', { waitUntil: 'domcontentloaded' });
      await q.waitForSelector('#view-signin', { state: 'visible', timeout: 15000 });
      assert.match(await q.textContent('#signin-error'), /expired or was already used/);
      assert.equal(await q.evaluate(() => location.hash), '');
    });

    await check('"Forgot password" goes through the server with the configured redirect', async () => {
      srv.clear();
      await q.fill('#signin-email', 'a@example.test');
      await q.click('text=Forgot password?');
      await q.waitForSelector('#signin-success:not(.hidden)', { timeout: 10000 });
      assert.match(await q.textContent('#signin-success'), /reset link is on its way/);
      const call = srv.calls().find(c => c.auth === 'resetPasswordForEmail');
      assert.equal(call.email, 'a@example.test');
      assert.equal(call.redirectTo, 'https://staging.example.test/app');
    });
    await q.context().close();
  } finally {
    await browser.close();
    await srv.stop();
  }
  summary('account lifecycle browser');
})().catch(e => { console.error(e); process.exitCode = 1; });
