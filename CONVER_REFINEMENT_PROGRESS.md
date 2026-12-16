# Conver refinement — progress log

Working branch: `claude/quirky-cori-vukvbf` (pushed; no PR, no deploy).
Resume here if the session is interrupted.

## Environment notes
- Server runs locally without keys: `env -u ANTHROPIC_BASE_URL -u ELEVENLABS_API_KEY PORT=3100 node server.js`
  (ElevenLabs is deliberately never called — the user asked that no voices be provisioned.)
- No Anthropic key or Supabase credentials available to the app in this session. AI and account
  flows are verified with stubbed `/api/*` responses in Playwright only.
- CDN hosts (jsdelivr, cdnjs) are blocked; `scripts/browser-harness.cjs` serves the same libraries
  from a local npm install (`CONVER_LIB_DIR`).
- Test-only deps live outside the repo: `npm install --prefix <dir> jsdom@30.0.1 css-tree css-mediaquery
  lottie-web@5.12.2 @elevenlabs/client @supabase/supabase-js@2 @mediapipe/face_mesh @mediapipe/camera_utils
  @mediapipe/control_utils`, then `NODE_PATH=<dir>/node_modules:$(npm root -g)`.

## Phase status
- [x] Phase 0 preflight & baseline (screenshots in `scratch/before/`, untracked)
- [x] Server boot/authz fixes (commit 2334ae1)
- [x] Design system layer `public/conver-ds.css`; plasma layer retired (commit 5fc83e0)
- [x] Page-by-page visual polish (app, onboarding, live voice screens, public site)
- [x] Functional bug backlog: all fixed except #12 and #18 (documented in the report)
- [x] Tests updated with documented reasons; new server, browser-journey and a11y suites
- [x] Independent critique pass: 4 findings + 1 minor; 4 fixed, 1 kept by decision (rate-limit default)
- [x] Final report `CONVER_REFINEMENT_REPORT.md`

## Current test state (all passing, commit e0bbdd5 and later)
- verify-ui-preservation 71 · entry-smoke 12 · server-smoke 28 · ui-smoke 0 failing · mobile-ui-smoke 70
- sharp-ui-smoke, landing-smoke pass · browser-flows 15 · a11y-scan 24 views, no violations (1 reviewed exception)

## Baseline (pre-existing) test state
- mobile-ui-smoke: 70 pass. sharp-ui-smoke: pass. entry-smoke: 12 pass. verify-ui-preservation: 37 pass.
- ui-smoke: 1 failing check ("Precision stylesheet missing" — stale `v=3` expectation).
- landing-smoke: assertion error (same stale `studio-sharp.css?v=3` expectation).

## Functional bug backlog (from audit; verify each before fixing)
Critical/High
1. /api/chat and /api/speak unauthenticated paid proxies; /api/speak voiceId path injection.
2. XSS via innerHTML of AI output / user text (renderResults, openReport, scoreVoiceSession, scoreDebate,
   endColdOpen, RT debrief, coach notes, briefing, history onclick JSON).
3. signOut does not reset in-memory state → next account inherits data.
4. loadUserData triggers saveUserData mid-load (via saveBriefing) and overwrites cloud settings.
5. endVoiceNativeSession re-entrancy → double scoring.
6. SpeechEngineSession leaks getUserMedia stream; stop during start leaves orphan conversation.
7. Cold Open scoring labels turns by index; speakers swapped.
8. Unreachable score caps (debate < 5 exchanges; practice/warmup in-memory counters).
9. Warmup voice cannot retry after AI error (answered stays true).
10. Clear History not persisted (no DELETE endpoint).
11. Real-Time camera keeps running when switching Practice sub-tabs.
12. ScribeSTT start/stop race, stale callbacks.
Medium: 13 debate XP NaN, 14 displayed vs awarded XP, 15 blank submissions inflate stats,
16 AI JSON shape unchecked, 17 onboarding overwrites settings / scenario mapping, 18 guest token ignores mode,
19 streak timezone key mismatch, 20 RT start failure leaks camera, 21 warmup continues after End,
22 debate/cold-open start failure leaves live screen, 23 debate side not told to opponent,
24 sign-in aborts on profile fetch failure, 25 daily challenge marked done early.
Low: 26 landing overlay after bfcache, 27 blob URL revoked early, 28 overlapping question audio,
29 contact email HTML injection, 30 debate side reset, 31 voice speed ignored, 32 toast timer, 33 email in onclick.

## Design decisions
- Keep the existing pearl / olive / copper identity; remove decoration rather than restyle it.
- One font family (Geist) for UI, Geist Mono for tiny overlines, Instrument Serif only for the
  overview's display headlines.
- Radii 6/8/12/16; one panel style; one selectable-card style; one segmented-tab style.
- Header back button only on non-primary pages (Settings, Help) and mid-flow exits.
