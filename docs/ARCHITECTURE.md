# How the code is organised

Read this before you change something. What the product does and why is in `docs/plans/PLAN.md`.

## Packages

| Package | Content |
|---|---|
| `packages/schema` | `./editor`: block types. `./api`: zod types of the HTTP API. `./markdown`: blocks to Markdown and back. `./csv`: reading and writing CSV files. `./values`: reading typed values, checking stored ones, the kind and filter operators of each property type and the values filters take, for server and browser alike. Used by everything else |
| `packages/publisher` | Blocks to static HTML, site structure, upload. Knows nothing about the server |
| `packages/importers` | One folder per source product. Knows nothing about the server |
| `apps/server` | One process: HTTP API, live editing, jobs, MCP |
| `apps/web` | The React app |
| `tests/` | End-to-end, load and failure tests that need the whole application |

Packages export TypeScript source. The server is bundled with esbuild, the web app with Vite.

## Server

- `src/app.ts` builds the application, `src/modules.ts` lists the modules, `src/config.ts` has every setting.
- `src/core`, `src/db` and `src/permissions` are shared by all modules and import only each other and `src/config.ts`.
  Every other folder is a module and imports only from itself, those three and `src/config.ts`. What a module needs
  from another one comes through `ctx` (the interfaces in `src/core/services.ts`) or through events. `src/app.ts`,
  `src/modules.ts`, `src/main.ts` and the development tools in `src/dev` put the application together and may import
  anything; nothing else imports them. `pnpm check:modules` checks this.
- The services in `src/core/services.ts` are `ctx.docs`, `ctx.files`, `ctx.jobs`, `ctx.mail`, `ctx.notifications`,
  `ctx.databases`, `ctx.pages`, `ctx.search`, `ctx.auth` and `ctx.users`.
- **Routes** are functions of type `Routes` (`core/routes.ts`). Paths are relative to `/api/v1`. Every route declares
  zod types for parameters, body and answer from `@twigpage/schema/api`. The answer type removes everything that is not
  listed, which protects against leaking columns.
- **Every function that works for a person takes an `Actor`** and checks permissions through `src/permissions`. Lists
  and counts use `visible(actor)` in SQL; never filter hidden pages afterwards in JavaScript. A page somebody may not
  see answers `not_found`, the same as a page that does not exist.
- **Changes** run in `ctx.transaction(actor, async (tx) => …)`. Inside use only `tx.db`. Announce changes with
  `tx.emit(...)`: the event is stored with the transaction and reaches listeners after the commit. Many at once go
  through `tx.emitMany(...)`, with few statements. After a deadlock the function runs again, so it changes nothing
  outside the transaction, except in `tx.afterCommit`.
- **What must not get lost** after a change (webhooks, publishing) reads the stored events with `consumeEvents`.
  `consumeAll` also leaves out an event that keeps failing, so that it does not hold up the ones after it.
- **Structural changes of the tree** (create, move, delete, restore, purge) take `pg_advisory_xact_lock` with the key
  in `core/locks.ts`, so loops and wrong access roots cannot arise from simultaneous moves. The order in which
  transactions take this lock and others is written there; keep to it, or two of them can wait for each other.
  It is one lock for the whole installation on purpose: pages move between spaces and access is inherited along the
  tree, so a lock for each space would need a second order for moves across spaces and for changes of access. Reading,
  writing text and changing values never take it; only structural changes queue. Measured on a development machine:
  about 45 new pages a second one after another and about 70 a second with 32 requests at once. The longest holder is
  a CSV import, which is one transaction: the largest one allowed (10,000 rows) kept a new page elsewhere waiting for
  4 seconds, 5,000 rows for 2 seconds; an import of pages takes the lock for each page on its own. Narrow the lock
  only when an installation shows this queue in practice.
- **Content** is only reachable through `ctx.docs`: nothing else reads or writes the stored document
  (`page_docs.state`). Other modules read from that table only whether and when a document changed (`revision`,
  `updated_at`), and `search` keeps the search columns of the next point.
- `search_text`, `search_vector` and `page_links` are derived. They serve search and backlinks and decide nothing.
- **Traces and metrics** (optional, `src/telemetry`): work worth measuring runs in `ctx.telemetry.step(…)`. Its types
  (`core/telemetry.ts`) take only names from the code, ids, counts and codes. Nothing people wrote may leave the server
  this way.
- Errors for the caller are `AppError`s. Anything else becomes "Something went wrong" with the details in the log.
- Database changes: a new numbered file in `src/db/migrations`, and the types in `src/db/types.ts`. A migration that
  is in `migrations/checksums.json` has been published: installations have applied it and never run it again, so it is
  never edited or removed. A change to it goes into a new file. `test/db/` checks this, compares an upgrade with data
  against a fresh installation, and compares `types.ts` with the migrated database.

## Browser

- Data from the API goes through TanStack Query. `GET /api/v1/events` says what changed, then the affected queries are
  loaded again.
- Page content goes only through Hocuspocus (`/collab`, document name = page id). The connection sends
  `schemaVersion`; with another version than the server it is refused and the app asks to reload.
- All texts are in `src/i18n/en.json` and `de.json`.
- **Page addresses** are `/p/<title>-<id>`. Only the id at the end routes; the title is for people who read the
  address. `@twigpage/schema/api` has the one rule for both sides (`pageSegment`, `idInPageSegment`): never build
  `/p/…` by hand, and never read an id out of an address another way. In the browser use `pagePath(id, title)` from
  `lib/page-url.ts`, with `null` where the title is not known: the open page puts its own address right
  (`page/PageRoute.tsx`). Code that asks whether somebody has left a page compares `placeOf(path)`, not paths, because
  the address of a page changes with its title.

## Rules for all code

- Nothing tied to an operator: no real domains, companies, people or internal use cases. Examples use `example.com`.
- Other products are only named in `packages/importers/<product>`.
- Dependencies: permissive licences or MPL-2.0. `pnpm check:licences` checks all of them.
- Font: Inter, bundled with `@blocknote/core` and loaded from the app's own files, under the SIL Open Font License 1.1.
- Comments say why, not what. Plain English, short sentences.
- No test may depend on time of day, order or other tests. Random tests print their seed.

## Commands

```
docker compose -f deploy/dev.compose.yaml up -d   # PostgreSQL 5440, storage 5441, mail 5442/5443
pnpm install
pnpm typecheck
pnpm lint
pnpm vitest run --project server                  # TWIGPAGE_DEV_HOST if the services run on another host
```
