-- Manual triggers: queue a sweep or a profile run immediately, ignoring run_days and the
-- overnight window. Dispatch is still a separate call to rolekart.dispatch_queued_runs()
-- (in_flight_cap still applies). Do not apply this to the live project until the PR is merged.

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

-- Queue a sweep for a segment for the segment-local date of p_now, ignoring run_days and
-- the early-window cutoff. If that sweep already exists, return its id (unique per morning).
create or replace function rolekart.trigger_sweep_now(p_segment_id uuid, p_now timestamptz default now())
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_date date;
begin
  select (p_now at time zone s.timezone)::date into v_date
    from public.search_segments s where s.id = p_segment_id;
  if v_date is null then
    raise exception 'rolekart.trigger_sweep_now: unknown segment %', p_segment_id;
  end if;

  insert into public.runs (segment_id, run_type, run_date, requested_by, created_at)
  values (p_segment_id, 'sweep', v_date, 'manual', p_now)
  on conflict do nothing;

  select r.id into v_id
    from public.runs r
   where r.segment_id = p_segment_id and r.run_type = 'sweep' and r.run_date = v_date;
  return v_id;
end;
$$;

-- Queue a run for a profile immediately: any missing segment sweeps for the owner's local date,
-- plus an on_demand run (does not collide with a scheduled match for the same morning).
-- Ignores run_days and results_ready_by. Returns existing unfinished on_demand for that date
-- if one is already queued/dispatched/running.
create or replace function rolekart.trigger_run_now(p_profile_id uuid, p_now timestamptz default now())
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_date date;
  v_mode text;
  v_run uuid;
  v_sweeps uuid[] := '{}';
  v_seg uuid;
begin
  select (p_now at time zone u.timezone)::date into v_date
    from public.profiles p join public.users u on u.id = p.user_id
   where p.id = p_profile_id;
  if v_date is null then
    raise exception 'rolekart.trigger_run_now: unknown profile %', p_profile_id;
  end if;

  for v_seg in
    select ps.segment_id from public.profile_segments ps where ps.profile_id = p_profile_id
  loop
    v_sweeps := array_append(v_sweeps, rolekart.trigger_sweep_now(v_seg, p_now));
  end loop;

  v_mode := case
    when not exists (select 1 from public.profile_segments ps where ps.profile_id = p_profile_id)
      then 'fallback_search'
    else 'segment'
  end;

  select r.id into v_run
    from public.runs r
   where r.profile_id = p_profile_id and r.run_type = 'on_demand' and r.run_date = v_date
     and r.status in ('queued','dispatched','running')
   order by r.created_at
   limit 1;

  if v_run is null then
    insert into public.runs (profile_id, run_type, run_date, search_mode, requested_by, created_at)
    values (p_profile_id, 'on_demand', v_date, v_mode, 'manual', p_now)
    returning id into v_run;
  end if;

  return jsonb_build_object(
    'run_id', v_run,
    'run_type', 'on_demand',
    'run_date', v_date,
    'search_mode', v_mode,
    'sweep_ids', to_jsonb(v_sweeps)
  );
end;
$$;

revoke all on function rolekart.run_deadline(uuid) from public;
revoke all on function rolekart.trigger_sweep_now(uuid, timestamptz) from public;
revoke all on function rolekart.trigger_run_now(uuid, timestamptz) from public;
