# RoleKart

Your personal job scout. Tell it what you want (full-time, internship, contract, freelance), where (any cities or remote), and share a portfolio, GitHub, LinkedIn or resume. Three nights a week it finds fresh openings with live-checked apply links, a skill-match score, trending roles with the gap to close, and the company's LinkedIn and X plus the right people to contact.

## Stack
- **Supabase**: Postgres, Auth, Storage, `pg_cron` + `pg_net` for all scheduling, Edge Functions
- **Vercel**: API route handlers and dashboard (Next.js, TypeScript)
- **Grok Bot worker**: triggered by webhook, reads profile context from the API, posts results back

## Docs
- [Backend design](docs/backend-design.md)
- [Phase 0 runbook](docs/phase0-runbook.md)

## Develop
```bash
npm ci
npm run typecheck     # tsc
npm test              # vitest: contract, auth, and a simulated overnight run on PGlite (Postgres 17)
npm run check:edge    # deno check of the dispatch-runs Edge Function
npm run build         # next build
```

## Status
Phase 0 (overnight webhook test with 10 profiles) is built and tested locally; see the runbook for what is needed to run it live.
