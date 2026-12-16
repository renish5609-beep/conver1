-- Row-level security. The server uses the service-role key (which bypasses
-- RLS) and scopes every query to the authenticated caller itself; these
-- policies are the second line of defence if the public anon key is used
-- against the REST API directly: each person can reach only their own rows.

alter table public.profiles   enable row level security;
alter table public.user_stats enable row level security;
alter table public.sessions   enable row level security;
alter table public.app_stats  enable row level security;

drop policy if exists profiles_select_own on public.profiles;
drop policy if exists profiles_insert_own on public.profiles;
drop policy if exists profiles_update_own on public.profiles;
create policy profiles_select_own on public.profiles for select to authenticated using ((select auth.uid()) = id);
create policy profiles_insert_own on public.profiles for insert to authenticated with check ((select auth.uid()) = id);
create policy profiles_update_own on public.profiles for update to authenticated using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

drop policy if exists user_stats_select_own on public.user_stats;
drop policy if exists user_stats_insert_own on public.user_stats;
drop policy if exists user_stats_update_own on public.user_stats;
create policy user_stats_select_own on public.user_stats for select to authenticated using ((select auth.uid()) = user_id);
create policy user_stats_insert_own on public.user_stats for insert to authenticated with check ((select auth.uid()) = user_id);
create policy user_stats_update_own on public.user_stats for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

drop policy if exists sessions_select_own on public.sessions;
drop policy if exists sessions_insert_own on public.sessions;
drop policy if exists sessions_delete_own on public.sessions;
create policy sessions_select_own on public.sessions for select to authenticated using ((select auth.uid()) = user_id);
create policy sessions_insert_own on public.sessions for insert to authenticated with check ((select auth.uid()) = user_id);
create policy sessions_delete_own on public.sessions for delete to authenticated using ((select auth.uid()) = user_id);

-- app_stats: no policies, so only the service role can read or write it.
revoke all on public.app_stats from anon, authenticated;
