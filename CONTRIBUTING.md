# Contributing to Docu AI

Thanks for helping. This file is the short set of rules that keeps `main` deployable.

## Before you start

- For anything bigger than a fix, open an issue first and describe the change. Design changes get a section in
  `docs/` with each decision written as **What / Alternatives / Why**.
- Run the app in mock mode first (`npm ci && npx cds deploy && npm start`); you need no SAP, DOX or AI credentials.

## Branches and commits

- Branch from `main`: `feat/…`, `fix/…`, `docs/…`, `chore/…`, `refactor/…`.
- Use [Conventional Commits](https://www.conventionalcommits.org/): `feat(agent): propose a PO number from SAP`,
  `fix(s4): keep the tax date in the header`. One logical change per commit.

## Tests

- New behaviour comes with a test against a fake (`test/fake-s4.js`, `test/fake-dox.js`, the scripted model), never
  against a live tenant.
- Run what you touched, then `npm run test:integration`. The pull request runs the full suite and a production build.

## Pull requests

- Into `main`, CI green, at least one review.
- Describe what changed, why, and how you tested it (the template asks for this).
- No real business documents, customer names, tenant URLs or credentials in code, tests, samples or commit messages.
  Use SAP sample data or the synthetic files in `test-data/`.

## Code style

- CommonJS, no build step for the server. Keep domain logic in `srv/lib/` (pure where possible) and the CAP wiring in
  `srv/handlers/`.
- Every SAP field name lives in `srv/lib/s4-map.js`; check it with `npm run check:s4` against a real system.
