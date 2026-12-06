# RoleKart

RoleKart is a personal job scout. You tell it what you want (full-time, internship, contract, or freelance), where (cities or remote), and share a portfolio, GitHub, LinkedIn, or resume. Three nights a week it finds fresh openings with live-checked apply links, a skill-match score, trending roles and the gap to close, company LinkedIn and X, and people to contact.

This repository is the RoleKart backend: the database, the scheduler, the API the Worker calls, and the user API behind the dashboard (Supabase Auth sign-in, profiles, Run now, matches). The RoleKart Worker is a separate bot. It does not sit in this repo.

## How the pieces fit

- **Supabase** (`ap-south-1`, project `rolekart`) holds Postgres, Auth, Vault, and the `dispatch-runs` Edge Function. All scheduling uses `pg_cron` and `pg_net`. There is no Vercel Cron job. `pg_cron` ticks and dispatches queued runs. `pg_net` invokes `dispatch-runs`, which signs a webhook and POSTs it to the Worker.
- **Vercel** (Hobby, region `bom1`) hosts the Next.js agent API at https://rolekart.vercel.app. The project is linked to this GitHub repo, so production deploys automatically from `main`. The minimal dashboard is at https://rolekart.vercel.app/dashboard (sign in at `/login`).
- **RoleKart Worker** is a stateless webhook bot. It receives a signed run payload, reads context from the API, and posts status and results back. It never talks to the database directly.

The backend is the source of truth. [docs/backend-design.md](docs/backend-design.md) is the contract.

## Repo layout

- `app/agent/runs/[id]/`: Next.js route handlers for `context`, `status`, and `results`
- `app/me`, `app/profiles`, `app/runs`, `app/matches`: user API route handlers (Supabase Auth bearer)
- `app/login`, `app/dashboard`, `src/client/`: the dashboard (sign-in, profiles, Run now, matches). Styles live in `app/globals.css`.
- `src/server/`: agent logic, bot auth, user API (`user-api.ts`, `user-auth.ts`, `user-routes.ts`), Postgres client, mock mode
- `src/contract/`: frozen result schema v1.1 and context shapes
- `supabase/migrations/`: schema, scheduling functions, cron jobs, `in_flight_cap`
- `supabase/functions/dispatch-runs/`: signs and POSTs the Worker webhook
- `supabase/seed/`: Phase 0 test profiles (run only after approval)
- `scripts/fire-fixture.ts`: hand-fire a fixture sweep or match
- `test/`: contract tests, auth tests, user API tests (409, idempotency, RLS, an on-demand run end to end), and a simulated overnight run on PGlite
- `docs/`: design, architecture, decisions, status, operations, and the Phase 0 runbook

## Quick start

You need Node.js 22.18 or newer. Tests use PGlite. They do not need a live Supabase project.

```bash
npm ci
cp .env.example .env.local   # fill names from the example; never commit values
npm run dev                  # Next.js on http://localhost:3000
npm test                     # vitest: contract, auth, simulated overnight run
npm run typecheck            # tsc --noEmit
npm run check:edge           # deno check of dispatch-runs
npm run build                # next build
```

Hand-fire a mock webhook (API must run with `RK_MOCK_CONTEXT=1`):

```bash
npm run fire-fixture -- sweep --send
npm run fire-fixture -- match --send
```

Env var names are in `.env.example` and [docs/operations.md](docs/operations.md). Do not put secrets in the repo.

## Docs

- [Architecture](docs/architecture.md): components, overnight flow, security
- [Backend design](docs/backend-design.md): source of truth for the contract
- [Decisions](docs/decisions.md): dated log of why things are this way
- [Status](docs/status.md): Phase 0 checklist and what is deferred
- [Operations](docs/operations.md): environments, deploys, triggers, troubleshooting
- [Phase 0 runbook](docs/phase0-runbook.md): step-by-step overnight test
- [Changelog](CHANGELOG.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Every PR should update `docs/status.md`, `docs/decisions.md`, and `CHANGELOG.md` when the change is relevant.
