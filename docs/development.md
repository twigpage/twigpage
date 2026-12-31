# Development

How to run Twigpage on your machine. What the product does is in `plans/PLAN.md`, how the code is organised in
`ARCHITECTURE.md`.

## Start

```
docker compose -f deploy/dev.compose.yaml up -d   # PostgreSQL 5440, storage 5441, mail 5442/5443
pnpm install
pnpm --filter @twigpage/server dev                # server on :3000, test sign-in provider on :3001
pnpm --filter @twigpage/web dev                   # web app on :5173, forwards /api, /collab and /mcp to :3000
pnpm --filter @twigpage/server seed               # optional: example workspace
```

Open http://localhost:5173 and sign in. The test sign-in provider shows a list of made-up people; click one to sign
in, no password needed:

| Person       | Groups (claim values)              | Notes                                         |
| ------------ | ---------------------------------- | --------------------------------------------- |
| Ada Admin    | `twigpage-admins`, `engineering`   | Administrator through `ADMIN_GROUPS`          |
| Ben Editor   | `engineering`                      | Edits the example spaces                      |
| Cleo Reader  | `readers`                          | Reads the "Projects" space, comments elsewhere |
| Dan Outsider | none                               | Sees only what is shared with everybody       |

`pnpm --filter @twigpage/server dev`

- creates the database `twigpage_dev` if needed and applies the migrations,
- starts the test sign-in provider (`src/dev/provider.ts`, based on `oidc-provider`),
- starts the server and restarts everything when a file changes (`tsx watch`). Sessions at the test provider are kept
  in memory and end with a restart; sessions in Twigpage stay.

The provider prints a warning about its in-memory storage at every start. That is expected for a test provider.

## Settings

The development settings are in `src/dev/environment.ts`. Every setting of `src/config.ts` can be overridden with its
own environment variable (for example `LOG_LEVEL=debug`). For the usual cases:

| Variable                    | Default                        | Meaning                                                      |
| --------------------------- | ------------------------------ | ------------------------------------------------------------ |
| `TWIGPAGE_DEV_HOST`         | `127.0.0.1`                    | Host of PostgreSQL, storage and mail                         |
| `TWIGPAGE_DEV_PUBLIC_HOST`  | `localhost`                    | Host name the browser uses for the web app and the sign-in   |
| `TWIGPAGE_DEV_PUBLIC_URL`   | `http://<public host>:5173`    | Address of the web app in the browser (`PUBLIC_URL`)         |
| `TWIGPAGE_DEV_OIDC_PORT`    | `3001`                         | Port of the test sign-in provider                            |
| `TWIGPAGE_DEV_OIDC_ISSUER`  | `http://<public host>:3001`    | Address of the test sign-in provider                         |
| `TWIGPAGE_DEV_DATABASE`     | `twigpage_dev`                 | Name of the development database                             |

Opened from another computer: set `TWIGPAGE_DEV_PUBLIC_HOST` to the name of the development machine, and start the web
app with `TWIGPAGE_WEB_HOST=0.0.0.0`. The browser and the server must both reach the provider's address, because the
server fetches the provider's settings and keys from there.

Without the web app's dev server, `TWIGPAGE_DEV_PUBLIC_URL=http://localhost:3000` lets the server handle the sign-in
alone, which is enough to try the API. A built web app is served by the server when `WEB_ROOT` points to it.

## Example workspace

`pnpm --filter @twigpage/server seed` creates the test people and groups with the subjects of the test provider (so a
sign-in finds the same accounts), two spaces, nested pages, a page with every block and inline type, a restricted
page, a database with rows and comments. It works through the HTTP API as Ada Admin. Parts whose module is missing
are skipped with a message. It refuses to run twice on the same database: use a fresh one with
`TWIGPAGE_DEV_DATABASE=twigpage_dev2`.

## Build

```
pnpm --filter @twigpage/server build          # dist/main.js, dist/docs-worker.js, dist/migrations
pnpm --filter @twigpage/server check:bundle   # starts the bundle with plain node against the dev services
```

The bundle runs with `node dist/main.js` and needs no `node_modules`. Optional native parts (`pg-native`) stay
external and are not used.

## Another language

1. `packages/schema/src/api/auth.ts`: add it to `LOCALES`. The type check then shows most of the other places.
2. `apps/web/src/i18n/`: a file beside `en.json` with the same keys, and the entry in `index.ts`. A test compares the keys.
3. `apps/web/src/editor/PageEditor.tsx` (texts of the editor library) and the choice in `settings/SettingsPage.tsx`.
4. `apps/server/src/mail/texts.ts` for mails, `packages/publisher/src/site/i18n.ts` for published sites.

The language of a space (for the search) is separate: it is one of the text search configurations of PostgreSQL.

## Live editing

Every change of a page reaches the server's copy through `Rescue` (`apps/server/src/docs/rescue.ts`): what somebody
typed into a block that another person moved or deleted at the same moment follows the block, and words without a place
are kept in a version and their author is told.

Changes made at the same moment can leave a block in a shape the schema does not allow: two people change its type (two
contents), two people nest below it (two groups), two people each remove one of three columns, the last block of a
nested group or a column goes. Only the server repairs such blocks (`apps/server/src/docs/repair-blocks.ts`), right
after the update that made them and when it loads a page. One process decides, so two can never each delete the copy
the other one kept; with several processes, the one that merges what another one stored is the first to hold both
changes. The rules keep everything, except what stays elsewhere on the page: of two contents, the one with nothing of
its own goes; if both have something of their own, the second becomes a block right after. What sits in attributes
counts as well (the file of an image, a link, a database view), so an image is never taken for an empty line. A word
that is only the beginning of one in the other copy counts as the same if it was copied while somebody typed it, not if
the author of the copy typed it (`apps/server/src/docs/own-words.ts`). `Rescue` uses the same rules: a content that
arrives for a block that was written again elsewhere is put there as a second content, and the repair decides.

Browsers collect what is typed within 50 ms for one message, but send a change that writes a block again in a message of
its own (`apps/web/src/editor/collab/connection.ts`). A letter that arrives together with such a change is deleted
already, and looks like one its author took back; alone, it follows the block into the copy of somebody else who
changed it too. So if two people write in a line and both change it at the same moment, the line is there once, with
the letters of both. If both did that while they were offline, each copy has something of its own, and both stay.

Browsers never repair and never delete what they cannot show (`apps/web/src/editor/collab/fitNodes.ts`). Until the
repair arrives, the editor shows the nearest valid node: the parts that fit, in their order, and empty stand-ins for
what is missing. The same holds for block types and marks that a tab opened before an update of the app does not know.
What is not shown is never written (`writeBlock`), and the caret stays in its block.

A state that cannot be loaded never replaces one that can. Updates that nest elements deeper than `MAX_DOC_DEPTH` are
refused before they are applied (`apps/server/src/docs/depth.ts`), because much deeper trees overflow the stack of
everything that reads them; the editor stops nesting long before. If merging, repairing or reading a page still throws,
the server drops its copy without saving it and closes the connections: the page opens again from what is stored, and
browsers send what it lacks. The cost of an update grows no faster than its size and what it changes
(`apps/server/test/docs/cost.test.ts`).

Changing the type of a block, nesting, unnesting or moving it (or a block around it) writes its text into new Yjs
elements with the same block id. The caret of somebody typing there is kept as a position in the old text, so the
browser also remembers block id and offset and puts the caret at the same place in the block's new text
(`apps/web/src/editor/performance/caretHandover.ts`); only the elements the change wrote are searched. Letters the other
person had not seen yet come back from the server (`Rescue`); the caret waits where they belong and moves behind them.
Letters typed meanwhile still come after them, because the server writes as a Yjs client with a number below 2^31 and
browsers above (`packages/schema/src/editor/client-ids.ts`): of two insertions at one place, Yjs puts the lower number
first.

Enter in the middle of a line, Backspace at its start and deleting from one line into the next take text into another
line. If two lines are joined, the element of one is gone: `Rescue` puts letters that arrive late into the line where
the text is now, and the browser moves the caret there. If a line is split, its element stays, and late letters end up
in the upper line. The server cannot tell them from letters somebody wrote there afterwards on purpose, but the browser
of their author can, because it learns of the split only after they were typed. So each browser takes its own letters,
and its caret, along into the new line (`apps/web/src/editor/performance/movedText.ts`).

## Tests

```
pnpm vitest run --project server                      # needs the dev services; TWIGPAGE_DEV_HOST for another host
pnpm vitest run --project server apps/server/test/auth
```

Sign-in tests start the test provider in the test process on a free port and drive the whole flow, including the
provider's login page.

In the browser: `pnpm test:e2e` (builds the web app if it changed since the last build; `E2E_BUILD=1` always builds it). The project
`desktop` runs everything. `German` and `phone` (touch, 390 x 844, German) repeat the main tasks of a person
(`tests/tasks.spec.ts`). Add `--project desktop` to leave them out. `E2E_CPU_SLOWDOWN=4` makes the processor of every
browser four times slower, which finds mistakes that only show on slow computers.

The server of these tests delivers the web app itself, with all security headers, as in production. A test fails when the
Content Security Policy stops something the app does. `tests/screens.spec.ts` opens every screen; with `E2E_PICTURES=<folder>`
it also saves a picture of each, in light and dark, wide and narrow.

### Harder tests

| Where                        | What                                                                                                   | How                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `tests/chaos/*.test.ts`      | Editing while connections break, processes end and clients misbehave. In every pipeline.                | `pnpm --filter @twigpage/chaos test`                               |
| `tests/chaos/blocks.test.ts` | People change types, nest, move and delete blocks and columns, split and join lines, undo and type, while an agent changes the page; editors as in the browser, every update through the server. | `pnpm --filter @twigpage/chaos test blocks`                        |
| `tests/chaos/model.ts`       | People and agents at random on the same pages; the server is killed, versions restored, access changed. | `node --import tsx tests/chaos/model.ts --seed 7 --duration 240`   |
| `tests/load/live-editing.ts` | Many agents and typists; everything written must be stored exactly once.                               | `node --import tsx tests/load/live-editing.ts --duration 600`      |
| `tests/load/import.ts`       | Import of a large workspace, twice.                                                                    | `node --import tsx tests/load/import.ts`                           |
| `tests/soak/stack/run.sh`    | The complete installation from an image: agents through MCP, people in real browsers, faults. Scheduled. | `SOAK_IMAGE=twigpage:test tests/soak/stack/run.sh`, see `tests/soak/README.md` |
| `tests/backup/run.sh`        | `deploy/backup.sh` and `deploy/restore.sh` for real: backup, damage, restore in place and on a new server, then compare. | `BACKUP_TEST_IMAGE=twigpage:test tests/backup/run.sh`, see `tests/backup/README.md` |

The random runs print their seed. The same seed makes the same decisions again, though not at exactly the same moments.

`tests/load/live-editing.ts` ends with exit code 1 when something is missing or doubled, and also when it was much too
slow (`LIMITS_MS` in the file, about ten times what a busy machine measures). `--limits 3` allows three times as much on a
slow machine.

### Repeating a random test

Every test with random input prints its seed at the start. Set it to get the same input again:

| Tests                                                                             | Seed                                  | Number of cases |
| --------------------------------------------------------------------------------- | ------------------------------------- | --------------- |
| `packages/schema/test/markdown/{roundtrip,reading}.test.ts`                       | `FC_SEED`                             | `FC_RUNS`       |
| `apps/server/test/docs/{concurrency,agent-versions}.test.ts`                      | `FC_SEED`                             |                 |
| `apps/server/test/docs/{simultaneous,operations,rescue,late-words}.test.ts`       | `FC_SEED`                             | `FC_RUNS`       |
| `apps/server/test/databases/filters.test.ts`, `query.test.ts`                     | `FILTER_SEED`, `QUERY_SEED`           |                 |
| `apps/server/test/permissions/model.test.ts`                                      | `TWIGPAGE_SEED`                       | `TWIGPAGE_RUNS` |
| `tests/chaos/blocks.test.ts` (fixed seeds unless set; runs per seed)              | `FC_SEED`                             | `FC_RUNS`       |
| `tests/load/live-editing.ts`                                                      | `--seed` or `TWIGPAGE_SEED`           |                 |
| `tests/chaos/model.ts`                                                            | `--seed`                              |                 |

For example `FC_SEED=1234 pnpm vitest run --project packages packages/schema/test/markdown`.
