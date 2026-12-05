# Phase 0 runbook: overnight webhook test with 10 profiles

Spec: [backend-design.md, "MVP build plan", Phase 0](backend-design.md#mvp-build-plan). Freeze the v1.1
result schema and the context shapes, fire the RoleKart Worker routine by hand with a fixture sweep and
a fixture match against a mock context endpoint, then run 10 test profiles overnight and confirm that
profiles in the same segment share one sweep and every match run finishes before 07:00 local.

## What is in the repo

| Piece | Where |
| --- | --- |
| Frozen result schema v1.1 (verbatim from the spec) + zod mirror + code rules | `src/contract/results-v1.1.schema.json`, `src/contract/results.ts` |
| Frozen sweep / match context shapes | `src/contract/context.ts`, fixtures in `src/contract/fixtures/` |
| Agent API: context, status (+usage), results (validation, dedupe, idempotent batches, publish) | `app/agent/runs/[id]/*`, `src/server/agent.ts` |
| Mock context mode for the spike (`RK_MOCK_CONTEXT=1`, two fixture run ids) | `src/server/mock.ts` |
| Bot auth: run-scoped HS256 token, `X-RK-Timestamp` window, `X-RK-Nonce` replay check | `src/server/auth.ts`, `supabase/functions/_shared/crypto.ts` |
| Schema, RLS, identity_key + segment triggers, usage views | `supabase/migrations/20261205120000_phase0_core_schema.sql` |
| tick / dispatch / reap / cleanup / contact-refresh + `rolekart.phase0_report()` | `supabase/migrations/20261205120100_phase0_scheduling_functions.sql` |
| Manual trigger functions (`trigger_run_now`, `trigger_sweep_now`) | `supabase/migrations/20261205230700_phase0_manual_trigger.sql` |
| on_demand dispatch gate and reaper deadlines | `supabase/migrations/20261205231500_phase0_on_demand_dispatch_reap.sql` |
| pg_cron registrations (pg_cron + pg_net only; no Vercel Cron) | `supabase/migrations/20261205120200_phase0_cron_jobs.sql` |
| Advisor fix: index on `matches.job_id` | `supabase/migrations/20261205120300_phase0_advisor_fixes.sql` |
| dispatch-runs Edge Function (Vault secrets, signs + POSTs the webhook) | `supabase/functions/dispatch-runs/index.ts` |
| 10 test profiles (3 shared segments + 1 fallback) | `supabase/seed/phase0_test_profiles.sql` |
| Fire a fixture webhook by hand | `scripts/fire-fixture.ts` |
| Simulated overnight run against real Postgres (PGlite) | `test/overnight.test.ts` |

## Webhook the Worker receives

`POST <routine webhook URL>` with body
`{run_id, profile_id, segment_id, run_type, callback_url, run_token, expires_at}` and headers
`X-RK-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(webhook_secret, "<t>.<raw body>")>`
(confirmed by the Worker; no bearer is needed, so `rolekart_webhook_bearer` stays unset). The Worker then calls, on `callback_url`:

- `GET  {callback_url}/context`
- `POST {callback_url}/status`  `{"state":"running"}` (also the heartbeat), then `succeeded` / `failed` with `usage`
- `POST {callback_url}/results` result schema v1.1, `kind` = `sweep` | `match` | `fallback`

Every call: `Authorization: Bearer <run_token>`, `X-RK-Timestamp: <unix seconds>` (within 300 s),
`X-RK-Nonce: <unique 8-128 chars>`.

## Project

- Name: `rolekart`
- Ref: `srfnpqxlfiytfksbxcoe`
- Region: `ap-south-1` (Mumbai)
- Dashboard: https://supabase.com/dashboard/project/srfnpqxlfiytfksbxcoe
- API: https://srfnpqxlfiytfksbxcoe.supabase.co
- dispatch-runs (deployed, `verify_jwt = false`): https://srfnpqxlfiytfksbxcoe.supabase.co/functions/v1/dispatch-runs

- Vercel project: `rolekart` (team kdjadeja209, Hobby), region `bom1`, deployment protection off, linked to the GitHub repo
- Public API: https://rolekart.vercel.app (production auto-deploys from `main`; callback URLs are `https://rolekart.vercel.app/agent/runs/<run_id>`)
- Vercel env var names: `DATABASE_URL` (transaction pooler, Production and Preview), `RK_RUN_TOKEN_SECRET`, `RK_MOCK_CONTEXT` (`1` until the overnight run)
- Vault secret names set: `rolekart_dispatch_fn_url`, `rolekart_dispatch_fn_auth`, `rolekart_run_token_secret`, `rolekart_webhook_url`, `rolekart_webhook_secret`, `rolekart_api_base_url`. `rolekart_webhook_bearer` is intentionally unset.

Migrations `phase0_core_schema`, `phase0_scheduling_functions`, `phase0_cron_jobs`, `phase0_advisor_fixes`, and
`phase0_in_flight_cap_1` are applied. pg_cron, pg_net, and Vault are enabled. The five cron jobs
are registered. The Vault secrets above are set. If `rolekart_dispatch_fn_url` or
`rolekart_dispatch_fn_auth` is ever missing, `dispatch_queued_runs()` logs a warning and posts nothing.

## Done so far

1. Vault secrets are set. The SQL below is the shape, for reference. Never commit values.
   ```sql
   select vault.create_secret('https://srfnpqxlfiytfksbxcoe.supabase.co/functions/v1/dispatch-runs', 'rolekart_dispatch_fn_url');
   select vault.create_secret('<random 32+ bytes>', 'rolekart_dispatch_fn_auth');
   select vault.create_secret('<RoleKart Worker routine webhook URL>', 'rolekart_webhook_url');
   select vault.create_secret('<random 32+ bytes, shared with the Worker>', 'rolekart_webhook_secret');
   select vault.create_secret('<random 32+ bytes>', 'rolekart_run_token_secret');
   select vault.create_secret('https://<rolekart API host>', 'rolekart_api_base_url');
   -- optional, only if the routine requires its own bearer (unset):
   select vault.create_secret('<routine bearer>', 'rolekart_webhook_bearer');
   ```
2. Vercel project `rolekart` exists, is public, and is git-linked. `DATABASE_URL` reaches Postgres: a
   non-fixture `GET /context` returns `404 run_not_found`.
3. The mock spike is done. The Worker read the fixture context and posted a sample result of each kind
   (`200 {"accepted":1,...,"mock":true}`). Re-run it with `npm run fire-fixture -- sweep --send` and
   `npm run fire-fixture -- match --send` while `RK_MOCK_CONTEXT=1`.

## Steps still needed (each needs Krushnasinh's go-ahead where marked)

1. **[approval] Owner account and seed.** Sign up the owner account through Supabase Auth, then run
   `select set_config('rolekart.seed_email', '<email>', false);` and `supabase/seed/phase0_test_profiles.sql`.
2. **[approval] Mock off.** Set `RK_MOCK_CONTEXT=0` on Vercel (Production and Preview) and redeploy production
   before the window. Env changes apply only to a new deployment.
3. **Overnight.** Runs happen only on run_days (Mon/Wed/Fri). Next window: Sunday night 6 Dec into
   **Monday 7 Dec 2026, 00:00-07:00 IST**.
4. **Check at 07:00 IST**: `select rolekart.phase0_report('2026-12-07');` Pass = `checks` shows
   `one_sweep_per_segment: true`, `shared_segments: 3`, `profiles_due: 10`, `matches_succeeded: 10`,
   `all_matches_before_ready_by: true`. Weekly usage: `public.usage_by_segment_week`, `public.usage_by_profile_week`.

## Tunables (`rolekart.config`)

`in_flight_cap` 1 (Phase 0: the Worker runs one job at a time), `dispatch_window_end` 06:00, `sweep_deadline` 01:30,
`reap_dispatch_minutes` 15 (N1), `reap_heartbeat_minutes` 30 (N2), `max_dispatch_attempts` 3,
`contact_refresh_days` 30, `max_roles` 5, `max_trending` 2, `min_match_pct` 50.

## Manual triggers (SQL editor)

These two migrations are applied on the live project (after [PR #5](https://github.com/kdjadeja21/rolekart/pull/5) merged):
`20261205230700_phase0_manual_trigger.sql`, then `20261205231500_phase0_on_demand_dispatch_reap.sql`.

These functions queue work now. They ignore `run_days` and the overnight window. They do not bypass
`in_flight_cap` (1 in Phase 0). Manual sweeps and `on_demand` runs get `on_demand_deadline_minutes` (120)
after dispatch, so the reaper does not apply the 01:30 / 07:00 morning deadlines to them.

```sql
-- Queue a profile run now. Needs an active profile. Also queues any missing same-day segment sweeps.
select rolekart.trigger_run_now('<profile_uuid>');

-- Queue only one segment sweep for the segment-local date.
select rolekart.trigger_sweep_now('<segment_uuid>');

-- Claim queued runs and POST them to dispatch-runs. Respects in_flight_cap.
select rolekart.dispatch_queued_runs();

-- Reap stuck runs by hand (normally every 5 minutes).
select rolekart.reap_stuck_runs();

-- The scheduled tick queues nothing outside run_days and the early window. Safe to run any time.
select rolekart.tick_queue_runs();
```

`trigger_run_now` returns `run_id`, `status`, `run_date`, `search_mode`, `waiting_on_sweeps`, and the
`sweeps` it touched. `status` is `queued` for a new run or `existing_active` when an unfinished
`on_demand` run for that profile and date already exists.

`trigger_sweep_now` returns `sweep_id` and one `status`. There is one sweep per segment per local date, so
an existing sweep is never duplicated.

| `status` | Meaning | What to do |
| --- | --- | --- |
| `queued` | A new manual sweep is queued. | Dispatch. |
| `requeued` | A cron sweep was still queued but past 01:30. It is now manual with a fresh 120-minute budget. | Dispatch. |
| `existing_active` | A sweep is already queued in time, dispatched, or running. Nothing changed. | Wait. |
| `already_succeeded` | Today's sweep finished. Matches reuse its jobs. | Nothing, or run the profile. |
| `already_failed` | Today's sweep failed or timed out. It is not retried. | Profiles fall back to their own search. |

### Dispatch order with `in_flight_cap` = 1

With cap 1, a manual profile run takes two dispatches:

1. `select rolekart.dispatch_queued_runs();` sends the sweep. It takes the only slot.
2. Wait until the sweep is `succeeded` (check `public.runs`).
3. `select rolekart.dispatch_queued_runs();` again sends the `on_demand` match. The 15-minute cron dispatch
   does the same within 15 minutes if you do nothing.

`dispatch_queued_runs()` never sends an `on_demand` run while a mapped same-day sweep is queued,
dispatched, or running, even if the cap has room. If a mapped sweep fails or times out, the queued run
switches to `fallback_search` and dispatches on its own.

### Hand-fire fixture webhooks (mock spike, no DB)

Requires `RK_MOCK_CONTEXT=1` on the API, plus `RK_API_BASE_URL=https://rolekart.vercel.app`,
`RK_RUN_TOKEN_SECRET`, `RK_WEBHOOK_SECRET`, and `RK_WEBHOOK_URL`.

```bash
npm run fire-fixture -- sweep --send
npm run fire-fixture -- match --send
```

The Worker should call `POST /agent/runs/{id}/status` with one of:

```json
{ "state": "running" }
{ "state": "succeeded", "stats": { "found": 41, "kept": 7 },
  "usage": { "tool_calls": 28, "pages_fetched": 40, "usage_units": 120000, "cost_estimate": null } }
{ "state": "failed", "error_code": "sources_unreachable", "error_message": "...", "usage": { } }
```

`state` is required (not `status`). `running` must have no other fields. `usage` may only contain
`tool_calls`, `pages_fetched`, `usage_units`, `cost_estimate`. Extra keys are rejected with HTTP 422
`schema_violation`; the bot may fix and resend (the 22:47 / 22:49 IST fixture runs did this once
each, then succeeded). Runtime logs now include the Zod issue `path` / `code` / `message` on 422s.
