// dispatch-runs: invoked by rolekart.dispatch_queued_runs() through pg_net with the run ids it just
// claimed. For each run it mints a run-scoped token, signs the webhook payload and POSTs it to the
// RoleKart Worker routine. URLs and secrets come from Supabase Vault (read via SUPABASE_DB_URL),
// never from SQL text or code. A failed POST puts the run back in the queue (with backoff) until
// max_dispatch_attempts, then marks it failed / dispatch_failed.
import postgres from "npm:postgres@3.4.7";
import { ALL_RUN_SCOPES, signRunToken, signWebhook, timingSafeEqual } from "../_shared/crypto.ts";
import { isoInZone } from "../_shared/time.ts";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 2 });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_GRACE_SEC = 30 * 60;

type Secrets = Record<string, string | undefined>;

async function loadSecrets(): Promise<Secrets> {
  const rows = await sql<{ name: string; decrypted_secret: string }[]>`
    select name, decrypted_secret from vault.decrypted_secrets where name like 'rolekart\_%'`;
  return Object.fromEntries(rows.map((r) => [r.name, r.decrypted_secret]));
}

async function markFailed(runId: string, message: string) {
  await sql`
    update public.runs r
       set status = case when r.dispatch_attempts >= (rolekart.cfg('max_dispatch_attempts'))::int
                         then 'failed' else 'queued' end,
           finished_at = case when r.dispatch_attempts >= (rolekart.cfg('max_dispatch_attempts'))::int
                              then now() end,
           error_code = 'dispatch_failed',
           error_message = left(${message}, 500)
     where r.id = ${runId} and r.status = 'dispatched'`;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const secrets = await loadSecrets();
  const expected = secrets.rolekart_dispatch_fn_auth;
  if (!expected || !timingSafeEqual(req.headers.get("authorization") ?? "", `Bearer ${expected}`)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = await req.json().catch(() => null) as { run_ids?: unknown } | null;
  const ids = Array.isArray(body?.run_ids)
    ? (body!.run_ids as unknown[]).filter((x): x is string => typeof x === "string" && UUID.test(x)).slice(0, 100)
    : [];
  if (ids.length === 0) return Response.json({ dispatched: 0 });

  const webhookUrl = secrets.rolekart_webhook_url;
  const webhookSecret = secrets.rolekart_webhook_secret;
  const tokenSecret = secrets.rolekart_run_token_secret;
  const apiBase = secrets.rolekart_api_base_url?.replace(/\/+$/, "");
  const webhookBearer = secrets.rolekart_webhook_bearer; // optional, if the routine requires one
  if (!webhookUrl || !webhookSecret || !tokenSecret || !apiBase) {
    await Promise.all(ids.map((id) => markFailed(id, "missing Vault secrets for webhook dispatch")));
    return Response.json({ error: "missing_secrets" }, { status: 500 });
  }

  const runs = await sql<{
    id: string; run_type: "sweep" | "match" | "on_demand"; profile_id: string | null;
    segment_id: string | null; deadline: Date; tz: string;
  }[]>`
    select r.id, r.run_type, r.profile_id, r.segment_id,
           rolekart.run_deadline(r.id) as deadline,
           coalesce(u.timezone, s.timezone, 'UTC') as tz
      from public.runs r
      left join public.profiles p on p.id = r.profile_id
      left join public.users u on u.id = p.user_id
      left join public.search_segments s on s.id = r.segment_id
     where r.id = any(${sql.array(ids)}::uuid[]) and r.status = 'dispatched'`;

  const results = await Promise.allSettled(runs.map(async (run) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = Math.max(Math.floor(new Date(run.deadline).getTime() / 1000), nowSec) + TOKEN_GRACE_SEC;
    const runToken = await signRunToken({
      iss: "rolekart", aud: "rolekart-agent", sub: run.id, run_id: run.id, run_type: run.run_type,
      profile_id: run.profile_id, segment_id: run.segment_id, scope: ALL_RUN_SCOPES, iat: nowSec, exp,
    }, tokenSecret);
    const payload = JSON.stringify({
      run_id: run.id,
      profile_id: run.profile_id,
      segment_id: run.segment_id,
      run_type: run.run_type,
      callback_url: `${apiBase}/agent/runs/${run.id}`,
      run_token: runToken,
      expires_at: isoInZone(new Date(exp * 1000), run.tz),
    });
    const ts = String(nowSec);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-rk-timestamp": ts,
      "x-rk-signature": await signWebhook(webhookSecret, ts, payload),
    };
    if (webhookBearer) headers.authorization = `Bearer ${webhookBearer}`;
    try {
      const res = await fetch(webhookUrl, { method: "POST", headers, body: payload, signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`webhook HTTP ${res.status}`);
      await res.body?.cancel();
      return run.id;
    } catch (e) {
      await markFailed(run.id, e instanceof Error ? e.message : String(e));
      throw e;
    }
  }));

  const ok = results.filter((r) => r.status === "fulfilled").length;
  return Response.json({ dispatched: ok, failed: results.length - ok });
});
