// The agent request log line: one JSON line per request, with Zod issue paths on 422 and no bodies.
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_MATCH_RUN_ID } from "../src/contract/fixtures/index.ts";
import { mockStatus } from "../src/server/mock.ts";
import { logged, schemaIssues } from "../src/server/routes.ts";

const respond = (r: { status: number; body: unknown }) => Response.json(r.body, { status: r.status });

afterEach(() => vi.restoreAllMocks());

describe("agent request logging", () => {
  it("logs Zod issue path, code and message on a 422, and never the request values", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const body = { state: "succeeded", usage: { tokens: 12 }, note: "SENTINEL-VALUE" };
    const res = await logged("status", FIXTURE_MATCH_RUN_ID, async () => respond(mockStatus(FIXTURE_MATCH_RUN_ID, body)));
    expect(res.status).toBe(422);

    expect(log).toHaveBeenCalledTimes(1);
    const text = String(log.mock.calls[0]![0]);
    expect(text).not.toContain("SENTINEL-VALUE");
    const line = JSON.parse(text);
    expect(line).toMatchObject({ msg: "agent_request", route: "status", run_id: FIXTURE_MATCH_RUN_ID, status: 422 });
    expect(line.issues.length).toBeGreaterThan(0);
    for (const i of line.issues) expect(Object.keys(i).sort()).toEqual(["code", "message", "path"]);
    expect(line.issues.map((i: { code: string }) => i.code)).toContain("unrecognized_keys");
  });

  it("adds no issues to a 200 or to a non-schema 422", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await logged("status", FIXTURE_MATCH_RUN_ID, async () => respond(mockStatus(FIXTURE_MATCH_RUN_ID, { state: "running" })));
    await logged("results", FIXTURE_MATCH_RUN_ID, async () =>
      respond({ status: 422, body: { error: "kind_mismatch", expected_kind: "match" } }));
    const [ok, mismatch] = log.mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(ok.status).toBe(200);
    expect(ok.issues).toBeUndefined();
    expect(mismatch.issues).toEqual([{ error: "kind_mismatch" }]);
  });

  it("schemaIssues caps at 8 entries and ignores bodies that are not JSON", async () => {
    const many = { error: "schema_violation", issues: Array.from({ length: 12 }, (_, n) => ({ path: [n], code: "x", message: "m" })) };
    expect(await schemaIssues(Response.json(many, { status: 422 }))).toHaveLength(8);
    expect(await schemaIssues(new Response("not json", { status: 422 }))).toBeUndefined();
  });
});
