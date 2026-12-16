# Conver refinement report

Branch: `claude/quirky-cori-vukvbf`, on top of `main`.
Nothing was merged, deployed or sent to production. There is no pull request.

## 1. Executive summary

Conver now runs on one restrained design system instead of five competing style layers. It also stopped inventing data. The main changes:

- **Honest scores.** Debate and Cold Open used to store `storytelling: 5, conciseness: 5` for skills those modes never measure. Voice filled any missing score with 5. Those placeholders moved the skill meters, the averages and the radar chart. Now only measured skills are stored, averaged or shown. Unscored skills say "Not scored yet".
- **Security.**
  - A signed-in user could overwrite another account's stats and sessions, because client fields were spread after `user_id`. The server now always sets `user_id` itself.
  - AI output and user text were inserted as HTML in a dozen renderers. A typed `<img onerror>` ran as script. Every renderer now escapes it.
  - The paid AI proxies had no size or rate limits.
  - `/api/speak` accepted a `voiceId` that could reach other ElevenLabs endpoints.
- **Reliability.** The server crashed at boot without an ElevenLabs key. Voice sessions leaked microphone streams and could be scored twice. A failed voice start left users on a dead live screen. Clear History came back after a reload. Signing out left the previous account's data in memory.
- **Design.** Pages are flat and left-aligned on the existing pearl, olive and copper palette. There is one type family (Geist), one panel style, one option-card style and one tab style. The decorative banners, gradients, glows and mono-caps labels are gone.
- **Verification.** Three new suites:
  - server routes, booted with in-process stubs;
  - guest journeys in real Chromium;
  - an axe-core WCAG 2.2 A/AA scan of 24 views.

  All seven pre-existing suites still pass. Assertions changed only where the behaviour changed on purpose; each change is explained in §8.

Not verified here: live Anthropic, Supabase, ElevenLabs, Deepgram or Resend calls; a physical iPhone; and the deployed site. See §11.

> **Incident to check.** During one test run, `server.js` booted with `ELEVENLABS_API_KEY=fixture` before the ElevenLabs SDK was stubbed. Its startup provisioning ran once against the real ElevenLabs API. This container's proxy injects your ElevenLabs credential, so the calls very likely used your account. That breaks your instruction to never call ElevenLabs. The calls were:
>
> - a `speechEngine.list`;
> - `create` for any "Conver Speech Engine — …" name missing from your account;
> - a `get` for each engine.
>
> It happened once and was not repeated. The test preload now replaces the SDK and refuses every non-local request, and `server-smoke` asserts that nothing leaves the process. **Please check the ElevenLabs dashboard (Speech Engines) for any "Conver Speech Engine — …" entries created on 2026-12-16 and delete any you didn't expect.** I did not check it myself, because that would mean calling ElevenLabs again.

## 2. Visual changes

Before and after images are in `docs/refinement/` (12 views at 1440px and 390px). They use the same viewport, with the guest account and no data.

| View | Change |
| --- | --- |
| Shell | Back appears only where there is somewhere to go back to. Before, it was on every page, often with a stale label such as "← Voice Session" on Insights. Header chips are plain text. The sidebar's active state is a quiet surface, not an accent stripe and dot. |
| Page headers | Dark banner art that collided with subtitles is replaced by a plain title, a one-line purpose and a hairline. |
| Practice Lab | Scenario radios on white. A new feedback layout: score and verdict, skill bars, coach read, focus area, then a collapsible rewrite. There are empty, loading and error states. |
| Voice, Cold Open, Debate | One dark stage per screen. The rest is light panels. The microphone is drawn as an icon (iOS rendered the old text glyphs as emoji). The copy says "tap", because the control toggles; it never needed holding. |
| Insights | Rebuilt on measured data: stat row, per-skill meters with session counts, focus and strongest skill, a "last N sessions" trend, best session, and a breakdown by mode. The radar and skills tab are recoloured for the light theme. |
| Settings | A working category filter on mobile, a real profile header, progress as a definition list, and honest guest wording. |
| Onboarding | Light surface. The welcome copy was white on light. Serif titles, olive selection. The final checkmark is drawn even with reduced motion. |
| Auth | The headline was near-black on dark green and is now readable. Links are real buttons. The decorative vignette is gone. |
| Public site | One type system (it had four families, one of them never loaded). Labels of 7–9px are now at least 13px. Policy pages had near-white bold text on paper. The landing page said "1,000+ practice questions"; the bank holds 46, and the page now says so. |

Design tokens live in `public/conver-ds.css`: colour, type scale, spacing, radii 6/8/12/16, elevation, motion and z-index. This file loads last and is the authoritative layer. `studio-plasma.css` is no longer loaded.

## 3. UX changes

- Back unwinds nested tabs: Debate goes back to Practice, History to Insights. It ends a live flow back to that page's setup. It stays visible mid-flow after you navigate away and back.
- Failure is explained and recoverable everywhere:
  - Practice offers a retry.
  - Debate and Cold Open return to setup with the topic and side kept.
  - A warmup can be answered again after a failed coach reply.
  - Real-Time releases the camera and gives the cause.
- Blank or too-short answers get guidance instead of counting as a session, XP and streak.
- Onboarding goals map to real practice scenarios. The Practice and Settings pickers stay in sync.
- The daily challenge is marked done when an answer is scored, not when it is opened.
- The streak row shows the last seven days ending today. Before, it filled from Monday.
- Settings → Voice speed now changes the coach's voice. It was saved but never sent.
- Only the newest spoken question plays. Repeated "random question" clicks used to overlap.
- In the iOS app, a signed-out start shows sign-in. Before, it redirected to the marketing page, which never hides the native splash screen.

## 4. Bugs fixed

Each entry: original behaviour → root cause → fix → how it was verified. "browser-flows", "server-smoke" and the other names are the scripts in §8. A ✔ marks a check that was mutation-tested: it fails on the old code.

### Critical / high

1. **Any signed-in user could overwrite another account's rows.** → `/api/user/stats` and `/api/user/session` spread the request body after `user_id`. → Server-owned fields are spread last. → server-smoke ownership checks ✔.
2. **Script injection from AI output and user text.** → `innerHTML` with unescaped content in renderResults, openReport, voice/debate/Cold Open scoring, coach notes, Real-Time debriefs, briefing, the history `onclick` JSON, and the verification email. → `escHtml` everywhere; history rows open by index. → browser-flows "render escaped feedback" (`window.__xss` stays unset) and insights escaping.
3. **The server crashed at boot without `ELEVENLABS_API_KEY`.** → The SDK client was constructed unconditionally. → It is constructed only when a key exists; account routes answer 503 without Supabase. → server-smoke "no Supabase" block.
4. **Unlimited paid proxy calls; `voiceId` path injection.** → No limits, and `voiceId` was interpolated into the URL. → Sliding-window limits (40 chat and 60 speech requests per minute), size caps, and a strict `voiceId` format. → server-smoke 413, limit and `Retry-After`, voiceId 400.
5. **Fabricated skill scores** (see §1). → Placeholder 5s in Debate, Cold Open and Voice. → Scores are normalised; a skill is stored only if it was measured. Legacy placeholders are ignored on load. → browser-flows "unmeasured skills are never shown or saved" ✔.
6. **Signing out left the previous account's data.** → In-memory state survived sign-out. → Sign-out reloads to a clean signed-out app. → Checked in the browser during development; no automated check.
7. **Loading data overwrote cloud settings.** → `saveBriefing` ran mid-load. → Loading no longer saves. → Code review plus the existing ui-smoke persistence checks.
8. **Voice sessions were scored twice and leaked the microphone.** → End was re-entrant; the probe stream was never stopped; cancellation was ignored after awaits. → End claims the session synchronously, stops the stream, and honours cancellation. → Code review; live voice is untestable here (§11).
9. **Cold Open swapped the speakers.** → Turns were labelled by index parity. → Message roles are used instead. → Code review.
10. **Score caps could be bypassed.** → Per-session counters reset on reload, and a string `"9"` skipped the first-exchange cap. → Persisted counts; scores are normalised before the caps run. → browser-flows "string scores are capped" ✔.
11. **Warmup couldn't be retried after an AI error.** → `answered` stayed true. → It resets on failure. → browser-flows failure flows.
12. **Clear History came back after a reload.** → There was no server delete. → `DELETE /api/user/sessions`, scoped to the signed-in user. → server-smoke.
13. **The Real-Time camera stayed on.** → Switching sub-tabs didn't stop it. → Leaving Real-Time stops it. → Code review.

### Medium / low

14. Debate XP was NaN, and displayed XP differed from awarded XP: XP now uses only the skills that were scored. browser-flows ✔.
15. AI JSON shape was unchecked: `normalizeAnalysis` / `normalizeScores` run before any state changes. A `null` composite now falls back to the computed score instead of 0 (found by the reviewer).
16. Streak timezone key mismatch: it now uses `tzDateKey` throughout. browser-flows streak check.
17. Debate and Cold Open start failures left the live screen up: browser-flows ✔.
18. The debate opponent wasn't told the user's side: the side is now in the opponent's prompt.
19. Sign-in aborted when the profile fetch failed: `ensureProfile` retries and never throws. entry-smoke.
20. Contact email HTML injection: every field is escaped and validated. server-smoke.
21. A toast's timer could cut the next toast short: timers restart.
22. iOS zoomed into inputs smaller than 16px: there is now a 16px floor on touch layouts. Caught by mobile-ui-smoke.
23. Downloads were revoked before saving: the object URL is kept for 60s.
24. Overlapping question audio: browser-flows ✔.
25. The Cold Open category state broke for assistive tech (found by the reviewer): browser-flows ✔.
26. Back disappeared mid-flow (found by the reviewer): browser-flows ✔.
27. Landing overlay after Back (bfcache): cleared on `pageshow`. **Not reproduced.** Headless Chromium doesn't restore from bfcache here, so the old code passes the same check. Verify in Safari.

## 5. Performance

Measured locally in Chromium on the home page, signed in as a guest, after 2.5s settle and 3s idle. Each figure is the average of 3 runs. The `main` front-end was served by this branch's `server.js`, because `main`'s server needs an ElevenLabs key.

| Metric | `main` | this branch |
| --- | --- | --- |
| Running animations | 23 | 8 |
| Main-thread task time while idle (3s) | ~445 ms | ~204 ms |
| Layout passes while idle (3s) | 180 | 0 |
| Style recalculations while idle (3s) | ~180 | ~180 |
| Local CSS + JS + HTML, gzipped | 254 KB | 268 KB (+5.5%) |

- Retiring the plasma layer removed most of the constant motion.
- Font `@import` chains, which blocked rendering, are gone.
- The new layer is larger than the plasma layer it replaced (17 KB against 10 KB gzipped). It restates components that older layers still define. Removing the dead rules from `studio-concept` / `studio-connected` / `studio-sharp` would cut this, but it was out of scope for a safe pass.
- One style recalculation per frame remains. It comes from an animation still running on the overview. It's worth finding.
- These are local measurements, not field data. Lighthouse and Core Web Vitals on the deployed site were not measured.

## 6. Accessibility

`scripts/a11y-scan.cjs` scans 24 views with axe-core against WCAG 2.2 A/AA: landing, sign-in and ten app pages, each at 1440px and 390px. It found 10 violations on the previous code and finds none now, apart from one reviewed exception.

Fixed:

- Contrast of 2.6–4.4:1 on muted text.
- Two selects with no accessible name; 13 labels are now tied to their controls.
- The account button had no name on mobile.
- Earlier commits also:
  - made scenario, side and situation pickers radio groups operable by keyboard;
  - made auth links real buttons;
  - added a live region to toasts;
  - return focus when the report dialog closes, and Escape closes it;
  - respect reduced motion (CSS and `body.reducemotion`);
  - give the microphone toggles accessible names.

Reviewed exception: `label-content-name-mismatch` on the account button. axe counts the avatar initial, which is `aria-hidden`. The accessible name "<account> Account and settings" contains the visible account name.

Automated scans catch a fraction of issues. Screen-reader passes with VoiceOver on iOS and macOS were not done.

## 7. Architecture

- **Server (`server.js`).**
  - Optional clients.
  - An async error wrapper and JSON 404/error handler.
  - Server-owned fields on writes.
  - Validation and limits.
  - `RATE_LIMIT_TRUSTED_HOPS` keys the limiter on the address the nearest trusted proxy appended. It is opt-in; see §10.
  - Speech speed mapping.

  Every original route is kept with its authentication; the preservation script checks this.
- **Front end.**
  - The script stays inline in `public/index.html`. I didn't split it into modules: it is 13k lines with global coupling, and the native shell loads it remotely.
  - Shared helpers replace duplicated logic: `normalizeScores`, `normalizeAnalysis`, `presentSkillScores`, `calcSessionScore`, `sessionDisplayScore`, `recordSkillScores`, `measuredOnly`.
  - `public/studio-ui.js` owns navigation history and Back.
- **CSS.** Five layers load in a fixed order, and `conver-ds.css` loads last. It wins with `html body` prefixes, `!important` and `:not(#_)`. That is heavy-handed but predictable. The long-term fix is to delete the older layers once nothing depends on them.
- No dependency, lockfile, Capacitor, Codemagic or iOS native change. No database migration.

## 8. Testing

All of these pass on the final commit:

| Suite | Result |
| --- | --- |
| `verify-ui-preservation.py` | 71 checks |
| `entry-smoke.cjs` | 12 checks (+ iOS shell cases) |
| `server-smoke.cjs` (new) | 28 checks |
| `ui-smoke.cjs` | 115 checks, 0 failing |
| `mobile-ui-smoke.cjs` | 70 checks |
| `sharp-ui-smoke.cjs`, `landing-smoke.cjs` | pass |
| `browser-flows.cjs` (new, Chromium) | 15 checks |
| `a11y-scan.cjs` (new, axe-core) | 24 views, no violations |
| Syntax: inline script, `server.js`, `studio-ui.js`, `studio-landing.js`; `git diff --check` | clean |

**Mutation-tested.** These checks were confirmed to fail on the old code:

- session ownership;
- the speech-speed mapping;
- the `TRUSTED_HOPS` spoof;
- unmeasured skills;
- string caps;
- question audio;
- Back mid-flow;
- Cold Open radios;
- the a11y scan;
- removing `requireAuth` or renaming an ID (preservation).

**Assertions changed, and why.** None was weakened to get a pass.

- `studio-sharp.css?v=3` pins (landing, ui-smoke) were stale before this work, and both suites failed at baseline. They now require the stylesheet and its order, not a version string.
- Cold Open `aria-pressed` became radio semantics (`aria-checked`, exactly one selected).
- The Question Bank check asserted the retired pill markup. It now asserts each row against `QUESTION_BANK`.
- entry-smoke supplies `ensureProfile()`, which `initAuth` now calls. The assertion is unchanged.
- The preservation script was byte-equality against the baseline. It now checks invariants: nothing removed, auth kept, dependencies and native config unchanged. The pinned auth-entry block is updated for the iOS change, with a comment explaining why.

**Network safety.** Tests never contact third parties. `scripts/fixtures/server-stubs.cjs` replaces the Supabase, node-fetch and ElevenLabs SDKs and refuses non-local `fetch`. The browser suites boot the server with no keys and supply the AI reply as a fixture only where a flow needs one.

## 9. Visual comparisons

The images are in `docs/refinement/<view>-<width>.jpg`, before on the left and after on the right: landing, auth, home, practice, debate, qbank, voice, coldopen, warmup, insights, history and settings, each at 1440px and 390px. The full baseline set, all 34 views captured before any change (compressed copies of the original PNGs), is in `docs/refinement/baseline/`. Live Cold Open, live Debate and onboarding were reviewed during the work, but there is no "before" capture to pair them with.

## 10. Decisions

- **Keep the identity, remove decoration.** Pearl, olive and copper stay. Gradients, glows, banner art and badges go.
- **Rate-limit key default unchanged.** The independent reviewer suggested keying on the socket address by default. Behind Render's proxy, every user would then share one address, giving a single 40-per-minute bucket for the whole site. The default keeps the old left-most `X-Forwarded-For`, which a client can forge. `RATE_LIMIT_TRUSTED_HOPS` fixes it once the proxy depth is confirmed.
- **Guest voice persona (backlog #18) left as is.** The guest token endpoint ignores the client's mode and prompt and always uses the friendly coach. So a guest's debate opponent or Cold Open character is "Blaze". That is a security boundary: an unauthenticated caller must not choose the agent's prompt. Doing it properly needs server-built prompts from an allowlist of modes and bounded parameters, and that can't be tested without live ElevenLabs.
- **Placeholder retry on save.** If the `sessions` table rejects null skill columns, the save retries once with the old placeholders and logs a warning. That keeps saves working until the schema allows nulls. Those rows are ignored on load.
- **No module split** of the inline script (see §7).

## 11. Remaining issues

- **#12: speech-to-text start/stop race.** `ScribeSTT.start()` awaits a token and a connection across three engines (Deepgram, ElevenLabs Scribe, Web Speech). A `stop()` during those awaits doesn't cancel the start, and late callbacks can still fire. Proposed fix: a generation counter incremented by `stop()` and checked after each await, closing any connection that arrives late. Not done because none of the engines can be exercised here.
- **#18: guest voice persona** (see §10).
- Older CSS layers still carry dead rules (see §5). One per-frame style recalculation on the overview.
- The landing bfcache fix is unverified in a bfcache-restoring browser.
- Voice sessions saved before this change may still hold placeholder 5s for storytelling and conciseness. Debate and Cold Open placeholders are filtered on load. Voice rows can't be told apart from real 5s.

## 12. Needs a human

1. **Check the ElevenLabs dashboard** for "Conver Speech Engine — …" engines created on 2026-12-16 (see §1).
2. **Set `ANTHROPIC_API_KEY`** in the cloud environment (Edit → environment variables), then run one real Practice analysis, a debate and a Cold Open end to end. Every AI call in this work was stubbed.
3. **Supabase:** confirm whether `sessions.storytelling` and `sessions.conciseness` allow null. If they do, the placeholder retry never fires. If not, consider allowing null. Sign up, verify, reset, sign in, save, reload and clear history against a staging project.
4. **Physical iPhone:** signed-out cold start (sign-in should appear and the splash hide), microphone and camera permissions, safe areas, keyboard resize, voice speed.
5. **ElevenLabs and Deepgram voice flows** were deliberately never exercised. Test them on staging.
6. **Set `RATE_LIMIT_TRUSTED_HOPS`** once Render's proxy depth is confirmed (usually 1). Then check that two clients get separate budgets.
7. **Owner-stated claims** in the copy still need confirming as true: "Response time: typically within 24-48 hours" and "link expires in 24 hours".
8. Review the branch and merge it through your usual process. Deployment wasn't touched.

## 13. How to run and review

The test commands, the one-time setup for test-only tools, and the optional environment variables are in `README.md` under **Tests** and **Configuration**. Quick start:

```bash
npm install && npm start
```

Open `http://localhost:3000/app?auth=signin` and choose guest. With no keys, practice analysis explains that the AI is unavailable, which is the honest behaviour.

Review order: `server.js` (security), then `public/index.html` scoring helpers (`normalizeScores` → `recordSkillScores`), `public/studio-ui.js` (navigation), `public/conver-ds.css` (design system), and `docs/refinement/` for visuals. `CONVER_REFINEMENT_PROGRESS.md` has the backlog and phase log.
