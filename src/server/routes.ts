// Thin adapters from Next.js route handlers to the agent functions.
import type { RunScope } from "../../supabase/functions/_shared/crypto.ts";
import { getContext, postResults, postStatus, type ApiResult } from "./agent.ts";
import { authenticateAgent, isUuid } from "./auth.ts";
import { getDb, type Queryable } from "./db.ts";
import { isFixtureRun, mockContext, mockResults, mockStatus } from "./mock.ts";

const MAX_BODY_BYTES = 512 * 1024;
const NONCE_WINDOW_SECONDS = 300;

const respond = (r: ApiResult) => Response.json(r.body, { status: r.status });

/** One JSON line per agent request, for Vercel runtime logs. No headers, tokens, or bodies. */
async function logged(route: "context" | "status" | "results", runId: string, fn: () => Promise<Response>): Promise<Response> {
  const t0 = Date.now();
  const base = {
    msg: "agent_request",
    route,
    run_id: isUuid(runId) ? runId : undefined,
    mock: process.env.RK_MOCK_CONTEXT === "1" && isUuid(runId) && isFixtureRun(runId),
  };
  try {
    const res = await fn();
    console.log(JSON.stringify({ ...base, status: res.status, ms: Date.now() - t0 }));
    return res;
  } catch (err) {
    console.log(JSON.stringify({
      ...base,
      status: 500,
      ms: Date.now() - t0,
      error: err instanceof Error ? err.name : "error",
    }));
    throw err;
  }
}

// Lazy handle so a missing DATABASE_URL cannot turn an unauthenticated call into a 500:
// the database is only touched after the token has been verified.
const lazyDb: Queryable = { query: (text, params) => getDb().query(text, params) };

async function guard(req: Request, runId: string, scope: RunScope) {
  if (!isUuid(runId)) return { error: respond({ status: 404, body: { error: "run_not_found" } }) };
  const secret = process.env.RK_RUN_TOKEN_SECRET;
  if (!secret) return { error: respond({ status: 500, body: { error: "server_misconfigured" } }) };
  const mock = process.env.RK_MOCK_CONTEXT === "1" && isFixtureRun(runId);
  const now = new Date();
  const auth = await authenticateAgent(mock ? null : lazyDb, req.headers, runId, scope, {
    secret,
    now,
    windowSeconds: NONCE_WINDOW_SECONDS,
  });
  if (!auth.ok) return { error: respond(auth) };
  return { mock, now };
}

export async function handleContext(req: Request, runId: string): Promise<Response> {
  return logged("context", runId, async () => {
    const g = await guard(req, runId, "context:read");
    if ("error" in g) return g.error!;
    return respond(g.mock ? mockContext(runId) : await getContext(getDb(), runId, g.now));
  });
}

export async function handleStatus(req: Request, runId: string): Promise<Response> {
  return logged("status", runId, async () => {
    const g = await guard(req, runId, "status:write");
    if ("error" in g) return g.error!;
    const raw = await req.json().catch(() => undefined);
    return respond(g.mock ? mockStatus(runId, raw) : await postStatus(getDb(), runId, raw, g.now));
  });
}

export async function handleResults(req: Request, runId: string): Promise<Response> {
  return logged("results", runId, async () => {
    const g = await guard(req, runId, "results:write");
    if ("error" in g) return g.error!;
    const text = await req.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
      return respond({ status: 413, body: { error: "payload_too_large" } });
    }
    return respond(g.mock ? mockResults(runId, text) : await postResults(getDb(), runId, text, g.now));
  });
}
