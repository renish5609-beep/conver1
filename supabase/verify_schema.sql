-- Read-only. Run this in the Supabase SQL editor of the project you are about
-- to migrate (staging first, then production) and compare the output with
-- supabase/migrations before applying anything. It changes nothing.

-- 1. Tables and columns the app uses, with nullability and defaults.
select table_name, column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public'
  and table_name in ('profiles', 'user_stats', 'sessions', 'app_stats')
order by table_name, ordinal_position;

-- 2. Row level security: must be true for every table.
select tablename, rowsecurity
from pg_tables
where schemaname = 'public'
  and tablename in ('profiles', 'user_stats', 'sessions', 'app_stats');

-- 3. Existing policies. Policies are OR-ed together: a broad policy that is
--    already here keeps its access even after the migrations add own-row
--    policies, so review any policy whose name does not end in "_own".
select tablename, policyname, cmd, roles, qual, with_check
from pg_policies
where schemaname = 'public'
order by tablename, policyname;

-- 4. Constraints, indexes and foreign keys (ON DELETE behaviour matters for
--    account deletion).
select conrelid::regclass as table_name, conname, pg_get_constraintdef(oid) as definition
from pg_constraint
where connamespace = 'public'::regnamespace
order by 1, 2;

select tablename, indexname, indexdef
from pg_indexes
where schemaname = 'public'
order by tablename, indexname;

-- 5. The counter function and who may run it.
--    Migration 0400 drops and recreates increment_stat(text). If "dependents"
--    is above 0, something uses the old function and production_apply.sql
--    will stop and change nothing: share this output before going further.
select p.proname, pg_get_function_identity_arguments(p.oid) as args,
       pg_get_function_result(p.oid) as returns,
       p.prosecdef as security_definer, p.proconfig as settings,
       (select count(*) from pg_depend d where d.refobjid = p.oid and d.deptype = 'n') as dependents,
       array(select grantee from information_schema.routine_privileges r
             where r.routine_schema = 'public' and r.routine_name = p.proname) as granted_to
from pg_proc p
where p.pronamespace = 'public'::regnamespace and p.proname = 'increment_stat';

-- 6. Score history that the nullable-score migration must preserve: how many
--    sessions hold each storytelling / conciseness value. Nothing is rewritten;
--    rows that already hold 5 keep it.
select 'storytelling' as skill, storytelling as value, count(*) from public.sessions group by 2
union all
select 'conciseness', conciseness, count(*) from public.sessions group by 2
order by 1, 2;
