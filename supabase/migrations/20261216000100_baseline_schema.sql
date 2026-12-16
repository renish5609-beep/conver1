-- Conver baseline schema, derived from what server.js and public/index.html
-- read and write. It is NOT a dump of the production database (which was not
-- available); every statement is idempotent (IF NOT EXISTS) so it creates a
-- fresh staging database and is a no-op for tables that already exist.
-- Before applying to production, compare with supabase/verify_schema.sql.

create table if not exists public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  email       text,
  created_at  timestamptz not null default now()
);

create table if not exists public.user_stats (
  user_id            uuid primary key references public.profiles (id) on delete cascade,
  total_sessions     integer not null default 0 check (total_sessions >= 0),
  streak             integer not null default 0 check (streak >= 0),
  xp                 integer not null default 0 check (xp >= 0),
  conver_score       numeric,
  skills             jsonb,
  scores_clarity     jsonb,
  scores_confidence  jsonb,
  scores_persuasion  jsonb,
  briefing           jsonb,
  selected_coach     text,
  coach_notes        jsonb,
  daily_data         jsonb,
  settings           jsonb,
  updated_at         timestamptz not null default now()
);

create table if not exists public.sessions (
  id            bigint generated always as identity primary key,
  user_id       uuid not null references public.profiles (id) on delete cascade,
  scenario      text,
  coach         text,
  question      text,
  response      text,
  clarity       numeric(4,1) check (clarity between 0 and 10),
  confidence    numeric(4,1) check (confidence between 0 and 10),
  persuasion    numeric(4,1) check (persuasion between 0 and 10),
  -- Nullable: Debate and Cold Open never measure these two. See 0003.
  storytelling  numeric(4,1) check (storytelling between 0 and 10),
  conciseness   numeric(4,1) check (conciseness between 0 and 10),
  strengths     jsonb,
  improvements  jsonb,
  rewrite       text,
  overall       text,
  created_at    timestamptz not null default now(),
  constraint sessions_response_len check (char_length(coalesce(response, '')) <= 50000)
);

create index if not exists sessions_user_created_idx on public.sessions (user_id, created_at desc);

-- Anonymous counters (guest visits). Never tied to a person.
create table if not exists public.app_stats (
  key    text primary key,
  value  bigint not null default 0
);
insert into public.app_stats (key, value) values ('guest_visits', 0) on conflict (key) do nothing;
