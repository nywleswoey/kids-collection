# Contributing

## `src/shared/` vs `src/features/`

`src/shared/` holds the leaf/near-leaf modules with zero outbound feature
imports (inventory: `src/shared/README.md`). `src/features/` holds the domain
features (inventory: `src/features/README.md`). Features may depend on each
other and on `src/shared/`, but `src/shared/` must never import from
`src/features/`.

`src/seed/` holds the offline seed and image pipeline (schema, loader, writer,
providers, bake-off, judge, provenance). Only `scripts/` and tests import it;
`tests/provider-boundary.test.ts` fails if anything on the request path does.

Both are reached through the same `@/*` alias: `@/shared/...` and
`@/features/...`.

## Which test root to use

This repo runs one spec against multiple adapters, split across three top-level
directories. Each has its own vitest config (`vitest.config.ts`,
`vitest.pg.config.ts`, `vitest.live.config.ts`) whose `include` glob is
anchored to that directory only — do not rename any of the three without
updating its config, `package.json` script, and `.github/workflows/ci.yml` in
the same commit.

- **`tests/`** — unit + property-based (fast-check) tests over pure logic and
  in-memory store fakes. No external services needed. Run with `pnpm test`.
  Required in CI (`fast-gate`).
- **`tests-pg/`** — integration tests that run the same store contracts
  against a real, dockerized Postgres. Run with `pnpm test:pg`. Required in
  CI (`pg-gate`). See `tests-pg/README.md` for setup.
- **`tests-live/`** — opt-in tests against real external image-provider
  endpoints, gated behind `.env.local`. Run with `pnpm test:providers`.
  Deliberately **not** run in CI (quota cost + flakiness by construction).

**`tests/contracts/`** holds the shared behavioral specs — not run directly.
Both `tests/` and `tests-pg/` (and, for the provider contract, `tests-live/`)
import from here and exercise the same contract against a different adapter
(in-memory fake vs. real Postgres vs. real provider). Example: both
`tests/collection-store.pbt.test.ts` and `tests-pg/collection-store.pg.test.ts`
call `runCollectionStoreContract` from `tests/contracts/collection-store-contract.ts`.

When adding a new store or provider method, add/extend its contract in
`tests/contracts/` first, then wire it up from whichever adapter test file(s)
need to cover it.

Never add `--passWithNoTests` to `test`, `test:pg`, or `test:providers` — see
the comment block in `vitest.config.ts` for why.

## Lint and dead code

`pnpm lint` (ESLint, type-checked rules) and `pnpm knip` (unused files, exports
and dependencies) run in `fast-gate`. Both are baselined: they fail only on a
finding that is not recorded in `eslint-suppressions.json` or `knip-baseline.json`.
Do not add a finding to either file to make a change pass. Fix the new violation,
or, for an intentional exception, suppress it at the line with a reason. A recorded finding
that no longer occurs fails the gate too, until its file is refreshed: after
removing one, run `pnpm lint:baseline` or `pnpm knip:baseline`.

## Migrations

Run `pnpm db:migrate` against production *before* merging a PR that adds a migration —
deploying the new code first 500s every route against the un-migrated schema (#104);
`backup.yml`'s nightly migration gate only catches a missed one after the fact, within 24h.
