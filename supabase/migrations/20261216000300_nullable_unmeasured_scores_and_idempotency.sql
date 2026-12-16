-- 1. Storytelling and conciseness become nullable so a session that did not
--    measure them stores NULL instead of an invented 5. Existing values,
--    including genuine historical 5s, are left exactly as they are; the app
--    already ignores the old placeholder for Debate and Cold Open rows
--    (measuredOnly() in index.html), which is the only place it was written.
alter table public.sessions alter column storytelling drop not null;
alter table public.sessions alter column conciseness  drop not null;

-- 2. Idempotent session saves: a retried POST /api/user/session carries the
--    same client_id and becomes a no-op. Nullable, so older clients and
--    existing rows are unaffected (NULLs never conflict).
alter table public.sessions add column if not exists client_id text;
alter table public.sessions drop constraint if exists sessions_client_id_format;
alter table public.sessions add constraint sessions_client_id_format check (client_id is null or client_id ~ '^[A-Za-z0-9-]{8,64}$');
create unique index if not exists sessions_user_client_id_key on public.sessions (user_id, client_id);
