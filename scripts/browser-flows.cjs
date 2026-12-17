// End-to-end browser checks for the guest journeys, in real Chromium.
// Boots server.js on a free port with no credentials (so live voice and AI are
// genuinely unavailable), then drives the UI as a guest. The AI's reply is a
// fixture supplied through page.route for the flows that need one; nothing in
// the app is mocked. CDN libraries are served from CONVER_LIB_DIR (see
// scripts/browser-harness.cjs) so the run needs no network.
//
// Usage: NODE_PATH=<dir with playwright> CONVER_LIB_DIR=<node_modules with
//        @supabase/supabase-js, lottie-web, @elevenlabs/client> \
//        node scripts/browser-flows.cjs
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');

const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('ok  ', name); }
  catch (e) { console.error('FAIL', name, '\n     ', e.message.split('\n').slice(0, 6).join('\n      ')); process.exitCode = 1; }
}
const ANALYSIS = {
  clarity: 7, confidence: 6, persuasion: 8, storytelling: 5, conciseness: 7, composite: 6.6, scoring_confidence: 7,
  strengths: ['When you said "I led the migration <img src=x onerror=window.__xss=1>", that worked because it was concrete.'],
  improvements: ['"kind of" weakened the close. Try: "I delivered".'],
  weak_skill: 'Storytelling', weak_skill_tip: 'Open with the moment the stakes were highest.', filler_feedback: '1 filler word.',
  rewrite: 'I led a migration that cut costs by 30%.', overall: 'Specific opening. Sharpen the close.',
};
const TONE = { tones: [{ label: 'Confident', strength: 'medium', color: 'green' }], summary: 'Measured and direct.' };
const ANSWER = 'I led the migration of our billing platform to a new provider, which cut processing costs by thirty percent and kind of improved reliability for every customer.';

(async () => {
  const port = await freePort();
  process.env.CONVER_URL = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['server.js'], { cwd: root, env: { PATH: process.env.PATH, PORT: String(port) }, stdio: 'ignore' });
  const { launch, newPage, enterAsGuest } = require('./browser-harness.cjs');
  for (let i = 0; i < 100; i++) { try { await fetch(process.env.CONVER_URL + '/api/voices'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  const browser = await launch();
  const realErrors = errors => [...new Set(errors)].filter(e => !/Failed to load resource|status of (4|5)\d\d/.test(e));
  try {
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await check(`practice: analyze once, render escaped feedback, count one session (${width}px)`, async () => {
        let calls = 0;
        const { page, errors, context } = await newPage(browser, { width, height, mobile: width < 768, stubs: {
          '/api/chat': async r => {
            // The live tone read-out is a separate request made while typing.
            if (r.request().postData().includes('Analyze the tone')) return r.fulfill({ json: { text: JSON.stringify(TONE) } });
            calls++; await new Promise(z => setTimeout(z, 600)); return r.fulfill({ json: { text: JSON.stringify(ANALYSIS) } });
          },
        } });
        await enterAsGuest(page);
        await page.evaluate(() => navTo('practice'));
        await page.fill('#p-text', 'ok');
        await page.click('#analyze-btn');
        assert.match(await page.textContent('#results-area'), /\S/, 'too-short answers get a note');
        assert.equal(calls, 0, 'too-short answers are not sent to the AI');
        await page.fill('#p-question', 'Tell me about yourself');
        await page.fill('#p-text', ANSWER);
        const before = await page.evaluate(() => S.sessions);
        await page.click('#analyze-btn');
        await page.click('#analyze-btn', { force: true, timeout: 500 }).catch(() => {});
        await page.waitForSelector('.ds-result', { timeout: 8000 });
        await page.waitForTimeout(600);
        assert.equal(calls, 1, 'a double click sends one request');
        assert.equal(await page.evaluate(() => S.sessions), before + 1, 'one session counted');
        assert.equal(await page.evaluate(() => window.__xss || null), null, 'AI text is escaped');
        assert.match(await page.textContent('#results-area'), /I led the migration <img/, 'AI text shown literally');
        if (await page.evaluate(() => !document.getElementById('report-modal').classList.contains('hidden'))) await page.keyboard.press('Escape');
        await page.evaluate(() => { navTo('insights'); switchInsightsTab('history'); });
        await page.waitForSelector('.history-item', { timeout: 4000 });
        await page.click('.history-item');
        await page.waitForTimeout(500);
        assert.equal(await page.evaluate(() => document.getElementById('report-modal').classList.contains('hidden')), false, 'report opens from history');
        await page.keyboard.press('Escape');
        await page.waitForTimeout(300);
        assert.equal(await page.evaluate(() => document.getElementById('report-modal').classList.contains('hidden')), true, 'Escape closes the report');
        assert.deepEqual(realErrors(errors), []);
        await context.close();
      });
    }

    await check('accounts: a deployment without Supabase never reaches another project and says so', async () => {
      // This server has no Supabase configured. The page used to fall back to the
      // hardcoded production project; it may do that only if /api/config.js fails.
      const { page, context } = await newPage(browser);
      const supabaseHosts = new Set();
      page.on('request', r => { const h = new URL(r.url()).hostname; if (h.endsWith('supabase.co')) supabaseHosts.add(h); });
      await page.goto(process.env.CONVER_URL + '/app?auth=signup', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => typeof showView === 'function');
      await page.evaluate(() => showView('signup'));
      await page.fill('#signup-email', 'someone@example.test');
      await page.fill('#signup-password', 'a-long-password');
      await page.evaluate(() => signUp());
      assert.match(await page.textContent('#signup-error'), /not available on this deployment/);
      await page.click('.auth-btn-guest').catch(() => page.evaluate(() => continueAsGuest()));
      await page.waitForTimeout(500);
      assert.deepEqual([...supabaseHosts], []);
      assert.equal(await page.evaluate(() => ACCOUNTS_AVAILABLE), false);
      await context.close();
    });

    await check('performance: idle overview runs no infinite animation on a non-composited property', async () => {
      // Phase I measured ~60 style recalculations a second on an idle overview: the streak
      // chip pulsed box-shadow forever. Infinite animations may only touch opacity/transform.
      const { page, context } = await newPage(browser);
      await enterAsGuest(page);
      await page.evaluate(() => navTo('home'));
      await page.waitForTimeout(500);
      const offenders = await page.evaluate(() => document.getAnimations()
        .filter(a => a.effect && a.effect.getTiming().iterations === Infinity && a.playState === 'running')
        .flatMap(a => a.effect.getKeyframes().flatMap(k => Object.keys(k))
          .filter(p => !['offset', 'easing', 'composite', 'computedOffset', 'opacity', 'transform', 'translate', 'rotate', 'scale'].includes(p))
          .map(p => `${a.animationName || 'anim'} on ${a.effect.target?.id || a.effect.target?.className || '?'}: ${p}`)));
      assert.deepEqual([...new Set(offenders)], []);
      await context.close();
    });

    await check('practice: an AI failure shows an error and records nothing', async () => {
      const { page, errors, context } = await newPage(browser, { stubs: { '/api/chat': r => r.fulfill({ status: 500, json: { error: 'upstream down' } }) } });
      await enterAsGuest(page);
      await page.evaluate(() => navTo('practice'));
      await page.fill('#p-text', ANSWER);
      const before = await page.evaluate(() => [S.sessions, (S.history || []).length]);
      await page.click('#analyze-btn');
      await page.waitForFunction(() => !document.querySelector('.ds-result-loading'), null, { timeout: 15000 });
      assert.equal(await page.$('.ds-result'), null, 'no score is shown');
      assert.deepEqual(await page.evaluate(() => [S.sessions, (S.history || []).length]), before, 'no session recorded');
      assert.equal(await page.evaluate(() => document.getElementById('analyze-btn').disabled), false, 'the user can retry');
      assert.deepEqual(realErrors(errors).filter(e => !/upstream down|analy/i.test(e)), []);
      await context.close();
    });

    await check('practice: the tone read-out shows real replies and hides on failure', async () => {
      let fail = false;
      const { page, errors, context } = await newPage(browser, { stubs: { '/api/chat': r => fail ? r.fulfill({ status: 500, json: { error: 'down' } }) : r.fulfill({ json: { text: JSON.stringify(TONE) } }) } });
      await enterAsGuest(page);
      await page.evaluate(() => navTo('practice'));
      await page.type('#p-text', ANSWER.slice(0, 60), { delay: 5 });
      await page.waitForFunction(() => document.getElementById('tone-display')?.style.display === 'block', null, { timeout: 6000 });
      assert.match(await page.textContent('#tone-display'), /Confident\s+medium[\s\S]*Measured and direct/);
      fail = true;
      await page.type('#p-text', ' and then some more words', { delay: 5 });
      await page.waitForFunction(() => document.getElementById('tone-display').style.display === 'none', null, { timeout: 6000 });
      assert.deepEqual(realErrors(errors).filter(e => !/down/.test(e)), []);
      await context.close();
    });

    await check('voice: a failed Cold Open start returns to setup with an explanation', async () => {
      const { page, context } = await newPage(browser);
      await enterAsGuest(page);
      await page.evaluate(() => navTo('coldopen'));
      await page.evaluate(() => startColdOpen());
      await page.waitForFunction(() => !coState.running && getComputedStyle(document.getElementById('coldopen-setup')).display !== 'none', null, { timeout: 15000 });
      const s = await page.evaluate(() => ({ live: getComputedStyle(document.getElementById('coldopen-live')).display, toast: document.getElementById('toast').textContent }));
      assert.equal(s.live, 'none');
      assert.match(s.toast, /could not start/i);
      await context.close();
    });

    await check('voice: a failed debate start keeps the motion and side', async () => {
      const { page, context } = await newPage(browser);
      await enterAsGuest(page);
      await page.evaluate(() => { navTo('practice'); switchPracticeTab('debate'); });
      await page.fill('#debate-topic', 'Remote work beats office work');
      await page.click('#side-against-btn');
      await page.evaluate(() => { const b = document.getElementById('debate-coach-b'); b.value = [...b.options].map(o => o.value).find(v => v !== document.getElementById('debate-coach-a').value); });
      await page.evaluate(() => startDebate());
      await page.waitForFunction(() => !debateRunning && getComputedStyle(document.getElementById('debate-setup-screen')).display !== 'none', null, { timeout: 15000 });
      const s = await page.evaluate(() => ({ topic: document.getElementById('debate-topic').value, side: debateSide, against: document.getElementById('side-against-btn').getAttribute('aria-checked'), toast: document.getElementById('toast').textContent }));
      assert.equal(s.topic, 'Remote work beats office work');
      assert.equal(s.side, 'against');
      assert.equal(s.against, 'true');
      assert.match(s.toast, /topic is saved/i);
      await context.close();
    });

    await check('navigation: Back is hidden on primary pages and unwinds nested tabs', async () => {
      const { page, errors, context } = await newPage(browser);
      await enterAsGuest(page);
      const back = () => page.evaluate(() => { const b = document.getElementById('back-btn'); return getComputedStyle(b).display === 'none' ? null : b.textContent.trim(); });
      assert.equal(await back(), null, 'home');
      await page.evaluate(() => navTo('practice'));
      assert.equal(await back(), null, 'practice');
      await page.click('#pstab-debate');
      assert.match(await back(), /Practice/);
      await page.click('#back-btn');
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => document.getElementById('psub-practice').style.display), 'block');
      assert.equal(await back(), null, 'back at the Lab');
      await page.evaluate(() => navTo('settings'));
      assert.match(await back(), /Practice/);
      await page.click('#back-btn');
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => document.querySelector('.page.active').id), 'page-practice');
      // Mid-flow on a primary page, Back is the way out and must survive navigation.
      await page.evaluate(() => { navTo('coldopen'); coState.running = true; navTo('home'); navTo('coldopen'); });
      assert.match(await back() || '', /Cold Open/, 'running Cold Open keeps its Back button after navigating away and back');
      await page.evaluate(() => { coState.running = false; navTo('warmup'); wuCurrentQuestion = { q: 'x' }; navTo('warmup'); });
      assert.match(await back() || '', /Warmup/, 'an open warmup question keeps Back');
      await page.evaluate(() => { wuCurrentQuestion = null; navTo('warmup'); });
      assert.equal(await back(), null, 'warmup with no question has no Back');
      assert.deepEqual(realErrors(errors), []);
      await context.close();
    });

    await check('onboarding goal picks a matching scenario; scenario cards are keyboard radios', async () => {
      const { page, context } = await newPage(browser);
      await enterAsGuest(page);
      const after = await page.evaluate(() => { selectObGoal('social', document.createElement('div')); finishOnboarding(); return [S.scenario, [...document.querySelectorAll('#scenario-cards .sc-card.active')].map(c => c.dataset.scenario)]; });
      assert.deepEqual(after, ['Casual', ['Casual']]);
      await page.focus('#scenario-cards .sc-card[data-scenario="Pitch"]');
      await page.keyboard.press('Enter');
      assert.deepEqual(await page.evaluate(() => [S.scenario, document.querySelector('#scenario-cards .sc-card[data-scenario="Pitch"]').getAttribute('aria-checked'), document.querySelectorAll('#scenario-cards .sc-card[aria-checked="true"]').length]), ['Pitch', 'true', 1]);
      await context.close();
    });

    await check('cold open: situation cards are radios whose checked state follows the selection', async () => {
      const { page, context } = await newPage(browser);
      await enterAsGuest(page);
      await page.evaluate(() => navTo('coldopen'));
      await page.click('.scenario-cat-btn[data-cat="sales"]');
      await page.waitForTimeout(50);
      const r = await page.$$eval('.scenario-cat-btn', cards => cards.map(c => [c.dataset.cat, c.getAttribute('role'), c.getAttribute('aria-checked'), c.hasAttribute('aria-pressed')]));
      assert.ok(r.every(([, role, , pressed]) => role === 'radio' && !pressed), 'radio role kept, no toggle-button state');
      assert.deepEqual(r.filter(([, , checked]) => checked === 'true').map(([cat]) => cat), ['sales']);
      await context.close();
    });

    await check('scoring: XP and session score use only the skills that were scored', async () => {
      const { page, context } = await newPage(browser);
      await enterAsGuest(page);
      const r = await page.evaluate(() => ({
        partial: calcSessionXP({ clarity: 7, confidence: 7, persuasion: 7 }, 150, 0, 20),
        full: calcSessionXP({ clarity: 7, confidence: 7, persuasion: 7, storytelling: 7, conciseness: 7 }, 150, 0, 20),
        none: calcSessionXP({ clarity: 'x' }, 150, 0, 20),
      }));
      assert.equal(r.partial, r.full, 'a debate scoring three skills is not penalised for the two it never measures');
      assert.equal(r.none, 0, 'no scores, no XP');
      await context.close();
    });

    await check('insights: unmeasured skills are never shown or saved as scores; text is escaped', async () => {
      const saved = [];
      const { page, errors, context } = await newPage(browser, { stubs: { '/api/user/session': r => { saved.push(JSON.parse(r.request().postData()).session); return r.fulfill({ json: { success: true } }); } } });
      await enterAsGuest(page);
      const r = await page.evaluate(async () => {
        const debate = { scenario: 'Debate <img src=x onerror=window.__xss=1>', coach: 'Sage', question: 'Motion', text: 'Remote <b>work</b>', analysis: { clarity: 6, confidence: 7, persuasion: 8, strengths: [], improvements: [], overall: '' }, time: new Date() };
        S.history = [debate]; S.sessions = 1;
        navTo('insights'); switchInsightsTab('insights');
        const ins = document.getElementById('insights-content').textContent.replace(/\s+/g, ' ');
        switchInsightsTab('history');
        const histScore = document.querySelector('.history-item .h-score')?.textContent;
        authToken = 'fixture-token';
        await saveSessionToCloud(debate);
        authToken = null;
        return { ins, histScore, xss: window.__xss || null };
      });
      assert.match(r.ins, /Storytelling\s*Not scored yet/);
      assert.match(r.ins, /Conciseness\s*Not scored yet/);
      assert.match(r.ins, /Average score\s*7\.0/, 'weighted over the three scored skills');
      assert.equal(r.histScore, '7.0', 'History shows the same score as Insights');
      assert.equal(r.xss, null);
      assert.equal(saved.length, 1);
      assert.equal('storytelling' in saved[0], false, 'no placeholder storytelling saved');
      assert.equal('conciseness' in saved[0], false, 'no placeholder conciseness saved');
      assert.deepEqual([saved[0].clarity, saved[0].confidence, saved[0].persuasion], [6, 7, 8]);
      assert.deepEqual(realErrors(errors), []);
      await context.close();
    });

    await check('insights: the streak row marks only days the streak covers', async () => {
      const { page, context } = await newPage(browser);
      await enterAsGuest(page);
      const days = await page.evaluate(() => {
        localStorage.setItem(userStorageKey('conver_last_session_date'), tzDateKey(-1));
        S.streak = 3; S.sessions = 3;
        navTo('insights'); switchInsightsTab('skills');
        return [...document.querySelectorAll('#streak-days .streak-day')].map(d => d.classList.contains('sd-done') ? 1 : 0);
      });
      assert.deepEqual(days, [0, 0, 0, 1, 1, 1, 0], 'three days ending yesterday; today not yet practiced');
      await context.close();
    });

    await check('scoring: string scores are capped like numbers; a missing skill is never filled in', async () => {
      const { page, context } = await newPage(browser);
      await enterAsGuest(page);
      const r = await page.evaluate(() => {
        const capped = capMinExchanges(normalizeScores({ clarity: '9', persuasion: '8', confidence: 'n/a' }, ['clarity','persuasion','confidence']), 1, ['clarity','persuasion','confidence']);
        let threw = false; try { normalizeScores({ clarity: 'x' }, ['clarity']); } catch { threw = true; }
        const a = normalizeAnalysis({ clarity: '7', confidence: 6, persuasion: 8, composite: null, strengths: [], improvements: [] });
        const before = S.skills.storytelling;
        recordSkillScores(a);
        return { capped, threw, a: [a.storytelling, a.conciseness, a.clarity, a.composite], storyUnchanged: S.skills.storytelling === before };
      });
      assert.deepEqual(r.capped.clarity, 4, 'a "9" string is capped to 4 on a first exchange');
      assert.equal('confidence' in r.capped, false, 'an unreadable score is dropped, not guessed');
      assert.equal(r.threw, true, 'no readable scores is an error, not a default');
      assert.deepEqual(r.a.slice(0, 3), [undefined, undefined, 7]);
      assert.equal(r.a[3], 7.1, 'composite re-weighted over the three scored skills');
      assert.equal(r.storyUnchanged, true, 'unscored skill meters do not move');
      await context.close();
    });

    await check('audio: a newer spoken question replaces one still loading', async () => {
      const { page, context } = await newPage(browser);
      await enterAsGuest(page);
      let n = 0;
      await page.route('**/api/speak', async route => {
        const delay = n++ === 0 ? 600 : 50; // the first request answers last
        await new Promise(r => setTimeout(r, delay));
        await route.fulfill({ status: 200, contentType: 'audio/mpeg', body: Buffer.from('stub') });
      });
      const made = await page.evaluate(async () => {
        const urls = []; const Real = window.Audio;
        window.Audio = function (src) { urls.push(src); const a = new Real(src); a.play = () => new Promise(() => {}); return a; };
        let fallback = 0; const realFallback = window.fallbackSpeak; window.fallbackSpeak = () => { fallback++; };
        const first = speakText('First question'); const second = speakText('Second question');
        await Promise.all([first, second]);
        window.Audio = Real; window.fallbackSpeak = realFallback;
        return { audios: urls.length, fallback };
      });
      assert.equal(n, 2, 'both requests were sent');
      assert.equal(made.audios, 1, 'only the newest question is played');
      assert.equal(made.fallback, 0, 'the superseded request does not fall back to browser speech');
      await context.close();
    });

    await check('layout: no horizontal overflow on key pages from 320 to 1920px', async () => {
      for (const [w, h] of [[320, 640], [390, 844], [768, 1024], [1024, 768], [1920, 1080]]) {
        const { page, context } = await newPage(browser, { width: w, height: h, mobile: w < 768 });
        await enterAsGuest(page);
        for (const [pg, sub] of [['home'], ['practice', 'practice'], ['practice', 'debate'], ['practice', 'qbank'], ['coldopen'], ['voice'], ['warmup'], ['insights'], ['settings']]) {
          await page.evaluate(([p, s]) => { navTo(p); if (s) switchPracticeTab(s); }, [pg, sub]);
          await page.waitForTimeout(150);
          const over = await page.evaluate(() => {
            const vw = document.documentElement.clientWidth;
            const offenders = [...document.querySelectorAll('.page.active *')].filter(e => { const r = e.getBoundingClientRect(); return r.width && r.right > vw + 1 && getComputedStyle(e).position !== 'fixed'; });
            return { doc: document.documentElement.scrollWidth - vw, sample: offenders.slice(0, 3).map(e => e.tagName + '#' + e.id + '.' + [...e.classList].join('.')) };
          });
          assert.ok(over.doc <= 0, `${pg}/${sub || ''} at ${w}px scrolls sideways by ${over.doc}px: ${over.sample.join(', ')}`);
        }
        await context.close();
      }
    });
  } finally {
    await browser.close();
    server.kill();
  }
  console.log(`${passed} browser flow checks ${process.exitCode ? 'ran with failures' : 'passed'}.`);
})().catch(e => { console.error(e); process.exitCode = 1; });
