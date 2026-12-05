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
| pg_cron registrations (pg_cron + pg_net only; no Vercel Cron) | `supabase/migrations/20261205120200_phase0_cron_jobs.sql` |
| dispatch-runs Edge Function (Vault secrets, signs + POSTs the webhook) | `supabase/functions/dispatch-runs/index.ts` |
| 10 test profiles (3 shared segments + 1 fallback) | `supabase/seed/phase0_test_profiles.sql` |
| Fire a fixture webhook by hand | `scripts/fire-fixture.ts` |
| Simulated overnight run against real Postgres (PGlite) | `test/overnight.test.ts` |

## Webhook the Worker receives

`POST <routine webhook URL>` with body
`{run_id, profile_id, segment_id, run_type, callback_url, run_token, expires_at}` and headers
`X-RK-Timestamp: <unix seconds>`, `X-RK-Signature: sha256=<hex HMAC-SHA256(webhook_secret, "<ts>.<raw body>")>`,
plus `Authorization: Bearer <rolekart_webhook_bearer>` if that Vault secret is set (routine header format
is open question 1). The Worker then calls, on `callback_url`:

- `GET  {callback_url}/context`
- `POST {callback_url}/status`  `{"state":"running"}` (also the heartbeat), then `succeeded` / `failed` with `usage`
- `POST {callback_url}/results` result schema v1.1, `kind` = `sweep` | `match` | `fallback`

Every call: `Authorization: Bearer <run_token>`, `X-RK-Timestamp: <unix seconds>` (within 300 s),
`X-RK-Nonce: <unique 8-128 chars>`.

## Steps to run it (each needs Krushnasinh's go-ahead where marked)

1. **[approval] Supabase project.** There is no RoleKart project yet. Create a dedicated one (suggested:
   `rolekart`, region `ap-south-1`, free plan) or name an existing non-production project to use.
2. **[approval] Apply the three migrations** in `supabase/migrations/` in order.
3. **[approval] Deploy the Edge Function**: `supabase functions deploy dispatch-runs` (config sets
   `verify_jwt = false`; the function checks its own bearer from Vault).
4. **Vault secrets** (SQL editor, never committed):
   ```sql
   select vault.create_secret('https://<ref>.supabase.co/functions/v1/dispatch-runs', 'rolekart_dispatch_fn_url');
   select vault.create_secret('<random 32+ bytes>', 'rolekart_dispatch_fn_auth');
   select vault.create_secret('<RoleKart Worker routine webhook URL>', 'rolekart_webhook_url');
   select vault.create_secret('<random 32+ bytes, shared with the Worker>', 'rolekart_webhook_secret');
   select vault.create_secret('<random 32+ bytes>', 'rolekart_run_token_secret');
   select vault.create_secret('https://<rolekart API host>', 'rolekart_api_base_url');
   -- optional, only if the routine requires its own bearer:
   select vault.create_secret('<routine bearer>', 'rolekart_webhook_bearer');
   ```
5. **[approval] Vercel project** for this repo with env `DATABASE_URL` (pooler, transaction mode) and
   `RK_RUN_TOKEN_SECRET` (= `rolekart_run_token_secret`). The Worker must reach the API without Vercel
   deployment protection, so this is a public deployment.
6. **Spike (by hand).** Deploy once with `RK_MOCK_CONTEXT=1`, then
   `node scripts/fire-fixture.ts sweep --send` and `... match --send`. The Worker should read the fixture
   context and post a sample result of each kind (expect `200 {"accepted":1,...,"mock":true}`).
7. **Seed.** Sign up the owner account through Supabase Auth, then run
   `select set_config('rolekart.seed_email', '<email>', false);` and `supabase/seed/phase0_test_profiles.sql`.
8. **Overnight.** Runs happen only on run_days (Mon/Wed/Fri). Next window: Sunday night into
   **Monday 7 Dec 2026, 00:00-07:00 IST**. Set `RK_MOCK_CONTEXT=0` before then.
9. **Check at 07:00 IST**: `select rolekart.phase0_report('2026-12-07');` Pass = `checks` shows
   `one_sweep_per_segment: true`, `shared_segments: 3`, `profiles_due: 10`, `matches_succeeded: 10`,
   `all_matches_before_ready_by: true`. Weekly usage: `public.usage_by_segment_week`, `public.usage_by_profile_week`.

## Tunables (`rolekart.config`)

`in_flight_cap` 4 (set to the routine's parallel limit), `dispatch_window_end` 06:00, `sweep_deadline` 01:30,
`reap_dispatch_minutes` 15 (N1), `reap_heartbeat_minutes` 30 (N2), `max_dispatch_attempts` 3,
`contact_refresh_days` 30, `max_roles` 5, `max_trending` 2, `min_match_pct` 50.
