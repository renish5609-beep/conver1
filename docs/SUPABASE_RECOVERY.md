# Supabase recovery runbook

Status on 2026-12-17: the production project `cxvxiljzaldufonioiyt` was
restored and reports `ACTIVE_HEALTHY` (owner). Same URL and keys, so nothing
changes in Render. What `npm run supabase:check` and read-only REST probes
found, without writing anything:

| Item | Production | Action |
| --- | --- | --- |
| Auth | up (v2.199.0); email sign-in on, confirmation required | none |
| RLS | the anonymous role sees 0 rows in `profiles`, `user_stats`, `sessions` | none |
| Columns the app uses | all present in all four tables, except `sessions.client_id` | 0300 (§5) |
| `storytelling` / `conciseness` nullable | not visible to the anon key | `verify_schema.sql` (§5) |
| `increment_stat` | exists, and the **anonymous role may execute it** | 0400 (§5) |
| GitHub sign-in | **on**, but the app offers only email | turn it off (§4) |
| Custom SMTP, redirect URLs | not visible from outside | check (§4) |

The production server last started on 2026-12-11, while the project was
down; its startup query failed with `ENOTFOUND`. Supabase clients retry per
request, so it should reach the project again without a restart; §6.2
confirms it.

Every step below is done by the project owner in the Supabase and Render
dashboards. Nothing in this repository writes to a production database.

Check the state at any time, read-only. It uses only the public anon key, the
same one the web page ships:

```bash
SUPABASE_URL=https://cxvxiljzaldufonioiyt.supabase.co SUPABASE_ANON_KEY=<public anon key> npm run supabase:check
```

## 1. Find out what happened

Open supabase.com → your organization → the project list.

| What you see | Meaning | Go to |
| --- | --- | --- |
| The project is listed as **Paused** | Free-plan projects pause after 7 days of low activity | §2 Resume |
| It is missing, or resume is not offered | It was deleted, or the restore window has passed | §3 Recreate |

Supabase's docs say a paused Free project can be restored from the dashboard
for one year. They also say a Free project can be resumed only if its database
is 1 GB or smaller. After the window, the dashboard offers a backup download
instead. See [Project Pausing](https://supabase.com/docs/guides/platform/free-project-pausing).

## 2. Resume (same project: URL and keys unchanged)

1. Dashboard → the paused project → **Resume project** → confirm. It can take
   several minutes.
2. Run `npm run supabase:check` with the production URL and anon key.
   Expected:
   - DNS and Auth are ok;
   - the anonymous role sees no rows in `profiles`, `user_stats` or `sessions`.

   If any of those three tables shows rows, stop: the data is readable
   without signing in. Apply migration `0200` (RLS) before anything else.
3. Nothing changes in Render: the URL and keys are the same.
4. Continue with §4.

**If the resume does not complete** (the status stays `INACTIVE` or goes
back to it, instead of `ACTIVE_HEALTHY`):
- **Database size:** a Free project can be resumed only if its database is
  1 GB or smaller. A larger one has to be transferred to a paid organization
  first ([Project Pausing](https://supabase.com/docs/guides/platform/free-project-pausing)).
  That is a billing decision for you.
- **Status page:** check status.supabase.com for an incident in the
  project's region.
- **Support:** if neither explains it, open a ticket from the dashboard
  (Support), giving the project ref `cxvxiljzaldufonioiyt` and when the
  resume was attempted.
- **No resume possible:** download the backup the dashboard offers and
  follow §3 (recreate). Users' passwords cannot be moved by this repository's
  tooling, so restore the backup into the new project rather than
  re-importing rows by hand.

Live authentication and database tests wait until the status is
`ACTIVE_HEALTHY`. Then run the check below before anything else.

**Avoiding another pause.** A Free project pauses again after 7 quiet days.
Real traffic normally keeps it awake, but a quiet week will not. The only
guaranteed fix is a paid plan. That is a billing decision for you; it is not
changed by this work.

## 3. Recreate (a new project: new URL and keys)

Accounts and data from the old project are gone unless you have a backup.
Users would need to sign up again.

1. supabase.com → **New project**. Pick the region closest to Render's
   (Render → service → Settings shows it). Use a strong database password and
   keep it in your password manager, not in this repository.
2. Apply the migrations in order, in the SQL editor (or `supabase db push`
   from a linked CLI):
   1. `20261216000100_baseline_schema.sql`
   2. `20261216000200_row_level_security.sql`
   3. `20261216000300_nullable_unmeasured_scores_and_idempotency.sql`
   4. `20261216000400_increment_stat.sql`
3. If you downloaded a backup from the old project, restore it **before**
   step 2. The migrations are idempotent and only add to an existing schema.
4. In Render → `conver` → **Environment**, replace the three values. Take them
   from the project's **Connect** panel or **Settings → API**:
   - `SUPABASE_URL`;
   - `SUPABASE_ANON_KEY`;
   - `SUPABASE_SERVICE_ROLE_KEY`. This one is secret: it bypasses RLS. Paste
     it only into Render, never into chat, a file or the repository.
5. The web page reads these values from `/api/config.js`. It keeps the old
   project only as a fallback if that request fails. After a recreate, update
   that fallback in `public/index.html` (`SUPABASE_URL` / `SUPABASE_ANON`
   near the `CONVER_PUBLIC` lines). That is a code change on this branch.
   Tell me the new project URL and anon key (both public) and I will make it.

## 4. Configure Auth (both paths)

Authentication → **URL Configuration**:
- Site URL: `https://conver.services/app`
- Redirect URLs:
  - `https://conver.services/app`
  - `https://www.conver.services/app`
  - the staging origin's `/app`, in the staging project only

Authentication → **Providers**: Email on, with **Confirm email** on. The app
expects it: sign-up shows "check your email". No OAuth provider is used.
**Turn GitHub off** (it is on in production): anyone can otherwise create an
account through `/auth/v1/authorize?provider=github`, a path the app never
offers or tests. `supabase:check` prints a `WARN` line while it is on.

Authentication → **SMTP Settings** → **custom SMTP. This is mandatory for
production.** Supabase's built-in sender delivers only to members of the
project's team and is limited to a few emails an hour. Without custom SMTP,
real users would never receive verification or password-reset emails.
[Custom SMTP](https://supabase.com/docs/guides/auth/auth-smtp),
[rate limits](https://supabase.com/docs/guides/auth/rate-limits).

With Resend, which Conver already uses:
- host `smtp.resend.com`, port `465`;
- user `resend`;
- password: a Resend API key with sending access;
- sender: an address on the domain you verify in Resend (checklist item 9),
  for example `no-reply@mail.conver.services`.

Enabling custom SMTP in the dashboard raises the default limit to 30
emails an hour. Adjust it under Authentication → Rate Limits if needed.

## 5. Migrations on a resumed project

Only the columns are known from outside (table above), so compare before
changing anything:
1. Take a backup first: Database → Backups if your plan offers it (Free
   does not). Otherwise, a `pg_dump` or `supabase db dump` using the
   connection string from the **Connect** panel.
2. Run `supabase/verify_schema.sql` in the SQL editor. It only reads. Check:
   - §3 policies: an older permissive policy keeps its access, because
     policies are combined with OR. Any policy whose name does not end in
     `_own` needs a decision;
   - §5 `increment_stat`: `dependents` must be 0, or the apply in step 3
     stops (and changes nothing);
   - §6 score history: kept as it is; nothing is rewritten.
   The output holds no personal data (schema, policy text, and counts of
   score values), so you can paste it to me to review.
3. Apply `supabase/production_apply.sql`: open it, copy all of it into the
   SQL editor, run it once. It is the four migrations inside one
   transaction (generated by `scripts/supabase-bundle.cjs`; lint keeps it in
   step). If any statement fails, nothing is changed. Running it twice is
   harmless. `db-verify` applies this exact file to a database shaped like
   production, and checks that a failure in the last migration rolls back
   the first three.
   `0300` must be in place before this branch is deployed; without it, Cold
   Open sessions cannot be saved.
4. Run `npm run supabase:check` again. Expected: `client_id` exists and the
   anonymous role cannot run `increment_stat`. The nullable-skills line
   stays `SKIP … NOT VERIFIED` (exit code 3), because the anon key cannot see
   the schema; §5 of `verify_schema.sql` and §1 (`is_nullable = YES`) confirm
   it.

## 6. Verify

1. `npm run supabase:check`: no `FAIL` and no `WARN` (exit 0, or 3 with only
   the nullable-skills line not verified over REST).
2. Render → `conver` → the latest deploy's logs: no `ENOTFOUND`, and the
   `/readyz` page shows `accounts: ok`.
3. With a **disposable** address you control, never a real user's:
   1. sign up;
   2. receive the verification email (this proves SMTP works);
   3. do one practice session and check that it appears in History;
   4. export;
   5. delete the account in Settings.
4. In the SQL editor, check that the deleted account left nothing behind:
   `select count(*) from auth.users where email = '<that address>'` returns 0.
