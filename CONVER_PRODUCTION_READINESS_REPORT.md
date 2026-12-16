# Conver — production readiness report

Date: 2026-12-16 · Branch: `claude/quirky-cori-vukvbf` (not merged, not deployed)
Companion files:
- [CONVER_PRODUCTION_PROGRESS.md](CONVER_PRODUCTION_PROGRESS.md): the human checklist and phase log;
- [docs/](docs/): architecture, deployment, security, speech engine, iOS, legal.

## Release classification

**Ready for isolated staging. Not ready for production.**

The code on this branch passes every automated check, and it is built to run
against a separate staging project. Production is blocked by things outside
the code:

1. **The production Supabase project does not resolve.** Accounts and data
   are down today, whichever code is deployed.
2. **Production calls a retired model.** The live deploy is still on
   `claude-sonnet-4-5`. This branch fixes that, but only once it is deployed
   with a working `ANTHROPIC_API_KEY`.
3. **Migration `0003` must be applied before deploying.** It makes the
   unmeasured skill scores nullable. Without it, Cold Open sessions cannot be
   saved: the app no longer invents placeholder scores.
4. **No live end-to-end verification has been possible.** There is no
   Anthropic key, no reachable Supabase project, and ElevenLabs contact was
   not authorised.
5. **Legal sign-off.** The policies now describe the real data flows. The
   open decisions are in `docs/LEGAL_REVIEW_NOTES.md`.

Once items 1–3 and 5 are done, and the staging smoke list in
`docs/DEPLOYMENT.md` passes on staging, the next step is **controlled beta**.
After the iPhone checklist, the step after that is **production**.

## Integration matrix

| Service | Configured (in this code) | Mock-tested | Live-tested | Release-ready | Remaining actions |
| --- | --- | --- | --- | --- | --- |
| Anthropic (feedback, coach replies, voice replies) | Yes: `lib/ai.js`, model and effort from env | Yes: 13+ checks against a local fake API, covering errors, timeouts, budget, refusals, streaming and abort | **No**: no key in this environment | After one live call | Set `ANTHROPIC_API_KEY` in Render (checklist 2). Choose the model and budget (14). For a live check here, add the key to this cloud environment (3). |
| Supabase Auth | Yes: per-environment via `/api/config.js` | Yes: sign-in and recovery limits, recovery redirect, reset form, expired link, deletion | **No**: the project does not resolve | No | Restore or recreate the project (1). Set Redirect URLs (16). |
| Supabase database | Yes: `supabase/migrations` | Yes: real PostgreSQL 16 with RLS, constraints, counter, cascade, legacy data (`npm run test:db`) | **No** | No | Compare with `verify_schema.sql`, then apply to staging and production (15). |
| ElevenLabs TTS | Yes | Yes: stubbed endpoint, timeout, 503 when unconfigured | No (contact not authorised) | Code-reviewed | One controlled live check, if authorised (6). |
| ElevenLabs Scribe STT | Yes: token route | Yes: token route, stubbed; browser lifecycle tested with fakes | No | Code-reviewed | Device test (11). |
| ElevenLabs Speech Engine | Yes: discover-only, explicit provisioning script | Yes: real SDK class with network methods stubbed; JWT, sessions, quotas, guest persona, shutdown | No | No | Review the 2026-12-16 resources (7). Create staging engines only if wanted, through the script. |
| Deepgram STT | Yes: temporary keys, TTL from config | Yes: stubbed token route, limits and timeouts | No | Code-reviewed | Decide on model-improvement opt-out (17). Device test (11). |
| Resend (contact) | Yes: sender and recipient from env | Yes: validation, honeypot, limiter, error handling | No | No | Verify a sending domain, then set `CONTACT_FROM_EMAIL` (9). |
| Render hosting | Yes: `/healthz`, `/readyz`, graceful shutdown, JSON logs | Yes: health, readiness, shutdown tests | Read-only API inspection only | After first deploy | Health-check path (10). Client-IP depth from `client_ip_shape` (8). |
| jsDelivr (pinned libraries) | Yes: exact versions | Yes: tests serve the same versions locally | No (host blocked here) | Pinned; SRI pending | Allow `cdn.jsdelivr.net` here, then run `scripts/cdn-integrity.cjs --fetch --write` (4). |
| GitHub Actions CI | Yes: `.github/workflows/ci.yml` | n/a | **Yes**: runs on this branch with no secrets and outbound traffic blocked | Yes | None |
| iOS (Capacitor shell) | Audited | Web side: mobile layout and journeys in Chromium | No (no device or build) | No | Device checklist; add privacy manifest; check that `cap sync` pulls Capacitor 8.7.1 (11). |

## Workflow verification

Four categories, kept apart:
- **verified live**: run against the real service;
- **verified isolated**: run end-to-end against local stand-ins (a fake
  Anthropic API, stubbed Supabase and ElevenLabs clients, a disposable
  PostgreSQL, real Chromium);
- **code-reviewed**: read, with nothing executed end-to-end;
- **unverified**: no evidence yet.

| # | Workflow | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Landing page loads, links work | Verified isolated | landing-smoke, a11y-scan |
| 2 | Enter as guest | Verified isolated | browser-flows, entry-smoke |
| 3 | Sign up and verify email | Verified isolated (server route and redirect); verification email is unverified | api-integration, entry-smoke |
| 4 | Sign in / sign out | Verified isolated | server-smoke, entry-smoke |
| 5 | Forgot password → new password | Verified isolated | auth-flows |
| 6 | Expired email link | Verified isolated | auth-flows |
| 7 | Written practice feedback | Verified isolated (fake AI reply) | browser-flows, api-integration |
| 8 | Spoken answer → transcript | Verified isolated for start/stop and fallbacks (fake providers); real audio is unverified | stt-lifecycle-test |
| 9 | Live voice session (member) | Verified isolated (server side, fake engine) | api-integration |
| 10 | Live voice session (guest) with persona and quota | Verified isolated | api-integration |
| 11 | Debate | Verified isolated (start/failure paths, round limits) | browser-flows, api-integration |
| 12 | Cold Open | Verified isolated (start/failure paths) | browser-flows |
| 13 | Session saved once, even on retry | Verified isolated | auth-flows, db-verify |
| 14 | History list and clear history | Verified isolated | server-smoke, ui-smoke |
| 15 | Stats sync across devices | Verified isolated (server rules; no second device) | server-smoke |
| 16 | Data export | Verified isolated | auth-flows, api-integration |
| 17 | Account deletion | Verified isolated (stubbed auth admin; real cascade in PostgreSQL) | auth-flows, api-integration, db-verify |
| 18 | Cross-account isolation | Verified isolated (API and database) | server-smoke, db-verify |
| 19 | Contact form | Verified isolated (stubbed Resend) | server-smoke, api-integration |
| 20 | Rate limits and quotas, including forged headers | Verified isolated | api-integration |
| 21 | Provider outage → clear message, app keeps working | Verified isolated | api-integration, browser-flows |
| 22 | Deploy and graceful shutdown | Verified isolated (SIGTERM) | api-integration |
| 23 | Real-time camera practice | Code-reviewed | — |
| 24 | iOS app launch, microphone, silent switch | Unverified | `docs/IOS_RELEASE_CHECKLIST.md` |

Nothing is "verified live". No mocked result is presented as a live result.

## What changed in Phase II (summary)

See `CONVER_PRODUCTION_PROGRESS.md` → Completed for the per-phase list. In
short:

- **Safety**: the server no longer creates ElevenLabs resources at
  start-up.
- **AI**: AI calls are configurable and resilient.
- **Data**: the database is version-controlled and protected by row level
  security, and saves are idempotent.
- **Accounts**: real password recovery, export and deletion.
- **Security**: rate limits key on a non-forgeable client address. The
  dependency audit is clean of high and critical findings.
- **Process**: CI runs everything offline, and documentation covers
  operation, deployment and rollback.

## Known residual risks

Explained in `docs/SECURITY.md`:
1. the CSP needs `'unsafe-inline'`;
2. limits and sessions are in memory (one instance only);
3. existing engines may allow a first-message override;
4. the page falls back to the production Supabase project if
   `/api/config.js` fails;
5. SRI is pending;
6. Deepgram may retain audio unless requests opt out.

Two further limitations:
- If a Deepgram socket closes unexpectedly, the microphone state stays
  "listening" until the user stops it. This matches the old behaviour.
- `npm audit` still reports 2 moderate findings in Capacitor CLI build tooling
  (glob/minimatch). They do not affect the running server.
