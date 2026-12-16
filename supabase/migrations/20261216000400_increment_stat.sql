-- Atomic counter increment used by POST /api/guest-visit. A single
-- INSERT .. ON CONFLICT .. UPDATE is one statement, so concurrent visits
-- cannot lose increments (the server's read-modify-write fallback could).
create or replace function public.increment_stat(stat_key text)
returns bigint
language sql
security invoker
set search_path = ''
as $$
  insert into public.app_stats as s (key, value)
  values (stat_key, 1)
  on conflict (key) do update set value = s.value + 1
  returning s.value;
$$;

-- Only the server (service role) may call it; anon callers could otherwise
-- inflate the counter directly through the REST API.
revoke all on function public.increment_stat(text) from public, anon, authenticated;
grant execute on function public.increment_stat(text) to service_role;
