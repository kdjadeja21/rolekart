-- RoleKart Phase 0: core schema.
-- Source of truth: docs/backend-design.md ("Data model"). Tables live in public with RLS on;
-- internal helpers and config live in the unexposed rolekart schema.

create schema if not exists rolekart;
revoke all on schema rolekart from public;

create table public.users (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  timezone text not null,                       -- IANA, e.g. Asia/Kolkata
  created_at timestamptz not null default now()
);

create table public.profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  name text not null,
  person_email text,
  identity_key text not null,                   -- set by trigger rolekart.profiles_before_write; client value ignored
  role_types text[] not null,
  locations text[] not null,
  experience_level text,
  about text,
  portfolio_url text, github_url text, linkedin_url text, x_handle text,
  resume_path text,
  resume_text text,
  skills text[] not null default '{}',
  stack_extracted jsonb,
  sources text[] not null default '{internshala,linkedin,wellfound,yc,hn}',
  run_days smallint[] not null default '{1,3,5}',
  results_ready_by time not null default '07:00',
  channels text[] not null default '{dashboard}',
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (run_days <> '{}' and run_days <@ '{1,2,3,4,5,6,7}'::smallint[]),
  check (role_types <> '{}' and role_types <@ '{full_time,internship,contract,freelance}'::text[]),
  check (person_email is not null or linkedin_url is not null
         or github_url is not null or portfolio_url is not null),
  unique (user_id, identity_key)
);
create index profiles_user_id_idx on public.profiles (user_id);
create index profiles_active_idx on public.profiles (id) where is_active;

create table public.search_segments (
  id uuid primary key default gen_random_uuid(),
  segment_key text not null unique,             -- role_type|normalized_locations|stack_family
  role_type text not null check (role_type in ('full_time','internship','contract','freelance')),
  locations text[] not null,
  is_remote boolean not null default false,
  stack_family text not null check (stack_family in ('fullstack','frontend','backend','data','mobile','other')),
  timezone text not null,
  sources text[] not null default '{internshala,linkedin,wellfound,yc,hn}',
  created_at timestamptz not null default now()
);

create table public.profile_segments (
  profile_id uuid not null references public.profiles(id) on delete cascade,
  segment_id uuid not null references public.search_segments(id) on delete cascade,
  primary key (profile_id, segment_id)
);
create index profile_segments_segment_idx on public.profile_segments (segment_id);

create table public.runs (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid references public.profiles(id) on delete cascade,
  segment_id uuid references public.search_segments(id) on delete cascade,
  run_type text not null check (run_type in ('sweep','match','on_demand')),
  run_date date not null,
  status text not null default 'queued'
    check (status in ('queued','dispatched','running','succeeded','failed','timed_out')),
  search_mode text check (search_mode in ('segment','fallback_search')),
  requested_by text not null,
  dispatch_attempts int not null default 0,
  dispatched_at timestamptz, started_at timestamptz,
  last_heartbeat_at timestamptz, finished_at timestamptz,
  duration_ms int,
  tool_calls int,
  pages_fetched int,
  usage_units numeric,
  cost_estimate numeric,
  error_code text, error_message text,
  schema_version text,
  stats jsonb,
  created_at timestamptz not null default now(),
  check (
    (run_type = 'sweep' and segment_id is not null and profile_id is null) or
    (run_type in ('match','on_demand') and profile_id is not null)
  )
);
create unique index runs_one_match_per_morning on public.runs (profile_id, run_type, run_date)
  where run_type = 'match';
create unique index runs_one_sweep_per_morning on public.runs (segment_id, run_date)
  where run_type = 'sweep';
create index runs_status_heartbeat_idx on public.runs (status, last_heartbeat_at);
create index runs_profile_date_idx on public.runs (profile_id, run_date desc);

create table public.companies (
  id uuid primary key default gen_random_uuid(),
  company_key text not null unique,
  name text not null,
  website text,
  linkedin_url text,
  x_handle text,
  x_status text not null default 'not_found' check (x_status in ('found','not_found')),
  linkedin_checked_at timestamptz,
  x_handle_checked_at timestamptz,
  verified_at timestamptz
);

create table public.contacts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  name text not null,
  title text,
  role_kind text check (role_kind in ('founder','cto','recruiter','other')),
  linkedin_url text,
  x_handle text,
  evidence_url text not null,
  confidence text not null check (confidence in ('high','medium','low')),
  status text not null default 'active' check (status in ('active','stale','left')),
  last_checked_at timestamptz not null default now(),
  verified_at timestamptz not null default now(),
  check (linkedin_url is not null or x_handle is not null),
  unique (company_id, linkedin_url)
);
create index contacts_company_checked_idx on public.contacts (company_id, last_checked_at);

create table public.jobs (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id),
  title text not null,
  job_type text not null check (job_type in ('full_time','internship','contract','freelance')),
  location_text text,
  cities text[] not null default '{}',
  is_remote boolean not null default false,
  pay_text text, pay_min int, pay_max int, pay_currency text, pay_period text,
  deadline date,
  apply_url text not null,
  canonical_url text not null,
  source text not null,
  source_job_id text,
  posted_at timestamptz,
  link_status text not null default 'unverified'
    check (link_status in ('ok','closed','unverified','blocked')),
  link_checked_at timestamptz,
  dedupe_key text not null unique,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  last_sweep_id uuid references public.runs(id) on delete set null
);
create index jobs_canonical_url_idx on public.jobs (canonical_url);
create index jobs_company_idx on public.jobs (company_id);
create index jobs_last_sweep_idx on public.jobs (last_sweep_id);

create table public.matches (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.profiles(id) on delete cascade,
  job_id uuid not null references public.jobs(id),
  run_id uuid not null references public.runs(id) on delete cascade,
  status text not null default 'selected' check (status in ('selected','held','dropped')),
  drop_reason text,
  match_pct smallint not null check (match_pct between 0 and 100),
  why text not null,
  matched_skills text[] not null default '{}',
  missing_skills text[] not null default '{}',
  is_trending boolean not null default false,
  trend_reason text,
  skill_gap jsonb,
  is_new boolean not null default true,
  rank smallint,
  delivered_at timestamptz,
  seen_at timestamptz,
  created_at timestamptz not null default now(),
  unique (profile_id, job_id)
);
create index matches_profile_created_idx on public.matches (profile_id, created_at desc);
create index matches_held_pool_idx on public.matches (profile_id) where delivered_at is null;
create index matches_run_idx on public.matches (run_id);

create table public.agent_nonces (
  nonce text primary key,
  run_id uuid not null,
  seen_at timestamptz not null default now()
);

create table public.idempotency_keys (
  user_id uuid not null references public.users(id) on delete cascade,
  key text not null,
  status_code int not null,
  body jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, key)
);

-- Internal: tunables (values are product decisions; tune after real runs) and result-batch idempotency.
create table rolekart.config (
  key text primary key,
  value jsonb not null,
  note text
);
insert into rolekart.config (key, value, note) values
  ('in_flight_cap',                '4',              'routine parallel limit (open question 1)'),
  ('dispatch_tz',                  '"Asia/Kolkata"', 'zone used to spread match dispatch across the window'),
  ('dispatch_window_end',          '"06:00"',        'matches are dispatched 00:00-06:00 local'),
  ('dispatch_backoff_minutes',     '5',              'webhook retry backoff base (doubles per attempt)'),
  ('max_dispatch_attempts',        '3',              'then failed / dispatch_failed'),
  ('sweep_deadline',               '"01:30"',        'sweeps should finish by this local time'),
  ('deadline_retry_grace_minutes', '30',             'second attempt after a missed deadline gets this long'),
  ('reap_dispatch_minutes',        '15',             'N1: dispatched with no running status'),
  ('reap_heartbeat_minutes',       '30',             'N2: running with no heartbeat'),
  ('on_demand_deadline_minutes',   '120',            'deadline for on-demand runs'),
  ('contact_refresh_days',         '30',             'contacts older than this are re-checked / flagged stale'),
  ('max_roles',                    '5',              'published non-trending roles per run'),
  ('max_trending',                 '2',              'published trending roles per run'),
  ('min_match_pct',                '50',             'bot search floor; lower matches are dropped'),
  ('deadline_minutes',             '40',             'per-run work budget sent to the bot'),
  ('max_batches_per_run',          '20',             'result batches accepted per run'),
  ('nonce_window_seconds',         '300',            'X-RK-Timestamp window'),
  ('idempotency_ttl_days',         '7',              'idempotency_keys retention');

create table rolekart.run_batches (
  run_id uuid not null references public.runs(id) on delete cascade,
  seq int not null,
  body_hash text not null,
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key (run_id, seq)
);

-- Usage views (spec: "Usage is reported on the final status call and stored on the run").
create view public.usage_by_profile_week with (security_invoker = true) as
select r.profile_id,
       date_trunc('week', r.run_date)::date as week_start,
       r.run_type,
       count(*) as runs,
       sum(r.duration_ms) as duration_ms,
       sum(r.tool_calls) as tool_calls,
       sum(r.pages_fetched) as pages_fetched,
       sum(r.usage_units) as usage_units,
       sum(r.cost_estimate) as cost_estimate
from public.runs r
where r.profile_id is not null
  and r.status in ('succeeded','failed','timed_out')
group by 1, 2, 3;

create view public.usage_by_segment_week with (security_invoker = true) as
select r.segment_id,
       date_trunc('week', r.run_date)::date as week_start,
       count(*) as sweeps,
       sum(r.duration_ms) as duration_ms,
       sum(r.tool_calls) as tool_calls,
       sum(r.pages_fetched) as pages_fetched,
       sum(r.usage_units) as usage_units,
       sum(r.cost_estimate) as cost_estimate
from public.runs r
where r.run_type = 'sweep'
  and r.status in ('succeeded','failed','timed_out')
group by 1, 2;

-- ---------------------------------------------------------------------------
-- identity_key (server-computed) and segment mapping
-- ---------------------------------------------------------------------------

create or replace function rolekart.normalize_profile_url(u text)
returns text language sql immutable set search_path = '' as $$
  select nullif(
    regexp_replace(
      regexp_replace(
        regexp_replace(lower(trim(u)), '^https?://', ''),
        '^(www\.|m\.|in\.)', ''),
      '[?#].*$', ''),
    '')
$$;

create or replace function rolekart.compute_identity_key(
  p_person_email text, p_linkedin_url text, p_github_url text, p_portfolio_url text)
returns text language sql immutable set search_path = '' as $$
  select coalesce(
    nullif(lower(trim(p_person_email)), ''),
    nullif(rtrim(rolekart.normalize_profile_url(p_linkedin_url), '/'), ''),
    nullif(rtrim(rolekart.normalize_profile_url(p_github_url), '/'), ''),
    nullif(rtrim(rolekart.normalize_profile_url(p_portfolio_url), '/'), '')
  )
$$;

create or replace function rolekart.normalize_location(l text)
returns text language sql immutable set search_path = '' as $$
  select case
    when lower(trim(l)) in ('remote', 'anywhere', 'wfh', 'work from home') then 'Remote'
    else initcap(lower(regexp_replace(trim(l), '\s+', ' ', 'g')))
  end
$$;

-- Phase 0 heuristic for stack families (open question 4). Null means "no segment": the profile
-- falls back to a per-profile search.
create or replace function rolekart.stack_family(p_skills text[])
returns text language plpgsql immutable set search_path = '' as $$
declare
  s text[];
  fe int; be int; da int; mo int;
begin
  s := array(select lower(trim(x)) from unnest(coalesce(p_skills, '{}'::text[])) x where trim(x) <> '');
  if cardinality(s) = 0 then
    return null;
  end if;
  mo := (select count(*) from unnest(s) x where x = any (array[
    'flutter','dart','react native','react-native','kotlin','swift','android','ios','swiftui','jetpack compose']));
  da := (select count(*) from unnest(s) x where x = any (array[
    'pandas','numpy','machine learning','ml','deep learning','pytorch','tensorflow','spark','pyspark',
    'data science','data analysis','power bi','tableau','scikit-learn','sklearn','airflow','dbt','statistics']));
  fe := (select count(*) from unnest(s) x where x = any (array[
    'react','react.js','reactjs','next.js','nextjs','next','vue','vue.js','nuxt','angular','svelte',
    'html','css','tailwind','tailwindcss','javascript','typescript','redux','figma']));
  be := (select count(*) from unnest(s) x where x = any (array[
    'node','node.js','nodejs','express','nestjs','django','flask','fastapi','spring','spring boot','java',
    'go','golang','php','laravel','ruby','rails','ruby on rails','postgres','postgresql','mysql','mongodb',
    'sql','firebase','supabase','redis','graphql','rest','c#','.net','rust','kafka','docker','kubernetes','aws']));
  if mo > 0 then return 'mobile'; end if;
  if da >= 2 or (da > 0 and fe = 0 and be = 0) then return 'data'; end if;
  if fe > 0 and be > 0 then return 'fullstack'; end if;
  if fe > 0 then return 'frontend'; end if;
  if be > 0 then return 'backend'; end if;
  return 'other';
end;
$$;

create or replace function rolekart.sync_profile_segments(p_profile_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  p record;
  fam text;
  locs text[];
  rt text;
  k text;
  seg uuid;
  keep uuid[] := '{}';
  extracted text[] := '{}';
begin
  select pr.id, pr.role_types, pr.locations, pr.skills, pr.stack_extracted, pr.sources, u.timezone
    into p
    from public.profiles pr join public.users u on u.id = pr.user_id
   where pr.id = p_profile_id;
  if not found then
    return;
  end if;
  if jsonb_typeof(p.stack_extracted -> 'skills') = 'array' then
    extracted := array(select jsonb_array_elements_text(p.stack_extracted -> 'skills'));
  end if;
  fam := rolekart.stack_family(p.skills || extracted);
  if fam is not null then
    locs := array(select distinct rolekart.normalize_location(l)
                    from unnest(p.locations) l where trim(l) <> '' order by 1);
    foreach rt in array p.role_types loop
      k := rt || '|' || lower(array_to_string(locs, ',')) || '|' || fam;
      insert into public.search_segments (segment_key, role_type, locations, is_remote, stack_family, timezone, sources)
      values (k, rt, locs, 'Remote' = any (locs), fam, p.timezone, p.sources)
      on conflict (segment_key) do nothing;
      select id into seg from public.search_segments where segment_key = k;
      keep := keep || seg;
      insert into public.profile_segments (profile_id, segment_id) values (p.id, seg)
      on conflict do nothing;
    end loop;
  end if;
  delete from public.profile_segments
   where profile_id = p.id and not (segment_id = any (keep));
end;
$$;

create or replace function rolekart.profiles_before_write()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  new.identity_key := rolekart.compute_identity_key(
    new.person_email, new.linkedin_url, new.github_url, new.portfolio_url);
  if new.identity_key is null then
    raise exception 'profile needs person_email or a LinkedIn, GitHub or portfolio URL'
      using errcode = '23514';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create or replace function rolekart.profiles_after_write()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform rolekart.sync_profile_segments(new.id);
  return null;
end;
$$;

create trigger profiles_before_write
  before insert or update on public.profiles
  for each row execute function rolekart.profiles_before_write();

create trigger profiles_after_write
  after insert or update of role_types, locations, skills, stack_extracted, sources on public.profiles
  for each row execute function rolekart.profiles_after_write();

-- ---------------------------------------------------------------------------
-- RLS and grants (spec: "Table | RLS policy")
-- ---------------------------------------------------------------------------

alter table public.users enable row level security;
alter table public.profiles enable row level security;
alter table public.search_segments enable row level security;
alter table public.profile_segments enable row level security;
alter table public.runs enable row level security;
alter table public.companies enable row level security;
alter table public.contacts enable row level security;
alter table public.jobs enable row level security;
alter table public.matches enable row level security;
alter table public.agent_nonces enable row level security;
alter table public.idempotency_keys enable row level security;
alter table rolekart.config enable row level security;
alter table rolekart.run_batches enable row level security;

create policy users_own on public.users for all to authenticated
  using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

create policy profiles_own on public.profiles for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

create policy idempotency_keys_own on public.idempotency_keys for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

create policy profile_segments_own on public.profile_segments for select to authenticated
  using (exists (select 1 from public.profiles p
                 where p.id = profile_id and p.user_id = (select auth.uid())));

create policy matches_own_select on public.matches for select to authenticated
  using (exists (select 1 from public.profiles p
                 where p.id = profile_id and p.user_id = (select auth.uid())));
create policy matches_own_update on public.matches for update to authenticated
  using (exists (select 1 from public.profiles p
                 where p.id = profile_id and p.user_id = (select auth.uid())))
  with check (exists (select 1 from public.profiles p
                      where p.id = profile_id and p.user_id = (select auth.uid())));
create policy matches_own_delete on public.matches for delete to authenticated
  using (exists (select 1 from public.profiles p
                 where p.id = profile_id and p.user_id = (select auth.uid())));

-- Sweep rows have profile_id null, so they never match and stay service-role only.
create policy runs_own on public.runs for select to authenticated
  using (exists (select 1 from public.profiles p
                 where p.id = profile_id and p.user_id = (select auth.uid())));

create policy jobs_read on public.jobs for select to authenticated using (true);
create policy companies_read on public.companies for select to authenticated using (true);
create policy search_segments_read on public.search_segments for select to authenticated using (true);
create policy contacts_read_active on public.contacts for select to authenticated using (status = 'active');
-- agent_nonces, rolekart.*: RLS on, no policies (service role / API only).

revoke all on all tables in schema public from anon, authenticated;
grant select, insert, update, delete on public.users, public.profiles, public.idempotency_keys to authenticated;
grant select on public.profile_segments, public.runs, public.jobs, public.companies,
  public.contacts, public.search_segments, public.usage_by_profile_week to authenticated;
grant select, delete on public.matches to authenticated;
grant update (seen_at) on public.matches to authenticated;   -- users may only clear the NEW tag

revoke all on all functions in schema rolekart from public;
alter default privileges in schema rolekart revoke execute on functions from public;
