// Phase 1 user API on PGlite: JWT verification, profile create (409 + Idempotency-Key), PATCH,
// RLS isolation between accounts, POST /runs semantics, and an on-demand run end to end through
// the real agent endpoints to the matches feed (NEW tags, active contacts only).
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { getContext, postResults, postStatus } from "../src/server/agent.ts";
import {
  createProfile, getMe, getProfile, getRun, listMatches, listProfileRuns, listProfiles, markSeen, patchProfile,
  profileUsage, triggerRun, withUser,
} from "../src/server/user-api.ts";
import { verifyUserToken, type AuthUser } from "../src/server/user-auth.ts";
import { userRoute } from "../src/server/user-routes.ts";
import { makeDb, plusMin, setVault, type TestDb } from "./helpers/pg.ts";

const ISSUER = "https://example.supabase.co/auth/v1";

async function newUser(db: TestDb, email: string): Promise<AuthUser> {
  const u = await db.one<{ id: string }>("insert into auth.users (email) values ($1) returning id", [email]);
  return { id: u.id, email };
}

const priya = {
  name: "Priya", person_email: "  Priya@Example.com ", role_types: ["full_time"], locations: ["Bengaluru", "Remote"],
  skills: ["Node.js", "PostgreSQL", "React"], identity_key: "client-supplied-ignored",
};

describe("user JWT verification", () => {
  it("accepts a signed authenticated token and rejects wrong issuer, audience, role, expiry, or key", async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
    const other = await generateKeyPair("ES256", { extractable: true });
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256" };
    const opts = { keys: createLocalJWKSet({ keys: [jwk] }), issuer: ISSUER };
    const sub = "6f1c2b9e-0d7a-4c1e-9a55-2b8a2f7d3c11";
    const sign = (claims: Record<string, unknown>, o: { iss?: string; aud?: string; exp?: string; key?: CryptoKey } = {}) =>
      new SignJWT({ role: "authenticated", email: "a@b.c", ...claims })
        .setProtectedHeader({ alg: "ES256", kid: "k1" })
        .setSubject(sub).setIssuer(o.iss ?? ISSUER).setAudience(o.aud ?? "authenticated")
        .setIssuedAt().setExpirationTime(o.exp ?? "1h").sign(o.key ?? privateKey);

    expect(await verifyUserToken(await sign({}), opts)).toEqual({ id: sub, email: "a@b.c" });
    expect(await verifyUserToken(await sign({}, { iss: "https://evil.example/auth/v1" }), opts)).toBeNull();
    expect(await verifyUserToken(await sign({}, { aud: "anon" }), opts)).toBeNull();
    expect(await verifyUserToken(await sign({ role: "anon" }), opts)).toBeNull();
    expect(await verifyUserToken(await sign({ is_anonymous: true }), opts)).toBeNull();
    expect(await verifyUserToken(await sign({}, { exp: "-1m" }), opts)).toBeNull();
    expect(await verifyUserToken(await sign({}, { key: other.privateKey }), opts)).toBeNull();
    expect(await verifyUserToken("not-a-jwt", opts)).toBeNull();
  });

  it("route adapter returns 401 without a valid bearer and never touches the database", async () => {
    const noDb = () => { throw new Error("db must not be used"); };
    const call = (headers: Record<string, string>) =>
      userRoute("t", new Request("http://x/profiles", { headers }), async () => ({ status: 200, body: {} }),
        { verify: async () => null, db: noDb });
    expect((await call({})).status).toBe(401);
    expect((await call({ authorization: "Bearer bad" })).status).toBe(401);
    expect(await (await call({})).json()).toEqual({ error: "unauthorized" });
  });
});

describe("profiles API", () => {
  let db: TestDb;
  let a: AuthUser;
  let b: AuthUser;
  let priyaId: string;

  beforeAll(async () => {
    db = await makeDb();
    a = await newUser(db, "owner@rolekart.test");
    b = await newUser(db, "other@rolekart.test");
  });

  it("bootstraps the users row from the token on first call", async () => {
    const r = await getMe(db, a, "Asia/Calcutta");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: a.id, email: a.email, timezone: "Asia/Calcutta" });
    expect((await getMe(db, b, "Not/AZone")).body).toMatchObject({ timezone: "Asia/Kolkata" });
  });

  it("creates a profile with a server-computed identity_key and segment mapping", async () => {
    const r = await createProfile(db, a, priya, null);
    expect(r.status).toBe(201);
    const body = r.body as any;
    priyaId = body.id;
    expect(body).toMatchObject({ name: "Priya", identity_key: "priya@example.com", resume_uploaded: false, is_active: true });
    expect(body.search_mode).toBe("segment");
    expect(body.segments).toEqual(["full_time|bengaluru,remote|fullstack"]);
  });

  it("returns 409 profile_exists for the same person under the same account", async () => {
    const r = await createProfile(db, a, { ...priya, name: "Priya again", person_email: "priya@example.com" }, null);
    expect(r).toEqual({ status: 409, body: { error: "profile_exists", profile_id: priyaId } });
  });

  it("lets a different account add the same person", async () => {
    expect((await createProfile(db, b, priya, null)).status).toBe(201);
  });

  it("dedupes on normalised URLs when there is no email", async () => {
    const r1 = await createProfile(db, a, { name: "Adi", role_types: ["internship"], locations: ["Ahmedabad"],
      linkedin_url: "https://www.linkedin.com/in/adi-example/?utm_source=x" }, null);
    expect(r1.status).toBe(201);
    expect((r1.body as any).identity_key).toBe("linkedin.com/in/adi-example");
    expect((r1.body as any).search_mode).toBe("fallback_search"); // no skills -> no segment
    const r2 = await createProfile(db, a, { name: "Adi 2", role_types: ["internship"], locations: ["Remote"],
      linkedin_url: "http://linkedin.com/in/ADI-example" }, null);
    expect(r2.status).toBe(409);
  });

  it("rejects profiles without an identity and invalid input with 422", async () => {
    const r = await createProfile(db, a, { name: "About only", role_types: ["contract"], locations: ["Remote"], about: "hi" }, null);
    expect(r.status).toBe(422);
    expect((r.body as any).error).toBe("identity_required");
    const bad = await createProfile(db, a, { name: "", role_types: ["ceo"], locations: [] , person_email: "x@y.z"}, null);
    expect(bad.status).toBe(422);
    expect((bad.body as any).error).toBe("invalid_profile");
  });

  it("Idempotency-Key replays the original status and body (201 stays 201)", async () => {
    const input = { name: "Ravi", person_email: "ravi@example.com", role_types: ["internship"], locations: ["Remote"], skills: ["React"] };
    const first = await createProfile(db, a, input, "create-ravi-1");
    expect(first.status).toBe(201);
    const replay = await createProfile(db, a, input, "create-ravi-1");
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect((replay as any).replayed).toBe(true);
    // A new key for the same person is a real conflict.
    expect((await createProfile(db, a, input, "create-ravi-2")).status).toBe(409);
    // Keys are per user: b can use the same key string.
    expect((await createProfile(db, b, input, "create-ravi-1")).status).toBe(201);
    const n = await db.one<{ n: number }>("select count(*)::int as n from public.profiles where identity_key = 'ravi@example.com'");
    expect(n.n).toBe(2);
  });

  it("lists and reads only the caller's own profiles", async () => {
    const mine = (await listProfiles(db, a)).body as any;
    expect(mine.items.map((p: any) => p.name).sort()).toEqual(["Adi", "Priya", "Ravi"]);
    expect(mine.items.every((p: any) => p.results_ready_by === "07:00")).toBe(true);
    expect(mine.items[0].run_days).toEqual([1, 3, 5]);
    expect((await getProfile(db, a, priyaId)).status).toBe(200);
    expect((await getProfile(db, b, priyaId)).status).toBe(404);
    expect((await getProfile(db, a, "nope")).status).toBe(404);
  });

  it("PATCH updates fields, recomputes segments, and returns 409 on an identity clash", async () => {
    const r = await patchProfile(db, a, priyaId, { skills: ["Pandas", "NumPy"], locations: ["Remote"], run_days: [5, 1, 1] });
    expect(r.status).toBe(200);
    expect((r.body as any).segments).toEqual(["full_time|remote|data"]);
    expect((r.body as any).run_days).toEqual([1, 5]);
    const clash = await patchProfile(db, a, priyaId, { person_email: "RAVI@example.com" });
    expect(clash.status).toBe(409);
    expect((clash.body as any).error).toBe("profile_exists");
    expect((await patchProfile(db, a, priyaId, { person_email: null })).status).toBe(422); // no identity left
    expect((await patchProfile(db, a, priyaId, {})).status).toBe(422);
    expect((await patchProfile(db, b, priyaId, { name: "hijack" })).status).toBe(404);
    expect(((await getProfile(db, a, priyaId)).body as any).name).toBe("Priya");
  });

  it("RLS: as `authenticated`, another account sees none of these rows and cannot queue runs", async () => {
    const seen = await withUser(db, b, async (q) => ({
      profiles: (await q.query("select id from public.profiles where user_id = $1", [a.id])).length,
      users: (await q.query("select id from public.users where id = $1", [a.id])).length,
      keys: (await q.query("select key from public.idempotency_keys where user_id = $1", [a.id])).length,
    }));
    expect(seen).toEqual({ profiles: 0, users: 0, keys: 0 });
    await expect(withUser(db, b, (q) => q.query("update public.profiles set name = 'x' where id = $1 returning id", [priyaId])))
      .resolves.toEqual([]);
    await expect(withUser(db, b, (q) => q.query("select rolekart.trigger_run_now($1)", [priyaId])))
      .rejects.toThrow(/permission denied/);
    await expect(withUser(db, b, (q) => q.query(
      "insert into public.profiles (user_id, name, identity_key, role_types, locations, person_email) values ($1, 'x', '', '{internship}', '{Remote}', 'q@q.q')",
      [a.id]))).rejects.toThrow(/row-level security/);
  });
});

describe("runs and matches: on-demand run end to end", () => {
  let db: TestDb;
  let a: AuthUser;
  let b: AuthUser;
  let profileId: string;
  let runId: string;
  const T0 = new Date("2026-12-08T10:00:00+05:30"); // Tuesday: not a scheduled run day

  async function dispatched(t: Date): Promise<string[]> {
    const before = (await db.one<{ n: number }>("select coalesce(max(id), 0)::int as n from net.calls")).n;
    await db.query("select rolekart.dispatch_queued_runs($1::timestamptz)", [t.toISOString()]);
    const calls = await db.query<{ body: { run_ids: string[] } }>("select body from net.calls where id > $1 order by id", [before]);
    return calls.flatMap((c) => c.body.run_ids);
  }

  /** Scripted Worker using the real agent endpoints. */
  async function worker(id: string, t: Date) {
    expect((await postStatus(db, id, { state: "running" }, t)).status).toBe(200);
    const ctx = (await getContext(db, id, plusMin(t, 1))).body as any;
    const results = ctx.run.type === "sweep"
      ? {
          schema_version: "1.1", run_id: id, kind: "sweep", batch: { seq: 1, final: true },
          jobs: [0, 1].map((i) => ({
            title: `Fullstack Engineer ${i}`,
            company: { name: `Acme ${i}`, website: `https://acme${i}.example.com`, x_status: "not_found" },
            job_type: "full_time", cities: ["Bengaluru"], is_remote: false,
            apply_url: `https://jobs.example.com/acme/${i}`, source: "other",
            link: { status: i === 0 ? "ok" : "blocked", checked_at: "2026-12-08T04:00:00Z" },
            contacts: [
              { name: `Founder ${i}`, role_kind: "founder", linkedin_url: `https://www.linkedin.com/in/founder-${i}`,
                evidence_url: `https://acme${i}.example.com/team`, confidence: "high" },
              { name: `Old Recruiter ${i}`, role_kind: "recruiter", linkedin_url: `https://www.linkedin.com/in/old-${i}`,
                evidence_url: `https://acme${i}.example.com/team`, confidence: "medium", status: "left" },
            ],
          })),
        }
      : {
          schema_version: "1.1", run_id: id, kind: "match", batch: { seq: 1, final: true },
          matches: ctx.candidate_job_ids.map((jid: string, i: number) => ({
            job_id: jid, match: { match_pct: 88 - i * 10, why: "React and Node overlap" },
            trending: i === 1 ? { is_trending: true, trend_reason: "Hot", skill_gap: { skills: ["Docker"] } } : { is_trending: false },
          })),
        };
    const r = await postResults(db, id, JSON.stringify(results), plusMin(t, 2));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await postStatus(db, id, { state: "succeeded", usage: { tool_calls: 7, pages_fetched: 4, usage_units: 900 } }, plusMin(t, 3))).status).toBe(200);
  }

  beforeAll(async () => {
    db = await makeDb();
    await setVault(db);
    a = await newUser(db, "owner@rolekart.test");
    b = await newUser(db, "other@rolekart.test");
    const p = await createProfile(db, a, { name: "Adityasinh", person_email: "adi@example.com", role_types: ["full_time"],
      locations: ["Bengaluru"], skills: ["React", "Node.js"] }, null);
    profileId = (p.body as any).id;
  });

  it("POST /runs queues an on_demand run (202) waiting on the segment sweep", async () => {
    const r = await triggerRun(db, a, { profile_id: profileId, run_type: "on_demand" }, { now: T0 });
    expect(r.status).toBe(202);
    const body = r.body as any;
    runId = body.run_id;
    expect(body).toMatchObject({ status: "queued", profile_id: profileId, search_mode: "segment", waiting_on_sweeps: true });
    expect(body.sweep_ids).toHaveLength(1);
  });

  it("a second press returns 409 run_in_progress; other accounts get 404; bad input 422", async () => {
    expect(await triggerRun(db, a, { profile_id: profileId }, { now: plusMin(T0, 1) }))
      .toEqual({ status: 409, body: { error: "run_in_progress", run_id: runId } });
    expect((await triggerRun(db, b, { profile_id: profileId }, { now: T0 })).status).toBe(404);
    expect((await triggerRun(db, a, { profile_id: "x" }, { now: T0 })).status).toBe(422);
    expect((await getRun(db, b, runId)).status).toBe(404);
    expect((await listProfileRuns(db, b, profileId)).status).toBe(404);
  });

  it("GET /runs/{id} shows the run and its sweep, never the sweep row itself", async () => {
    const r = (await getRun(db, a, runId)).body as any;
    expect(r).toMatchObject({ id: runId, run_type: "on_demand", status: "queued", search_mode: "segment", published: 0 });
    expect(r.sweeps).toEqual([{ segment_key: "full_time|bengaluru|fullstack", status: "queued" }]);
    const sweepId = (await db.one<{ id: string }>("select id from public.runs where run_type = 'sweep'")).id;
    expect((await getRun(db, a, sweepId)).status).toBe(404);
  });

  it("the Worker runs the sweep, then the match; matches publish with NEW tags and only active contacts", async () => {
    const t1 = plusMin(T0, 2);
    const first = await dispatched(t1);
    expect(first).toHaveLength(1); // the sweep (in_flight_cap 1; the on_demand run waits for it)
    await worker(first[0]!, t1);
    const t2 = plusMin(T0, 10);
    expect(await dispatched(t2)).toEqual([runId]);
    await worker(runId, t2);

    const run = (await getRun(db, a, runId)).body as any;
    expect(run).toMatchObject({ status: "succeeded", tool_calls: 7, published: 2 });
    const feed = (await listMatches(db, a, profileId, new URLSearchParams())).body as any;
    expect(feed.items).toHaveLength(2);
    expect(feed.next_cursor).toBeNull();
    for (const m of feed.items) {
      expect(m.is_new).toBe(true);
      expect(m.company.contacts.map((c: any) => c.name)).toEqual([expect.stringMatching(/^Founder/)]);
    }
    expect(feed.items.find((m: any) => m.job.link_status === "blocked").job.may_be_closed).toBe(true);
    expect(feed.items.find((m: any) => m.job.link_status === "ok").job.may_be_closed).toBe(false);
    expect(JSON.stringify(feed)).not.toMatch(/Old Recruiter/);
  });

  it("filters, paginates, and clears NEW with POST /matches/{id}/seen", async () => {
    const page1 = (await listMatches(db, a, profileId, new URLSearchParams({ limit: "1" }))).body as any;
    expect(page1.items).toHaveLength(1);
    const page2 = (await listMatches(db, a, profileId, new URLSearchParams({ limit: "1", cursor: page1.next_cursor }))).body as any;
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0].id).not.toBe(page1.items[0].id);
    expect(((await listMatches(db, a, profileId, new URLSearchParams({ min_match: "80" }))).body as any).items).toHaveLength(1);
    expect(((await listMatches(db, a, profileId, new URLSearchParams({ trending: "true" }))).body as any).items).toHaveLength(1);

    const id = page1.items[0].id;
    expect((await markSeen(db, b, id)).status).toBe(404);
    expect((await markSeen(db, a, id)).status).toBe(200);
    const fresh = (await listMatches(db, a, profileId, new URLSearchParams({ is_new: "true" }))).body as any;
    expect(fresh.items.map((m: any) => m.id)).not.toContain(id);
    expect(fresh.items).toHaveLength(1);
    expect((await listMatches(db, b, profileId, new URLSearchParams())).status).toBe(404);
    expect((await listMatches(db, a, profileId, new URLSearchParams({ cursor: "!!" }))).status).toBe(422);
  });

  it("hides a contact once it goes stale", async () => {
    await db.query("update public.contacts set status = 'stale' where name = 'Founder 0'");
    const feed = (await listMatches(db, a, profileId, new URLSearchParams())).body as any;
    const names = feed.items.flatMap((m: any) => m.company.contacts.map((c: any) => c.name));
    expect(names).toEqual(["Founder 1"]);
  });

  it("reports usage per run, by profile and week", async () => {
    const u = (await profileUsage(db, a, profileId)).body as any;
    expect(u.items).toEqual([expect.objectContaining({ run_type: "on_demand", runs: 1, tool_calls: 7, usage_units: 900 })]);
    expect((await profileUsage(db, b, profileId)).status).toBe(404);
    const runs = (await listProfileRuns(db, a, profileId)).body as any;
    expect(runs.items.map((r: any) => r.run_type)).toEqual(["on_demand"]); // sweeps are never listed
  });

  it("caps on-demand runs per user per day (429) using rolekart.config", async () => {
    await db.query("insert into rolekart.config (key, value) values ('on_demand_runs_per_user_per_day', '1')");
    const r = await triggerRun(db, a, { profile_id: profileId }, { now: plusMin(T0, 60) });
    expect(r).toEqual({ status: 429, body: { error: "on_demand_limit_reached", limit: 1 } });
    // Next local day is fine again.
    const next = await triggerRun(db, a, { profile_id: profileId }, { now: plusMin(T0, 24 * 60) });
    expect(next.status).toBe(202);
    await db.query("delete from rolekart.config where key = 'on_demand_runs_per_user_per_day'");
  });

  it("refuses inactive profiles", async () => {
    await patchProfile(db, a, profileId, { is_active: false });
    const r = await triggerRun(db, a, { profile_id: profileId }, { now: plusMin(T0, 3 * 24 * 60) });
    expect(r).toEqual({ status: 409, body: { error: "profile_inactive" } });
  });
});
