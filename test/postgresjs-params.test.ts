// Regression for the 5-6 Dec 2026 production bug: POST /results returned 500 on every batch.
// postgres.js JSON.stringify()s any parameter the server types as json/jsonb, so a JSON-text
// parameter bound as "$n::jsonb" became a jsonb string scalar and "jsonb_array_elements_text"
// failed ("cannot extract elements from a scalar"). PGlite passes strings through, so the old
// tests could not see it. test/helpers/pg.ts now binds with postgres.js's serializers; these
// tests pin the behaviour end to end and statically.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { getContext, postResults, postStatus } from "../src/server/agent.ts";
import { logged } from "../src/server/routes.ts";
import { ist, makeDb, plusMin, seedPhase0, type TestDb } from "./helpers/pg.ts";

const ROOT = join(import.meta.dirname, "..");

describe("jsonb parameter binding", () => {
  it("source never binds a parameter as plain ::jsonb (use ::text::jsonb)", () => {
    const dirs = [join(ROOT, "src", "server")];
    const offenders: string[] = [];
    for (const d of dirs) {
      for (const f of readdirSync(d).filter((x) => x.endsWith(".ts"))) {
        readFileSync(join(d, f), "utf8").split("\n").forEach((line, i) => {
          if (/\$(\d+|\$\{\w+\})(\s*)::jsonb/.test(line)) offenders.push(`${f}:${i + 1}: ${line.trim()}`);
        });
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the test driver reproduces postgres.js: a plain ::jsonb text parameter is double-encoded", async () => {
    const db = await makeDb();
    const [r] = await db.query<{ t: string }>("select jsonb_typeof($1::jsonb) as t", ['{"a":1}']);
    expect(r!.t).toBe("string"); // the bug, as postgres.js sees it
    const [ok] = await db.query<{ t: string }>("select jsonb_typeof($1::text::jsonb) as t", ['{"a":1}']);
    expect(ok!.t).toBe("object");
  });
});

describe("agent write path with postgres.js parameter semantics", () => {
  let db: TestDb;
  let sweepId: string;
  let segmentKey: string;
  const T = ist("2026-12-06", "10:00");

  const job = (i: number) => ({
    title: `ReactJS Development Internship ${i}`,
    company: { name: `Maxgen ${i}`, website: i === 0 ? null : `https://co${i}.example.com`, linkedin_url: `https://www.linkedin.com/company/co${i}`,
               linkedin_checked_at: "2026-12-05T07:04:49.725Z", x_handle: i === 1 ? "co1" : null, x_status: i === 1 ? "found" : "not_found",
               x_handle_checked_at: i === 1 ? "2026-12-05T07:04:49.725Z" : null },
    job_type: "internship", location_text: "Ahmedabad (on-site)", cities: ["Ahmedabad"], is_remote: false,
    pay: { text: "Rs 5,000 - 12,000 /month", min: 5000, max: 12000, currency: "INR", period: "month" },
    deadline: "2027-01-04", apply_url: `https://internshala.com/internship/detail/job-${i}`, source: "internshala",
    source_job_id: `17964${i}`, posted_at: "2026-12-05T00:00:00+05:30",
    link: { status: "ok", http_status: 200, checked_at: "2026-12-06T05:06:52.522Z" },
    contacts: [{ name: `Founder ${i}`, title: "Founder", role_kind: "founder", linkedin_url: `https://www.linkedin.com/in/founder-${i}`,
                 x_handle: null, evidence_url: `https://co${i}.example.com/about`, confidence: "medium", status: "active",
                 last_checked_at: "2026-12-05T07:04:49.725Z" }],
  });

  beforeAll(async () => {
    db = await makeDb();
    await seedPhase0(db);
    const seg = await db.one<{ id: string; segment_key: string }>(
      "select id, segment_key from public.search_segments where segment_key like 'internship|ahmedabad%' limit 1");
    segmentKey = seg.segment_key;
    const r = await db.one<{ r: { sweep_id: string } }>("select rolekart.trigger_sweep_now($1::uuid, $2::timestamptz) as r", [seg.id, T.toISOString()]);
    sweepId = r.r.sweep_id;
  });

  it("stores a sweep batch (jobs, companies, contacts, batch response, heartbeat summary)", async () => {
    expect((await postStatus(db, sweepId, { state: "running" }, T)).status).toBe(200);
    const body = { schema_version: "1.1", run_id: sweepId, kind: "sweep", batch: { seq: 1, final: true },
                   jobs: [0, 1, 2].map(job), summary: { sources_searched: ["internshala"], candidates_found: 70 } };
    const res = await postResults(db, sweepId, JSON.stringify(body), plusMin(T, 2));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body as any).accepted).toBe(3);

    const rows = await db.query<Record<string, string>>(
      `select (select jsonb_typeof(response) from rolekart.run_batches where run_id = $1) as batch_response,
              (select jsonb_typeof(stats) from public.runs where id = $1) as run_stats,
              (select jsonb_typeof(stats -> 'summary') from public.runs where id = $1) as run_summary,
              (select count(*)::text from public.jobs) as jobs, (select count(*)::text from public.contacts) as contacts,
              (select cities::text from public.jobs order by title limit 1) as cities`, [sweepId]);
    expect(rows[0]).toEqual({ batch_response: "object", run_stats: "object", run_summary: "object", jobs: "3", contacts: "3", cities: "{Ahmedabad}" });
  });

  it("replays the same batch and reads context with known companies and contacts", async () => {
    const body = { schema_version: "1.1", run_id: sweepId, kind: "sweep", batch: { seq: 1, final: true },
                   jobs: [0, 1, 2].map(job), summary: { sources_searched: ["internshala"], candidates_found: 70 } };
    const again = await postResults(db, sweepId, JSON.stringify(body), plusMin(T, 3));
    expect(again.status).toBe(200);
    expect(((again.body as any).stored_job_ids as string[])).toHaveLength(3);
    const ctx = (await getContext(db, sweepId, plusMin(T, 4))).body as any;
    expect(ctx.segment.segment_key).toBe(segmentKey);
    expect(ctx.known_companies).toHaveLength(3);
    expect(ctx.known_companies.flatMap((c: any) => c.contacts)).toHaveLength(3);
  });

  it("final status stores stats as an object", async () => {
    const done = await postStatus(db, sweepId, { state: "succeeded", stats: { duration_ms: 321364, candidates_found: 70, link_checked: 16 },
                                                 usage: { tool_calls: 42, pages_fetched: 49 } }, plusMin(T, 5));
    expect(done.status).toBe(200);
    const r = await db.one<{ t: string; n: string }>("select jsonb_typeof(stats) as t, stats ->> 'candidates_found' as n from public.runs where id = $1", [sweepId]);
    expect(r).toEqual({ t: "object", n: "70" });
  });

  it("match results store skill_gap as an object and profile insights as an array", async () => {
    // A match run for a profile in that segment, with the sweep's jobs as candidates.
    const p = await db.one<{ id: string }>(
      `select p.id from public.profiles p join public.profile_segments ps on ps.profile_id = p.id
         join public.search_segments s on s.id = ps.segment_id where s.segment_key = $1 order by p.name limit 1`, [segmentKey]);
    const run = await db.one<{ r: { run_id: string } }>("select rolekart.trigger_run_now($1::uuid, $2::timestamptz) as r", [p.id, plusMin(T, 10).toISOString()]);
    const runId = run.r.run_id;
    await postStatus(db, runId, { state: "running" }, plusMin(T, 11));
    const ctx = (await getContext(db, runId, plusMin(T, 12))).body as any;
    expect(ctx.candidate_job_ids.length).toBeGreaterThan(0);
    const results = { schema_version: "1.1", run_id: runId, kind: "match", batch: { seq: 1, final: true },
      matches: ctx.candidate_job_ids.map((id: string, i: number) => ({
        job_id: id, match: { match_pct: 90 - i, why: "Fit", matched_skills: ["React"], missing_skills: ["PHP"] },
        trending: { is_trending: true, trend_reason: "Hot", skill_gap: { skills: ["Docker"], suggested_project: "Ship an API" } } })),
      profile_insights: { skills: ["React", "Node.js"] } };
    const res = await postResults(db, runId, JSON.stringify(results), plusMin(T, 13));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const t = await db.one<Record<string, string>>(
      `select (select jsonb_typeof(skill_gap) from public.matches limit 1) as skill_gap,
              (select jsonb_typeof(stack_extracted -> 'skills') from public.profiles where id = $1) as skills,
              (select matched_skills::text from public.matches limit 1) as matched`, [p.id]);
    expect(t).toEqual({ skill_gap: "object", skills: "array", matched: "{React}" });
  });
});

describe("repair migration for double-encoded jsonb", () => {
  it("turns string-scalar jsonb back into objects, and is idempotent", async () => {
    const db = await makeDb();
    await seedPhase0(db);
    const seg = await db.one<{ id: string }>("select id from public.search_segments limit 1");
    const run = await db.one<{ id: string }>(
      "insert into public.runs (segment_id, run_type, run_date, requested_by) values ($1, 'sweep', '2026-12-06', 'manual') returning id", [seg.id]);
    // Reproduce the old write: JSON text stored through a plain ::jsonb parameter.
    await db.query("update public.runs set stats = $1::jsonb where id = $2", ['{"candidates_found":70}', run.id]);
    expect((await db.one<{ t: string }>("select jsonb_typeof(stats) as t from public.runs where id = $1", [run.id])).t).toBe("string");
    const sql = readFileSync(join(ROOT, "supabase", "migrations", "20261206105500_repair_double_encoded_jsonb.sql"), "utf8");
    await db.pg.exec(sql);
    await db.pg.exec(sql);
    const r = await db.one<{ t: string; n: string }>("select jsonb_typeof(stats) as t, stats ->> 'candidates_found' as n from public.runs where id = $1", [run.id]);
    expect(r).toEqual({ t: "object", n: "70" });
  });
});

describe("500 logging on agent routes", () => {
  it("logs the real message and SQLSTATE, and returns a JSON 500 instead of throwing", async () => {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (m: unknown) => void lines.push(String(m));
    try {
      const res = await logged("results", "1efd7327-6d82-445c-89a5-ef8c98568020", async () => {
        throw Object.assign(new Error("cannot extract elements from a scalar"), { name: "hb", code: "22023" });
      });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "internal_error" });
    } finally {
      console.log = orig;
    }
    const line = JSON.parse(lines[0]!);
    expect(line).toMatchObject({ msg: "agent_request", route: "results", status: 500, error: "hb",
                                 message: "cannot extract elements from a scalar", code: "22023" });
  });
});
