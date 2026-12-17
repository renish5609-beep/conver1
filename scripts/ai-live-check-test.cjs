// Tests scripts/ai-live-check.cjs without spending anything: the "target" is a
// local server whose Anthropic endpoint is the local fake API, and every other
// outbound host is refused by the test stubs. Checks the safety refusals and
// that the four UI workflows the live run depends on still work end to end.
//   node scripts/ai-live-check-test.cjs            # refusals only (no browser)
//   node scripts/ai-live-check-test.cjs --browser  # plus the full workflow run
// The opt-in --structured checks are tested twice in the browser: against a
// fake that answers each prompt the way the frontend expects, and against one
// whose replies are malformed or cut off, which must fail closed.
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { boot, runner } = require('./fixtures/boot.cjs');
const http = require('node:http');
const { startFakeAnthropic } = require('./fixtures/fake-anthropic.cjs');
const { CONTRACTS, cleanQuestion, STRUCTURED_MAX_CALLS } = require('./ai-live-check.cjs');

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

// A local Messages API stand-in that answers by prompt, for the structured
// checks. "good" gives replies that meet each frontend contract; "broken"
// gives the failure each contract must catch.
const ROUTED = {
  good: {
    interview: 'You said the migration cut costs by thirty percent; what exactly did you measure, and who checked it?',
    coach: 'Lead with the commute numbers, because they are concrete. Then ask them to show where hallway talk produced a result.',
    opponent: 'Productivity is not hours at a desk. Teams that never meet lose the trust that makes hard work move quickly.',
    debate: JSON.stringify({ clarity: 6, persuasion: 5, confidence: 6, verdict: 'You argued with evidence and stayed composed.', top_strength: 'When you said retention went up, you answered the culture point directly.', top_improvement: 'Your phrase "short scheduled calls" was vague. Instead try: "a fifteen-minute call twice a week".', pressure_response: 'You engaged with each counter instead of repeating yourself.' }),
    voice: '```json\n' + JSON.stringify({ clarity: 6, confidence: 5, persuasion: 5, storytelling: 6, conciseness: 7, verdict: 'You gave a specific, honest account.', arc: 'You started factual and grew more reflective.', top_strength: 'When you said you called before the report went out, that showed ownership.', top_improvement: 'Your phrase "share the risk earlier" needs a trigger. Instead try: "flag any slip over three days".' }) + '\n```',
    notes: JSON.stringify({ notes: [{ text: 'You back claims with numbers.', pattern: 'Evidence first' }, { text: 'Your rewrites stay vague.', pattern: 'Vague fixes' }, { text: 'You answer pushback directly.', pattern: 'Direct rebuttal' }] }),
  },
  broken: {
    interview: 'Sure! Here is my next question: tell me more about your role.',
    coach: '*leans forward* You have got this, so go and win the room.',
    opponent: 'Remote work kills the hallway conversations that teams rely on and',
    debate: '{"clarity": 7, "persuasion": 6, "confid',
    voice: JSON.stringify({ clarity: 12, confidence: 5, persuasion: 5, verdict: 'Fine.', arc: 'Steady.', top_strength: 'Good.', top_improvement: 'More.' }),
    notes: JSON.stringify({ notes: [{ text: 'One.', pattern: 'One' }, { text: 'Two.', pattern: 'Two' }] }),
  },
};
// "truncated": every structured reply stops at max_tokens, which the server
// turns into an error; the app's own fallbacks must not count as a pass.
function startRoutedFake(mode) {
  const replies = ROUTED[mode === 'truncated' ? 'good' : mode];
  const state = { requests: [] };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      state.requests.push(body);
      const sys = typeof body.system === 'string' ? body.system : (body.system || []).map(b => b.text || '').join('\n');
      const last = ((body.messages || []).slice(-1)[0] || {}).content;
      const prompt = typeof last === 'string' ? last : (last || []).map(b => b.text || '').join('\n');
      const all = sys + '\n' + prompt;
      const text = /live interviewer/.test(all) ? replies.interview
        : /the user's debate coach/.test(sys) && /Give your opening\./.test(prompt) ? replies.coach
        : /the opposition in a debate/.test(sys) ? replies.opponent
        : /scoring the user's debate performance/.test(all) ? replies.debate
        : /reviewing this full voice conversation/.test(all) ? replies.voice
        : /Write 3 coach observations/.test(all) ? replies.notes
        : null;
      const stop = text !== null && mode === 'truncated' ? 'max_tokens' : 'end_turn';
      if (body.stream) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"type":"error","error":{"type":"invalid_request_error","message":"stream not faked"}}'); }
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_fake' });
      res.end(JSON.stringify({ id: 'msg_fake', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: text === null ? REPLY : text }], stop_reason: stop, usage: { input_tokens: 10, output_tokens: 20 } }));
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${server.address().port}`, state, stop: () => new Promise(d => server.close(d)) })));
}

const { check, summary } = runner();
(async () => {
  // ── Contracts (no network, no browser) ──
  const throwsLike = (fn, re) => assert.throws(fn, e => re.test(e.message), String(re));
  await check('contracts accept the replies the frontend can use', async () => {
    assert.equal(CONTRACTS.interviewQuestion(ROUTED.good.interview), ROUTED.good.interview);
    assert.equal(CONTRACTS.interviewQuestion('"Question: Why that number?"'), 'Why that number?');
    assert.equal(cleanQuestion('Next question: Why?'), 'Why?');
    CONTRACTS.debateOpening(ROUTED.good.coach);
    assert.equal(CONTRACTS.debateScore(ROUTED.good.debate).persuasion, 5);
    assert.equal(CONTRACTS.voiceSessionScore(ROUTED.good.voice).conciseness, 7, 'code fences are stripped as the frontend does');
    assert.equal(CONTRACTS.debateScore(ROUTED.good.debate.replace('"clarity":6', '"clarity":"6.5"')).clarity, '6.5', 'numeric strings pass, as the frontend accepts them');
    assert.equal(CONTRACTS.coachNotes(ROUTED.good.notes).notes.length, 3);
  });
  await check('contracts fail closed on cut-off, malformed or incomplete replies', async () => {
    throwsLike(() => CONTRACTS.debateScore(ROUTED.broken.debate), /no JSON object|does not parse/);
    throwsLike(() => CONTRACTS.debateScore('{"clarity": 7, "persuasion": 6, "confidence": 5, "verdict": "ok", "top_strength": "x", "top_improvement": "y"'), /no JSON object|does not parse/);
    throwsLike(() => CONTRACTS.debateScore('{"clarity": 7, "persuasion": 6, "confidence": 5, "verdict": "ok", "top_strength": "x", "top_improvement": "y"}'), /pressure_response must be non-empty/);
    throwsLike(() => CONTRACTS.debateScore(ROUTED.good.debate.replace('"persuasion":5', '"persuasion":null')), /persuasion must be a score/);
    throwsLike(() => CONTRACTS.debateScore(ROUTED.good.debate.replace('"confidence":6', '"confidence":"high"')), /confidence must be a score/);
    throwsLike(() => CONTRACTS.voiceSessionScore(ROUTED.broken.voice), /clarity must be a score from 1 to 10, got 12/);
    throwsLike(() => CONTRACTS.voiceSessionScore(ROUTED.good.voice.replace('"storytelling":6', '"storytelling":0')), /storytelling must be a score/);
    throwsLike(() => CONTRACTS.voiceSessionScore('[1,2,3]'), /no JSON object/);
    throwsLike(() => CONTRACTS.coachNotes(ROUTED.broken.notes), /expected 3 notes, got 2/);
    throwsLike(() => CONTRACTS.coachNotes('{"notes":"none"}'), /notes must be an array/);
    throwsLike(() => CONTRACTS.coachNotes(ROUTED.good.notes.replace('Evidence first', 'Uses evidence before every claim')), /pattern has 5 words/);
    throwsLike(() => CONTRACTS.interviewQuestion(ROUTED.broken.interview), /preamble|not a question|does not end/);
    throwsLike(() => CONTRACTS.interviewQuestion('Why did you choose that vendor'), /does not end a sentence/);
    throwsLike(() => CONTRACTS.interviewQuestion('Why that vendor? And who approved it? And when? And how?'), /more than one question/);
    throwsLike(() => CONTRACTS.debateOpening(ROUTED.broken.coach), /stage direction/);
    throwsLike(() => CONTRACTS.debateOpening(ROUTED.broken.opponent), /does not end a sentence/);
    throwsLike(() => CONTRACTS.debateOpening('   '), /empty reply/);
    throwsLike(() => CONTRACTS.debateOpening('{"text": "Lead with numbers."}'), /JSON or markdown/);
    throwsLike(() => CONTRACTS.debateScore(undefined), /empty reply/);
    assert.equal(STRUCTURED_MAX_CALLS, 6);
  });
  await check('--structured without --live still sends nothing', async () => {
    const r = await run(['--structured']);
    assert.equal(r.code, 2);
    assert.match(r.out, /Refusing to run without --live/);
  });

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
        assert.doesNotMatch(r.out, /structured/i, 'the structured checks are opt-in');
      });
      // Default budget: the structured run must not need a larger one.
      const structuredRun = async mode => {
        const routed = await startRoutedFake(mode);
        const s = await boot({ ANTHROPIC_API_KEY: 'sk-ant-fixture', SPEECH_ENGINE_MODE: 'off' }, { anthropicUrl: routed.url });
        try {
          const r = await run(['--live', '--structured', '--target', s.base]);
          return { r, requests: routed.state.requests.length };
        } finally { await s.stop(); await routed.stop(); }
      };
      await check('--structured: replies that meet the frontend contracts pass, within the call cap', async () => {
        const { r, requests } = await structuredRun('good');
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /12\/12 live checks passed/);
        for (const name of ['interview follow-up question', 'debate openings', 'debate scoring', 'coaching conversation scoring', 'coach notes']) assert.match(r.out, new RegExp(`ok {3}structured: ${name}`));
        assert.match(r.out, /ok {3}structured: stayed within the AI call cap :: 6 of 6 calls/);
        assert.ok(requests >= 10 && requests <= 4 + 2 + STRUCTURED_MAX_CALLS, `AI requests: ${requests}`);
      });
      await check('--structured: malformed or cut-off replies fail closed, one by one', async () => {
        const { r } = await structuredRun('broken');
        assert.equal(r.code, 1, r.out);
        assert.match(r.out, /FAIL structured: interview follow-up question :: .*(preamble|not a question)/);
        assert.match(r.out, /FAIL structured: debate openings \(coach and opponent\) :: .*(stage direction|does not end)/);
        assert.match(r.out, /FAIL structured: debate scoring :: .*(no JSON object|does not parse)/);
        assert.match(r.out, /FAIL structured: coaching conversation scoring :: clarity must be a score from 1 to 10, got 12/);
        assert.match(r.out, /FAIL structured: coach notes :: expected 3 notes, got 2/);
        // The four default workflows are unaffected.
        for (const name of ['Practice Lab analysis renders real scores', 'Companion replies in character', 'Warmup question is generated', 'Warmup answer is graded']) assert.match(r.out, new RegExp(`ok {3}${name}`));
      });
      await check('--structured: replies cut off at max_tokens fail, even where the app falls back', async () => {
        const { r } = await structuredRun('truncated');
        assert.equal(r.code, 1, r.out);
        for (const name of ['interview follow-up question', 'debate openings \\(coach and opponent\\)', 'debate scoring', 'coaching conversation scoring']) {
          assert.match(r.out, new RegExp(`FAIL structured: ${name} :: AI call failed: The AI reply was cut off`));
        }
        // Coach notes need two saved sessions; with none saved the app makes no call, which also fails.
        assert.match(r.out, /FAIL structured: coach notes :: (AI call failed: The AI reply was cut off|expected 1 AI call\(s\), saw 0)/);
        // The default workflows (not routed) still pass.
        for (const name of ['Practice Lab analysis renders real scores', 'Companion replies in character', 'Warmup question is generated', 'Warmup answer is graded']) assert.match(r.out, new RegExp(`ok {3}${name}`));
      });
    }
  } finally {
    await fake.stop();
  }
  summary('live-check safety');
})();
