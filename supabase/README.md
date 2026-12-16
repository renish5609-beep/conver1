# Database migrations

These files describe the tables Conver uses (`profiles`, `user_stats`,
`sessions`, `app_stats`) and the `increment_stat` counter, with row level
security, constraints and indexes.

The production schema was not available when they were written (the
production project did not resolve), so the baseline is derived from what
`server.js` and `public/index.html` read and write. Every statement is
idempotent: on a database that already has the tables, the baseline is a
no-op and only the later, additive migrations change anything.

| File | What it does |
| --- | --- |
| `20261216000100_baseline_schema.sql` | Creates the four tables if they are missing, with checks (scores 0–10, non-negative counters) and the history index. |
| `20261216000200_row_level_security.sql` | Turns on RLS; each signed-in user can read and write only their own rows. `app_stats` is server-only. |
| `20261216000300_nullable_unmeasured_scores_and_idempotency.sql` | Lets `storytelling` and `conciseness` be NULL when a session did not measure them, and adds `client_id` so a retried save is not stored twice. Existing values, including historical 5s, are not touched. |
| `20261216000400_increment_stat.sql` | Atomic counter for guest visits, callable only by the service role. |

## Order of operations

1. Run `supabase/verify_schema.sql` in the SQL editor of the target project
   (it only reads) and compare it with these files. Look in particular at
   existing policies (section 3): policies are combined with OR, so an older
   permissive policy keeps its access until it is removed by hand.
2. Apply to a staging project first: paste each file in order into the SQL
   editor, or use `supabase db push` with the Supabase CLI linked to the
   staging project.
3. Run the app against staging and check sign-up, a saved session, history,
   export and account deletion.
4. Only then apply to production, after a backup (Database → Backups).

Without migration 0300 the server still saves sessions (if `client_id` is
missing it falls back to a plain insert), but any session that leaves
`storytelling` or `conciseness` unmeasured, such as Cold Open, fails the
legacy NOT NULL constraint. Apply 0300 before deploying this code.

## Local verification

```bash
node scripts/db-verify.cjs
```

starts a throwaway PostgreSQL cluster on a private socket (it needs the
PostgreSQL server binaries, e.g. `apt-get install postgresql`), loads
`supabase/tests/local-supabase-stub.sql` (stand-ins for Supabase's `auth`
schema and roles), applies the migrations twice, and checks row level
security across two users and the anon role, score bounds, NULL for
unmeasured skills, idempotent saves, the atomic counter under 40 parallel
calls, cascade on account deletion, and that a legacy table with NOT NULL
skill columns keeps its existing values. Set `DATABASE_URL` to use an
existing empty local database instead; the script refuses any non-local host.
