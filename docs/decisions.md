# Decisions

Dated log of lasting choices. Times are IST (`Asia/Calcutta`). The contract itself is in [backend-design.md](backend-design.md).

## 5 Dec 2026: Product rules for the MVP

These were decided in the product profile before Phase 0 was built, and are also recorded in the design changelog.

- **No email in the MVP.** Results are stored in the database and read later through the API and dashboard. The Worker never sends email. A Monday recap through a provider such as Resend is a future phase.
- **Three scheduled match runs per profile per week, Monday, Wednesday, and Friday.** Stored as `run_days` (ISO weekdays, default `{1,3,5}`). Daily weekday runs can be a later paid upgrade.
- **Queue around midnight local, dispatch staggered from 00:00 to 06:00, results ready by 07:00.** Sweeps aim to finish by 01:30 (`sweep_deadline`). Matches must be stored before `results_ready_by` (default 07:00), which is when they become visible.
- **One shared sweep per segment, then a per-profile match.** A segment is the normalized role type, location or remote, and broad stack family. Match runs score already-fetched jobs and do not search again. A profile with no segment, or a failed sweep, falls back to a per-profile search.
- **Usage is tracked per run** (`tool_calls`, `pages_fetched`, `usage_units`, `cost_estimate`) and rolled up weekly by profile and by segment. No prices are assumed.
- **Contacts refresh after 30 days.** Fresher contacts are reused. Stale or left contacts are hidden from the user. The interval is `contact_refresh_days` in `rolekart.config`.
- **Profiles are deduped by a server-computed `identity_key`**, unique on `(user_id, identity_key)`. The key is `person_email` if set, otherwise a normalized LinkedIn, GitHub, or portfolio URL. The client cannot set it. `POST /profiles` returns 409 when the key already exists. An `Idempotency-Key` header makes a retried create a no-op. The unique constraint is in the Phase 0 schema. The user-facing profile HTTP API is not built yet.

## 5 Dec 2026: Scheduling runs in Supabase, not on Vercel

The Vercel Hobby plan allows only one cron job. All scheduling therefore runs in Supabase with `pg_cron`, and outbound HTTP uses `pg_net` to the `dispatch-runs` Edge Function. Vercel hosts only the API route handlers and, later, the dashboard. The future Monday email job will also be `pg_cron` plus an Edge Function.

## 5 Dec 2026: Supabase in Mumbai, Vercel in `bom1`

A first Supabase project was created in Tokyo. A Supabase project's region cannot be changed, so the empty Tokyo project was deleted and a new free project `rolekart` (ref `srfnpqxlfiytfksbxcoe`) was created in `ap-south-1` (Mumbai), closer to the owner. The Vercel project `rolekart` is pinned to `bom1` in `vercel.json`.

## 5 Dec 2026: `in_flight_cap = 1` for Phase 0

The Worker asked to run one job at a time. `rolekart.config` `in_flight_cap` is 1, applied in migration `20261205120400_phase0_in_flight_cap_1.sql` and shipped with [PR #2](https://github.com/kdjadeja21/rolekart/pull/2). Raise it only when the Worker can take more.

## 5 Dec 2026: Webhook signature format (`t=...,v1=...`)

The Worker confirmed the signature header is `X-RK-Signature: t=<unix seconds>,v1=<hex>`, where `v1` is HMAC-SHA256 of the webhook secret over `"<t>.<raw body>"`. [PR #2](https://github.com/kdjadeja21/rolekart/pull/2) implemented that format. No webhook bearer is sent. Vault name `rolekart_webhook_bearer` stays unset.

## 5 Dec 2026: Agent request logging

Successful Worker callbacks did not appear in Vercel Hobby runtime logs. [PR #3](https://github.com/kdjadeja21/rolekart/pull/3) logs one JSON line per agent request (`msg: agent_request`, `route`, `run_id`, `mock`, `status`, `ms`). No headers, tokens, or bodies. [PR #5](https://github.com/kdjadeja21/rolekart/pull/5) adds Zod issue `path`, `code`, and `message` on HTTP 422 so a status schema mismatch is diagnosable next time.

## 5 Dec 2026: Serverless Postgres client settings

Vercel talks to Supabase through the transaction pooler (port 6543, user `postgres.<project-ref>`). The official serverless `postgres.js` settings are `{ max: 1, prepare: false, ssl: "require" }`. Copy the pooler host from the Connect dialog. Do not invent `aws-0` from the region. [PR #4](https://github.com/kdjadeja21/rolekart/pull/4) set this on the API client and on `dispatch-runs`, and bumped `postgres` from 3.4.7 to 3.4.10.

## 5 Dec 2026: Unknown generated database password

The Mumbai project was created through the Vercel Supabase connector, which set a generated database password that was never shown to the owner. Pooler connections failed with `28P01` (invalid password) until the owner reset the password in the Supabase dashboard and updated `DATABASE_URL` everywhere. After the reset, a `GET` of a non-fixture run id on production returned `404 run_not_found`, which means the API reached Postgres.

## 5 Dec 2026: Service-only tables keep RLS and no policies

`public.agent_nonces`, `rolekart.config`, and `rolekart.run_batches` have row level security enabled and no policies. Authenticated and anonymous roles cannot read or write them. The service role used by the API bypasses RLS. Advisors report this as INFO. It is intentional, not an oversight.

## 5 Dec 2026: Manual triggers (PR #5)

There was no supported way to queue a run outside `run_days` and the overnight window. [PR #5](https://github.com/kdjadeja21/rolekart/pull/5) adds `rolekart.trigger_sweep_now(segment_id)` and `rolekart.trigger_run_now(profile_id)`, plus runbook steps. Dispatch stays a separate `select rolekart.dispatch_queued_runs()` and still respects `in_flight_cap`. Both migrations were applied to the live project after the merge, at 23:37 IST on 5 Dec 2026. Independent review of the first version led to these choices:

- **A manual run is an `on_demand` run, not a `match`.** It does not collide with the scheduled match for the same morning. At most one unfinished `on_demand` run exists per profile per local date (a unique partial index), so a second call returns the existing run with `status: existing_active`.
- **Manual and `on_demand` runs get a 120-minute budget** after dispatch (`on_demand_deadline_minutes`), so a mid-day run is not reaped against 01:30 or 07:00.
- **`trigger_sweep_now` never reuses a sweep silently.** There is one sweep per segment per local date, so it returns a status: `queued`, `requeued`, `existing_active`, `already_succeeded`, or `already_failed`. A cron sweep that is still queued but past 01:30 is requalified as manual with a fresh budget (`requeued`), because a dispatched cron sweep past its deadline is reaped at once. A running or in-time sweep is left alone.
- **A failed or timed-out sweep is not resurrected.** Its result batches are already recorded, so a rerun could be rejected as a changed batch. The profile falls back to its own search instead, as `tick_queue_runs` does for scheduled matches.
- **An `on_demand` run waits for its sweeps.** `dispatch_queued_runs` skips a segment-mode `on_demand` run while a mapped same-date sweep is queued, dispatched, or running, whatever `in_flight_cap` allows. If a mapped sweep fails first, the queued run switches to `fallback_search`. With cap 1, a manual profile run therefore takes two dispatches. The 15-minute cron dispatch does the second one.
- **The reaper enforces deadlines on `on_demand` runs.** It retries once, then times out, the same as sweeps and matches.
- **Only an active profile can be triggered.** The functions are not callable by `anon` or `authenticated`.
- **Known limit.** The sweep date comes from the segment's time zone and the `on_demand` date from the profile owner's. They match in Phase 0 (all IST). Revisit if profiles span time zones.

## 6 Dec 2026: Phase 1 user API

Approved by the owner at 23:46 IST on 5 Dec 2026 as part of the overnight end-to-end slice.

- **User tokens are verified locally.** The project signs Supabase Auth tokens with ES256. Route handlers check signature, issuer `https://srfnpqxlfiytfksbxcoe.supabase.co/auth/v1`, audience `authenticated`, expiry, and `role = authenticated` against the cached JWKS (`jose`). No Auth server call per request. Anonymous sign-ins are refused.
- **RLS is the enforcement, not just a backstop.** Every user request runs in one transaction as the Postgres role `authenticated`, with `request.jwt.claims` set from the verified token, so the existing policies decide what is visible. Two steps switch back to the service role, and only after ownership was checked under RLS: computing `identity_key` for the 409 lookup (the function lives in the unexposed `rolekart` schema) and calling `rolekart.trigger_run_now`, which `authenticated` cannot execute.
- **The API paths follow the spec** (`/profiles`, `/runs`, `/matches`) at the site root. The dashboard lives under `/dashboard` and `/login` so pages never collide with API routes.
- **The publishable Supabase key and URL are committed** in `src/lib/supabase-public.ts` with env overrides (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`). They are public by design and ship in every browser bundle. This avoids a Vercel env change. No secret is committed.
- **`users` rows are created by the API** on the first authenticated call (`GET /me` or `POST /profiles`), with the email from the token and the browser's time zone (`X-RK-Timezone`, default `Asia/Kolkata`). No trigger on `auth.users`.
- **POST /profiles idempotency.** Both a 201 and a 409 are stored in `idempotency_keys` and replayed as-is for the same user and key, with `Idempotent-Replayed: true`. Concurrent retries of one key are serialised with a transaction advisory lock. Validation errors (422) are not stored, so a fixed body can be retried with the same key.
- **POST /runs.** Reuses `rolekart.trigger_run_now`. 409 `run_in_progress` while the profile has an unfinished `on_demand` run. 429 `on_demand_limit_reached` after `on_demand_runs_per_user_per_day` runs for the user's local date. That key is optional in `rolekart.config`; the code default is 3 (open question 5, a product decision). After a 202 the API calls `rolekart.dispatch_queued_runs()` once so the run does not wait for the next 15-minute tick. `in_flight_cap` and sweep-first ordering still apply.
- **Real context needs no flag change.** `RK_MOCK_CONTEXT=1` only intercepts the two fixture run ids. Any other run id, including user-triggered runs, already reads and writes the database. Turning mock off is still the plan before the overnight run.
- **Deferred:** `DELETE /profiles/{id}`, resume upload, `GET /profiles/{id}/digest/latest`, and rate limits on `POST /profiles` (Phase 5).

## 6 Dec 2026: Phase 2 minimal dashboard

- **Client-side Supabase session.** Pages are client components. `@supabase/supabase-js` keeps the session in the browser and sends the access token as a Bearer to the user API. There is no server-side cookie session, so there is no middleware and nothing extra to secure on the server. Server-rendered pages can come later if needed.
- **Email and password sign-in.** Magic links depend on the default Supabase mailer, which is rate limited. Password sign-in works even if the confirmation email is slow. Sign-up still needs the confirmation link unless "Confirm email" is turned off in Supabase Auth.
- **Plain CSS, not shadcn.** One `app/globals.css`. No Tailwind setup or component generator for a five-page MVP. Easy to swap later.
- **Run now polls.** After `POST /runs` the page polls `GET /runs/{id}` every 10 seconds while the run is queued, dispatched, or running, and reloads matches when it finishes. With `in_flight_cap = 1` a segment run takes two dispatches (sweep, then match), so the page explains which step it is waiting on.
- **Untrusted links.** Apply, company, contact, and evidence links come from the Worker. The dashboard renders them only when they parse as `http:` or `https:`, with `rel="noopener noreferrer nofollow"`. React escapes all text.
- **Link re-check before publish is deferred.** The sweep already checks links. Matches whose link is not `ok` show a "may be closed" note, as the spec allows for blocked or unverified links. A server-side HEAD/GET re-check at publish time is a follow-up.

## 6 Dec 2026: JSON array params on postgres.js

User-API writes pass arrays as JSON text (`json()`), then expand them with `jsonb_array_elements_text`. That works on PGlite, which binds parameters as text. On Vercel, postgres.js can present the same value as a jsonb string scalar, and Postgres then errors with `cannot extract elements from a scalar` (HTTP 500 on `POST /profiles`). The SQL now casts `$n::text::jsonb` first, which accepts either wire form. Found while signing in as the temporary test user against the PR #9 preview.



## 6 Dec 2026: Bind JSON parameters as text, and make the tests behave like postgres.js (hotfix)

The first real Run now failed: every `POST /results` returned 500. postgres.js serialises any parameter the server types as `json` or `jsonb` with `JSON.stringify`. The API passed JSON text (`json(...)`) for `$n::jsonb`, so Postgres received a JSON string and `jsonb_array_elements_text` failed with "cannot extract elements from a scalar". The same mistake silently stored `runs.stats`, `rolekart.run_batches.response`, and `matches.skill_gap` as JSON strings. PGlite hands strings through unchanged, so every test passed.

- **Rule:** never bind `$n::jsonb`. Bind `$n::text::jsonb`, which works on every driver. `test/postgresjs-params.test.ts` fails the build if plain `$n::jsonb` appears in `src/server`.
- **Tests now match production.** `test/helpers/pg.ts` binds with postgres.js's serializers for json and jsonb, so any new `::jsonb` mistake fails in the normal suite. The new test replays a Worker-shaped sweep batch, a match batch, status stats, and context reads, and asserts the stored jsonb types.
- **Errors are visible.** Agent routes log `message` (300 characters) and the SQLSTATE `code` for a 500, never bodies or headers, and return `{"error":"internal_error"}` instead of an empty 500. Before, the log held only a minified class name.
- **Repair migration** `20261206105500_repair_double_encoded_jsonb.sql` converts string-scalar jsonb back to objects. It is idempotent.
- **Failed runs are not resurrected.** The sweep that hit this stays `failed` (see 5 Dec: failed sweeps are not reused). The Worker's 16 held jobs were not stored.

## 6 Dec 2026: Editorial dashboard (PRs #11 and #12)

[PR #11](https://github.com/kdjadeja21/rolekart/pull/11) (merged 11:18 IST) and [PR #12](https://github.com/kdjadeja21/rolekart/pull/12) (merged 11:33 IST) redesigned the dashboard, login, home, and forms in an editorial style: Space Grotesk and JetBrains Mono, paper / ink / signal colours, sharp edges, large match scores, NEW tags, and Newer/Older pagination. Those PRs skipped the project docs.

PR #11 also added Tailwind v4 and unused shadcn-style components in `src/ui`. PR #12 moved the pages back to plain CSS classes in `app/globals.css` but left the Tailwind toolchain and those components in the tree. That mixed setup is reversed in the follow-up polish PR: the dashboard stays plain CSS, as decided earlier on this date under "Phase 2 minimal dashboard".

## 6 Dec 2026: Editorial polish after the first visual review

A review of the live editorial UI on production found leftover #11 code, typography that uppercased emails and dates, a noisy "X: not found" on almost every match, a misleading empty state for "Only new", raw segment keys, weak loading states, and skipped docs. The polish PR on `fix/editorial-polish` does the following:

- **Uppercase is only for short labels** (`.kicker`, form legends). `.mono` keeps the mono font for emails, dates, company meta, and warnings, in normal case.
- **No "X: not found".** A company X link renders only when there is a handle.
- **"Only new" empty copy** is "You're all caught up. No new matches right now.", distinct from a profile that has never had matches.
- **Search labels** format `role_type|locations|stack_family` as "Internship · Ahmedabad, Remote · Full-stack".
- **Loading** uses a simple editorial skeleton and `aria-busy`. AuthGate shows the top bar and a skeleton, not a blank page.
- **Failed and timed-out runs** invert the Run now block (ink background) so they are distinct from a successful or in-progress orange block.
- **Heading order** is h1, then h2 (Run now, Matches, profile names), then h3 for job titles.
- **Tailwind and unused `src/ui` components are removed.** One stylesheet, no PostCSS config.
- Cheap layout fixes: looser profile titles, pay aligned in a two-column grid, match-bar fill uses `--signal-text` on `--track` (about 3.8:1), and in-flight match page fetches are aborted.

## 6 Dec 2026: Overnight schedule is product-controlled

The add and edit profile forms no longer expose run days or the results-ready-by time. Every profile uses the product defaults: `run_days` `{1,3,5}` (Monday, Wednesday, Friday), overnight dispatch 00:00–06:00, results by 07:00 local. Users configuring their own schedule is not the intended product behaviour. The form omits those fields on `POST /profiles` and `PATCH /profiles/{id}` so an edit cannot overwrite the defaults. New profiles pick up the database defaults. The profile page still shows the schedule as read-only text (for example, "Runs Mon, Wed, Fri overnight; results by 07:00").

The user API still accepts `run_days` and `results_ready_by` on a direct call. A follow-up should ignore those fields server-side so the schedule cannot be changed except by us.

## 6 Dec 2026: Google sign-in will use Clerk (future scope)

Decided 6 Dec 2026: when Google sign-in is added, it will go through Clerk, not Supabase Auth's Google provider. No Clerk code now. Until then, sign-in stays email and password through Supabase Auth. Real confirmation emails still depend on a proper mailer, so sign-ups should stay limited to the Supabase team or the test login.

## 6 Dec 2026: Run now only for a user's first run (future scope)

Run now is shown only for a user's first run after sign-in (so new users see results quickly); afterwards runs happen only on the Mon/Wed/Fri schedule, so on-demand runs cannot overload the Worker bot. Not built yet.
