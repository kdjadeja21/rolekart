import { verifyRunToken, type RunScope, type RunTokenClaims } from "../../supabase/functions/_shared/crypto.ts";
import type { Queryable } from "./db.ts";

export type AuthResult = { ok: true; claims: RunTokenClaims } | { ok: false; status: 401 | 403; body: { error: string } };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string) => UUID.test(s);

/**
 * Bot -> API auth (spec: "Auth and security"): run-scoped bearer token, X-RK-Timestamp within the
 * window, X-RK-Nonce never seen before (stored in agent_nonces). `db` may be null in mock mode,
 * where nonces are not persisted.
 */
export async function authenticateAgent(
  db: Queryable | null,
  headers: Headers,
  runId: string,
  scope: RunScope,
  opts: { secret: string; now: Date; windowSeconds: number },
): Promise<AuthResult> {
  const fail = (status: 401 | 403, error: string): AuthResult => ({ ok: false, status, body: { error } });
  const auth = headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return fail(401, "missing_token");
  const nowSec = Math.floor(opts.now.getTime() / 1000);
  const claims = await verifyRunToken(auth.slice(7), opts.secret, nowSec);
  if (!claims) return fail(401, "invalid_token");
  if (claims.run_id !== runId) return fail(403, "token_for_other_run");
  if (!claims.scope.includes(scope)) return fail(403, "scope_missing");

  const ts = Number(headers.get("x-rk-timestamp"));
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > opts.windowSeconds) return fail(401, "bad_timestamp");
  const nonce = headers.get("x-rk-nonce") ?? "";
  if (nonce.length < 8 || nonce.length > 128) return fail(401, "bad_nonce");
  if (db) {
    const rows = await db.query(
      "insert into public.agent_nonces (nonce, run_id, seen_at) values ($1, $2, $3::timestamptz) on conflict do nothing returning nonce",
      [nonce, runId, opts.now.toISOString()],
    );
    if (rows.length === 0) return fail(401, "replayed_nonce");
  }
  return { ok: true, claims };
}
