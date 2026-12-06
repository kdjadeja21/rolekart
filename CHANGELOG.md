# Changelog

Notable changes to this repository, by merge date in IST (`Asia/Calcutta`).

## Unreleased

- Fix `POST /profiles` (and other user-API array fields) on postgres.js: JSON-text parameters are cast `$n::text::jsonb` before `jsonb_array_elements_text`. Without that, the live driver can present the value as a jsonb string scalar and the handler returns 500 `cannot extract elements from a scalar`. PGlite tests were already passing because they bind parameters as text.
- Temporary test login `test@rolekart.test` in production Auth, to be deleted after testing. Deletion SQL is in `docs/operations.md`. No password is stored in the repo.
- Phase 2 minimal dashboard (PR "Phase 2 dashboard", stacked on the user API PR). `/login` (email and password through Supabase Auth), `/dashboard` (profile list), `/dashboard/profiles/new` and edit (409 shows a link to the existing profile; creates send an `Idempotency-Key`), and `/dashboard/profiles/{id}` with Run now, live run status (polls every 10 s), and matches with NEW and Trending tags, active contacts only, and Mark seen. Bot-supplied links render only when they are `http(s)`.

- Fix `POST /profiles` (and other user-API array fields) on postgres.js: JSON-text parameters are cast `$n::text::jsonb` before `jsonb_array_elements_text`. Without that, the live driver can present the value as a jsonb string scalar and the handler returns 500.
- Phase 1 user API (PR "Phase 1 user API"). Supabase Auth access tokens verified in each route handler (ES256, local JWKS check). `GET /me` (creates the `users` row on first call), `POST /profiles` (server `identity_key`, 409 `profile_exists`, `Idempotency-Key` replay), `GET /profiles`, `GET`/`PATCH /profiles/{id}`, `POST /runs` (on-demand, 202 / 409 `run_in_progress` / 429 `on_demand_limit_reached`), `GET /runs/{id}`, `GET /profiles/{id}/runs`, `GET /profiles/{id}/matches` (NEW tags, active contacts only, filters, cursor), `POST /matches/{id}/seen`, `GET /profiles/{id}/usage`. Queries run as the `authenticated` role with the caller's claims, so RLS enforces ownership. No migration.

- Hotfix `fix/results-500`: `POST /agent/runs/{id}/results` returned 500 on every batch in production (sweep `1efd7327`, 6 Dec 2026, 10:38 IST). postgres.js JSON-encodes every parameter the server types as `jsonb`, so the JSON text the API bound as `$n::jsonb` was stored as a jsonb string and `jsonb_array_elements_text` failed. All such parameters now bind as `$n::text::jsonb` (`agent.ts`). Agent routes now log the real error message and SQLSTATE and return a JSON 500 body. The test driver now binds like postgres.js, a static test forbids plain `$n::jsonb`, and migration `repair_double_encoded_jsonb` repairs rows already written as strings (for example `runs.stats` of the failed sweep). Not applied to the live project yet.

## 5 Dec 2026

- [PR #6](https://github.com/kdjadeja21/rolekart/pull/6), merged 23:36 IST. Project docs: README refresh, `docs/architecture.md`, `docs/decisions.md`, `docs/status.md`, `docs/operations.md`, this changelog, and `CONTRIBUTING.md`. Reconcile `docs/phase0-runbook.md` with the live setup.
- [PR #5](https://github.com/kdjadeja21/rolekart/pull/5), merged 23:36 IST. `rolekart.trigger_run_now` and `rolekart.trigger_sweep_now` queue a run now, ignoring `run_days` and the overnight window. `trigger_sweep_now` returns a status instead of silently reusing a sweep. A second migration makes dispatch hold an `on_demand` run until its mapped sweeps finish and makes the reaper enforce `on_demand` deadlines. `anon` and `authenticated` cannot execute the new functions. Runtime logs include Zod issue paths on HTTP 422. Both migrations (`phase0_manual_trigger`, `phase0_on_demand_dispatch_reap`) were applied to the live project after the merge, at 23:37 IST.


- [PR #4](https://github.com/kdjadeja21/rolekart/pull/4), merged 23:04 IST. Align `postgres.js` with current Supabase serverless docs: `{ max: 1, prepare: false, ssl: "require" }` on the API client and on `dispatch-runs`. Bump `postgres` from 3.4.7 to 3.4.10. Document the transaction pooler (port 6543) in `.env.example`.
- [PR #3](https://github.com/kdjadeja21/rolekart/pull/3), merged 12:56 IST. Log one JSON line per agent request (`route`, `run_id`, `mock`, `status`, `ms`) so Vercel runtime logs show Worker callbacks. No headers, tokens, or bodies.
- [PR #2](https://github.com/kdjadeja21/rolekart/pull/2), merged 12:34 IST. Webhook signature header is `X-RK-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`. Set `in_flight_cap` to 1 for Phase 0 at the Worker's request.
- [PR #1](https://github.com/kdjadeja21/rolekart/pull/1), merged 12:25 IST. Phase 0 overnight webhook test: frozen v1.1 contract, agent API, bot auth, mock mode, `dispatch-runs`, `pg_cron` and `pg_net` scheduling, seed profiles, fire-fixture script, and a simulated overnight run on PGlite.
