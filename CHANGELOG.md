# Changelog

Notable changes to this repository, by merge date in IST (`Asia/Calcutta`).

## Unreleased

- [PR #5](https://github.com/kdjadeja21/rolekart/pull/5) (open): `rolekart.trigger_run_now` and `rolekart.trigger_sweep_now` to queue a run immediately, ignoring `run_days` and the overnight window. Manual and `on_demand` runs use the 120-minute deadline. Runtime logs include Zod issue paths on HTTP 422. Do not apply the migration until the PR is merged.

## 5 Dec 2026

- [PR #4](https://github.com/kdjadeja21/rolekart/pull/4), merged 23:04 IST. Align `postgres.js` with current Supabase serverless docs: `{ max: 1, prepare: false, ssl: "require" }` on the API client and on `dispatch-runs`. Bump `postgres` from 3.4.7 to 3.4.10. Document the transaction pooler (port 6543) in `.env.example`.
- [PR #3](https://github.com/kdjadeja21/rolekart/pull/3), merged 12:56 IST. Log one JSON line per agent request (`route`, `run_id`, `mock`, `status`, `ms`) so Vercel runtime logs show Worker callbacks. No headers, tokens, or bodies.
- [PR #2](https://github.com/kdjadeja21/rolekart/pull/2), merged 12:34 IST. Webhook signature header is `X-RK-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`. Set `in_flight_cap` to 1 for Phase 0 at the Worker's request.
- [PR #1](https://github.com/kdjadeja21/rolekart/pull/1), merged 12:25 IST. Phase 0 overnight webhook test: frozen v1.1 contract, agent API, bot auth, mock mode, `dispatch-runs`, `pg_cron` and `pg_net` scheduling, seed profiles, fire-fixture script, and a simulated overnight run on PGlite.
