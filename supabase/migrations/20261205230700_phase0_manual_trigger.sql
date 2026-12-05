-- Manual triggers: queue a sweep or a profile run immediately, ignoring run_days and the
-- overnight window. Dispatch is still a separate call to rolekart.dispatch_queued_runs()
-- (in_flight_cap still applies). Do not apply this to the live project until the PR is merged.
-- Dispatch and reaper changes for on_demand runs are in 20261205231500_phase0_on_demand_dispatch_reap.sql.

-- Manual sweeps/matches would otherwise inherit the morning deadline (01:30 / 07:00 local) and
-- be reaped immediately if queued later in the day. Manual and on_demand runs get a budget
-- after dispatch (or created_at if not yet dispatched).
create or replace function rolekart.run_deadline(p_run_id uuid)
returns timestamptz language sql stable set search_path = '' as $$
  select case
           when r.requested_by = 'manual' or r.run_type = 'on_demand' then
             coalesce(r.dispatched_at, r.created_at)
             + make_interval(mins => (rolekart.cfg('on_demand_deadline_minutes'))::int)
           when r.run_type = 'sweep' then
             (r.run_date + (rolekart.cfg('sweep_deadline') #>> '{}')::time) at time zone s.timezone
           when r.run_type = 'match' then
             (r.run_date + p.results_ready_by) at time zone u.timezone
           else
             coalesce(r.dispatched_at, r.created_at)
             + make_interval(mins => (rolekart.cfg('on_demand_deadline_minutes'))::int)
         end
    from public.runs r
    left join public.search_segments s on s.id = r.segment_id
    left join public.profiles p on p.id = r.profile_id
    left join public.users u on u.id = p.user_id
   where r.id = p_run_id
$$;

-- At most one unfinished on_demand run per profile per local date, so trigger_run_now is safe to
-- call twice and two sessions cannot both queue one.
create unique index runs_one_active_on_demand_per_day on public.runs (profile_id, run_date)
  where run_type = 'on_demand' and status in ('queued','dispatched','running');

-- True while an on_demand segment-mode run still has a mapped same-date sweep that is not
-- terminal. dispatch_queued_runs() skips such runs whatever in_flight_cap allows.
create or replace function rolekart.run_waiting_on_sweeps(p_run_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select r.run_type = 'on_demand' and r.search_mode = 'segment' and exists (
           select 1
             from public.profile_segments ps
             join public.runs sw on sw.segment_id = ps.segment_id and sw.run_type = 'sweep'
              and sw.run_date = r.run_date
            where ps.profile_id = r.profile_id
              and sw.status in ('queued','dispatched','running'))
    from public.runs r
   where r.id = p_run_id
$$;

-- Queue a sweep for a segment for the segment-local date of p_now, ignoring run_days and the
-- early-window cutoff. There is at most one sweep per segment per local date, so an existing
-- one is never duplicated. The returned status says what happened:
--   queued             a new manual sweep was queued
--   requeued           an existing cron sweep was still queued but past its morning deadline;
--                      it is now manual with a fresh run_deadline budget, so it can dispatch
--   existing_active    a sweep is already queued (in time), dispatched, or running; nothing changed
--   already_succeeded  today's sweep finished; nothing to queue (matches reuse its jobs)
--   already_failed     today's sweep failed or timed out; it is not resurrected (its batches are
--                      recorded); profiles fall back to their own search
create or replace function rolekart.trigger_sweep_now(p_segment_id uuid, p_now timestamptz default now())
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_date date;
  v_run public.runs%rowtype;
  v_status text;
begin
  select (p_now at time zone s.timezone)::date into v_date
    from public.search_segments s where s.id = p_segment_id;
  if v_date is null then
    raise exception 'rolekart.trigger_sweep_now: unknown segment %', p_segment_id;
  end if;

  insert into public.runs (segment_id, run_type, run_date, requested_by, created_at)
  values (p_segment_id, 'sweep', v_date, 'manual', p_now)
  on conflict do nothing
  returning * into v_run;

  if v_run.id is not null then
    v_status := 'queued';
  else
    select * into v_run from public.runs r
     where r.segment_id = p_segment_id and r.run_type = 'sweep' and r.run_date = v_date
       for update;
    if v_run.status = 'succeeded' then
      v_status := 'already_succeeded';
    elsif v_run.status in ('failed','timed_out') then
      v_status := 'already_failed';
    elsif v_run.status = 'queued' and v_run.requested_by = 'cron'
          and rolekart.run_deadline(v_run.id) <= p_now then
      update public.runs
         set requested_by = 'manual', created_at = p_now,
             dispatch_attempts = 0, dispatched_at = null
       where id = v_run.id
      returning * into v_run;
      v_status := 'requeued';
    else
      v_status := 'existing_active';
    end if;
  end if;

  return jsonb_build_object(
    'sweep_id', v_run.id, 'status', v_status, 'run_date', v_date,
    'run_status', v_run.status, 'requested_by', v_run.requested_by);
end;
$$;

-- Queue a run for an active profile immediately: any missing segment sweeps for today, plus an
-- on_demand run (it does not collide with a scheduled match for the same morning). Ignores
-- run_days and results_ready_by. The run uses fallback_search when the profile has no segment or
-- a mapped same-day sweep failed / timed out (as tick_queue_runs does). Otherwise it uses the
-- shared sweep and waits for it: dispatch skips it until every mapped sweep is terminal.
-- Returns the existing unfinished on_demand run for today if there is one.
create or replace function rolekart.trigger_run_now(p_profile_id uuid, p_now timestamptz default now())
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_date date;
  v_active boolean;
  v_mode text := 'segment';
  v_run uuid;
  v_status text := 'queued';
  v_sweeps jsonb := '[]';
  v_sweep jsonb;
  v_seg uuid;
begin
  select (p_now at time zone u.timezone)::date, p.is_active into v_date, v_active
    from public.profiles p join public.users u on u.id = p.user_id
   where p.id = p_profile_id;
  if v_date is null then
    raise exception 'rolekart.trigger_run_now: unknown profile %', p_profile_id;
  end if;
  if not v_active then
    raise exception 'rolekart.trigger_run_now: profile % is not active', p_profile_id;
  end if;

  if not exists (select 1 from public.profile_segments ps where ps.profile_id = p_profile_id) then
    v_mode := 'fallback_search';
  end if;

  for v_seg in
    select ps.segment_id from public.profile_segments ps
     where ps.profile_id = p_profile_id order by ps.segment_id
  loop
    v_sweep := rolekart.trigger_sweep_now(v_seg, p_now);
    v_sweeps := v_sweeps || jsonb_build_array(v_sweep);
    if v_sweep ->> 'status' = 'already_failed' then
      v_mode := 'fallback_search';
    end if;
  end loop;

  insert into public.runs (profile_id, run_type, run_date, search_mode, requested_by, created_at)
  values (p_profile_id, 'on_demand', v_date, v_mode, 'manual', p_now)
  on conflict (profile_id, run_date)
    where run_type = 'on_demand' and status in ('queued','dispatched','running')
  do nothing
  returning id into v_run;

  if v_run is null then
    select r.id, r.search_mode into v_run, v_mode
      from public.runs r
     where r.profile_id = p_profile_id and r.run_type = 'on_demand' and r.run_date = v_date
       and r.status in ('queued','dispatched','running');
    v_status := 'existing_active';
  end if;

  return jsonb_build_object(
    'run_id', v_run,
    'run_type', 'on_demand',
    'status', v_status,
    'run_date', v_date,
    'search_mode', v_mode,
    'waiting_on_sweeps', coalesce(rolekart.run_waiting_on_sweeps(v_run), false),
    'sweep_ids', (select coalesce(jsonb_agg(e -> 'sweep_id'), '[]') from jsonb_array_elements(v_sweeps) e),
    'sweeps', v_sweeps
  );
end;
$$;

-- Operator-only: not callable through the Data API.
revoke all on function rolekart.run_deadline(uuid) from public, anon, authenticated;
revoke all on function rolekart.run_waiting_on_sweeps(uuid) from public, anon, authenticated;
revoke all on function rolekart.trigger_sweep_now(uuid, timestamptz) from public, anon, authenticated;
revoke all on function rolekart.trigger_run_now(uuid, timestamptz) from public, anon, authenticated;
