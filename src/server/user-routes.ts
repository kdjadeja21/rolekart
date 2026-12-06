// Thin adapters from Next.js route handlers to the user API. Each request: verify the Supabase
// access token, then call the user API function. One JSON log line per request (route, status,
// ms); no tokens, emails, or bodies.
import { getDb, type Db } from "./db.ts";
import type { ApiResult } from "./user-api.ts";
import { bearer, verifyUserToken, type AuthUser } from "./user-auth.ts";

const MAX_BODY_BYTES = 64 * 1024;

export interface UserCtx {
  db: Db;
  user: AuthUser;
  timezone: string | undefined;
}

export type Verifier = (token: string) => Promise<AuthUser | null>;

export async function readJson(req: Request): Promise<{ ok: true; value: unknown } | { ok: false; res: ApiResult }> {
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) return { ok: false, res: { status: 413, body: { error: "body_too_large" } } };
  try {
    return { ok: true, value: text ? JSON.parse(text) : {} };
  } catch {
    return { ok: false, res: { status: 422, body: { error: "invalid_json" } } };
  }
}

export async function userRoute(
  route: string,
  req: Request,
  fn: (ctx: UserCtx) => Promise<ApiResult>,
  deps: { verify?: Verifier; db?: () => Db } = {},
): Promise<Response> {
  const t0 = Date.now();
  let status = 500;
  try {
    const token = bearer(req.headers);
    const user = token ? await (deps.verify ?? ((t) => verifyUserToken(t)))(token) : null;
    let res: ApiResult & { replayed?: boolean };
    if (!user) {
      res = { status: 401, body: { error: "unauthorized" } };
    } else {
      res = await fn({ db: (deps.db ?? getDb)(), user, timezone: req.headers.get("x-rk-timezone") ?? undefined });
    }
    status = res.status;
    const headers: Record<string, string> = { "cache-control": "no-store" };
    if (res.replayed) headers["idempotent-replayed"] = "true";
    return Response.json(res.body, { status: res.status, headers });
  } catch (err) {
    console.log(JSON.stringify({ msg: "user_request_error", route, error: err instanceof Error ? err.message.slice(0, 200) : "error" }));
    return Response.json({ error: "internal_error" }, { status: 500, headers: { "cache-control": "no-store" } });
  } finally {
    console.log(JSON.stringify({ msg: "user_request", route, method: req.method, status, ms: Date.now() - t0 }));
  }
}
