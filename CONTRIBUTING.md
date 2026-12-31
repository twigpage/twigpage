# Contributing

## Set up

Needs Node 24, pnpm 12 and Docker.

```
docker compose -f deploy/dev.compose.yaml up -d    # PostgreSQL 5440, storage 5441, mail 5442/5443
pnpm install
```

If the services run on another host, set `TWIGPAGE_DEV_HOST` to it. The throwaway passwords in the dev setup are for test
data only.

## Before you push

```
pnpm typecheck
pnpm lint            # biome; `pnpm format` fixes it
pnpm check:modules   # no module of the server imports from another module's folder
pnpm vitest run      # all tests; --project server | packages | web for one part
pnpm check:licences
pnpm audit           # known security issues in the packages; `pnpm audit signatures` checks their signatures
pnpm check:neutrality
node tools/check-config-docs.mjs
pnpm test:e2e        # browser tests, needs the built app and poppler-utils (pdftotext, pdftoppm) for the print tests
```

The same checks run in CI (`.github/workflows/ci.yml`, and `.gitlab-ci.yml` for a copy on GitLab). A change is finished
when they pass.

## How we work

- Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) first. Its rules apply to every change. The main ones:
  - A module of the server imports nothing from another module's folder. What it needs from another one comes
    through `ctx` (the interfaces in `src/core/services.ts`) or through events; `src/core`, `src/db` and
    `src/permissions` are shared by all.
  - Every function that works for a person takes an `Actor` and checks permissions through `src/permissions`. A page
    somebody may not see answers `not_found`; lists and counts never reveal it.
  - Changes run in `ctx.transaction`; content is only reachable through `ctx.docs`.
  - Database changes are a new numbered file in `apps/server/src/db/migrations` plus the types in `db/types.ts`.
    See "Database migrations" below.
- TypeScript with erasable syntax only (no enums, no parameter properties), `.ts` extensions in imports, small
  functions. No `any` to silence type problems, no skipped tests, no swallowed errors.
- Comments say why, not what. Plain English, short sentences.
- **The product is neutral.** No real companies, domains, people or internal use cases in code, tests, comments or
  commit messages. Examples use `example.com`. Other products are named only in `packages/importers/<product>`. The
  neutrality check enforces this; the operator's own terms are given to it from outside, never written in the repository.
- Dependencies: only permissive licences (MIT, ISC, BSD, Apache-2.0, 0BSD, CC0, BlueOak) or MPL-2.0. Use fixed versions.
  `tools/check-licences.mjs` lists the few exceptions with their reasons.
- Packages are installed a week after their release at the earliest and without install scripts
  (`pnpm-workspace.yaml`). CI asks two databases for known security issues in `pnpm-lock.yaml`, with every change and
  every Monday. When it reports one, `pnpm audit --fix update` takes the fixed versions; a fix that is younger than a
  week is named in `minimumReleaseAgeExclude` with its advisory until it is old enough. An issue that cannot concern
  Twigpage is listed with the reason in both places (`audit.ignore` in `pnpm-workspace.yaml`, and `osv-scanner.toml`
  beside the lockfile), never silenced another way.
- Every new setting is added to `docs/configuration.md` (the docs check fails otherwise).
- Changes that people or operators notice get a line in `CHANGELOG.md`.

## Your contribution and its licence

Twigpage is under the GNU Affero General Public License, version 3 ([LICENSE](LICENSE)). So that the project can also be
offered under other terms later, every contribution comes with these three statements. You make them by adding a
`Signed-off-by` line with your name or pseudonym and an address to each commit (`git commit -s`):

1. You wrote the contribution yourself, or you have the right to pass it on under these terms
   ([Developer Certificate of Origin 1.1](https://developercertificate.org)).
2. You license it to everybody under the GNU Affero General Public License, version 3.
3. You also give the maintainers of Twigpage a permanent, worldwide, free and irrevocable right to use, change and
   pass on your contribution under other licence terms, including commercial ones, and to let others do the same. You
   keep your own rights in it. The public version with your contribution stays available under the licence above.

Changes without the line cannot be merged.

## Tests

- Test behaviour through the real application (`apps/server/test/harness.ts`): refusals, simultaneous use and error
  paths as well as the happy path.
- No test depends on time of day, order or other tests. Random tests print their seed.
- Long tests (`tests/load`, the random runs of `tests/chaos`) run on a schedule in CI. `docs/development.md` lists them.

## Database migrations

A migration that has been published is never changed: installations have applied it already and would not see the
change, so they would differ from new ones. Every change, also a fix of an earlier migration, is a new file.

1. Add the next numbered file to `apps/server/src/db/migrations`, for example `0015_page_summaries.sql`. It runs in one
   transaction. A comment says why, and what it does with existing rows.
2. Change `apps/server/src/db/types.ts` to match: `| null` for nullable columns, `Generated<…>` (or a type that allows
   `undefined` on insert) for columns with a default. `test/db/types.test.ts` compares the file with the database.
3. If the migration changes or derives data (`update`, `insert … select`, a backfill), give `test/db/upgrade/0001.sql`
   or a new `test/db/upgrade/<number>.sql` rows it acts on, and check the result in `test/db/upgrade.test.ts`. The
   file `<number>.sql` runs right after the migration of that number.
4. Once the file is final, list it: `pnpm --filter @twigpage/server run checksums`. From then on
   `test/db/checksums.test.ts` fails if the file changes.

## Documentation

Guides are short and in plain English. Change them together with the code they describe.
