# Architecture

RoleKart's backend owns state, scheduling, validation, and delivery to the dashboard later. The RoleKart Worker is a stateless bot that searches and scores when asked. This page explains how those pieces fit. The wire contract lives in [backend-design.md](backend-design.md).

## Components

**Postgres (Supabase, `ap-south-1`).** Profiles, segments, runs, jobs, companies, contacts, matches, usage, and nonces. Row Level Security is on for every public and `rolekart` table. The Worker never connects to the database. The API uses a service connection (`DATABASE_URL`) and writes through `src/server/agent.ts`.

**Scheduling.** Five `pg_cron` jobs call SQL functions: `rolekart-tick` and `rolekart-dispatch` every 15 minutes, `rolekart-reap` every 5 minutes, plus `rolekart-cleanup` and `rolekart-contact-refresh`. There is no Vercel Cron job. See [decisions.md](decisions.md).

**`dispatch-runs` Edge Function.** `rolekart.dispatch_queued_runs()` claims a slice of the queue and uses `pg_net` to POST to this function. The function reads the webhook URL and signing secret from Vault, mints a run-scoped token, and POSTs a signed webhook to the Worker. It authenticates with its own bearer (`rolekart_dispatch_fn_auth`), not a Supabase JWT (`verify_jwt = false`).

**Vercel Next.js API.** Route handlers under `app/agent/runs/[id]/` expose `GET /context`, `POST /status`, and `POST /results`. Production is https://rolekart.vercel.app, region `bom1`, auto-deployed from `main`.

**Dashboard.** Client pages at `/login`, `/dashboard`, `/dashboard/profiles/new`, and `/dashboard/profiles/{id}`. Sign-in is Supabase Auth (email and password) with the publishable key. The browser sends its access token to the user API. Code is in `app/login`, `app/dashboard`, and `src/client/`. The look is plain CSS in `app/globals.css` (editorial type, no Tailwind).

**User API.** Route handlers at `/me`, `/profiles`, `/profiles/{id}` (plus `/runs`, `/matches`, `/usage` below it), `/runs`, `/runs/{id}`, and `/matches/{id}/seen`. They verify the Supabase Auth access token (ES256, JWKS) and call `src/server/user-api.ts`, which runs each request as the Postgres role `authenticated` with the caller's claims, so RLS decides visibility. `POST /runs` calls `rolekart.trigger_run_now` and then kicks `rolekart.dispatch_queued_runs()` once.

**RoleKart Worker.** Receives the webhook, calls the API with the run token, and posts results. It has no durable RoleKart state of its own.

**Mock mode.** When `RK_MOCK_CONTEXT=1`, the two fixture run ids are served from `src/server/mock.ts` and do not touch the database. This is how the Phase 0 hand-fire works. Turn it off before the live overnight run.

## Overnight data flow (sweep, then match)

Times below are local to the profile or segment owner. Phase 0 test profiles use IST (`Asia/Calcutta`).

1. Around midnight on a `run_days` morning (default Monday, Wednesday, Friday), `rolekart.tick_queue_runs()` inserts one `sweep` run per due segment, `run_date` set to that local date.
2. `rolekart.dispatch_queued_runs()` claims queued sweeps first, up to `in_flight_cap` (currently 1). It asks `dispatch-runs` to POST a signed webhook for each claimed run, spread across 00:00 to 06:00 local.
3. The Worker loads `GET /context`, posts `POST /status` with `{ "state": "running" }`, searches sources, and posts `POST /results` (`kind: "sweep"`). It finishes with `succeeded` or `failed` and optional `usage`. Sweeps should finish by 01:30 local (`sweep_deadline`).
4. After a segment's sweep is terminal, the tick queues one `match` run per due profile in that segment. A profile with no segment, or whose sweep failed, is queued with `search_mode = fallback_search` and searches on its own.
5. Match runs are dispatched the same way, still capped and staggered through 06:00. The Worker scores already-fetched jobs. It does not search again, except in fallback mode. Results must be stored before `results_ready_by` (default 07:00 local). That is also when they become visible on the dashboard later.
6. `rolekart.reap_stuck_runs()` retries a dispatch that never started, then fails it, and times out silent runs. Contacts older than 30 days are flagged stale by the monthly refresh job.

A Friday morning in IST therefore looks like this: queue around 00:00, sweeps by 01:30, matches finished and visible by 07:00, dispatch work spread between 00:00 and 06:00 so the single in-flight slot can turn over.

Hand-fire and SQL triggers are in [operations.md](operations.md) and the [Phase 0 runbook](phase0-runbook.md). `rolekart.trigger_run_now` and `rolekart.trigger_sweep_now` can queue a run outside `run_days` and the window. A manual profile run is an `on_demand` run. Dispatch holds it until its mapped sweeps are terminal.

## Webhook and callback contract

The details, including JSON Schema v1.1, are in [backend-design.md](backend-design.md). This is the shape only.

`dispatch-runs` POSTs to the Worker webhook. This example is a sweep, so `profile_id` is `null`. A match or `on_demand` run has a `profile_id`, and `segment_id` is `null`.

```json
{ "run_id": "...", "profile_id": null, "segment_id": "...", "run_type": "sweep",
  "callback_url": "https://rolekart.vercel.app/agent/runs/<run_id>",
  "run_token": "...", "expires_at": "..." }
```

Header: `X-RK-Signature: t=<unix seconds>,v1=<hex>`. `v1` is hex HMAC-SHA256 of the webhook secret over the string `"<t>.<raw body>"`. No webhook bearer is used in Phase 0.

The Worker then calls `callback_url`:

- `GET /context`
- `POST /status` with `{ "state": "running" }`, then later `succeeded` or `failed`
- `POST /results` with result schema v1.1, `kind` of `sweep`, `match`, or `fallback`

Every callback carries `Authorization: Bearer <run_token>`, `X-RK-Timestamp` (unix seconds, within 300 seconds), and a unique `X-RK-Nonce` (8 to 128 characters). A 422 means a schema or rule violation. The bot may fix the body and resend.

`POST /status` is a strict discriminated union on `state`. `{ "state": "running" }` may have no other fields. `succeeded` may include `stats` and `usage`. `failed` requires `error_code`. `usage` may only contain `tool_calls`, `pages_fetched`, `usage_units`, and `cost_estimate`. Extra keys are rejected.

## Security

- **Run tokens.** HS256 JWTs minted by `dispatch-runs` (or `fire-fixture` in mock). Scoped to one `run_id`, audience `rolekart-agent`. The API verifies them with `RK_RUN_TOKEN_SECRET`, which must match Vault secret `rolekart_run_token_secret`.
- **Webhook signature.** Format above, confirmed in [PR #2](https://github.com/kdjadeja21/rolekart/pull/2). Secrets live in Vault, never in SQL text or the repo.
- **Nonces.** `public.agent_nonces` records each `(run_id, nonce)` so a replay inside the timestamp window fails.
- **Auth order.** The route handlers verify the token before opening a database connection, so a missing `DATABASE_URL` cannot turn an unauthenticated call into a 500.
- **RLS.** Authenticated users can read their own profiles, matches, and runs, and can read shared jobs, companies, and active contacts. Sweeps are not exposed to the user role. `agent_nonces`, `rolekart.config`, and `rolekart.run_batches` have RLS enabled and no policies. That is intentional: only the service role and the API should touch them. Supabase Advisors may report this as INFO. Leave it.
- **User tokens.** Supabase Auth access tokens, ES256, verified against the project JWKS with issuer and audience `authenticated`. Missing or bad tokens get 401 before any database work. User handlers log route, method, status, and ms only.
- **User requests under RLS.** Each request is one transaction with `set local role authenticated` and `request.jwt.claims` from the token. Service-role steps happen only after an ownership check passes under RLS.
- **Untrusted input.** Everything the Worker posts is validated. The API computes `identity_key`, dedupe keys, and contact visibility. The client and the bot do not.
