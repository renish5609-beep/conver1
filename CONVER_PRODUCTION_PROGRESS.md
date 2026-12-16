# Conver — Phase II production engineering progress

Branch: `claude/quirky-cori-vukvbf` (Phase I ended at 4db512b). Nothing is merged, deployed or
pushed anywhere but this branch.

## Preflight findings (2026-12-16)

| Finding | Evidence | Effect |
|---|---|---|
| Production Supabase host `cxvxiljzaldufonioiyt.supabase.co` does not resolve | `getent` fails here; Render logs on 2026-12-11 show `getaddrinfo ENOTFOUND` | Sign-in, sync and stats are down in production; the project is probably paused or deleted |
| `claude-sonnet-4-5` was retired on 2026-11-30 | claude-api model table (retirement dates) | Every production AI call (Practice Lab, Warmup, Companion, Speech Engine replies) fails, which looks like an expired key |
| Render hosts production (free plan, auto-deploy from `main`, no health check, one instance) | Render API, read-only | A merge to `main` deploys; free instances sleep, so the first request after idle is slow |
| `conver.services` and `www` are Render custom domains | Render API | Vercel (`vercel.json`) is not the production host |
| Speech Engine engines attach at boot | Render logs 2026-12-11 | Provisioning runs against the production ElevenLabs account on every boot |
| Render does not strip a client-sent `X-Forwarded-For`; it appends | Render community forum and feedback board (no official doc found) | The left-most entry is forgeable; the depth must be measured, not assumed |

## Human-intervention checklist

Legend: **M** mandatory for production, **O** optional, **S** needed only for live staging tests.

| # | What | Why | Where | M/O | How it is verified | New session? |
|---|---|---|---|---|---|---|
| 1 | Restore (unpause) or recreate the Supabase project `cxvxiljzaldufonioiyt` | Production auth and data are down | supabase.com dashboard → project → Restore | M | `getent hosts cxvxiljzaldufonioiyt.supabase.co` resolves; `/readyz` reports Supabase ok | No |
| 2 | Put a working key in the Render env var `ANTHROPIC_API_KEY`; optionally set `ANTHROPIC_MODEL` | The retired model plus the old key; the branch moves to a configurable current model | Render dashboard → conver → Environment | M (before merge) | After deploy, `/readyz` shows `anthropic: configured`; one Practice Lab analysis succeeds | No |
| 3 | Add `ANTHROPIC_API_KEY` as an environment variable of this cloud environment | Lets me make the minimal live Anthropic calls (Phase 3). Network secrets cannot hold Anthropic keys | Claude Code cloud environment menu → Edit → Environment variables. Visible to every command in this environment; never paste it in chat | O (needed for live AI verification) | `node scripts/diagnose-config.cjs` shows `ANTHROPIC_API_KEY: set (redacted)`; one live call returns 200 | Yes: a new session (or resume) picks up env vars |
| 4 | Approve the network card for `conver.services`, `api.deepgram.com`, `api.resend.com` | Smoke-checking the live site headers; Deepgram/Resend live checks | Approval card I raise at the end of this work | O | `curl -I https://conver.services` works here | No |
| 5 | A separate **staging** Supabase project: `SUPABASE_URL`, `SUPABASE_ANON_KEY` as env vars, and the service-role key as an env var of this cloud environment only | Migrations, RLS, account deletion and cross-account tests must run on disposable data, never production | supabase.com → New project (free tier), then cloud environment → Edit | S | `npm run db:verify` against staging; disposable sign-up/delete passes | Yes |
| 6 | Explicit authorization for one controlled live ElevenLabs check | You asked me not to contact ElevenLabs | Reply in chat | O | Only then: `scripts/provision-speech-engines.cjs` in dry-run, read-only | No |
| 7 | Inspect ElevenLabs resources created 2026-12-16 | A Phase I test run reached the real API once | elevenlabs.io → Agents/Speech Engine list, sort by created date; look for duplicate "Conver Speech Engine — …" names | M | Duplicates (if any) are listed in the report; delete only by hand | No |
| 8 | After deploying this branch, read the `client_ip_shape` log line on Render, then set `TRUSTED_PROXY_HOPS` (or `CLIENT_IP_HEADER`) | Rate limits must key on a value the client cannot forge | Render → Logs, then Environment | M | The log line shows XFF entry count; limits key on the proxy-appended entry | No |
| 9 | Verify a sender domain in Resend (e.g. `mail.conver.services`: SPF, DKIM, DMARC records) and set `CONTACT_FROM_EMAIL` | `onboarding@resend.dev` only delivers to the account owner and is not fit for production | resend.com → Domains; DNS at the registrar | M (for contact form) | Resend shows "Verified"; one test email to a designated inbox | No |
| 10 | Set Render health-check path to `/healthz` | Render can then roll back a failing deploy instead of serving it | Render → conver → Settings → Health Check Path | O | Render shows healthy after deploy | No |
| 11 | Physical iPhone test pass (checklist in the readiness report) | Microphone, WKWebView cache, splash, keyboard behaviour need a device | Your Mac + iPhone; Codemagic only when you choose | M (before App Store) | Checklist ticked | No |
| 12 | Legal review of Privacy, Terms (18+ clause), Cookies | Provider processing (ElevenLabs, Deepgram, Anthropic, Supabase, Resend) is now described; the legal wording is your decision | `public/privacy.html`, `public/terms.html` | M (before production) | Your sign-off | No |
| 13 | Replace the Render API credential named "Crisees Deployment" with a read-only token scoped to Conver | It also reaches two unrelated services | Render → Account → API keys; cloud environment network secrets | O | Render API still lists `conver` | No |
| 14 | Decide the production model and budget (`ANTHROPIC_MODEL`, `ANTHROPIC_VOICE_MODEL`, `AI_DAILY_TOKEN_BUDGET`) | Cost vs quality is your call; defaults are documented in `.env.example` | Render env vars | O | `/readyz` echoes the model ids | No |

## Completed

- Phase 0: baseline reproduced (all Phase I checks green), hosting topology mapped, outages diagnosed.

## Pending

See the task list in the readiness report; updated as work lands.
