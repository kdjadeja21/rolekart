// User -> API auth (spec: "Auth and security"): a Supabase Auth access token as Bearer, verified
// in the route handler. The project signs tokens with an asymmetric key (ES256), so verification
// is local against the cached JWKS; no network call per request after the first.
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { SUPABASE_URL } from "../lib/supabase-public.ts";
import { isUuid } from "./auth.ts";

export interface AuthUser {
  id: string;
  email: string;
}

export interface VerifyOptions {
  keys: JWTVerifyGetKey;
  issuer: string;
}

let remote: JWTVerifyGetKey | undefined;
function defaultOptions(): VerifyOptions {
  remote ??= createRemoteJWKSet(new URL(`${SUPABASE_URL}/auth/v1/.well-known/jwks.json`));
  return { keys: remote, issuer: `${SUPABASE_URL}/auth/v1` };
}

/** Returns the user for a valid, signed-in (not anonymous) access token, else null. */
export async function verifyUserToken(token: string, opts: VerifyOptions = defaultOptions()): Promise<AuthUser | null> {
  try {
    const { payload } = await jwtVerify(token, opts.keys, {
      issuer: opts.issuer,
      audience: "authenticated",
      algorithms: ["ES256", "RS256"],
    });
    if (payload.role !== "authenticated" || payload.is_anonymous === true) return null;
    if (typeof payload.sub !== "string" || !isUuid(payload.sub)) return null;
    return { id: payload.sub, email: typeof payload.email === "string" ? payload.email : "" };
  } catch {
    return null;
  }
}

export function bearer(headers: Headers): string | null {
  const auth = headers.get("authorization") ?? "";
  return auth.startsWith("Bearer ") && auth.length > 7 ? auth.slice(7) : null;
}
