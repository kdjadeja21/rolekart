// Thin adapters from Next.js route handlers to the agent functions.
import type { RunScope } from "../../supabase/functions/_shared/crypto.ts";
import { getContext, postResults, postStatus, type ApiResult } from "./agent.ts";
import { authenticateAgent, isUuid } from "./auth.ts";
import { getDb, type Queryable } from "./db.ts";
import { isFixtureRun, mockContext, mockResults, mockStatus } from "./mock.ts";

const MAX_BODY_BYTES = 512 * 1024;
const NONCE_WINDOW_SECONDS = 300;

const respond = (r: ApiResult) => Response.json(r.body, { status: r.status });

/** Zod issue paths/codes from a 422 body, for logs. No request payloads. */
export async function schemaIssues(res: Response): Promise<unknown[] | undefined> {
  try {
    const body = await res.clone().json() as { error?: string; issues?: { path?: unknown; code?: string; message?: string }[] };
    if (body.error && body.error !== "schema_violation") return [{ error: body.error }];
    if (!Array.isArray(body.issues)) return undefined;
    return body.issues.slice(0, 8).map((i) => ({ path: i.path, code: i.code, message: i.message }));
  } catch {
    return undefined;
  }
}

/** One JSON line per agent request, for Vercel runtime logs. No headers, tokens, or bodies. */
export async function logged(route: "context" | "status" | "results", runId: string, fn: () => Promise<Response>): Promise<Response> {
  const t0 = Date.now();
  const base = {
    msg: "agent_request",
    route,
    run_id: isUuid(runId) ? runId : undefined,
    mock: process.env.RK_MOCK_CONTEXT === "1" && isUuid(runId) && isFixtureRun(runId),
  };
  try {
    const res = await fn();
    const line: Record<string, unknown> = { ...base, status: res.status, ms: Date.now() - t0 };
    if (res.status === 422) {
      const issues = await schemaIssues(res);
      if (issues) line.issues = issues;
    }
    console.log(JSON.stringify(line));
    return res;
  } catch (err) {
    // Log the real failure (the minified class name alone, e.g. "hb", is useless). Postgres errors
    // carry a SQLSTATE `code`. Never log request bodies or headers.
    const e = err as { name?: string; message?: string; code?: string };
    console.log(JSON.stringify({
      ...base,
      status: 500,
      ms: Date.now() - t0,
      error: e?.name ?? "error",
      message: String(e?.message ?? err).slice(0, 300),
      ...(e?.code ? { code: String(e.code) } : {}),
    }));
    // A JSON body, not an empty 500, so the Worker can tell a server fault from a bad request.
    return Response.json({ error: "internal_error" }, { status: 500 });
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
