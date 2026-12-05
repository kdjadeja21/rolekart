# RoleKart

Your personal job scout. Tell it what you want (full-time, internship, contract, freelance), where (any cities or remote), and share a portfolio, GitHub, LinkedIn or resume. Three nights a week it finds fresh openings with live-checked apply links, a skill-match score, trending roles with the gap to close, and the company's LinkedIn and X plus the right people to contact.

## Stack
- **Supabase**: Postgres, Auth, Storage, `pg_cron` + `pg_net` for all scheduling, Edge Functions
- **Vercel**: API route handlers and dashboard (Next.js, TypeScript)
- **Grok Bot worker**: triggered by webhook, reads profile context from the API, posts results back

## Docs
- [Backend design](docs/backend-design.md)

## Status
Design done. Build follows the phased plan in the design doc, starting with Phase 0 (overnight webhook test with 10 profiles).
