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
pnpm vitest run      # all tests; --project server | packages | web for one part
pnpm check:licences
pnpm check:neutrality
node tools/check-config-docs.mjs
pnpm test:e2e        # browser tests, needs the built app and poppler-utils (pdftotext, pdftoppm) for the print tests
```

The same checks run in CI (`.github/workflows/ci.yml`, and `.gitlab-ci.yml` for a copy on GitLab). A change is finished
when they pass.

## How we work

- Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) first. Its rules apply to every change. The main ones:
  - Modules use each other only through `src/core/services.ts`, `src/permissions` or events.
  - Every function that works for a person takes an `Actor` and checks permissions through `src/permissions`. A page
    somebody may not see answers `not_found`; lists and counts never reveal it.
  - Changes run in `ctx.transaction`; content is only reachable through `ctx.docs`.
  - Database changes are a new numbered file in `apps/server/src/db/migrations` plus the types in `db/types.ts`.
- TypeScript with erasable syntax only (no enums, no parameter properties), `.ts` extensions in imports, small
  functions. No `any` to silence type problems, no skipped tests, no swallowed errors.
- Comments say why, not what. Plain English, short sentences.
- **The product is neutral.** No real companies, domains, people or internal use cases in code, tests, comments or
  commit messages. Examples use `example.com`. Other products are named only in `packages/importers/<product>`. The
  neutrality check enforces this; the operator's own terms are given to it from outside, never written in the repository.
- Dependencies: only permissive licences (MIT, ISC, BSD, Apache-2.0, 0BSD, CC0, BlueOak) or MPL-2.0. Use fixed versions.
  `tools/check-licences.mjs` lists the few exceptions with their reasons.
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

## Documentation

Guides are short and in plain English. Change them together with the code they describe.
