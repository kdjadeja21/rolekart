# Contributing

Work on a feature branch off `main`. Open a pull request. Do not apply a new migration to the live Supabase project until the PR that adds it is merged.

When a PR changes behaviour, operations, or project status, update these files in the same PR:

- `docs/status.md` if a Phase 0 item moves, or if something is newly deferred
- `docs/decisions.md` if you made a lasting choice and why
- `CHANGELOG.md` with an entry under Unreleased, or under the merge date after it lands

Keep secrets out of the repo. Document env var names and Vault secret names only. Never values.

Follow the contract in [docs/backend-design.md](docs/backend-design.md). Do not loosen a `.strict()` schema without a decision log entry.

Tests and typecheck must pass:

```bash
npm test
npm run typecheck
```
