import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MatchContextV11, SweepContextV11 } from "../src/contract/context.ts";
import { fixtures } from "../src/contract/fixtures/index.ts";
import schema from "../src/contract/results-v1.1.schema.json" with { type: "json" };
import { ResultsV11, StatusBody, evidenceUrlAllowed } from "../src/contract/results.ts";

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
const validateJsonSchema = ajv.compile(schema);

describe("result schema v1.1 (frozen)", () => {
  it("is byte-for-byte the schema in docs/backend-design.md", () => {
    const doc = readFileSync(new URL("../docs/backend-design.md", import.meta.url), "utf8");
    const start = doc.lastIndexOf("```json", doc.indexOf('"$id": "rolekart-results-1.1"')) + 7;
    const fromDoc = JSON.parse(doc.slice(start, doc.indexOf("```", start)));
    expect(schema).toEqual(fromDoc);
  });

  for (const name of ["sweepResults", "matchResults", "fallbackResults"] as const) {
    it(`accepts the ${name} fixture in both the JSON Schema and zod`, () => {
      const body = fixtures[name];
      expect(validateJsonSchema(body), JSON.stringify(validateJsonSchema.errors)).toBe(true);
      expect(ResultsV11.safeParse(body).success).toBe(true);
    });
  }

  const reject = (mutate: (b: any) => void, base: object = fixtures.matchResults) => {
    const b = structuredClone(base) as any;
    mutate(b);
    return { json: validateJsonSchema(b), zod: ResultsV11.safeParse(b).success };
  };

  it("rejects the same invalid bodies as the JSON Schema", () => {
    const cases = [
      reject((b) => (b.schema_version = "1.0")),
      reject((b) => (b.extra = 1)),
      reject((b) => (b.matches[0].trending = { is_trending: true })),
      reject((b) => (b.matches[0].match.match_pct = 101)),
      reject((b) => delete b.matches[0].job_id),
      reject((b) => (b.jobs[0].contacts[0].linkedin_url = null), fixtures.sweepResults),
      reject((b) => (b.jobs[0].company.linkedin_url = "https://linkedin.com/in/x"), fixtures.sweepResults),
      reject((b) => (b.jobs[0].link.status = "maybe"), fixtures.sweepResults),
      reject((b) => (b.jobs = Array(51).fill(b.jobs[0])), fixtures.sweepResults),
      reject((b) => (b.jobs[0].contacts = [b.jobs[0].contacts[0], b.jobs[0].contacts[0], b.jobs[0].contacts[0]]), fixtures.sweepResults),
    ];
    for (const c of cases) expect(c).toEqual({ json: false, zod: false });
  });

  it("enforces code rules JSON Schema cannot express", () => {
    expect(reject((b) => (b.matches = []), fixtures.sweepResults)).toEqual({ json: true, zod: false });
    expect(reject((b) => (b.jobs[0].apply_url = "javascript:alert(1)"), fixtures.sweepResults).zod).toBe(false);
    expect(evidenceUrlAllowed("https://www.linkedin.com/search/results/people/?q=x")).toBe(false);
    expect(evidenceUrlAllowed("https://x.com/search?q=founder")).toBe(false);
    expect(evidenceUrlAllowed("https://www.linkedin.com/in/someone")).toBe(true);
    expect(evidenceUrlAllowed("https://merutechnosoft.com/about")).toBe(true);
  });

  it("context fixtures match the frozen context shapes", () => {
    expect(SweepContextV11.safeParse(fixtures.sweepContext).success).toBe(true);
    expect(MatchContextV11.safeParse(fixtures.matchContext).success).toBe(true);
  });

  it("status bodies", () => {
    expect(StatusBody.safeParse({ state: "running" }).success).toBe(true);
    expect(StatusBody.safeParse({ state: "succeeded", stats: { found: 41, kept: 7 },
      usage: { tool_calls: 28, pages_fetched: 40, usage_units: 120000, cost_estimate: null } }).success).toBe(true);
    expect(StatusBody.safeParse({ state: "failed" }).success).toBe(false);
    expect(StatusBody.safeParse({ state: "done" }).success).toBe(false);
    // .strict(): unknown keys and usage fields not in the spec are rejected (Worker 422s).
    expect(StatusBody.safeParse({ state: "running", heartbeat: true }).success).toBe(false);
    expect(StatusBody.safeParse({ status: "succeeded" }).success).toBe(false);
    expect(StatusBody.safeParse({ state: "completed" }).success).toBe(false);
    expect(StatusBody.safeParse({ state: "succeeded", usage: { tokens: 12 } }).success).toBe(false);
    expect(StatusBody.safeParse({ state: "succeeded", duration_ms: 1000 }).success).toBe(false);
    expect(StatusBody.safeParse({ state: "succeeded", run_id: "7c1e0000-0000-4000-8000-000000000002" }).success).toBe(false);
  });
});
