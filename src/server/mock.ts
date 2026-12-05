// Phase 0 spike: mock agent endpoints for the two fixture run ids (RK_MOCK_CONTEXT=1). The bot reads
// a fixture context and posts a sample result of each kind; nothing is written to a database.
import { FIXTURE_MATCH_RUN_ID, FIXTURE_SWEEP_RUN_ID, fixtures } from "../contract/fixtures/index.ts";
import { StatusBody } from "../contract/results.ts";
import { validateResults, type ApiResult } from "./agent.ts";

export const isFixtureRun = (id: string) => id === FIXTURE_SWEEP_RUN_ID || id === FIXTURE_MATCH_RUN_ID;

export function mockContext(runId: string): ApiResult {
  return {
    status: 200,
    body: runId === FIXTURE_SWEEP_RUN_ID ? fixtures.sweepContext : fixtures.matchContext,
  };
}

export function mockResults(runId: string, rawText: string): ApiResult {
  const v = validateResults(rawText, runId);
  if (!v.ok) return v.res;
  const expected = runId === FIXTURE_SWEEP_RUN_ID ? "sweep" : ["match", "fallback"];
  if (!(Array.isArray(expected) ? expected.includes(v.body.kind) : expected === v.body.kind)) {
    return { status: 422, body: { error: "kind_mismatch", expected_kind: expected } };
  }
  const n = v.body.kind === "sweep" ? v.body.jobs.length : v.body.matches.length;
  return { status: 200, body: { batch_seq: v.body.batch.seq, accepted: n, rejected: [], mock: true } };
}

export function mockStatus(runId: string, raw: unknown): ApiResult {
  const p = StatusBody.safeParse(raw);
  if (!p.success) return { status: 422, body: { error: "schema_violation", issues: p.error.issues } };
  return { status: 200, body: { run_id: runId, status: p.data.state, mock: true } };
}
