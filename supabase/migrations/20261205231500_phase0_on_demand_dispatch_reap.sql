-- on_demand runs (rolekart.trigger_run_now) need two scheduler changes. Do not apply this to the
-- live project until the PR that adds it is merged. It redefines functions from
-- 20261205120100_phase0_scheduling_functions.sql; that file is left untouched.
--
-- 1. dispatch_queued_runs never dispatches an on_demand segment-mode run while a mapped same-date
--    sweep is queued, dispatched, or running, whatever in_flight_cap allows. If a mapped sweep
--    failed or timed out, the queued on_demand run switches to fallback_search first (the same
--    rule tick_queue_runs applies to scheduled matches).
-- 2. reap_stuck_runs enforces run_deadline for on_demand runs too (retry once, then timed_out).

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

  -- A mapped sweep failed or timed out: search for the profile instead of waiting for shared jobs.
  update public.runs r
     set search_mode = 'fallback_search'
   where r.status = 'queued' and r.run_type = 'on_demand' and r.search_mode = 'segment'
     and exists (
       select 1
         from public.profile_segments ps
         join public.runs sw on sw.segment_id = ps.segment_id and sw.run_type = 'sweep'
          and sw.run_date = r.run_date
        where ps.profile_id = r.profile_id and sw.status in ('failed','timed_out'));

  select count(*) into v_in_flight from public.runs where status in ('dispatched','running');
  if v_in_flight >= v_cap then
    return 0;
  end if;

  select count(*) filter (where r.run_type = 'sweep'), count(*) filter (where r.run_type <> 'sweep')
    into v_sweeps, v_others
    from public.runs r
   where r.status = 'queued'
     and not coalesce(rolekart.run_waiting_on_sweeps(r.id), false)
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
       and not coalesce(rolekart.run_waiting_on_sweeps(r.id), false)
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

  -- past deadline (sweep ~01:30 local, match results_ready_by, manual / on_demand budget): retry once, then timed_out
  update public.runs r
     set status = 'queued', started_at = null, last_heartbeat_at = null
   where r.status in ('dispatched','running') and r.run_type in ('sweep','match','on_demand')
     and r.dispatch_attempts < 2 and rolekart.run_deadline(r.id) <= p_now;
  get diagnostics v_deadline_retry = row_count;

  update public.runs r
     set status = 'timed_out', error_code = 'deadline_missed', finished_at = p_now,
         duration_ms = (extract(epoch from (p_now - coalesce(r.started_at, r.dispatched_at, p_now))) * 1000)::int
   where r.status in ('dispatched','running') and r.run_type in ('sweep','match','on_demand')
     and r.dispatch_attempts >= 2 and rolekart.run_deadline(r.id) + grace <= p_now;
  get diagnostics v_deadline_timeout = row_count;

  return jsonb_build_object(
    'redispatched', v_redispatched, 'failed_no_start', v_no_start,
    'timed_out_no_heartbeat', v_no_heartbeat,
    'deadline_retried', v_deadline_retry, 'deadline_timed_out', v_deadline_timeout);
end;
$$;

revoke all on function rolekart.dispatch_queued_runs(timestamptz) from public, anon, authenticated;
revoke all on function rolekart.reap_stuck_runs(timestamptz) from public, anon, authenticated;
