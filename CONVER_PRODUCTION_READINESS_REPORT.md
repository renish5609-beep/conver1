# Conver — production readiness report

Date: 2026-12-17 (first written 2026-12-16)
Branch: `claude/quirky-cori-vukvbf`. It is not merged and not deployed, and there is no pull request.

Companion files:
- [CONVER_PRODUCTION_PROGRESS.md](CONVER_PRODUCTION_PROGRESS.md): the human checklist and the phase log.
- [docs/](docs/): architecture, deployment, security, speech engine, iOS and legal notes.

## 1. Executive summary

**Recommendation: ready for isolated staging. Not ready for production.**

The branch passes every automated check, both locally and in GitHub Actions. Those checks run offline against stand-ins:
- a fake Anthropic API;
- stubbed Supabase and ElevenLabs clients;
- a disposable PostgreSQL 16;
- real Chromium.

**No integration has been verified live.** This environment has no Anthropic key, the production Supabase project does not resolve, and ElevenLabs contact was not authorised.

Production is broken today in two ways that this branch cannot fix by itself:

1. **The production Supabase host does not resolve.** Sign-in, sync and stats are down, whatever code is deployed.
2. **Production calls `claude-sonnet-4-5`, which was retired on 2026-11-30.** Every AI feature fails. The branch makes the model configurable and defaults to a current one. That only helps once the branch is deployed with a working key.

What Phase II changed:
- The server no longer creates ElevenLabs resources on boot.
- AI calls have timeouts, retries, fallbacks and a daily budget.
- The database is version-controlled and has row-level security (RLS).
- Saves are idempotent: a retried save is stored once.
- Accounts have real password recovery, export and deletion.
- Rate limits key on a client address that the client cannot forge.
- Third-party scripts are pinned to exact versions and checked with Subresource Integrity (SRI).
- CI runs the whole suite with outbound network traffic blocked.

## 2. Phase I preservation

Phase I ended at `4db512b`. Its work is intact.

`scripts/verify-ui-preservation.py` passes **72 checks**:
- No original element ID, inline handler, form field or function was removed.
- Every API route keeps its authentication.
- The stylesheet layers load once and in order.

Four of its checks were narrowed on purpose. Each one now allows only the specific change below, and each is documented in the script:
- The new `/api/config.js` script is allowed.
- CDN URLs are compared without their version numbers, because they are now pinned. The unused lottie and legacy `@11labs` bundles were removed.
- `package.json` keeps its major dependency versions. Only the unused `cors` and `nodemailer` were removed, and the lockfile stays in step.
- `Info.plist` may change only the camera purpose string.

Every Phase I suite still passes, and none was changed in purpose:
- ui-smoke: 115/115;
- entry: 12;
- landing and sharp UI;
- mobile QA: 70;
- browser-flows and the accessibility scan.

The design system (`conver-ds.css`) is unchanged. So is Phase I's rule that only measured skills are scored. The new UI uses the existing design tokens: the new-password view and the delete-account dialog. Both pass the axe accessibility scan.

## 3. Functional improvements

- **Password recovery.**
  - A reset link opens a new-password form. The password needs at least 8 characters, and both entries must match.
  - The user is then signed in.
  - An expired or already-used link explains what happened.
- **Account deletion.**
  - The user types DELETE in a dialog to confirm.
  - That calls `DELETE /api/user/account`, which removes the user's rows and their auth user, then signs out.
  - Before this, "delete" only cleared local data.
- **Data export.** Signed-in users download the server's complete copy: profile, stats and every session.
- **Saving sessions.**
  - Each session has a stable `client_id`, so a retry or a double tap stores it once.
  - A save retries on server errors (5xx), rate limits (429) and network errors.
  - The user sees a message if a save finally fails.
  - The fallback that re-sent placeholder scores of 5 is gone.
- **Syncing stats.**
  - The server accepts only the columns the app writes.
  - Counters must be non-negative integers.
  - A stale browser tab cannot lower XP, the session count or the same-day streak.
- **Speech.**
  - The race between starting and stopping recognition (#12) is fixed.
  - Guest live voice uses a persona that the server builds from allowlists, with quotas (#18).
- **Performance.**
  - The streak chip on the overview animated a glow (`box-shadow`) forever. That forced the browser to recalculate styles on every frame: 180 times in 3 seconds while idle.
  - The glow is now a separate layer that only fades in and out, which the browser handles cheaply: 19 times in 3 seconds.
  - A regression check stops the old pattern from coming back.
- **Per-environment configuration.** `/api/config.js` supplies the Supabase URL, the public anon key and the auth redirect URL. Staging and production can therefore use separate Supabase projects. A deployment with no Supabase shows accounts as unavailable instead of reaching another environment's project.
- **Score reveal.** The count-up on a new score could flash a negative number on its first frame. Progress is now clamped.

## 4. Security improvements

| Area | Change | Evidence |
| --- | --- | --- |
| Provider safety | Speech Engine startup only looks up existing resources. Creating them is an explicit script that runs as a dry run first. Each environment has its own naming namespace. | provision-script-test, api-integration |
| Client IP | Taken from a configured position in the proxy header that the client cannot forge. Startup logs the shape of the header, so the proxy depth is measured, not assumed. IPv6 clients are grouped by /64. | api-integration |
| Limits | Every public route; the AI budget; guest quotas; a honeypot on the contact form | api-integration, server-smoke |
| Authorization | The server always sets `user_id` itself and filters rows per user. RLS policies (`*_own`) back this up in the database. The stats route has a column allowlist. | server-smoke, db-verify |
| Deleted accounts | A save still in flight after deletion cannot recreate data. The database rejects it because the user no longer exists in `auth.users`. That includes the server's step that re-creates a missing profile. | db-verify |
| XSS | Names are now escaped in the voice and companion logs, in addition to Phase I's fixes | lint, ui-smoke |
| Headers | HSTS, nosniff, frame-ancestors, referrer policy and permissions policy. The Content Security Policy (CSP) is in report-only mode. A script checks that it covers every third-party origin the pages load. | api-integration, check-csp-origins |
| Supply chain | Exact CDN versions with sha384 SRI hashes; the CDN files were checked byte-for-byte against the npm packages. `npm audit` went from 16 findings (3 critical) to 2 moderate, both in Capacitor build tooling that does not ship. CI fails on any high or critical finding. | cdn-integrity, CI |
| Secrets | Logs no longer show token prefixes. Diagnostics redact values. The lint step scans for credential patterns. `.gitignore` covers key and signing files. | lint, `npm run config:check` |
| Policies | The privacy, terms, cookies and support pages describe the real providers and their retention, taken from the providers' own docs | `docs/LEGAL_REVIEW_NOTES.md` |

Residual risks, explained in `docs/SECURITY.md`:
1. The CSP needs `'unsafe-inline'`, because the page has about 190 inline handlers.
2. Rate limits and sessions are held in memory, so only one server instance is safe.
3. Existing speech engines may let a client override the first message.
4. Only if `/api/config.js` fails to load at all does the page fall back to the production Supabase project. A deployment whose config has no Supabase now gets an inert client instead.
5. Deepgram may keep audio unless requests opt out.

## 5. Database engineering

The migrations in `supabase/migrations/`:

| File | What it does |
| --- | --- |
| `0100` | Baseline schema |
| `0200` | RLS and the access policies |
| `0300` | Makes `storytelling` and `conciseness` nullable. Adds `client_id`, with a format check and one row per `(user_id, client_id)`. |
| `0400` | `increment_stat`, an atomic counter that only the server's `service_role` can call. It drops an older version first, because production has one the anonymous role can run. |
| `production_apply.sql` | Generated from the four files: one transaction, one paste. Lint fails if it drifts. |

`scripts/db-verify.cjs` runs **14 checks** on a disposable PostgreSQL 16. It refuses any `DATABASE_URL` that is not local.

The checks were mutation-tested: removing the RLS migration fails 5 of them, and removing `0300` fails 3. They cover:
- applying the migrations, then applying them again;
- running the read-only `verify_schema.sql`;
- users reach only their own rows and cannot delete anyone else's;
- the anonymous role sees nothing;
- scores stay between 0 and 10, and skills that were not measured are stored as NULL;
- `client_id` makes a retried save a no-op;
- the counter stays correct under concurrent updates;
- deleting a user removes their data, and nothing can recreate it afterwards;
- an old-style database keeps its historical scores of 5 when migrated;
- an older, anon-executable `increment_stat` with another return type is replaced and locked to the service role;
- `production_apply.sql` brings a database shaped like production up to date, and a second run is harmless;
- if its last migration fails, the first three are rolled back too. Taking out the transaction makes this check fail.

**Production, read-only (2026-12-17, after the restore).** `npm run supabase:check` and anon-key GETs with `limit=0`:
- Auth is up. Email sign-in is on, with confirmation required.
- The anonymous role sees 0 rows in `profiles`, `user_stats` and `sessions`.
- Every column the code uses exists, except `sessions.client_id`. So 0300 is not applied.
- `increment_stat` exists and the **anonymous role may execute it**. A GET on the RPC endpoint runs in a read-only transaction, which stopped the write. Anyone with the public key can call it with a POST. Whether that call could write depends on the function's definition, which `verify_schema.sql` shows. 0400 removes the grant.
- **GitHub sign-in is on**, though the app offers only email.
- Whether `storytelling` and `conciseness` accept NULL can't be seen with the anon key. `verify_schema.sql` shows it.

Nothing was written to production. No migration has been applied there.

## 6. Integration status matrix

| Service | Configured | Mock-tested | Live-tested | Release-ready | Remaining actions |
| --- | --- | --- | --- | --- | --- |
| Anthropic (feedback, coach and voice replies) | Yes: `lib/ai.js`; model and effort come from env vars | Yes: 13+ checks against a local fake API (errors, timeouts, budget, refusals, streaming, abort), plus the live-test harness run end to end against a fake-backed target | **No**: the harness is ready but not run | After `npm run test:live:ai -- --target <staging>` passes | Staging service with its own key, then the live test (3, `docs/ANTHROPIC_LIVE_TEST.md`); production key when the branch ships (2); model and budget (14) |
| Supabase Auth | Yes: per environment via `/api/config.js`; a deployment without Supabase gets an inert client, never production's project | Yes: sign-in and recovery limits, redirect, reset form, expired link, deletion, no-Supabase deployment | **Partly** (2026-12-17): restored, `ACTIVE_HEALTHY`; Auth health and settings read live. No sign-up or email tested | No | Turn off GitHub sign-in (20); redirect URLs (16); custom SMTP (18); a disposable-account test (staging, 5) |
| Supabase database | Yes: `supabase/migrations`, `production_apply.sql` | Yes: real PostgreSQL 16 with RLS, including a production-shaped database (14 checks); `supabase:check` against a fake project (9 checks) | **Read-only only** (2026-12-17): RLS holds; 0300 missing; anon can run `increment_stat` | No | Backup, `verify_schema.sql`, then `production_apply.sql` (15), then `npm run supabase:check` |
| ElevenLabs text-to-speech | Yes | Yes: stubbed endpoint; timeout; 503 when not configured | No (not authorised) | Code-reviewed | One controlled live check, if you authorise it (6) |
| ElevenLabs Scribe speech-to-text | Yes: token route | Yes: route stubbed; browser lifecycle tested with fakes | No | Code-reviewed | Device test (11) |
| ElevenLabs Speech Engine | Yes: lookup only at startup, plus an explicit provisioning script | Yes: the real SDK class with its network methods stubbed (JWT, sessions, quotas, guest persona, shutdown) | No | No | Review the resources created 2026-12-16 (7) |
| Deepgram speech-to-text | Yes: temporary keys, with lifetime from config | Yes: stubbed token route, limits, timeouts | No | Code-reviewed | Decide on the model-improvement opt-out (17); device test (11) |
| Resend (contact form) | Yes: sender and recipient from env vars | Yes: validation, honeypot, limiter, errors | No | No | Verify a sending domain; set `CONTACT_FROM_EMAIL` (9) |
| Render hosting | Yes: `/healthz`, `/readyz`, graceful shutdown, JSON logs | Yes: health, readiness, shutdown | Read-only API inspection only | After the first deploy | Health-check path (10); client-IP depth (8) |
| jsDelivr (pinned scripts) | Yes: exact versions plus SRI | Yes: tests serve the same bytes, checked against the hashes | **Yes** for integrity: hashes computed from the live CDN and matched to the npm packages | Yes | None |
| GitHub Actions CI | Yes: `.github/workflows/ci.yml` | n/a | **Yes**: green on this branch, with no secrets and outbound traffic blocked | Yes | Optional: require it on `main` |
| iOS (Capacitor shell) | Audited | Web side only: mobile layout and journeys in Chromium | No (no device, no build) | No | Device checklist; privacy manifest; `cap sync` (11) |

## 7. Native readiness (iOS)

The full audit is in `docs/IOS_RELEASE_CHECKLIST.md`: 10 findings and a 15-step device checklist.

Done on this branch:
- Pages are served `no-cache`, so the app shell never runs a stale `/app`.
- The camera purpose string says what the camera is used for.
- `docs/ios/PrivacyInfo.xcprivacy` is ready as a template. It is not yet added to the Xcode target.

Not done, per your instruction: no builds, no TestFlight and no signing changes. The microphone permission, the silent switch, the keyboard and the splash screen need a physical iPhone.

## 8. Test results

`npm run check` was run in this container on 2026-12-17, and **all 21 commands pass**.

| Group | Suite | Result |
| --- | --- | --- |
| lint | Syntax and secret scan; CDN pins and SRI; CSP origins (15 third-party loads); production_apply.sql in step with the migrations; UI preservation | 5/5 (preservation: 72 checks) |
| unit | stt-lifecycle | 10 |
| unit | provision-script | 10 |
| unit | supabase-check (fake project) | 9 |
| integration | server-smoke | 29 |
| integration | api-integration | 52 |
| integration | ai-live-check safety (refusals) | 6 |
| db | db-verify (PostgreSQL 16) | 14 |
| e2e | ui-smoke | 115/115, 0 issues |
| e2e | entry | 12 |
| e2e | landing, sharp UI | pass |
| e2e | mobile QA | 70 |
| e2e | browser-flows | 17 |
| e2e | auth-flows | 8 |
| e2e | ai-live-check against a fake-backed target | 7 |
| accessibility | axe-core, WCAG 2.2 A/AA | 28 views, 0 violations |

The same suite runs in GitHub Actions (`ci.yml`), with outbound traffic sent to a dead proxy and the provider keys left empty. Runs 49914878507, 49915778627 and 49932910528 (the latest commit) passed. Run 49931108799 failed in the accessibility scan: CI caught the toast mid-fade under reduced motion, which was a real motion-preference bug. It is fixed in `conver-ds.css`.

Not run:
- any live call to Anthropic, ElevenLabs, Deepgram or Resend. Supabase was only read: Auth health and settings, plus anon-key REST probes that return no rows;
- a physical device;
- the deployed site.

### Workflow verification

Each workflow is in one of four categories:
- **verified live:** run against the real service;
- **verified isolated:** run end to end against local stand-ins;
- **code-reviewed:** read, but not run end to end;
- **unverified:** no evidence yet.

| # | Workflow | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Landing page loads, links work | Verified isolated | landing-smoke, a11y-scan |
| 2 | Enter as guest | Verified isolated | browser-flows, entry-smoke |
| 3 | Sign up and verify email | Verified isolated (route and redirect). The email itself is unverified. | api-integration, entry-smoke |
| 4 | Sign in and sign out | Verified isolated | server-smoke, entry-smoke |
| 5 | Forgot password, then set a new one | Verified isolated | auth-flows |
| 6 | Expired email link | Verified isolated | auth-flows |
| 7 | Written practice feedback | Verified isolated (fake AI reply) | browser-flows, api-integration |
| 8 | Spoken answer to transcript | Verified isolated for start, stop and fallbacks. Real audio is unverified. | stt-lifecycle |
| 9 | Live voice session (member) | Verified isolated (server side, fake engine) | api-integration |
| 10 | Live voice session (guest), with persona and quota | Verified isolated | api-integration |
| 11 | Debate | Verified isolated (start, failure, round limits) | browser-flows, api-integration |
| 12 | Cold Open | Verified isolated (start and failure) | browser-flows |
| 13 | Session saved once, even on retry | Verified isolated | auth-flows, db-verify |
| 14 | History list and clearing history | Verified isolated | server-smoke, ui-smoke |
| 15 | Stats sync across devices | Verified isolated (server rules only; no second device) | server-smoke |
| 16 | Data export | Verified isolated | auth-flows, api-integration |
| 17 | Account deletion | Verified isolated (stubbed auth admin; real cascade in PostgreSQL) | auth-flows, api-integration, db-verify |
| 18 | Isolation between accounts | Verified isolated (API and database) | server-smoke, db-verify |
| 19 | Contact form | Verified isolated (stubbed Resend) | server-smoke, api-integration |
| 20 | Rate limits and quotas, including forged headers | Verified isolated | api-integration |
| 21 | Provider outage shows a clear message and the app keeps working | Verified isolated | api-integration, browser-flows |
| 22 | Deploy and graceful shutdown | Verified isolated (SIGTERM) | api-integration |
| 23 | Real-time camera practice | Code-reviewed | — |
| 24 | iOS launch, microphone, silent switch | Unverified | `docs/IOS_RELEASE_CHECKLIST.md` |

None of the 24 is verified live. No mocked result is presented as a live one.

## 9. Deployment readiness

**Hosting map.** Diagrams are in `docs/ARCHITECTURE.md`.
- Render serves `conver.services` and `www`. It is on the free plan, runs one instance and auto-deploys `main`.
- Supabase handles accounts and data.
- jsDelivr and Google Fonts serve the front-end libraries and fonts.
- `vercel.json` is not the production host.

**Runbooks.** `docs/DEPLOYMENT.md` covers the staging recipe, release gates, deploying, rollback and troubleshooting.
- To roll back, use "Rollback" on the previous Render deploy.
- The migrations only add things, so the old code still runs against the new schema.

**Order of operations for this branch:**
1. Back up the database.
2. Apply the migrations, staging first.
3. Set the environment variables.
4. Deploy to staging and run the smoke list.
5. Merge to `main`, which deploys production.
6. Read the `client_ip_shape` log line and set the proxy depth.
7. Set the health-check path.

**Observability:**
- `/healthz`, a minimal liveness check;
- `/readyz`, per-component status with no secrets;
- JSON logs with request IDs;
- `/internal/metrics`, behind `METRICS_TOKEN`;
- graceful shutdown.

## 10. Remaining blockers

For production, in order:
1. Supabase is restored (checklist 1, done 2026-12-17). Still needed: custom SMTP (18), or real users never receive verification or reset emails, and GitHub sign-in turned off (20).
2. Put a new production key in Render with **Save only** (2). Production's current code calls the retired model, so the key helps only once this branch deploys.
3. Apply `supabase/production_apply.sql` before this code ships (15), after a backup and `verify_schema.sql`. Without `0300`, Cold Open sessions cannot be saved, because the app no longer invents placeholder scores. `0400` also closes the anonymous counter grant that production has today.
4. Add the Supabase redirect URLs (16).
5. Get legal sign-off (12).
6. Run the live AI test on staging (3, `docs/ANTHROPIC_LIVE_TEST.md`), and one live check of each other integration there (Phase 18).

Not done in code:
- **`!important` cleanup** is incomplete. The loaded layers hold about 1,900 of them. 1,174 are in `conver-ds.css`, which wins over the older layers this way, and 354 are in `studio-sharp.css`. Reducing them needs a cascade-layer refactor, checked view by view.
- **Phase 18 live end-to-end tests** are blocked on credentials. The Anthropic harness is ready to run against staging.
- **Persistent permissions** do not apply to a cloud session.
- **Deepgram:** if its connection closes unexpectedly, the microphone stays "listening" until the user stops it. This is the old behaviour.

## 11. Human intervention

The full table is in `CONVER_PRODUCTION_PROGRESS.md` → Human-intervention checklist. For each item it gives where to do it, why, how to verify it and whether a new session is needed. In short:

| # | Action | Needed for |
| --- | --- | --- |
| 1 | ~~Resume the Supabase project~~ Done 2026-12-17 (`ACTIVE_HEALTHY`) | Production |
| 2 | New production key in Render, Save only until the merge | Production |
| 3 | Staging Render service with its own key, then `npm run test:live:ai -- --target <staging>` (`docs/ANTHROPIC_LIVE_TEST.md`) | Live AI verification |
| 5 | Create a staging Supabase project | Live staging tests |
| 6 | Authorise one controlled ElevenLabs check | Live voice verification |
| 7 | Review ElevenLabs resources created 2026-12-16 | Closing the incident |
| 8 | Read `client_ip_shape`, then set `TRUSTED_PROXY_HOPS` | Production |
| 9 | Verify a sending domain in Resend | Contact form |
| 11 | Run the iPhone device pass and add the privacy manifest | App Store |
| 12 | Legal review, including the 18+ clause | Production |
| 15 | Backup, `verify_schema.sql`, then `supabase/production_apply.sql` (staging first if you have one) | Production |
| 16 | Add the Supabase redirect URLs | Production |
| 18 | Custom SMTP in Supabase Auth (Resend) | Production |
| 20 | Turn off GitHub sign-in in Supabase Auth (the app offers only email) | Production |
| 10, 13, 14, 17, 19 | Health-check path; a Render token scoped to Conver; model and budget; provider retention settings; delete the unused Gmail credentials from Render | Optional |

## 12. Release recommendation

**Ready for isolated staging.**

**To move to controlled beta:**
- checklist items 1–3, 5, 15 and 16 are done;
- the smoke list in `docs/DEPLOYMENT.md` passes on staging;
- one live call per integration is recorded as verified live.

**To move from beta to production:**
- legal sign-off (12);
- the client-IP depth is set (8);
- the Resend domain is verified (9);
- a week of beta logs shows no new errors.

**For the App Store,** separately: the iPhone checklist (11).

## Appendix A: proposed pull request

For your review. It has not been opened.

**Title:** Production hardening: safe provider startup, migrations with RLS, account lifecycle, offline CI

**Summary**
- **Speech Engine:** startup only looks up existing engines. Creating them is an explicit script that runs as a dry run first, with a separate namespace per environment.
- **AI:** calls go through `lib/ai.js`, with a configurable current model, timeouts, retries, server-side fallbacks and a daily budget. This replaces the retired `claude-sonnet-4-5`.
- **Database:** `supabase/migrations` add RLS, nullable scores for unmeasured skills, an idempotent `client_id` and an atomic counter. All of it is verified on a disposable PostgreSQL.
- **Accounts:** password recovery with a new-password form, real deletion and a full export.
- **Security:**
  - a client IP that cannot be forged;
  - limits on every route;
  - a column allowlist for stats;
  - CDN scripts pinned with SRI;
  - no high or critical `npm audit` findings;
  - escaping fixes.
- **Operations:** `/healthz`, `/readyz`, JSON logs, graceful shutdown, and docs for deploying, rolling back and staging.
- **CI:** `npm run check` runs in GitHub Actions with outbound traffic blocked.

**Required before merging:**
1. Supabase is restored.
2. The migrations are applied to production after a backup, with `0300` first.
3. `ANTHROPIC_API_KEY` is set in Render.
4. The Supabase redirect URLs are added.
5. The staging smoke list passes.

**Test plan:**
- Run `npm ci && npm run test:deps && npm run check` (21/21 pass).
- The CI run is green.
- On staging, run the smoke list in `docs/DEPLOYMENT.md` with a disposable account: sign up, practice, voice, export, delete.

**Rollback:** redeploy the previous Render build. The migrations only add things and work with the old code.

## Appendix B: release plan

1. **Staging**
   1. Create the staging Render service from this branch (`docs/ANTHROPIC_LIVE_TEST.md` §2) and run `npm run test:live:ai -- --target <staging>`.
   2. Add a staging Supabase project: migrations, Auth URLs, custom SMTP, then `npm run supabase:check`.
   3. Run the smoke list with a disposable account, and one live call per other provider you authorise.
2. **Production database**
   1. Back up.
   2. Run `verify_schema.sql`, which is read-only.
   3. Apply the migrations.
   4. Run `verify_schema.sql` again.
3. **Production deploy**
   1. Set the environment variables.
   2. Merge the PR; Render deploys automatically.
   3. Watch `/readyz` and the logs for `anthropic_error` and `speech_engines_missing`.
4. **After the deploy**
   1. Set `TRUSTED_PROXY_HOPS` from the `client_ip_shape` log line.
   2. Set the health-check path.
   3. Sign in, practise and export once with a disposable account, then delete it.
5. **Beta:** invite a small group, watch the logs and the AI budget for a week, then announce.
6. **iOS:** run the device checklist and add the privacy manifest. Make a TestFlight build when you choose.
