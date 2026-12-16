# Environments, deployment and rollback

## Hosting today (checked read-only on 2026-12-16)

- **Service**: Render web service `srv-d9g4pemrnols73a2cpig`, free plan.
- **Domains**: `conver.services` and `www.conver.services`.
- **Deploys**: automatic from `main`.
- **Health check**: none is configured on Render yet.
- **iOS**: the app loads `https://conver.services/app`, so a web deploy is
  also an iOS deploy.
- **Production problems found**:
  - The Supabase project's hostname does not resolve (DNS `ENOTFOUND`). The
    project is probably paused or deleted.
  - The deployed code (855d48a) calls `claude-sonnet-4-5`, which was retired
    on 2026-11-30, so AI features fail.

  This branch fixes the model problem once it is deployed with an
  `ANTHROPIC_API_KEY`. The Supabase project has to be restored or replaced in
  the Supabase dashboard.

## Environments

| | Local | Staging (to create) | Production |
| --- | --- | --- | --- |
| Origin | http://localhost:3000 | e.g. https://conver-staging.onrender.com | https://conver.services |
| `NODE_ENV` | development | production | production |
| Supabase | none, or a personal project | **its own project** | production project |
| Speech Engine namespace | `off` | `Conver Staging Speech Engine` | `Conver Speech Engine` |
| Anthropic | optional | own key, with a low `AI_DAILY_TOKEN_BUDGET` | production key |
| Resend | none | none, or the sandbox sender | verified domain |

Never point staging at the production Supabase project or the production
Speech Engine namespace. Staging users would land in production data, and
production voice sessions would connect to staging.

### Creating staging (owner action; a second Render service)

1. In Render, create a **new** web service from this repository:
   - branch: the release branch;
   - build command: `npm ci`;
   - start command: `npm start`;
   - health check path: `/healthz`.
2. Create a separate Supabase project. Apply the files in
   `supabase/migrations` in order, as described in
   [supabase/README.md](../supabase/README.md).
3. In that project, under Authentication → URL Configuration:
   - set Site URL to the staging origin;
   - add `https://<staging-origin>/app` to Redirect URLs.
4. Set the staging variables:
   - `NODE_ENV=production`
   - `APP_ORIGIN=https://<staging-origin>`
   - `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` of
     the staging project
   - `ANTHROPIC_API_KEY`
   - `AI_DAILY_TOKEN_BUDGET=200000`
   - `SPEECH_ENGINE_NAMESPACE="Conver Staging Speech Engine"`, or
     `SPEECH_ENGINE_MODE=off`
   - leave `RESEND_API_KEY` unset
5. If staging voice sessions are wanted, create the staging engines
   explicitly. See [SPEECH_ENGINE.md](SPEECH_ENGINE.md).

## Release gates (all must hold before merging to `main`)

1. CI is green on the release commit: lint, unit, integration, database,
   browser and accessibility checks.
2. `npm audit --omit=dev --audit-level=high` reports nothing.
3. The staging deploy of the same commit passes the smoke list below.
4. The production Supabase project is reachable, and `supabase/verify_schema.sql`
   has been compared with the migrations. Migration `0003` (nullable skill
   scores and `client_id`) must be applied **before** this code ships.
   Without it, Cold Open sessions cannot be saved, because the app no longer
   writes placeholder scores.
5. Render production has `ANTHROPIC_API_KEY` set, and the model is a current
   one (the default is `claude-opus-5-5`).
6. Supabase Redirect URLs include `https://conver.services/app` and
   `https://www.conver.services/app`.

### Staging smoke list

- `GET /healthz` returns `{"status":"ok"}`. `GET /readyz` shows `accounts: ok`
  and `ai: ok`.
- Sign up, verify by email, sign in and sign out.
- Forgot password: follow the link, set a new password, and sign in with it.
- Practice Lab: written feedback. Spoken answer: transcript, then feedback.
- One live voice session of each kind, if engines exist.
- History shows the session. Export downloads. Delete Account on a disposable
  account.
- Contact form (if Resend is configured on staging).
- In the logs, read the one-off `client_ip_shape` line. Set
  `TRUSTED_PROXY_HOPS` from it (see [SECURITY.md](SECURITY.md)).

## Deploying to production

1. Apply the pending database migrations to production, after a backup
   (Supabase → Database → Backups).
2. Set or confirm the production variables in Render. Variable changes
   restart the service.
3. Merge the release branch into `main`. Render deploys automatically.
4. Watch the deploy logs:
   - `config` lists the settings with secrets masked;
   - `speech_engines_discovered` and `speech_engines_attached`, or a `speech_engines_missing` warning;
   - no `error` lines.
5. Run the staging smoke list against production with a test account.
6. In Render → Settings → Health Check Path, set `/healthz` if it is not set
   yet.

## Rollback

- **Code**: Render → the service → Events → pick the previous successful
  deploy → "Rollback to this deploy". It takes effect in about a minute.
  Then revert the merge on `main` (`git revert -m 1 <merge sha>`), so the next
  auto-deploy does not bring the change back.
- **Configuration**: restore the previous value in the Environment tab.
- **Database**: the migrations only add things (tables if missing, policies,
  a nullable change, a column, a function). The previous code keeps working
  with them, so a code rollback does not need a database rollback. To undo
  `0003`, do not drop `client_id` while new sessions are being written.
- **iOS**: nothing to roll back. The app picks up the rolled-back web code on
  its next launch, because pages are served `no-cache`.

## Email (Resend)

1. In Resend, add a sending domain (for example `mail.conver.services`).
2. Add the DNS records Resend shows (SPF, DKIM, and optionally DMARC) at the
   DNS provider for `conver.services`.
3. Wait until the domain shows "Verified".
4. Set `CONTACT_FROM_EMAIL="Conver <support@mail.conver.services>"` and
   `CONTACT_TO_EMAIL` in Render.
5. Send one contact-form message from staging or production to yourself.

Until then, the sandbox sender (`onboarding@resend.dev`) only delivers to the
Resend account owner.

Spam protection on `/api/contact`:
- a per-client limit (`CONTACT_RATE_PER_HOUR`, default 5);
- a hidden honeypot field;
- size and format validation;
- the visitor's address is used only as `reply_to`, never as the sender.

## Troubleshooting

| Symptom | Look at |
| --- | --- |
| Every AI feature says it is unavailable | `/readyz` → `ai`. In the logs, look for `anthropic_error` and its `hint` (bad key, billing, retired model). |
| "AI is busy" | Upstream 429/529. `Retry-After` is passed through. Check usage limits in the Anthropic console. |
| Sign-in fails for everyone | `/readyz` → `accounts`. A `down (ENOTFOUND)` means the Supabase project is unreachable. |
| Reset or verification link lands on the wrong site | `AUTH_REDIRECT_URL`, and the Supabase Redirect URLs list. |
| Voice sessions unavailable | `/readyz` → `voice_sessions` phase. `unprovisioned` means no engines with the namespace name: see [SPEECH_ENGINE.md](SPEECH_ENGINE.md). |
| Legitimate users get 429 | Probably every client shares one key: set `TRUSTED_PROXY_HOPS` from the `client_ip_shape` log. |
| Contact form says it could not send | `contact_send_failed` in the logs. Usually the sandbox sender, or a domain that is not verified yet. |
| iOS app shows an old version | Pages are served `no-cache`. If it still happens, check that the response for `/app` carries `Cache-Control: no-cache`. |
