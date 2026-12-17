# Conver — Phase II production engineering progress

Branch: `claude/quirky-cori-vukvbf` (Phase I ended at 4db512b). Nothing is merged, deployed or
pushed anywhere but this branch. Final status: [CONVER_PRODUCTION_READINESS_REPORT.md](CONVER_PRODUCTION_READINESS_REPORT.md).

## Preflight findings (2026-12-16)

| Finding | Evidence | Effect |
|---|---|---|
| Production Supabase was paused (host did not resolve); restored 2026-12-17 | Render logs on 2026-12-11 show `getaddrinfo ENOTFOUND`; on 2026-12-17 `npm run supabase:check` reaches Auth and RLS holds | Sign-in, sync and stats were down; the project is back, but 0300 is not applied and anon can run `increment_stat` |
| `claude-sonnet-4-5` was retired on 2026-11-30 | claude-api model table (retirement dates) | Every production AI call (Practice Lab, Warmup, Companion, Speech Engine replies) fails, which looks like an expired key |
| Render hosts production (free plan, auto-deploy from `main`, no health check, one instance) | Render API, read-only | A merge to `main` deploys; free instances sleep, so the first request after idle is slow |
| `conver.services` and `www` are Render custom domains | Render API | Vercel (`vercel.json`) is not the production host |
| Speech Engine engines attach at boot | Render logs 2026-12-11 | Provisioning runs against the production ElevenLabs account on every boot |
| Render does not strip a client-sent `X-Forwarded-For`; it appends | Render community forum and feedback board (no official doc found) | The left-most entry is forgeable; the depth must be measured, not assumed |

## Human-intervention checklist

Legend: **M** mandatory for production, **O** optional, **S** needed only for live staging tests.

| # | What | Why | Where | M/O | How it is verified | New session? |
|---|---|---|---|---|---|---|
| 1 | ~~Resume or recreate the Supabase project `cxvxiljzaldufonioiyt`~~ **Done 2026-12-17**: restored, `ACTIVE_HEALTHY`; read-only check passes Auth and RLS | Production auth and data are down | Follow `docs/SUPABASE_RECOVERY.md` (resume vs recreate, then Auth URLs, SMTP, migrations) | M | `npm run supabase:check` (read-only, public anon key) passes; `/readyz` shows `accounts: ok` | No |
| 2 | Put a new production key in Render `conver` → `ANTHROPIC_API_KEY` with **Save only**, then revoke the old key once the merge deploys | Production code on `main` hardcodes the retired `claude-sonnet-4-5`, so a key alone cannot restore AI there; this branch reads `ANTHROPIC_MODEL` (default `claude-opus-5-5`) | `docs/ANTHROPIC_LIVE_TEST.md` §4 | M (before merge) | After the merge deploy, `/readyz` shows `ai: ok`; one Practice Lab analysis succeeds | No |
| 3 | Run the live AI test against a **staging** Render service that holds the staging key (the key never enters this environment or chat) | Phase 3/18 live verification of Practice Lab, Companion, Warmup | `docs/ANTHROPIC_LIVE_TEST.md` §1–3 | M (before beta) | `npm run test:live:ai -- --target https://<staging>` ends `6/6 live checks passed` | No |
| 4 | Allow `conver.services`, `api.deepgram.com`, `api.resend.com` in this environment's network settings (`cdn.jsdelivr.net` is done: you approved it and the SRI hashes are written) | Live header checks on the deployed site and live provider checks | Cloud environment → network access | O | `curl -I https://conver.services` works here | No |
| 5 | A separate **staging** Supabase project: `SUPABASE_URL`, `SUPABASE_ANON_KEY` as env vars, and the service-role key as an env var of this cloud environment only | Migrations, RLS, account deletion and cross-account tests must run on disposable data, never production | supabase.com → New project (free tier), then cloud environment → Edit | S | `supabase/verify_schema.sql` output matches the migrations; disposable sign-up, export and delete pass on staging (`docs/DEPLOYMENT.md` smoke list) | Yes |
| 6 | Explicit authorization for one controlled live ElevenLabs check | You asked me not to contact ElevenLabs | Reply in chat | O | Only then: `scripts/provision-speech-engines.cjs` in dry-run, read-only | No |
| 7 | Inspect ElevenLabs resources created 2026-12-16 | A Phase I test run reached the real API once | On your own machine with the ElevenLabs key: `node scripts/provision-speech-engines.cjs --created-on 2026-12-16 --check-drift` (read-only), then delete unwanted duplicates by hand in the dashboard (`docs/SPEECH_ENGINE.md`) | M | Duplicates (if any) are listed in the report; delete only by hand | No |
| 8 | After deploying this branch, read the `client_ip_shape` log line on Render, then set `TRUSTED_PROXY_HOPS` (or `CLIENT_IP_HEADER`) | Rate limits must key on a value the client cannot forge | Render → Logs, then Environment | M | The log line shows XFF entry count; limits key on the proxy-appended entry | No |
| 9 | Verify a sender domain in Resend (e.g. `mail.conver.services`: SPF, DKIM, DMARC records) and set `CONTACT_FROM_EMAIL` | `onboarding@resend.dev` only delivers to the account owner and is not fit for production | resend.com → Domains; DNS at the registrar | M (for contact form) | Resend shows "Verified"; one test email to a designated inbox | No |
| 10 | Set Render health-check path to `/healthz` | Render can then roll back a failing deploy instead of serving it | Render → conver → Settings → Health Check Path | O | Render shows healthy after deploy | No |
| 11 | Physical iPhone test pass (`docs/IOS_RELEASE_CHECKLIST.md`), and add `docs/ios/PrivacyInfo.xcprivacy` to the Xcode target | Microphone, WKWebView cache, splash, keyboard behaviour need a device | Your Mac + iPhone; Codemagic only when you choose | M (before App Store) | Checklist ticked | No |
| 12 | Legal review of Privacy, Terms (18+ clause), Cookies; decisions listed in `docs/LEGAL_REVIEW_NOTES.md` | Provider processing (ElevenLabs, Deepgram, Anthropic, Supabase, Resend) is now described; the legal wording is your decision | `public/privacy.html`, `public/terms.html` | M (before production) | Your sign-off | No |
| 13 | Replace the Render API credential named "Crisees Deployment" with a read-only token scoped to Conver | It also reaches two unrelated services | Render → Account → API keys; cloud environment network secrets | O | Render API still lists `conver` | No |
| 14 | Decide the production model and budget (`ANTHROPIC_MODEL`, `ANTHROPIC_VOICE_MODEL`, `AI_DAILY_TOKEN_BUDGET`) | Cost vs quality is your call; defaults are documented in `.env.example` | Render env vars | O | `/readyz` echoes the model ids | No |
| 15 | Apply `supabase/production_apply.sql` to production (one transaction; after a backup and `verify_schema.sql`); **0300 before this code ships**. Production today: no `client_id`; anon can run `increment_stat` | The app no longer writes placeholder skill scores; without 0300, Cold Open sessions cannot be saved. Also adds RLS policies and the atomic counter | Supabase SQL editor (`supabase/README.md`) | M | `supabase/verify_schema.sql` shows nullable `storytelling`/`conciseness`, `client_id`, RLS on, `*_own` policies | No |
| 16 | Supabase → Authentication → URL Configuration: add `https://conver.services/app`, `https://www.conver.services/app` (and the staging origin in the staging project) | Password-reset and verification links now return to `AUTH_REDIRECT_URL` (default `https://conver.services/app`) | Supabase dashboard | M | A reset link opens the new-password form | No |
| 17 | Decide Deepgram model-improvement opt-out (`mip_opt_out`) and ElevenLabs retention/audio-saving settings | Privacy: providers may retain audio; opting out can cost more | Deepgram plan; ElevenLabs dashboard (`docs/LEGAL_REVIEW_NOTES.md` items 1–2) | O | Policy text updated to match the choice | No |
| 18 | Supabase → Authentication → SMTP Settings: custom SMTP (Resend: `smtp.resend.com`, port 465, user `resend`, password = a Resend API key) with a sender on your verified domain | Supabase's built-in sender delivers only to the project's team and a few emails an hour: real users would never receive verification or reset emails | Supabase dashboard (`docs/SUPABASE_RECOVERY.md` §4) | M | A disposable address receives the verification email | No |
| 19 | In Render `conver`, delete `GMAIL_USER` and `GMAIL_APP_PASSWORD`, and revoke that app password in the Google account | Nothing reads them since nodemailer was removed; an unused stored credential is still exposure | Render → conver → Environment; Google account → Security | O | Variables gone; app password revoked | No |
| 20 | Supabase → Authentication → Providers: turn **GitHub** off | It is on in production, but the app offers only email; it is an untested way to create accounts | Supabase dashboard | M | `npm run supabase:check` prints no `WARN` | No |

## Completed (all on `claude/quirky-cori-vukvbf`)

| Phase | Work | Evidence |
|---|---|---|
| 0 | Preflight, outage diagnosis, this checklist | table above |
| 1 | Baseline: every Phase I check reproduced green before changes | `npm run check` |
| 2 | Central config (`lib/config.js`), validation, redacted diagnostics, complete `.env.example`, `.gitignore` for keys and signing files | `npm run config:check`; api-integration |
| 3 | Anthropic hardening (`lib/ai.js`): configurable current model, effort, timeouts, retries, server-side fallbacks, error mapping, refusal/truncation, stream abort, daily budget, usage metrics | 13 api-integration checks against a local fake API. **Not live-verified** (no key here) |
| 4 | Speech Engine: discover-only startup, never creates; explicit dry-run-first provisioning script; derived ws URL; namespaces per environment; JWT + session + engine checks; duration timers; shutdown | api-integration, provision-script-test |
| 5 | #12 speech start/stop race fixed with deterministic tests; #18 guest voice persona built server-side from allowlists with quotas | stt-lifecycle-test (fails on old code), api-integration |
| 6 | Supabase migrations, RLS, nullable unmeasured scores, `client_id` idempotency, atomic counter; read-only `verify_schema.sql` | db-verify on disposable PostgreSQL (each check fails when its migration is removed) |
| 7 | Auth lifecycle: new-password recovery, expired-link handling, server-side recovery, configured redirects, per-environment Supabase via `/api/config.js`, no token-prefix logging | auth-flows (Chromium) |
| 8 | Real account deletion (typed DELETE → rows + auth user) | auth-flows, api-integration |
| 9 | Persistence: idempotent saves with stable `client_id`, retries, no placeholder scores, full server export; stats sync takes only known columns and integer counters; a save in flight after deletion cannot recreate data (FK to `auth.users`) | auth-flows, server-smoke, db-verify |
| 10 | Client IP from a non-forgeable position, measured depth, IPv6 /64; limits on every public route; guest quotas | api-integration |
| 11 | Headers, CSP (report-only) with origin check, CORS guard, HTML escaping fixes, npm audit 16→2 moderate (build-time), secret scan, policies rewritten from provider docs | lint, api-integration, `docs/LEGAL_REVIEW_NOTES.md` |
| 12 | Contact form: limiter, honeypot, sender from config, Resend error handling; domain workflow documented | server-smoke, api-integration, `docs/DEPLOYMENT.md` |
| 13 | Hosting map, environments, staging recipe, release gates, deploy, rollback | `docs/DEPLOYMENT.md`, `docs/ARCHITECTURE.md` |
| 14 | `/healthz`, `/readyz`, JSON logs with request ids, metrics endpoint, graceful shutdown, degraded-mode tests | api-integration |
| 15 | `studio-plasma.css` removed (tests now read the stylesheets index.html links); CDN scripts pinned with verified sha384 SRI (unused lottie and legacy ElevenLabs bundle removed); unused `cors`/`nodemailer` removed; the overview's per-frame style recalculation fixed (streak glow now composited: 180 → 19 recalcs per 3 s idle) with a regression check | cdn-integrity, verify-ui-preservation, browser-flows |
| 16 | `npm run lint/test/test:*/check`, offline CI workflow with dependency audit | `.github/workflows/ci.yml` |
| 17 | iOS audit; pages `no-cache` for the shell; camera purpose string; privacy manifest template; device checklist | `docs/IOS_RELEASE_CHECKLIST.md` |
| 18 | Live-test harness ready, not run: `npm run test:live:ai` locally or `-- --target <staging>` (refuses production and any target with ElevenLabs configured; reports usage and cost); its safety and the four workflows are tested against a fake-backed target | ai-live-check-test (integration, e2e) |
| 6/7 (follow-up) | `npm run supabase:check` read-only project check; recovery runbook; a deployment without Supabase gets an inert auth client instead of production's project | supabase-check-test, browser-flows |
| 19 | README, architecture, deployment, security, speech engine, migrations docs | `docs/` |
| 20 | New UI (new-password form, delete dialog) in the existing design system, axe-clean | a11y-scan (28 views) |

## Not done (needs you or credentials)

- Phase 18 live end-to-end verification: the harness is ready; it needs a staging deployment with its own key (checklist 3) and a working Supabase project (1). ElevenLabs stays uncontacted until you authorise it (6).
- `!important` reduction (about 1,900 across the loaded layers, 1,174 in `conver-ds.css`) needs a cascade-layer refactor checked view by view.
- Persistent permissions: not applicable to a cloud session; the network allowlist change you approved persists on this environment.
