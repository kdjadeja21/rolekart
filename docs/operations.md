# Operations

How to deploy, trigger, and debug RoleKart. Step-by-step Phase 0 work, including seed and the 07:00 check, stays in the [Phase 0 runbook](phase0-runbook.md). Do not copy secrets into tickets, docs, or git. This page uses names only.

## Environments

**Supabase**

- Project name: `rolekart`
- Ref: `srfnpqxlfiytfksbxcoe`
- Region: `ap-south-1` (Mumbai)
- Dashboard: https://supabase.com/dashboard/project/srfnpqxlfiytfksbxcoe
- API: https://srfnpqxlfiytfksbxcoe.supabase.co
- Edge Function: https://srfnpqxlfiytfksbxcoe.supabase.co/functions/v1/dispatch-runs (`verify_jwt = false`)

**Vercel**

- Project name: `rolekart`, team slug `kdjadeja209`, Hobby
- Region: `bom1` (pinned in `vercel.json`)
- Production: https://rolekart.vercel.app, built from `main`
- Callback base: `https://rolekart.vercel.app/agent/runs/<run_id>`
- Deployment protection: off, so the Worker can reach the API

**GitHub:** https://github.com/kdjadeja21/rolekart, default branch `main`.

## Env var names and Vault secret names

Vercel project env, Production and Preview, never prefixed with `NEXT_PUBLIC_`:

| Name | Role |
| --- | --- |
| `DATABASE_URL` | Transaction pooler URI (user `postgres.srfnpqxlfiytfksbxcoe`, port 6543). Copy the host from the Connect dialog. Do not invent `aws-0` from the region. Percent-encode reserved characters in the password. Optional query `sslmode=require`. Not the direct `db.*.supabase.co` URL. |
| `RK_RUN_TOKEN_SECRET` | Same value as Vault `rolekart_run_token_secret`. Verifies bot run tokens. |
| `RK_MOCK_CONTEXT` | `1` serves fixture context for the two fixture run ids and skips the database. `0` is live mode. Still `1` until the overnight run. |

Optional, Production and Preview. Defaults are committed in `src/lib/supabase-public.ts` because both values are public:

| Name | Role |
| --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase API URL for browser sign-in and JWT issuer check. Default `https://srfnpqxlfiytfksbxcoe.supabase.co`. |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Publishable (`sb_publishable_...`) key for browser sign-in. Not a secret. |

`rolekart.config` keys read by the user API (optional):

| Key | Default | Role |
| --- | --- | --- |
| `on_demand_runs_per_user_per_day` | 3 (code default) | `POST /runs` returns 429 after this many on-demand runs for the user's local date |

Local only, for `scripts/fire-fixture.ts` (see `.env.example`):

| Name | Role |
| --- | --- |
| `RK_API_BASE_URL` | API origin, for example `https://rolekart.vercel.app` or `http://localhost:3000` |
| `RK_RUN_TOKEN_SECRET` | Must match the API |
| `RK_WEBHOOK_URL` | Worker routine webhook URL, required with `--send` |
| `RK_WEBHOOK_SECRET` | Same value as Vault `rolekart_webhook_secret` |
| `RK_WEBHOOK_BEARER` | Optional. Leave empty in Phase 0. |

Vault secret names in the Supabase project:

| Name | Role |
| --- | --- |
| `rolekart_dispatch_fn_url` | URL of `dispatch-runs` |
| `rolekart_dispatch_fn_auth` | Bearer that `dispatch_queued_runs` sends to the function |
| `rolekart_run_token_secret` | Signs and verifies run tokens |
| `rolekart_webhook_url` | Worker webhook URL |
| `rolekart_webhook_secret` | Signs `X-RK-Signature` |
| `rolekart_api_base_url` | Public API origin used in `callback_url` |
| `rolekart_webhook_bearer` | Intentionally unset in Phase 0 |

## Deploy flow

Production on Vercel deploys itself when `main` moves. The project is git-linked. Do not create a second Vercel project to "reconnect" git.

1. Merge the pull request to `main`.
2. Wait for the production deployment at https://rolekart.vercel.app to reach Ready. Confirm it is the merge SHA and `source: git`.
3. If `supabase/functions/dispatch-runs/` changed, deploy the Edge Function separately. `verify_jwt = false` is already in `supabase/config.toml`.

```bash
supabase functions deploy dispatch-runs --project-ref srfnpqxlfiytfksbxcoe
```

Confirm the new version is ACTIVE and `verify_jwt` is false in the dashboard.

4. If the PR added a SQL migration, apply that file to the live project only after the merge. Use the Supabase SQL editor, or the CLI once the project is linked. Do not apply an unmerged migration.

`RK_MOCK_CONTEXT` and other Vercel env changes take effect on the next deployment. A running Hobby deployment does not pick them up on its own.

## Manual triggers

**Fixture webhooks (mock, no database).** The API must have `RK_MOCK_CONTEXT=1`. Details and expected callbacks are in the [runbook](phase0-runbook.md).

```bash
npm run fire-fixture -- sweep --send
npm run fire-fixture -- match --send
```

**SQL editor, already on `main`.** `tick_queue_runs()` queues nothing outside a run morning and the early window. `dispatch_queued_runs()` can still claim rows that are already queued, after the window too, and respects `in_flight_cap` (1).

```sql
select rolekart.tick_queue_runs();
select rolekart.dispatch_queued_runs();
```

**SQL editor.** `rolekart.trigger_run_now` and `rolekart.trigger_sweep_now` are applied on the live project. They queue a sweep or an `on_demand` profile run now, ignoring `run_days` and the overnight window. Then dispatch by hand.

```sql
select rolekart.trigger_run_now('<profile_uuid>');
select rolekart.trigger_sweep_now('<segment_uuid>');
select rolekart.dispatch_queued_runs();
```

`trigger_sweep_now` returns a `status` (`queued`, `requeued`, `existing_active`, `already_succeeded`, `already_failed`). With `in_flight_cap` 1, a manual profile run needs a second `dispatch_queued_runs()` after its sweep finishes, or you wait for the 15-minute cron. The [runbook](phase0-runbook.md#manual-triggers-sql-editor) has the status table and the full sequence.

## How to check results

After the Monday window, in the SQL editor:

```sql
select rolekart.phase0_report('2026-12-07');
```

Pass means `checks` equals `one_sweep_per_segment: true`, `shared_segments: 3`, `profiles_due: 10`, `matches_succeeded: 10`, `all_matches_before_ready_by: true`. Weekly usage is in `public.usage_by_segment_week` and `public.usage_by_profile_week`. The exact pass criteria are also in the [runbook](phase0-runbook.md).

For a live API check of the database path, `GET /agent/runs/<non-fixture-uuid>/context` with a valid run token should return `404 {"error":"run_not_found"}` when Postgres is reachable and the run does not exist. A fixture id in mock mode returns the fixture instead.

## Troubleshooting

**`28P01` (invalid password).** The transaction pooler rejected `DATABASE_URL`. Copy the URI again from the Connect dialog after any password reset. Confirm the Vercel env value was updated (check `updatedAt`) and that the running production deploy is newer than that change. The first Mumbai password was generated by the connector and was never shown to the owner. See [decisions.md](decisions.md). A short delay after a reset can still show the old error while the pooler catches up. Wait a few minutes and retry before rotating again.

**`POST /status` returns 422.** The body failed `StatusBody` (or another rule). The accepted shapes are in [architecture.md](architecture.md). The bot may fix and resend. The `agent_request` line for a 422 includes `issues` with `path`, `code`, and `message`. Still no request body.

**Missing runtime logs.** Before [PR #3](https://github.com/kdjadeja21/rolekart/pull/3), successful mock callbacks left an empty log. Current production logs one JSON line per agent request. Hobby log retention is short. If you need a 422 path, reproduce on current production rather than hunting an old line.

**`dispatch_queued_runs()` posts nothing.** Check that the Vault names `rolekart_dispatch_fn_url` and `rolekart_dispatch_fn_auth` exist. Without them the function logs a warning and skips the HTTP call.

**Pooler host `aws-0-...` and "tenant not found".** That index was guessed from the region. Use the host from Connect. For this project it has been `aws-1-ap-south-1.pooler.supabase.com`.

## Supabase Auth settings for the dashboard

The Supabase connector cannot change these. Set them once in the dashboard: Authentication, then URL Configuration.

| Setting | Value |
| --- | --- |
| Site URL | `https://rolekart.vercel.app` |
| Redirect URLs | `https://rolekart.vercel.app/**`, `https://rolekart-*-kdjadeja209.vercel.app/**` (previews), `http://localhost:3000/**` |

Sign-up sends a confirmation email through the default Supabase mailer, which has a low hourly limit. For a quick first sign-in you can turn off Authentication, then Sign In / Providers, then Email, then "Confirm email". Turn it back on before inviting anyone else. Email and password sign-in is already enabled. Anonymous sign-ins stay off; the API rejects anonymous tokens anyway.

## User API quick checks

All user endpoints need `Authorization: Bearer <Supabase access token>`. Without it they return `401 {"error":"unauthorized"}` and never touch the database:

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://rolekart.vercel.app/profiles   # 401
```

Logs: one line per request, `{"msg":"user_request","route":"profiles.create","method":"POST","status":201,"ms":42}`. Errors log `user_request_error` with the message only.

An on-demand run from the dashboard is `POST /runs`. It queues missing segment sweeps and the `on_demand` run, then calls `rolekart.dispatch_queued_runs()` once. With `in_flight_cap = 1`, the sweep goes first and the `on_demand` run is dispatched by a later cron tick (up to 15 minutes) after the sweep finishes. Check progress with `GET /runs/{id}` (its `sweeps` array shows the shared sweep status).

## Temporary test login (delete after testing)

Created 6 Dec 2026, 10:24 IST (`Asia/Calcutta`), for checking the Phase 1/2 preview against production Auth. Email: `test@rolekart.test`. The password is not stored in the repo. Confirm email was set in SQL so the default mailer was not used.

To remove the account and any profiles or runs it created (foreign keys on `auth.identities`, `auth.sessions`, and `public.users` cascade, and `public.profiles` cascade from `public.users`):

```sql
delete from auth.users where email = 'test@rolekart.test';
```

If you want to keep the Auth user but drop only its app data:

```sql
delete from public.users where email = 'test@rolekart.test';
```

## Re-running a failed sweep or segment

`rolekart.trigger_sweep_now` returns `already_failed` for a sweep that failed today and does not queue another. This is deliberate: its result batches are recorded, and a rerun could be rejected as a changed batch. Choices:

- **Same day, one profile:** `select rolekart.trigger_run_now('<profile_id>')` after the active on-demand run ends. The run uses `fallback_search`, because the segment's sweep failed, and the Worker searches for that profile alone.
- **Shared sweep for the segment:** the next local day, `trigger_sweep_now` or the Monday, Wednesday, Friday tick creates a fresh sweep, because there is one sweep per segment per local date.
- To force a same-day sweep, delete the failed sweep row first. That is destructive, so ask the owner. Its batches cascade with it.
