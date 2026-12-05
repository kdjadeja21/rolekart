// Web Crypto helpers shared by the dispatch-runs Edge Function (Deno) and the Vercel API (Node).
// No runtime-specific imports: only globalThis.crypto, TextEncoder and btoa/atob.

const enc = new TextEncoder();

export function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64urlDecode(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

export async function hmacSha256Hex(secret: string, data: string): Promise<string> {
  return hex(await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(data)));
}

export async function sha256Hex(data: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(data)));
}

/** Constant-time string comparison. */
export function timingSafeEqual(a: string, b: string): boolean {
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < Math.max(ab.length, bb.length); i++) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

export type RunScope = "context:read" | "results:write" | "status:write";
export const ALL_RUN_SCOPES: RunScope[] = ["context:read", "results:write", "status:write"];

export interface RunTokenClaims {
  iss: "rolekart";
  aud: "rolekart-agent";
  sub: string; // run id
  run_id: string;
  run_type: "sweep" | "match" | "on_demand";
  profile_id: string | null;
  segment_id: string | null;
  scope: RunScope[];
  iat: number;
  exp: number;
}

/** HS256 JWT scoped to one run. The only credential the bot ever holds. */
export async function signRunToken(claims: RunTokenClaims, secret: string): Promise<string> {
  const header = base64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = base64url(enc.encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(`${header}.${payload}`));
  return `${header}.${payload}.${base64url(new Uint8Array(sig))}`;
}

export async function verifyRunToken(
  token: string,
  secret: string,
  nowSec: number,
): Promise<RunTokenClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts as [string, string, string];
  let header: { alg?: string };
  let claims: RunTokenClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(base64urlDecode(h)));
    claims = JSON.parse(new TextDecoder().decode(base64urlDecode(p)));
  } catch {
    return null;
  }
  if (header.alg !== "HS256") return null;
  const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), base64urlDecode(s), enc.encode(`${h}.${p}`));
  if (!ok) return null;
  if (claims.iss !== "rolekart" || claims.aud !== "rolekart-agent") return null;
  if (typeof claims.exp !== "number" || claims.exp <= nowSec) return null;
  if (typeof claims.run_id !== "string" || claims.sub !== claims.run_id) return null;
  return claims;
}

/**
 * Webhook signature: X-RK-Signature = "sha256=" + hex(HMAC_SHA256(secret, `${timestamp}.${body}`)).
 * The routine's own header format is still an open question (spec, open question 1); this is the
 * RoleKart side, sent alongside any bearer the routine requires.
 */
export async function signWebhook(secret: string, timestamp: string, body: string): Promise<string> {
  return `sha256=${await hmacSha256Hex(secret, `${timestamp}.${body}`)}`;
}
