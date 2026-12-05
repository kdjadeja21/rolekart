// Phase 0 overnight test, simulated end to end against real Postgres (PGlite): 10 profiles,
// Monday 2026-12-07 IST. pg_cron is replaced by calling the same functions every 15 minutes with a
// simulated clock; pg_net is replaced by a table that records the dispatch-runs calls; the RoleKart
// Worker is replaced by a scripted bot that calls the real agent endpoint functions.
import { beforeAll, describe, expect, it } from "vitest";
import { MatchContextV11, SweepContextV11 } from "../src/contract/context.ts";
import { getContext, postResults, postStatus } from "../src/server/agent.ts";
import { ist, makeDb, plusMin, seedPhase0, setVault, type TestDb } from "./helpers/pg.ts";

const DAY = "2026-12-07"; // Monday

async function tick(db: TestDb, t: Date) {
  return (await db.one<{ r: any }>("select rolekart.tick_queue_runs($1::timestamptz) as r", [t.toISOString()])).r;
}
async function dispatch(db: TestDb, t: Date): Promise<string[]> {
  const before = (await db.one<{ n: number }>("select coalesce(max(id), 0)::int as n from net.calls")).n;
  await db.query("select rolekart.dispatch_queued_runs($1::timestamptz)", [t.toISOString()]);
  const calls = await db.query<{ body: { run_ids: string[] }; headers: Record<string, string> }>(
    "select body, headers from net.calls where id > $1 order by id", [before]);
  for (const c of calls) expect(c.headers.Authorization).toBe("Bearer test-fn-bearer");
  return calls.flatMap((c) => c.body.run_ids);
}

function sweepJobs(segmentKey: string, stack: string, runId: string) {
  const slug = segmentKey.replace(/[^a-z0-9]+/g, "-");
  return {
    schema_version: "1.1", run_id: runId, kind: "sweep", batch: { seq: 1, final: true },
    jobs: [0, 1, 2].map((i) => ({
      title: `${stack} role ${i}`,
      company: { name: `Co ${slug} ${i}`, website: `https://co-${i}-${slug}.example.com`,
                 linkedin_url: `https://www.linkedin.com/company/co-${i}-${slug}`,
                 linkedin_checked_at: "2026-12-06T19:00:00Z", x_status: "not_found" },
      job_type: segmentKey.split("|")[0],
      cities: ["Remote"], is_remote: true,
      apply_url: `https://jobs.example.com/${slug}/${i}?utm_source=rk`,
      source: "other",
      link: { status: i === 2 ? "closed" : "ok", http_status: i === 2 ? 404 : 200, checked_at: "2026-12-06T19:01:00Z" },
      contacts: i === 0 ? [
        { name: "Real Founder", role_kind: "founder", linkedin_url: `https://www.linkedin.com/in/founder-${slug}`,
          evidence_url: `https://co-0-${slug}.example.com/team`, confidence: "high" },
        { name: "Guessed Person", role_kind: "other", linkedin_url: `https://www.linkedin.com/in/guess-${slug}`,
          evidence_url: "https://www.linkedin.com/search/results/people/?q=co", confidence: "low" },
      ] : [],
    })),
    summary: { sources_searched: ["other"], candidates_found: 3 },
  };
}

/** Scripted RoleKart Worker: running -> context -> results -> succeeded, using the real endpoints. */
async function bot(db: TestDb, runId: string, start: Date) {
  expect((await postStatus(db, runId, { state: "running" }, start)).status).toBe(200);
  const ctx = await getContext(db, runId, plusMin(start, 1));
  expect(ctx.status).toBe(200);
  const c = ctx.body as any;
  let results: object;
  if (c.run.type === "sweep") {
    expect(SweepContextV11.safeParse(c).success).toBe(true);
    expect(JSON.stringify(c)).not.toMatch(/rolekart\.test|portfolioadityasinh/); // no profile PII in sweeps
    results = sweepJobs(c.segment.segment_key, c.segment.stack_family, runId);
  } else if (c.run.search_mode === "segment") {
    expect(MatchContextV11.safeParse(c).success).toBe(true);
    results = {
      schema_version: "1.1", run_id: runId, kind: "match", batch: { seq: 1, final: true },
      matches: c.candidate_job_ids.map((id: string, i: number) => ({
        job_id: id,
        match: { match_pct: 90 - i * 10, why: "Stack overlap", matched_skills: c.profile.skills.slice(0, 2) },
        trending: i === 1
          ? { is_trending: true, trend_reason: "Up this month", skill_gap: { skills: ["Docker"] } }
          : { is_trending: false },
      })),
      profile_insights: { skills: c.profile.skills },
    };
  } else {
    expect(c.candidate_job_ids).toEqual([]);
    results = {
      schema_version: "1.1", run_id: runId, kind: "fallback", batch: { seq: 1, final: true },
      jobs: [{ title: "Associate Product Manager", company: { name: "Fallback Fintech Pvt Ltd", x_status: "not_found" },
               job_type: "full_time", cities: ["Bengaluru"], is_remote: false,
               apply_url: "https://wellfound.com/jobs/apm-1", source: "wellfound",
               link: { status: "unverified", checked_at: "2026-12-06T20:00:00Z" } }],
      matches: [{ apply_url: "https://wellfound.com/jobs/apm-1",
                  match: { match_pct: 72, why: "Backend to PM path" }, trending: { is_trending: false } }],
    };
  }
  const r = await postResults(db, runId, JSON.stringify(results), plusMin(start, 3));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const done = await postStatus(db, runId, {
    state: "succeeded", stats: { found: 3, kept: 2 },
    usage: { tool_calls: 12, pages_fetched: 9, usage_units: 5000, cost_estimate: null },
  }, plusMin(start, 5));
  expect(done.status).toBe(200);
}

describe("Phase 0 overnight run: 10 profiles, Monday", () => {
  let db: TestDb;
  const dispatchLog: Array<{ at: string; ids: string[] }> = [];

  beforeAll(async () => {
    db = await makeDb();
    await seedPhase0(db);
    await setVault(db);
    for (let k = 0; k * 15 <= 6 * 60 + 45; k++) {
      const t = plusMin(ist(DAY, "00:00"), k * 15);
      await tick(db, t);
      const reap = (await db.one<{ r: any }>("select rolekart.reap_stuck_runs($1::timestamptz) as r", [t.toISOString()])).r;
      expect(Object.values(reap).every((n) => n === 0)).toBe(true);
      const ids = await dispatch(db, t);
      if (ids.length) dispatchLog.push({ at: t.toISOString(), ids });
      for (const id of ids) await bot(db, id, plusMin(t, 2));
    }
  });

  it("maps the 10 seed profiles to 3 shared segments plus 1 fallback profile", async () => {
    const segs = await db.query<{ segment_key: string; n: number }>(
      `select s.segment_key, count(*)::int as n from public.profile_segments ps
         join public.search_segments s on s.id = ps.segment_id group by 1 order by 1`);
    expect(segs).toEqual([
      { segment_key: "full_time|bengaluru,remote|backend", n: 3 },
      { segment_key: "internship|ahmedabad,gandhinagar,remote|fullstack", n: 4 },
      { segment_key: "internship|remote|frontend", n: 2 },
    ]);
    expect((await db.one<{ n: number }>("select count(*)::int as n from public.profiles")).n).toBe(10);
  });

  it("profiles in the same segment share one sweep, and every match finished before 07:00 IST", async () => {
    const report = (await db.one<{ r: any }>("select rolekart.phase0_report($1::date) as r", [DAY])).r;
    expect(report.checks).toEqual({
      one_sweep_per_segment: true, shared_segments: 3, profiles_due: 10,
      matches_succeeded: 10, all_matches_before_ready_by: true,
    });
    const sweeps = await db.query("select id from public.runs where run_type = 'sweep'");
    expect(sweeps).toHaveLength(3);
    const priya = report.profiles.find((p: any) => p.name.startsWith("Priya"));
    expect(priya.search_mode).toBe("fallback_search");
    expect(report.profiles.filter((p: any) => p.search_mode === "segment")).toHaveLength(9);
  });

  it("dispatches sweeps first, then spreads match dispatch across the 00:00-06:00 window", async () => {
    expect((await db.one<{ v: string }>("select value::text as v from rolekart.config where key = 'in_flight_cap'")).v).toBe("1");
    // Phase 0 runs with in_flight_cap = 1: exactly one run per dispatch, and the 3 sweeps go first.
    expect(dispatchLog.every((d) => d.ids.length === 1)).toBe(true);
    const order = await db.query<{ run_type: string }>(
      "select run_type from public.runs order by dispatched_at, case run_type when 'sweep' then 0 else 1 end limit 3");
    expect(order.map((o) => o.run_type)).toEqual(["sweep", "sweep", "sweep"]);
    const matchTimes = await db.query<{ at: string }>(
      `select distinct to_char(dispatched_at at time zone 'Asia/Kolkata', 'HH24:MI') as at
         from public.runs where run_type = 'match' and search_mode = 'segment' order by 1`);
    expect(matchTimes.length).toBeGreaterThan(5); // staggered, not one burst
    expect(matchTimes.every((m) => m.at < "06:00")).toBe(true);
    const inFlightMax = Math.max(...dispatchLog.map((d) => d.ids.length));
    expect(inFlightMax).toBeLessThanOrEqual(4); // in_flight_cap
  });

  it("stores shared jobs once, drops closed links, never stores evidence-less contacts, publishes per profile", async () => {
    expect((await db.one<{ n: number }>("select count(*)::int as n from public.jobs where last_sweep_id is not null")).n).toBe(9);
    expect((await db.one<{ n: number }>("select count(*)::int as n from public.contacts")).n).toBe(3);
    expect((await db.one<{ n: number }>("select count(*)::int as n from public.contacts where name = 'Guessed Person'")).n).toBe(0);
    const perProfile = await db.query<{ name: string; published: number; trending: number }>(
      `select p.name, count(m.id) filter (where m.delivered_at is not null)::int as published,
              count(m.id) filter (where m.is_trending)::int as trending
         from public.profiles p left join public.matches m on m.profile_id = p.id group by 1 order by 1`);
    for (const p of perProfile) expect(p.published, p.name).toBe(p.name.startsWith("Priya") ? 1 : 2);
    const closedMatched = await db.one<{ n: number }>(
      "select count(*)::int as n from public.matches m join public.jobs j on j.id = m.job_id where j.link_status = 'closed'");
    expect(closedMatched.n).toBe(0);
  });

  it("records usage per run and rolls it up weekly by profile and by segment", async () => {
    const seg = await db.query<{ sweeps: number; tool_calls: number }>(
      "select sweeps::int, tool_calls::int from public.usage_by_segment_week");
    expect(seg).toHaveLength(3);
    for (const s of seg) expect(s).toEqual({ sweeps: 1, tool_calls: 12 });
    const prof = await db.query("select * from public.usage_by_profile_week");
    expect(prof).toHaveLength(10);
    const r = await db.one<{ d: number }>("select min(duration_ms)::int as d from public.runs");
    expect(r.d).toBe(5 * 60_000); // bot reports running at start and succeeded at start + 5 min
  });

  it("is idempotent: re-ticking queues nothing; non-run days queue nothing", async () => {
    expect(await tick(db, ist(DAY, "00:30"))).toEqual({ sweeps_queued: 0, matches_queued: 0 });
    expect(await tick(db, ist("2026-12-08", "00:15"))).toEqual({ sweeps_queued: 0, matches_queued: 0 }); // Tuesday
    expect(await tick(db, ist(DAY, "08:00"))).toEqual({ sweeps_queued: 0, matches_queued: 0 });
  });

  it("a match run only sees jobs it has not matched before (old picks never repeat)", async () => {
    const { id } = await db.one<{ id: string }>(
      "select r.id from public.runs r join public.profiles p on p.id = r.profile_id where p.name = 'Adityasinh'");
    await db.query("update public.runs set status = 'running', finished_at = null where id = $1", [id]);
    const ctx = (await getContext(db, id, ist(DAY, "06:59"))).body as any;
    expect(ctx.candidate_job_ids).toEqual([]);
    expect(ctx.history.seen_dedupe_keys).toHaveLength(2);
    await db.query("update public.runs set status = 'succeeded' where id = $1", [id]);
  });
});

describe("results and status endpoint rules", () => {
  let db: TestDb;
  let sweepId: string;
  const WED = "2026-12-09";

  beforeAll(async () => {
    db = await makeDb();
    await seedPhase0(db);
    await setVault(db);
    await tick(db, ist(WED, "00:05"));
    await dispatch(db, ist(WED, "00:05"));
    sweepId = (await db.one<{ id: string }>(
      `select r.id from public.runs r join public.search_segments s on s.id = r.segment_id
        where s.stack_family = 'backend'`)).id;
  });

  it("replays an identical batch, rejects a changed one, and closes the run after the final status", async () => {
    const t = ist(WED, "00:10");
    const body = JSON.stringify(sweepJobs("full_time|bengaluru,remote|backend", "backend", sweepId));
    const first = await postResults(db, sweepId, body, t);
    expect(first.status).toBe(200);
    expect((first.body as any).rejected).toEqual([{ index: 0, field: "contacts[1]", reason: "evidence_url_not_allowed" }]);
    expect(await postResults(db, sweepId, body, t)).toEqual(first);
    const changed = JSON.parse(body);
    changed.jobs.pop();
    expect(await postResults(db, sweepId, JSON.stringify(changed), t)).toMatchObject({ status: 409, body: { error: "batch_conflict" } });
    const wrongKind = { ...JSON.parse(body), kind: "match", matches: [], jobs: undefined, batch: { seq: 2, final: true } };
    expect((await postResults(db, sweepId, JSON.stringify(wrongKind), t)).body).toMatchObject({ error: "kind_mismatch" });
    expect((await postResults(db, sweepId, "{", t)).status).toBe(422);
    expect((await postStatus(db, sweepId, { state: "succeeded" }, t)).status).toBe(200);
    expect(await postStatus(db, sweepId, { state: "running" }, t)).toMatchObject({ status: 409, body: { error: "run_closed" } });
    expect((await postResults(db, sweepId, body, t)).status).toBe(409);
  });

  it("rejects matches for unknown jobs and drops low matches and duplicates", async () => {
    const t = ist(WED, "00:20");
    await tick(db, t);
    const { id } = await db.one<{ id: string }>(
      `select r.id from public.runs r join public.profiles p on p.id = r.profile_id
        where p.name = 'P0 Backend B1' and r.run_type = 'match'`);
    const ctx = (await getContext(db, id, t)).body as any;
    expect(ctx.candidate_job_ids).toHaveLength(2);
    expect(ctx.jobs.flatMap((j: any) => j.company.contacts.map((c: any) => c.name))).toEqual(["Real Founder"]);
    const mk = (job_id: string, pct: number) => ({ job_id, match: { match_pct: pct, why: "x" }, trending: { is_trending: false } });
    const res = await postResults(db, id, JSON.stringify({
      schema_version: "1.1", run_id: id, kind: "match", batch: { seq: 1, final: false },
      matches: [mk(ctx.candidate_job_ids[0], 80), mk(ctx.candidate_job_ids[1], 30), mk("00000000-0000-4000-8000-000000000000", 90)],
    }), t);
    expect(res.body).toMatchObject({ accepted: 1, rejected: [{ index: 2, reason: "unknown_job" }],
      dropped: [{ index: 1, reason: "low_match" }] });
    const dup = await postResults(db, id, JSON.stringify({
      schema_version: "1.1", run_id: id, kind: "match", batch: { seq: 2, final: true },
      matches: [mk(ctx.candidate_job_ids[0], 85)] }), t);
    expect(dup.body).toMatchObject({ accepted: 0, dropped: [{ reason: "duplicate" }] });
  });

  it("partial results from a failed match are still published", async () => {
    const { id } = await db.one<{ id: string }>(
      `select r.id from public.runs r join public.profiles p on p.id = r.profile_id where p.name = 'P0 Backend B1'`);
    const r = await postStatus(db, id, { state: "failed", error_code: "sources_unreachable",
      usage: { tool_calls: 4, pages_fetched: 2, usage_units: 8000, cost_estimate: null } }, ist(WED, "00:30"));
    expect(r.body).toMatchObject({ status: "failed", published: 1 });
  });
});

describe("reaper, dispatch retries and housekeeping", () => {
  it("re-dispatches a run that never started once, then fails it; times out silent runs", async () => {
    const db = await makeDb();
    await seedPhase0(db);
    await setVault(db);
    const FRI = "2026-12-11";
    // Reaper logic is independent of the cap; use 4 here so all four sweeps are in flight at once.
    await db.query("update rolekart.config set value = '4' where key = 'in_flight_cap'");
    await tick(db, ist(FRI, "00:00"));
    expect(await dispatch(db, ist(FRI, "00:00"))).toHaveLength(4);
    const reap1 = (await db.one<{ r: any }>("select rolekart.reap_stuck_runs($1::timestamptz) as r",
      [ist(FRI, "00:20").toISOString()])).r;
    expect(reap1.redispatched).toBe(4);
    // backoff: attempt 2 is not due until dispatched_at + 5 min
    expect(await dispatch(db, ist(FRI, "00:20"))).toHaveLength(4);
    const reap2 = (await db.one<{ r: any }>("select rolekart.reap_stuck_runs($1::timestamptz) as r",
      [ist(FRI, "00:40").toISOString()])).r;
    expect(reap2.failed_no_start).toBe(4);
    const failed = await db.query<{ error_code: string }>("select error_code from public.runs where status = 'failed'");
    expect(failed.map((f) => f.error_code)).toEqual(["no_start", "no_start", "no_start", "no_start"]);
    // sweeps failed -> the 9 segment profiles fall back to per-profile search
    expect(await tick(db, ist(FRI, "00:45"))).toEqual({ sweeps_queued: 0, matches_queued: 9 });
    const modes = await db.query<{ search_mode: string; n: number }>(
      "select search_mode, count(*)::int as n from public.runs where run_type = 'match' group by 1");
    expect(modes).toEqual([{ search_mode: "fallback_search", n: 10 }]);

    const { id } = await db.one<{ id: string }>(
      "select id from public.runs where run_type = 'match' and status = 'queued' limit 1");
    await db.query("update public.runs set status = 'dispatched', dispatched_at = $2::timestamptz, dispatch_attempts = 1 where id = $1",
      [id, ist(FRI, "01:00").toISOString()]);
    await postStatus(db, id, { state: "running" }, ist(FRI, "01:01"));
    const reap3 = (await db.one<{ r: any }>("select rolekart.reap_stuck_runs($1::timestamptz) as r",
      [ist(FRI, "01:40").toISOString()])).r;
    expect(reap3.timed_out_no_heartbeat).toBe(1);
  });

  it("does nothing (and says so) when the Vault secrets are missing", async () => {
    const db = await makeDb();
    await seedPhase0(db);
    await tick(db, ist("2026-12-07", "00:00"));
    expect((await db.one<{ n: number }>("select rolekart.dispatch_queued_runs($1::timestamptz) as n",
      [ist("2026-12-07", "00:00").toISOString()])).n).toBe(0);
    expect((await db.one<{ n: number }>("select count(*)::int as n from public.runs where status = 'queued'")).n).toBe(4);
  });

  it("flags contacts older than 30 days as stale and purges old nonces", async () => {
    const db = await makeDb();
    const c = await db.one<{ id: string }>(
      "insert into public.companies (company_key, name) values ('a.com', 'A') returning id");
    await db.query(
      `insert into public.contacts (company_id, name, linkedin_url, evidence_url, confidence, last_checked_at) values
        ($1, 'Old', 'https://linkedin.com/in/old', 'https://a.com/team', 'high', now() - interval '31 days'),
        ($1, 'New', 'https://linkedin.com/in/new', 'https://a.com/team', 'high', now() - interval '3 days')`, [c.id]);
    expect((await db.one<{ n: number }>("select rolekart.flag_stale_contacts() as n")).n).toBe(1);
    await db.query("insert into public.agent_nonces (nonce, run_id, seen_at) values ('n1', gen_random_uuid(), now() - interval '1 hour')");
    expect((await db.one<{ r: any }>("select rolekart.cleanup_old_rows() as r")).r.nonces_deleted).toBe(1);
  });

  it("registers the five pg_cron jobs from the spec (no Vercel Cron)", async () => {
    const db = await makeDb();
    const jobs = await db.query("select jobname, schedule, command from cron.job order by jobname");
    expect(jobs).toEqual([
      { jobname: "rolekart-cleanup", schedule: "15 3 * * *", command: "select rolekart.cleanup_old_rows()" },
      { jobname: "rolekart-contact-refresh", schedule: "0 2 1 * *", command: "select rolekart.flag_stale_contacts()" },
      { jobname: "rolekart-dispatch", schedule: "*/15 * * * *", command: "select rolekart.dispatch_queued_runs()" },
      { jobname: "rolekart-reap", schedule: "*/5 * * * *", command: "select rolekart.reap_stuck_runs()" },
      { jobname: "rolekart-tick", schedule: "*/15 * * * *", command: "select rolekart.tick_queue_runs()" },
    ]);
  });
});

describe("profiles: identity_key and RLS", () => {
  it("computes identity_key server-side and enforces unique (user_id, identity_key)", async () => {
    const db = await makeDb();
    const uid = await seedPhase0(db);
    const p = await db.one<{ identity_key: string }>(
      `insert into public.profiles (user_id, name, person_email, identity_key, role_types, locations)
       values ($1, 'X', '  New.Person@Example.com ', 'client-chosen', '{full_time}', '{Remote}') returning identity_key`, [uid]);
    expect(p.identity_key).toBe("new.person@example.com");
    await expect(db.query(
      `insert into public.profiles (user_id, name, person_email, role_types, locations)
       values ($1, 'X again', 'new.person@example.com', '{internship}', '{Remote}')`, [uid])).rejects.toThrow(/duplicate key/);
    const a = await db.one<{ identity_key: string }>("select identity_key from public.profiles where name = 'Adityasinh'");
    expect(a.identity_key).toBe("portfolioadityasinh.vercel.app");
    await expect(db.query(
      "insert into public.profiles (user_id, name, role_types, locations, about) values ($1, 'No id', '{internship}', '{Remote}', 'hi')",
      [uid])).rejects.toThrow();
  });

  it("users see only their own profiles, matches and runs; sweeps stay service-only; stale contacts hidden", async () => {
    const db = await makeDb();
    const owner = await seedPhase0(db);
    const other = (await db.one<{ id: string }>("insert into auth.users (email) values ('other@x.test') returning id")).id;
    await db.query("insert into public.users (id, email, timezone) values ($1, 'other@x.test', 'Asia/Kolkata')", [other]);
    await setVault(db);
    await tick(db, ist("2026-12-07", "00:00"));
    const c = await db.one<{ id: string }>("insert into public.companies (company_key, name) values ('a.com', 'A') returning id");
    await db.query(`insert into public.contacts (company_id, name, linkedin_url, evidence_url, confidence, status) values
      ($1, 'Active', 'https://linkedin.com/in/a', 'https://a.com', 'high', 'active'),
      ($1, 'Stale', 'https://linkedin.com/in/s', 'https://a.com', 'high', 'stale')`, [c.id]);

    const as = async (uid: string, sql: string) =>
      db.tx(async (q) => {
        await q.query("select set_config('request.jwt.claim.sub', $1, true)", [uid]);
        await q.query("set local role authenticated");
        return q.query<{ n: number }>(sql);
      });
    expect((await as(owner, "select count(*)::int as n from public.profiles"))[0]!.n).toBe(10);
    expect((await as(other, "select count(*)::int as n from public.profiles"))[0]!.n).toBe(0);
    expect((await as(owner, "select count(*)::int as n from public.runs"))[0]!.n).toBe(1); // fallback match only, no sweeps
    expect((await as(other, "select count(*)::int as n from public.runs"))[0]!.n).toBe(0);
    expect((await as(owner, "select count(*)::int as n from public.contacts"))[0]!.n).toBe(1);
    await expect(as(owner, "select count(*)::int as n from public.agent_nonces")).rejects.toThrow(/permission denied/);
    await expect(as(owner, "select rolekart.tick_queue_runs() as n")).rejects.toThrow(/permission denied/);
    await expect(as(owner, "update public.matches set match_pct = 100")).rejects.toThrow(/permission denied/);
  });
});

describe("manual triggers (ignore run_days and the overnight window)", () => {
  // Tuesday 15:00 IST: not a run_day, and long past the 01:30 sweep and 07:00 match deadlines.
  const T = ist("2026-12-08", "15:00");
  const iso = (d: Date) => d.toISOString();

  async function fresh() {
    const db = await makeDb();
    await seedPhase0(db);
    await setVault(db);
    return db;
  }
  async function segmentProfile(db: TestDb) {
    return db.one<{ id: string; segment_id: string }>(
      `select p.id, ps.segment_id from public.profiles p
         join public.profile_segments ps on ps.profile_id = p.id
        where p.is_active order by p.name limit 1`);
  }
  async function fallbackProfile(db: TestDb) {
    return db.one<{ id: string }>(
      `select p.id from public.profiles p
        where p.is_active and not exists (select 1 from public.profile_segments ps where ps.profile_id = p.id) limit 1`);
  }
  const runNow = async (db: TestDb, profileId: string, now = T) =>
    (await db.one<{ r: any }>("select rolekart.trigger_run_now($1::uuid, $2::timestamptz) as r", [profileId, iso(now)])).r;
  const sweepNow = async (db: TestDb, segmentId: string, now = T) =>
    (await db.one<{ r: any }>("select rolekart.trigger_sweep_now($1::uuid, $2::timestamptz) as r", [segmentId, iso(now)])).r;
  const reap = async (db: TestDb, now: Date) =>
    (await db.one<{ r: any }>("select rolekart.reap_stuck_runs($1::timestamptz) as r", [iso(now)])).r;
  const setStatus = (db: TestDb, id: string, status: string) =>
    db.query("update public.runs set status = $2, finished_at = now() where id = $1", [id, status]);
  const statusOf = async (db: TestDb, id: string) =>
    (await db.one<{ status: string }>("select status from public.runs where id = $1", [id])).status;

  it("queues a sweep and an on_demand run when tick would no-op; the new sweep is not reaped mid-day", async () => {
    const db = await fresh();
    expect(await tick(db, T)).toEqual({ sweeps_queued: 0, matches_queued: 0 });
    const profile = await segmentProfile(db);

    const out = await runNow(db, profile.id);
    expect(out).toMatchObject({ run_type: "on_demand", status: "queued", search_mode: "segment",
                                run_date: "2026-12-08", waiting_on_sweeps: true });
    expect(out.sweeps).toHaveLength(1);
    expect(out.sweeps[0]).toMatchObject({ status: "queued", requested_by: "manual" });
    const sweepId: string = out.sweep_ids[0];

    // Same call again is a no-op that says so.
    const again = await runNow(db, profile.id);
    expect(again).toMatchObject({ run_id: out.run_id, status: "existing_active" });
    expect(again.sweeps[0]).toMatchObject({ sweep_id: sweepId, status: "existing_active" });

    // Sweeps go first, on_demand waits. 15:00 is long past the 01:30 morning deadline.
    expect(await dispatch(db, T)).toEqual([sweepId]);
    const deadline = (await db.one<{ d: string }>("select rolekart.run_deadline($1::uuid) as d", [sweepId])).d;
    expect(new Date(deadline).getTime()).toBe(plusMin(T, 120).getTime());
    await db.query("update public.runs set status = 'running', started_at = $2, last_heartbeat_at = $2 where id = $1",
      [sweepId, iso(plusMin(T, 4))]);
    expect(await reap(db, plusMin(T, 5))).toMatchObject({ deadline_retried: 0, deadline_timed_out: 0 });
    expect(await statusOf(db, sweepId)).toBe("running");
  });

  it("requalifies a queued cron sweep that is past its morning deadline; leaves an in-time one alone", async () => {
    const db = await fresh();
    const monday = ist("2026-12-07", "00:00");
    expect(await tick(db, monday)).toMatchObject({ sweeps_queued: 3 });
    const profile = await segmentProfile(db);

    // 00:30 is before 01:30: the cron sweep is fine as it is.
    const inTime = await sweepNow(db, profile.segment_id, ist("2026-12-07", "00:30"));
    expect(inTime).toMatchObject({ status: "existing_active", requested_by: "cron" });

    // 03:00: past the deadline. A dispatched cron sweep would be reaped at once, so it becomes manual.
    const late = ist("2026-12-07", "03:00");
    const q = await sweepNow(db, profile.segment_id, late);
    expect(q).toMatchObject({ status: "requeued", requested_by: "manual", run_status: "queued" });
    await db.query("update rolekart.config set value = '3' where key = 'in_flight_cap'");
    expect(await dispatch(db, late)).toContain(q.sweep_id);
    // The two untouched cron sweeps are past 01:30 and get retried by the reaper. The manual one is not.
    expect(await reap(db, plusMin(late, 5))).toMatchObject({ deadline_retried: 2 });
    expect(await statusOf(db, q.sweep_id)).toBe("dispatched");
    const d = (await db.one<{ d: string }>("select rolekart.run_deadline($1::uuid) as d", [q.sweep_id])).d;
    expect(new Date(d).getTime()).toBe(plusMin(late, 120).getTime());
  });

  it("reports a finished or failed same-day sweep instead of silently reusing it", async () => {
    const db = await fresh();
    const profile = await segmentProfile(db);
    const first = await sweepNow(db, profile.segment_id);
    expect(first.status).toBe("queued");

    await setStatus(db, first.sweep_id, "succeeded");
    expect(await sweepNow(db, profile.segment_id)).toMatchObject({ sweep_id: first.sweep_id, status: "already_succeeded" });

    await setStatus(db, first.sweep_id, "failed");
    expect(await sweepNow(db, profile.segment_id)).toMatchObject({ sweep_id: first.sweep_id, status: "already_failed" });
    await setStatus(db, first.sweep_id, "timed_out");
    expect(await sweepNow(db, profile.segment_id)).toMatchObject({ status: "already_failed" });
    expect((await db.one<{ n: number }>(
      "select count(*)::int as n from public.runs where run_type = 'sweep' and segment_id = $1", [profile.segment_id])).n).toBe(1);
  });

  it("uses fallback_search when the mapped same-day sweep failed or timed out, or there is no segment", async () => {
    const db = await fresh();
    const profile = await segmentProfile(db);
    const sweep = await sweepNow(db, profile.segment_id);
    await setStatus(db, sweep.sweep_id, "timed_out");

    const out = await runNow(db, profile.id);
    expect(out).toMatchObject({ search_mode: "fallback_search", waiting_on_sweeps: false });
    expect(out.sweeps[0]).toMatchObject({ status: "already_failed" });

    const fb = await runNow(db, (await fallbackProfile(db)).id);
    expect(fb).toMatchObject({ search_mode: "fallback_search", sweep_ids: [], run_type: "on_demand" });
  });

  it("does not dispatch an on_demand run before its sweeps are terminal, whatever in_flight_cap allows", async () => {
    const db = await fresh();
    await db.query("update rolekart.config set value = '3' where key = 'in_flight_cap'");
    const profile = await segmentProfile(db);
    const out = await runNow(db, profile.id);
    const sweepId: string = out.sweep_ids[0];

    expect(await dispatch(db, T)).toEqual([sweepId]);          // cap 3 had room for both
    expect(await dispatch(db, plusMin(T, 15))).toEqual([]);    // sweep still dispatched
    expect(await statusOf(db, out.run_id)).toBe("queued");

    await setStatus(db, sweepId, "succeeded");
    expect(await dispatch(db, plusMin(T, 30))).toEqual([out.run_id]);
    expect((await db.one<{ search_mode: string }>("select search_mode from public.runs where id = $1", [out.run_id])).search_mode)
      .toBe("segment");
  });

  it("switches a waiting on_demand run to fallback_search when its sweep fails, then dispatches it", async () => {
    const db = await fresh();
    await db.query("update rolekart.config set value = '3' where key = 'in_flight_cap'");
    const out = await runNow(db, (await segmentProfile(db)).id);
    expect(await dispatch(db, T)).toEqual(out.sweep_ids);
    await setStatus(db, out.sweep_ids[0], "failed");

    expect(await dispatch(db, plusMin(T, 15))).toEqual([out.run_id]);
    expect((await db.one<{ search_mode: string }>("select search_mode from public.runs where id = $1", [out.run_id])).search_mode)
      .toBe("fallback_search");
  });

  it("with in_flight_cap 1, a manual match needs a second dispatch after the sweep finishes", async () => {
    const db = await fresh();
    const out = await runNow(db, (await segmentProfile(db)).id);
    expect(await dispatch(db, T)).toEqual(out.sweep_ids);       // cap 1: the sweep takes the only slot
    expect(await dispatch(db, plusMin(T, 15))).toEqual([]);     // still in flight
    await setStatus(db, out.sweep_ids[0], "succeeded");
    expect(await dispatch(db, plusMin(T, 20))).toEqual([out.run_id]);
  });

  it("enforces the deadline on on_demand runs too: retry once, then time out", async () => {
    const db = await fresh();
    const out = await runNow(db, (await fallbackProfile(db)).id);
    expect(await dispatch(db, T)).toEqual([out.run_id]);

    const running = (at: Date) => db.query(
      "update public.runs set status = 'running', started_at = $2, last_heartbeat_at = $2 where id = $1", [out.run_id, iso(at)]);
    await running(plusMin(T, 5));
    expect(await reap(db, plusMin(T, 10))).toMatchObject({ deadline_retried: 0 });

    const late = plusMin(T, 121);                               // 120-minute budget after dispatch
    await running(plusMin(late, -1));
    expect(await reap(db, late)).toMatchObject({ deadline_retried: 1 });
    expect(await statusOf(db, out.run_id)).toBe("queued");

    expect(await dispatch(db, plusMin(late, 5))).toEqual([out.run_id]);
    const late2 = plusMin(late, 5 + 120 + 60);                  // second budget plus the grace period
    await running(plusMin(late2, -1));
    expect(await reap(db, late2)).toMatchObject({ deadline_timed_out: 1 });
    expect(await statusOf(db, out.run_id)).toBe("timed_out");
  });

  it("requires an active profile and keeps one unfinished on_demand run per profile per day", async () => {
    const db = await fresh();
    const profile = await segmentProfile(db);
    await db.query("update public.profiles set is_active = false where id = $1", [profile.id]);
    await expect(runNow(db, profile.id)).rejects.toThrow(/not active/);
    await expect(runNow(db, "00000000-0000-4000-8000-000000000000")).rejects.toThrow(/unknown profile/);
    await db.query("update public.profiles set is_active = true where id = $1", [profile.id]);

    const out = await runNow(db, profile.id);
    await expect(db.query(
      `insert into public.runs (profile_id, run_type, run_date, search_mode, requested_by)
       values ($1, 'on_demand', '2026-12-08', 'segment', 'manual')`, [profile.id])).rejects.toThrow(/duplicate key/);
    await setStatus(db, out.run_id, "succeeded");
    expect(await runNow(db, profile.id)).toMatchObject({ status: "queued" });  // a finished run does not block a new one
  });

  it("cannot be executed by anon or authenticated", async () => {
    const db = await fresh();
    const sigs = [
      "rolekart.trigger_run_now(uuid, timestamptz)",
      "rolekart.trigger_sweep_now(uuid, timestamptz)",
      "rolekart.run_waiting_on_sweeps(uuid)",
      "rolekart.run_deadline(uuid)",
      "rolekart.dispatch_queued_runs(timestamptz)",
      "rolekart.reap_stuck_runs(timestamptz)",
    ];
    for (const role of ["anon", "authenticated", "public"]) {
      for (const sig of sigs) {
        const r = await db.one<{ ok: boolean }>(
          role === "public"
            ? "select has_function_privilege(0, $1, 'execute') as ok"
            : "select has_function_privilege($2, $1, 'execute') as ok",
          role === "public" ? [sig] : [sig, role]);
        expect(r.ok, `${role} ${sig}`).toBe(false);
      }
    }
    const profile = await segmentProfile(db);
    await expect(db.tx(async (q) => {
      await q.query("set local role authenticated");
      return q.query("select rolekart.trigger_run_now($1::uuid)", [profile.id]);
    })).rejects.toThrow(/permission denied/);
  });
});
