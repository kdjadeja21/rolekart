-- RoleKart Phase 0: overnight scheduling functions (spec: "Scheduling", "Reliability").
-- Every function takes p_now so the overnight window can be simulated in tests; pg_cron calls
-- them with no arguments. Secrets are read from Supabase Vault by name, never written here.

create or replace function rolekart.cfg(p_key text)
returns jsonb language sql stable set search_path = '' as $$
  select value from rolekart.config where key = p_key
$$;

-- When a run must be finished: sweeps by sweep_deadline (01:30) in the segment's zone, matches by
-- the profile's results_ready_by (07:00) in the owner's zone, on-demand a fixed budget after dispatch.
create or replace function rolekart.run_deadline(p_run_id uuid)
returns timestamptz language sql stable set search_path = '' as $$
  select case r.run_type
           when 'sweep' then (r.run_date + (rolekart.cfg('sweep_deadline') #>> '{}')::time) at time zone s.timezone
           when 'match' then (r.run_date + p.results_ready_by) at time zone u.timezone
           else coalesce(r.dispatched_at, r.created_at)
                + make_interval(mins => (rolekart.cfg('on_demand_deadline_minutes'))::int)
         end
    from public.runs r
    left join public.search_segments s on s.id = r.segment_id
    left join public.profiles p on p.id = r.profile_id
    left join public.users u on u.id = p.user_id
   where r.id = p_run_id
$$;

-- tick (every 15 min): 1) queue one sweep per due segment in the early window,
-- 2) queue match runs once the profile's mapped sweeps are terminal (fallback_search if
-- the profile has no segment or a mapped sweep failed / timed out). Unique indexes make it
-- safe to run as often as you like.
create or replace function rolekart.tick_queue_runs(p_now timestamptz default now())
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_sweeps int;
  v_matches int;
begin
  insert into public.runs (segment_id, run_type, run_date, requested_by)
  select s.id, 'sweep', (p_now at time zone s.timezone)::date, 'cron'
    from public.search_segments s
   where exists (
           select 1 from public.profile_segments ps
             join public.profiles p on p.id = ps.profile_id
             join public.users u on u.id = p.user_id
            where ps.segment_id = s.id
              and p.is_active
              and extract(isodow from p_now at time zone s.timezone)::smallint = any (p.run_days))
     and (p_now at time zone s.timezone)::time < (rolekart.cfg('sweep_deadline') #>> '{}')::time
  on conflict do nothing;
  get diagnostics v_sweeps = row_count;

  insert into public.runs (profile_id, run_type, run_date, search_mode, requested_by)
  select p.id, 'match', (p_now at time zone u.timezone)::date,
         case
           when not exists (select 1 from public.profile_segments ps where ps.profile_id = p.id)
             then 'fallback_search'
           when exists (
             select 1 from public.profile_segments ps
               join public.runs sw on sw.segment_id = ps.segment_id and sw.run_type = 'sweep'
                and sw.run_date = (p_now at time zone u.timezone)::date
              where ps.profile_id = p.id and sw.status in ('failed','timed_out'))
             then 'fallback_search'
           else 'segment'
         end,
         'cron'
    from public.profiles p
    join public.users u on u.id = p.user_id
   where p.is_active
     and extract(isodow from p_now at time zone u.timezone)::smallint = any (p.run_days)
     and (p_now at time zone u.timezone)::time < p.results_ready_by
     and (
       not exists (select 1 from public.profile_segments ps where ps.profile_id = p.id)
       or not exists (
         select 1 from public.profile_segments ps
          where ps.profile_id = p.id
            and not exists (
              select 1 from public.runs sw
               where sw.segment_id = ps.segment_id and sw.run_type = 'sweep'
                 and sw.run_date = (p_now at time zone u.timezone)::date
                 and sw.status in ('succeeded','failed','timed_out'))))
  on conflict do nothing;
  get diagnostics v_matches = row_count;

  return jsonb_build_object('sweeps_queued', v_sweeps, 'matches_queued', v_matches);
end;
$$;

-- dispatch (every 15 min): claim a slice of the queue (sweeps first), capped by in_flight_cap,
-- with match batches sized so dispatch spreads across 00:00-dispatch_window_end local; then ask
-- the dispatch-runs Edge Function (via pg_net) to POST a signed webhook for each claimed run.
create or replace function rolekart.dispatch_queued_runs(p_now timestamptz default now())
returns int language plpgsql security definer set search_path = '' as $$
declare
  v_url text;
  v_auth text;
  v_cap int := (rolekart.cfg('in_flight_cap'))::int;
  v_backoff int := (rolekart.cfg('dispatch_backoff_minutes'))::int;
  v_in_flight int;
  v_sweeps int;
  v_others int;
  v_local time;
  v_end time := (rolekart.cfg('dispatch_window_end') #>> '{}')::time;
  v_ticks int;
  v_batch int;
  v_ids uuid[];
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'rolekart_dispatch_fn_url';
  select decrypted_secret into v_auth from vault.decrypted_secrets where name = 'rolekart_dispatch_fn_auth';
  if v_url is null or v_auth is null then
    raise warning 'rolekart: Vault secrets rolekart_dispatch_fn_url / rolekart_dispatch_fn_auth are not set; nothing dispatched';
    return 0;
  end if;

  select count(*) into v_in_flight from public.runs where status in ('dispatched','running');
  if v_in_flight >= v_cap then
    return 0;
  end if;

  select count(*) filter (where r.run_type = 'sweep'), count(*) filter (where r.run_type <> 'sweep')
    into v_sweeps, v_others
    from public.runs r
   where r.status = 'queued'
     and (r.dispatch_attempts = 0 or r.dispatched_at is null
          or r.dispatched_at + make_interval(mins => v_backoff * power(2, r.dispatch_attempts - 1)::int) <= p_now);

  v_local := (p_now at time zone (rolekart.cfg('dispatch_tz') #>> '{}'))::time;
  if v_local < v_end then
    v_ticks := greatest(1, floor(extract(epoch from (v_end - v_local)) / 900)::int);
  else
    v_ticks := 1;
  end if;
  v_batch := least(v_cap - v_in_flight, v_sweeps + ceil(v_others::numeric / v_ticks)::int);
  if v_batch <= 0 then
    return 0;
  end if;

  with claimed as (
    select r.id from public.runs r
     where r.status = 'queued'
       and (r.dispatch_attempts = 0 or r.dispatched_at is null
            or r.dispatched_at + make_interval(mins => v_backoff * power(2, r.dispatch_attempts - 1)::int) <= p_now)
     order by case r.run_type when 'sweep' then 0 else 1 end, r.created_at, r.id
     limit v_batch
     for update skip locked
  ), upd as (
    update public.runs r
       set status = 'dispatched', dispatched_at = p_now,
           dispatch_attempts = r.dispatch_attempts + 1, error_code = null, error_message = null
      from claimed c where r.id = c.id
    returning r.id
  )
  select array_agg(id) into v_ids from upd;

  if v_ids is null then
    return 0;
  end if;

  perform net.http_post(
    url := v_url,
    body := jsonb_build_object('action', 'dispatch', 'run_ids', to_jsonb(v_ids)),
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_auth),
    timeout_milliseconds := 60000
  );
  return cardinality(v_ids);
end;
$$;

-- reap (every 5 min). Queued runs waiting for a slot are left alone.
create or replace function rolekart.reap_stuck_runs(p_now timestamptz default now())
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  n1 interval := make_interval(mins => (rolekart.cfg('reap_dispatch_minutes'))::int);
  n2 interval := make_interval(mins => (rolekart.cfg('reap_heartbeat_minutes'))::int);
  grace interval := make_interval(mins => (rolekart.cfg('deadline_retry_grace_minutes'))::int);
  v_redispatched int; v_no_start int; v_no_heartbeat int; v_deadline_retry int; v_deadline_timeout int;
begin
  -- dispatched, never reported running after N1: re-dispatch once, then fail
  update public.runs set status = 'queued'
   where status = 'dispatched' and started_at is null and dispatched_at < p_now - n1
     and dispatch_attempts < 2;
  get diagnostics v_redispatched = row_count;

  update public.runs
     set status = 'failed', error_code = 'no_start', finished_at = p_now,
         error_message = 'dispatched but the worker never reported running'
   where status = 'dispatched' and started_at is null and dispatched_at < p_now - n1;
  get diagnostics v_no_start = row_count;

  -- running with no heartbeat or final batch after N2
  update public.runs
     set status = 'timed_out', error_code = 'no_heartbeat', finished_at = p_now,
         duration_ms = (extract(epoch from (p_now - coalesce(started_at, dispatched_at, p_now))) * 1000)::int
   where status = 'running' and coalesce(last_heartbeat_at, started_at) < p_now - n2;
  get diagnostics v_no_heartbeat = row_count;

  -- past deadline (sweep ~01:30 local, match results_ready_by): retry once, then timed_out
  update public.runs r
     set status = 'queued', started_at = null, last_heartbeat_at = null
   where r.status in ('dispatched','running') and r.run_type in ('sweep','match')
     and r.dispatch_attempts < 2 and rolekart.run_deadline(r.id) <= p_now;
  get diagnostics v_deadline_retry = row_count;

  update public.runs r
     set status = 'timed_out', error_code = 'deadline_missed', finished_at = p_now,
         duration_ms = (extract(epoch from (p_now - coalesce(r.started_at, r.dispatched_at, p_now))) * 1000)::int
   where r.status in ('dispatched','running') and r.run_type in ('sweep','match')
     and r.dispatch_attempts >= 2 and rolekart.run_deadline(r.id) + grace <= p_now;
  get diagnostics v_deadline_timeout = row_count;

  return jsonb_build_object(
    'redispatched', v_redispatched, 'failed_no_start', v_no_start,
    'timed_out_no_heartbeat', v_no_heartbeat,
    'deadline_retried', v_deadline_retry, 'deadline_timed_out', v_deadline_timeout);
end;
$$;

-- cleanup (nightly): purge old nonces and expired idempotency keys.
create or replace function rolekart.cleanup_old_rows(p_now timestamptz default now())
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_nonces int; v_keys int;
begin
  delete from public.agent_nonces
   where seen_at < p_now - make_interval(secs => 2 * (rolekart.cfg('nonce_window_seconds'))::int);
  get diagnostics v_nonces = row_count;
  delete from public.idempotency_keys
   where created_at < p_now - make_interval(days => (rolekart.cfg('idempotency_ttl_days'))::int);
  get diagnostics v_keys = row_count;
  return jsonb_build_object('nonces_deleted', v_nonces, 'idempotency_keys_deleted', v_keys);
end;
$$;

-- contact-refresh (monthly): contacts last checked more than contact_refresh_days ago become stale
-- (hidden from users) until the next sweep that includes the company re-checks them.
create or replace function rolekart.flag_stale_contacts(p_now timestamptz default now())
returns int language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  update public.contacts set status = 'stale'
   where status = 'active'
     and last_checked_at < p_now - make_interval(days => (rolekart.cfg('contact_refresh_days'))::int);
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

-- Phase 0 acceptance report for one local morning: did profiles in the same segment share one
-- sweep, and did every due match run succeed before results_ready_by?
create or replace function rolekart.phase0_report(p_run_date date)
returns jsonb language sql stable security definer set search_path = '' as $$
  with due as (
    select p.id, p.name, p.results_ready_by, u.timezone
      from public.profiles p join public.users u on u.id = p.user_id
     where p.is_active and extract(isodow from p_run_date)::smallint = any (p.run_days)
  ), seg as (
    select s.segment_key,
           (select count(*) from public.profile_segments ps join due on due.id = ps.profile_id
             where ps.segment_id = s.id)::int as due_profiles,
           (select count(*) from public.runs r
             where r.segment_id = s.id and r.run_type = 'sweep' and r.run_date = p_run_date)::int as sweeps,
           (select string_agg(r.status, ',') from public.runs r
             where r.segment_id = s.id and r.run_type = 'sweep' and r.run_date = p_run_date) as sweep_status
      from public.search_segments s
  ), prof as (
    select due.id, due.name, r.status, r.search_mode, r.dispatched_at, r.finished_at, r.usage_units,
           (p_run_date + due.results_ready_by) at time zone due.timezone as ready_by,
           to_char(r.dispatched_at at time zone due.timezone, 'HH24:MI') as dispatched_local,
           to_char(r.finished_at at time zone due.timezone, 'HH24:MI') as finished_local,
           (select count(*) from public.matches m where m.run_id = r.id and m.delivered_at is not null)::int as published
      from due
      left join public.runs r on r.profile_id = due.id and r.run_type = 'match' and r.run_date = p_run_date
  )
  select jsonb_build_object(
    'run_date', p_run_date,
    'segments', (select coalesce(jsonb_agg(to_jsonb(seg) order by seg.segment_key), '[]'::jsonb)
                   from seg where due_profiles > 0),
    'profiles', (select coalesce(jsonb_agg(jsonb_build_object(
                     'profile_id', prof.id, 'name', prof.name, 'status', prof.status,
                     'search_mode', prof.search_mode, 'dispatched_local', prof.dispatched_local,
                     'finished_local', prof.finished_local, 'published', prof.published,
                     'finished_by_ready_by', prof.finished_at is not null and prof.finished_at <= prof.ready_by)
                   order by prof.name), '[]'::jsonb) from prof),
    'checks', jsonb_build_object(
      'one_sweep_per_segment', not exists (select 1 from seg where due_profiles > 0 and sweeps <> 1),
      'shared_segments', (select count(*) from seg where due_profiles > 1 and sweeps = 1),
      'profiles_due', (select count(*) from prof),
      'matches_succeeded', (select count(*) from prof where status = 'succeeded'),
      'all_matches_before_ready_by', not exists (
         select 1 from prof where status is distinct from 'succeeded'
                               or finished_at is null or finished_at > ready_by))
  )
$$;

revoke all on all functions in schema rolekart from public;
