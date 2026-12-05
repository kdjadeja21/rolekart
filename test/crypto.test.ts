import { describe, expect, it } from "vitest";
import {
  ALL_RUN_SCOPES, hmacSha256Hex, signRunToken, signWebhook, timingSafeEqual, verifyRunToken, type RunTokenClaims,
} from "../supabase/functions/_shared/crypto.ts";
import { isoInZone } from "../supabase/functions/_shared/time.ts";
import { authenticateAgent } from "../src/server/auth.ts";
import { canonicalUrl, companyKey, dedupeKey, normLocation } from "../src/lib/normalize.ts";
import { makeDb } from "./helpers/pg.ts";
import { createHmac } from "node:crypto";

const RUN = "7c1e0000-0000-4000-8000-000000000002";
const claims = (over: Partial<RunTokenClaims> = {}): RunTokenClaims => ({
  iss: "rolekart", aud: "rolekart-agent", sub: RUN, run_id: RUN, run_type: "match",
  profile_id: null, segment_id: null, scope: ALL_RUN_SCOPES, iat: 1000, exp: 5000, ...over,
});

describe("run tokens and webhook signing", () => {
  it("signs and verifies a run-scoped token; rejects tampering, expiry and wrong secret", async () => {
    const t = await signRunToken(claims(), "s3cret");
    expect((await verifyRunToken(t, "s3cret", 2000))?.run_id).toBe(RUN);
    expect(await verifyRunToken(t, "other", 2000)).toBeNull();
    expect(await verifyRunToken(t, "s3cret", 5000)).toBeNull();
    const [h, , s] = t.split(".");
    const forged = Buffer.from(JSON.stringify(claims({ run_id: "x", sub: "x" }))).toString("base64url");
    expect(await verifyRunToken(`${h}.${forged}.${s}`, "s3cret", 2000)).toBeNull();
  });

  it("webhook signature is HMAC-SHA256 over `${timestamp}.${body}` (matches node:crypto)", async () => {
    const expected = createHmac("sha256", "whsec").update("1700000000.{\"a\":1}").digest("hex");
    expect(await signWebhook("whsec", "1700000000", '{"a":1}')).toBe(`t=1700000000,v1=${expected}`);
    expect(await signWebhook("whsec", "1700000000", '{"a":1}')).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(await hmacSha256Hex("k", "d")).toBe(createHmac("sha256", "k").update("d").digest("hex"));
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
  });

  it("renders local deadlines with the zone offset", () => {
    expect(isoInZone(new Date("2026-12-07T01:30:00Z"), "Asia/Kolkata")).toBe("2026-12-07T07:00:00+05:30");
    expect(isoInZone(new Date("2026-12-07T01:30:00Z"), "UTC")).toBe("2026-12-07T01:30:00+00:00");
  });

  it("authenticateAgent: token scope, run binding, timestamp window, nonce replay", async () => {
    const db = await makeDb();
    const now = new Date(3000 * 1000);
    const token = await signRunToken(claims(), "s3cret");
    const h = (extra: Record<string, string> = {}) =>
      new Headers({ authorization: `Bearer ${token}`, "x-rk-timestamp": "3000", "x-rk-nonce": "nonce-0001", ...extra });
    const opts = { secret: "s3cret", now, windowSeconds: 300 };
    expect((await authenticateAgent(db, h(), RUN, "context:read", opts)).ok).toBe(true);
    expect(await authenticateAgent(db, h(), RUN, "context:read", opts)).toMatchObject({ status: 401, body: { error: "replayed_nonce" } });
    expect(await authenticateAgent(db, h({ "x-rk-nonce": "nonce-0002", "x-rk-timestamp": "2000" }), RUN, "context:read", opts))
      .toMatchObject({ body: { error: "bad_timestamp" } });
    expect(await authenticateAgent(db, h({ "x-rk-nonce": "nonce-0003" }), "aa100000-0000-4000-8000-000000000001", "context:read", opts))
      .toMatchObject({ status: 403, body: { error: "token_for_other_run" } });
    const narrow = await signRunToken(claims({ scope: ["context:read"] }), "s3cret");
    expect(await authenticateAgent(db, new Headers({ authorization: `Bearer ${narrow}`, "x-rk-timestamp": "3000", "x-rk-nonce": "nonce-0004" }), RUN, "results:write", opts))
      .toMatchObject({ status: 403, body: { error: "scope_missing" } });
    expect(await authenticateAgent(db, new Headers(), RUN, "context:read", opts)).toMatchObject({ status: 401 });
  });
});

describe("normalization", () => {
  it("canonical URLs drop tracking params, www and trailing slashes", () => {
    expect(canonicalUrl("http://www.LinkedIn.com/jobs/view/123/?refId=a&trackingId=b&utm_source=x"))
      .toBe("https://linkedin.com/jobs/view/123");
    expect(canonicalUrl("https://internshala.com/internship/detail/x?b=2&a=1#top"))
      .toBe("https://internshala.com/internship/detail/x?a=1&b=2");
  });
  it("company keys prefer the website domain, else a normalized name", () => {
    expect(companyKey("Meru Technosoft", "https://www.merutechnosoft.com/about")).toBe("merutechnosoft.com");
    expect(companyKey("Fixture Fintech Pvt. Ltd.", null)).toBe("fixture-fintech");
  });
  it("dedupe keys ignore city order and title punctuation", () => {
    const a = dedupeKey("c.com", "Full-Stack Intern", normLocation(["Ahmedabad", "Remote"], false), "internship");
    const b = dedupeKey("c.com", "full stack intern", normLocation(["remote", "ahmedabad"], false), "internship");
    expect(a).toBe(b);
  });
});
