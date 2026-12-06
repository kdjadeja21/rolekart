# Status

As of 6 Dec 2026, 12:15 IST (`Asia/Calcutta`). Update this file in the PR that changes a row.

Phase 0 is the overnight webhook test in the [runbook](phase0-runbook.md): freeze the contract, hand-fire a mock sweep and match, then run 10 seed profiles overnight and confirm shared sweeps and a 07:00 finish. The database schema, agent API, and `pg_cron` scheduler from later phases already live in this repo so that test can run for real.

## Phase 0 checklist

| Item | State |
| --- | --- |
| v1.1 result schema and context shapes frozen | Done. `src/contract/`, tests in `test/contract.test.ts`. |
| Supabase project `rolekart` in `ap-south-1` | Done. Ref `srfnpqxlfiytfksbxcoe`. Tokyo project deleted (region cannot change). |
| Phase 0 migrations applied (schema, scheduling, cron, advisor fix, `in_flight_cap=1`) | Done. |
| `dispatch-runs` Edge Function deployed, `verify_jwt=false` | Done. Version 4, ACTIVE, as of 23:07 IST. Redeploy when the function changes. |
| Vault secret names set (values never in git) | Done. `rolekart_webhook_bearer` left unset on purpose. |
| Vercel project `rolekart`, region `bom1`, public, git-linked to this repo | Done. Production auto-deploys from `main`. |
| `DATABASE_URL` on Vercel (transaction pooler) reaches Postgres | Done. After the owner reset the unknown generated password, a non-fixture `GET /context` returned `404 run_not_found` (23:06 IST). |
| Agent request logging | Done. [PR #3](https://github.com/kdjadeja21/rolekart/pull/3). |
| Serverless `postgres.js` settings (`max: 1`, `prepare: false`, `ssl: "require"`) | Done. [PR #4](https://github.com/kdjadeja21/rolekart/pull/4). |
| Mock-mode hand-fire of fixture sweep and match | Done. Worker callbacks succeeded with `mock: true`. A `POST /status` 422 happened once per run, then a corrected 200. The Worker should send the strict `StatusBody` in [architecture.md](architecture.md). [PR #5](https://github.com/kdjadeja21/rolekart/pull/5) logs 422 issue paths. |
| Manual trigger SQL and runbook | Done. Merged in [PR #5](https://github.com/kdjadeja21/rolekart/pull/5). Migrations `phase0_manual_trigger` and `phase0_on_demand_dispatch_reap` applied to `srfnpqxlfiytfksbxcoe` at 23:37 IST. |
| Owner signs up through Supabase Auth, then seed 10 test profiles | Pending. Needs approval. Do not seed yet. Set `rolekart.seed_email` first. See the runbook. |
| `RK_MOCK_CONTEXT=0` on Vercel, then a production deploy | Pending. Do this before the overnight window. Mock is still on (`1`). |
| Overnight window, Sunday 6 Dec 2026 into Monday 7 Dec 2026, 00:00 to 07:00 IST | Pending. Runs only on `run_days`. This is the next Monday window. |
| At 07:00 IST on 7 Dec 2026, `select rolekart.phase0_report('2026-12-07');` | Pending. Pass means `checks` shows `one_sweep_per_segment: true`, `shared_segments: 3`, `profiles_due: 10`, `matches_succeeded: 10`, `all_matches_before_ready_by: true`. |

## Phase 1 and 2 slice (overnight 5 to 6 Dec 2026)

Goal approved at 23:46 IST on 5 Dec: the owner can log in, add a profile, press Run now, and see matches with NEW tags and only active contacts once the Worker finishes.

| Item | State |
| --- | --- |
| User API: auth, profiles (409, Idempotency-Key), PATCH, POST /runs, runs, matches, seen, usage | Done. [PR #8](https://github.com/kdjadeja21/rolekart/pull/8), merged 10:55 IST. Tests in `test/user-api.test.ts`. No migration. |
| Dashboard: login, profiles, Run now, matches | Done. [PR #9](https://github.com/kdjadeja21/rolekart/pull/9), merged 10:56 IST. Editorial redesign in [PR #11](https://github.com/kdjadeja21/rolekart/pull/11) and [PR #12](https://github.com/kdjadeja21/rolekart/pull/12). Polish (typography, empty states, loading, failed-run styling, drop leftover Tailwind) merged in [PR #13](https://github.com/kdjadeja21/rolekart/pull/13) at 11:52 IST. The add and edit forms no longer expose overnight run days or the results-ready-by time; the profile page shows the schedule as read-only text. That change is in the `feat/hide-schedule-controls` PR. |
| Supabase Auth URL settings (Site URL, redirect URLs) | Production login works with the test account. Confirm Site URL `https://rolekart.vercel.app` and the redirect URLs in the Supabase dashboard still match [operations.md](operations.md). |

Link re-check at publish time is deferred. The dashboard shows a "may be closed" note on links that are not `ok`.

## Incident: results 500 (6 Dec 2026)

Sweep `1efd7327-6d82-445c-89a5-ef8c98568020` failed with `results_500` at 10:41 IST. Root cause and fix: [decisions.md](decisions.md). [PR #10](https://github.com/kdjadeja21/rolekart/pull/10) merged at 10:53 IST and the `repair_double_encoded_jsonb` migration was applied. A later Run now on the test profile succeeded and published matches.

## Deferred

These are not Phase 0 work. They come from later sections of the design, or were explicitly left alone.

- **Email.** Monday recap, `recipient_email`, `deliveries` table, Resend, `send-weekly-email` Edge Function. Specified under "Future: email delivery" in the design.
- **User API leftovers.** `DELETE /profiles/{id}`, resume upload, `GET /profiles/{id}/digest/latest`, rate limits on `POST /profiles` (Phase 5).
- **Phase 2 live test** with Adityasinh's profile and two more, including a shared-segment case and a `fallback_search` case, after the owner confirms the portfolio URL.
- **Daily weekday runs** as a paid upgrade.
- **`postgres.js` 4.x.** The API stays on 3.4.10, which matches current Supabase serverless docs.
- **Advisor INFO on unused indexes** in an empty database. Leave them. They are for the seeded overnight run.
- **Raising `in_flight_cap`** above 1, until the Worker can take more than one job at a time.
- **Google sign-in via Clerk.** Decided 6 Dec 2026 as future scope. No Clerk code yet. Sign-in stays email and password through Supabase Auth.
- **Ignore `run_days` and `results_ready_by` on the user API** so a direct `POST`/`PATCH /profiles` cannot change the product-controlled schedule. The dashboard already omits those fields.
- **Run now only on a user's first run.** After sign-in, Run now is shown only for the first run so new users see results quickly; later runs follow the Mon/Wed/Fri schedule, so on-demand runs cannot overload the Worker. Not built yet. Decided 6 Dec 2026 as future scope.
