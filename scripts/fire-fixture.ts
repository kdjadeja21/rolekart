// Phase 0 spike: fire the RoleKart Worker routine by hand with a fixture sweep or match.
//   node scripts/fire-fixture.ts sweep|match            # dry run: prints the signed request
//   node scripts/fire-fixture.ts sweep|match --send     # POSTs it to RK_WEBHOOK_URL
// Env: RK_API_BASE_URL, RK_RUN_TOKEN_SECRET, RK_WEBHOOK_SECRET, RK_WEBHOOK_URL (only for --send),
//      RK_WEBHOOK_BEARER (optional). The API must run with RK_MOCK_CONTEXT=1 and the same
//      RK_RUN_TOKEN_SECRET so the bot can read the fixture context and post a sample result.
import { ALL_RUN_SCOPES, signRunToken, signWebhook } from "../supabase/functions/_shared/crypto.ts";
import { isoInZone } from "../supabase/functions/_shared/time.ts";
import { FIXTURE_MATCH_RUN_ID, FIXTURE_SWEEP_RUN_ID, fixtures } from "../src/contract/fixtures/index.ts";

const kind = process.argv[2];
const send = process.argv.includes("--send");
if (kind !== "sweep" && kind !== "match") {
  console.error("usage: node scripts/fire-fixture.ts sweep|match [--send]");
  process.exit(2);
}
const env = (k: string, required = true) => {
  const v = process.env[k];
  if (!v && required) {
    console.error(`missing env ${k}`);
    process.exit(2);
  }
  return v ?? "";
};
const apiBase = env("RK_API_BASE_URL").replace(/\/+$/, "");
const tokenSecret = env("RK_RUN_TOKEN_SECRET");
const webhookSecret = env("RK_WEBHOOK_SECRET");
const runId = kind === "sweep" ? FIXTURE_SWEEP_RUN_ID : FIXTURE_MATCH_RUN_ID;
const nowSec = Math.floor(Date.now() / 1000);
const exp = nowSec + 2 * 3600;
const runToken = await signRunToken(
  {
    iss: "rolekart",
    aud: "rolekart-agent",
    sub: runId,
    run_id: runId,
    run_type: kind,
    profile_id: kind === "match" ? fixtures.matchContext.profile.id : null,
    segment_id: kind === "sweep" ? fixtures.sweepContext.segment.id : null,
    scope: ALL_RUN_SCOPES,
    iat: nowSec,
    exp,
  },
  tokenSecret,
);
const body = JSON.stringify({
  run_id: runId,
  profile_id: kind === "match" ? fixtures.matchContext.profile.id : null,
  segment_id: kind === "sweep" ? fixtures.sweepContext.segment.id : null,
  run_type: kind,
  callback_url: `${apiBase}/agent/runs/${runId}`,
  run_token: runToken,
  expires_at: isoInZone(new Date(exp * 1000), "Asia/Kolkata"),
});
const ts = String(nowSec);
const headers: Record<string, string> = {
  "content-type": "application/json",
  "x-rk-timestamp": ts,
  "x-rk-signature": await signWebhook(webhookSecret, ts, body),
};
const bearer = env("RK_WEBHOOK_BEARER", false);
if (bearer) headers.authorization = `Bearer ${bearer}`;

if (!send) {
  console.log(JSON.stringify({ headers: { ...headers, authorization: bearer ? "Bearer ***" : undefined }, body: JSON.parse(body) }, null, 2));
  console.log("\nDry run. Add --send to POST to RK_WEBHOOK_URL.");
} else {
  const res = await fetch(env("RK_WEBHOOK_URL"), { method: "POST", headers, body });
  console.log(`webhook responded HTTP ${res.status}`);
  console.log(await res.text());
}
