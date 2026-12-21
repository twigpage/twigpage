# Twigpage: product plan

Status: all phases are built and tested. Nothing is released yet. Where the product differs from the first plan, the
plan was changed and says why.

Twigpage is a self-hosted workspace for teams: a tree of pages that several people edit at the same time, with
version history, databases, and an API that lets AI agents work in the same pages as people.

## Goals

- Pages in a tree, edited live by several people.
- Rich text, code with syntax highlighting, and Mermaid diagrams.
- Databases whose rows are pages, with views, filters, sorting, grouping and relations.
- Complete version history with restore.
- Single sign-on with any OpenID Connect provider.
- API, webhooks and an MCP server as first-class ways to read and write.
- Publishing parts of the tree as a static website.
- Easy to run: one application container, PostgreSQL and S3-compatible storage.

## Not planned

- Offline editing. Short connection losses are bridged, but properties need a connection.
- Guest accounts, and comments or edits on published sites.
- Private pages per person.
- Native mobile or desktop apps. The web app has to work on a phone for reading and small edits.
- A built-in AI assistant. Agents connect through MCP and the API.

## Neutrality rules

The project may be released as open source, so the repository stays free of anything tied to one operator.

- No domains, host names, company names, customer names or internal use cases in code, tests, docs, commit messages
  or CI files. Examples use `example.com`.
- Everything that differs between installations is configuration: URLs, branding, sign-in provider, storage, mail,
  publishing targets.
- Deployment files for a specific installation live in a separate private repository.
- Other wiki products are not named, except in the importer for that product (see "Importers"). Guides may name what an
  installation connects to, such as sign-in providers.
- CI checks these rules. The list of an operator's own terms is passed in as a CI variable, because a list in the
  repository would break the rule it checks.
- Only dependencies with permissive licences or MPL-2.0 until the project's own licence is chosen. CI checks the
  licences of all installed packages.
- A public release starts with a fresh git history, because commits contain author names and email addresses.

## Architecture

| Part            | Choice                                                   | Licence                 |
| --------------- | -------------------------------------------------------- | ----------------------- |
| Language        | TypeScript on Node.js LTS, pnpm workspace                |                         |
| Editor          | BlockNote 0.58 (on Tiptap and ProseMirror), React 19     | MPL-2.0, MIT            |
| Live editing    | Yjs 13 with Hocuspocus 4                                 | MIT                     |
| Code, diagrams  | Shiki, Mermaid                                           | MIT                     |
| Database views  | TanStack Table and Virtual, dnd-kit                      | MIT                     |
| HTTP server     | Fastify 5, zod for validation, OpenAPI generated from it | MIT                     |
| Database access | PostgreSQL 18, Kysely                                    | PostgreSQL Licence, MIT |
| Background jobs | pg-boss (queue in PostgreSQL)                            | MIT                     |
| Files           | Any S3-compatible storage                                |                         |
| Sign-in         | OpenID Connect through `openid-client`                   | MIT                     |
| Agents          | MCP TypeScript SDK                                       | Apache-2.0              |
| Tests           | Vitest, Playwright                                       | MIT, Apache-2.0         |

Versions and licences were read from the npm registry. BlockNote's `xl-*` packages are GPL-3.0 or commercial and are
not used. Mermaid brings in `elkjs`, which is offered under EPL-2.0 or GPL-3.0: we use it under EPL-2.0, and the
licence check needs an explicit exception for it.

**One process to start with.** HTTP API, live editing and job worker run in one container. Every open document has
exactly one owner in memory, which keeps saving simple. Running several instances later needs Redis for Hocuspocus
and a shared event channel. The code keeps events behind an interface so that this stays possible.

### Repository layout

```
apps/server          HTTP API, live editing, jobs, MCP
apps/web             React app
packages/schema      block types and API types, used by server, web and publisher
packages/publisher   static export and upload
packages/importers   one folder per source product
deploy/              neutral example compose file, dev setup
docs/
```

`packages/schema` matters most: the server and the browser must know exactly the same block types. A block type that
only one side knows could be dropped from a document.

## Where each fact lives

Every fact has exactly one owner. Copies exist only for search and can be rebuilt.

| Fact                              | Owner                                                                 |
| --------------------------------- | --------------------------------------------------------------------- |
| Page content                      | One Yjs document per page                                             |
| Title, icon, position in the tree | PostgreSQL                                                            |
| Database properties and relations | PostgreSQL                                                            |
| Permissions                       | PostgreSQL                                                            |
| Comments                          | PostgreSQL. The document only holds the marker for the commented text |
| Files                             | S3 storage, with metadata in PostgreSQL                               |
| Search text, links between pages  | Derived from the Yjs document                                         |

There is no table of blocks. Block IDs exist in the documents, so links to blocks work. A table for queries across
blocks can be added later, because it can be derived entirely from the documents.

### Saving a page

1. Hocuspocus collects changes and saves a few seconds after the last one, at the latest after a fixed interval.
2. One transaction locks the page row, checks the revision number, and writes the document, the search text and the
   links together.
3. A save with an outdated revision is refused and repeated with the current state.
4. Each page stores the version of the code that derived its search text. When that code changes, a job derives it
   again.

Nothing that decides or writes may read derived data. Opening, exporting, versioning and agent reads use the document.

## Data model

| Table                                             | Content                                                                                                                                                            |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `users`, `groups`, `group_members`                | Users from sign-in. Groups are managed by hand or follow the sign-in provider                                                                                      |
| `spaces`                                          | Top level of the tree, for example one per team                                                                                                                    |
| `pages`                                           | Parent, position, title, icon, kind (page or database), database it is a row of, property values (JSONB), access root, deletion time, source ID for imported pages |
| `page_docs`                                       | Yjs document, revision, search text                                                                                                                                |
| `page_links`                                      | Links and mentions from page to page or to a block                                                                                                                 |
| `page_versions`                                   | Full snapshots of document, title and properties                                                                                                                   |
| `grants`                                          | Role of a user, a group or everyone on a space or page                                                                                                             |
| `databases`, `properties`, `views`                | Property types and settings, saved views                                                                                                                           |
| `relations`                                       | One row per link between two database rows                                                                                                                         |
| `property_log`                                    | Every property change: who, when, old value, new value. Who cannot see the database sees only changes of the title                                                 |
| `comment_threads`, `comments`                     | Anchored to a block or text passage                                                                                                                                |
| `verifications`                                   | Owner of a page, when it was verified, when that expires                                                                                                           |
| `files`                                           | Storage key, name, size, type, checksum                                                                                                                            |
| `notifications`, `webhooks`, `webhook_deliveries` |                                                                                                                                                                    |
| `api_tokens`, `audit_log`                         | Tokens are stored as hashes                                                                                                                                        |
| `publish_sites`, `publish_runs`                   | Static sites and their uploads                                                                                                                                     |
| `publish_old_targets`                             | Earlier targets of sites that still hold files                                                                                                                     |

Positions in the tree are sortable strings, so moving a page changes one row. Moves are checked against loops in the
same transaction.

## Live editing

- Text and blocks merge through the CRDT. Nobody's typing is lost when several people edit a block.
- Cursors and names of other people are visible.
- The WebSocket checks the session and the page permission when it connects. A change of permissions applies to open
  connections immediately. People with read access get a read-only connection.
- Titles, properties and the tree are saved through the HTTP API. The server then informs all connected clients that
  may see the page.
- Moving a block to another page is a server operation that saves both pages in one transaction.

### Simultaneous edits of properties

| Property                                          | Rule                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------ |
| Status, number, date, checkbox, title, short text | Last write wins. The overwritten value stays in `property_log`     |
| Multi-select, people, files, relations            | Saved as "add" and "remove", so changes by two people both survive |
| Long text                                         | Belongs in the page body                                           |

## Version history

- A snapshot is saved when editing pauses, at regular intervals during long editing, on request with a name, and
  before every restore and import. Before a change by an agent, one is saved if the change overwrites or removes text
  that a person may have written and that the latest version does not have, or if it replaces or removes more than a
  third of the page.
- Restoring writes the old content as a new change into the live document. Open editors follow without reloading, and
  the state before the restore stays available.
- The list shows who edited. Versions can be compared.
- BlockNote's version-history extension (`createVersioningExtension`) is used with our own storage. The comparison of
  two versions is our own view.
- A version also keeps the property values of a database row as a record. Restoring changes content, title and icon;
  properties are put right through the property log, which holds every old value.
- Versions are kept without limit. Administrators can permanently delete a page with all versions, files and log
  entries. The audit log records that it happened, with the title of the page, without the content.
- A deleted space is hidden with all its pages. Administrators restore it as it was, or delete it permanently like a
  page.

## Permissions

Roles: **view**, **comment**, **edit**, **full access** (edit plus permissions). Grants go to groups, single users or
everyone signed in, on a space or on a page.

- Pages inherit from their parent. A page with its own grants replaces the inherited ones for itself and everything
  below it.
- Each page stores its _access root_: the nearest page or space above it that has its own grants. Changing grants or
  moving a page updates the access roots below it in the same transaction.
- A permission check is then a comparison with the access roots a user may see. Search and database queries use it as
  a normal filter in SQL, so counts and totals never reveal hidden pages.
- One module makes all decisions for the HTTP API, live editing, search, files, webhooks, MCP and publishing.
- Administrators manage users, groups and settings. They do not automatically read restricted pages. They can grant
  themselves access, and the audit log records it.

## Sign-in

- OpenID Connect with PKCE. Issuer, client and claims for name, email and groups are configuration.
- Users are matched by issuer and subject, never by email alone.
- Groups from the provider are linked to Twigpage groups and updated at every sign-in.
- Sessions are stored in PostgreSQL and can be ended by administrators.
- The first administrator is set through configuration.
- The development setup includes a local test provider with several test users.

## Databases

A database is a page, and its rows are pages with properties.

**Property types:** text, number, select, multi-select, status with groups, date and date range, person, checkbox, URL,
email, phone, files, relation (also to the same database, for sub-items and "blocked by"), created and edited
time and person. Rollups follow in the same phase. Formulas are decided later.

**Views:** table and board first, then list, calendar and timeline. A view stores filter, sorting, grouping and visible
properties. People can filter for themselves without changing the saved view.

**Queries:** a filter is a tree of conditions with "and" and "or", checked against the property types and translated to
parameterised SQL. Rows are loaded in pages. Target: 10,000 rows filter and sort in under 300 ms on the server.

**Changing a property type** shows beforehand which values would be lost and writes them to `property_log`.

## Search

PostgreSQL full-text search for words, trigram search for parts of words and typing errors. Trigrams also help with
compound words. The language is set per space. Titles count more than text. Results respect permissions.

Pages with all words come first, then, if there are few, pages with typing errors or with most of the words. Small words
are never needed, but raise the rank. Parts of words and typing errors are looked up in a list of all words; what the
list has from hidden pages changes neither the hits nor their order. Codes, version numbers and phrases in quotes are
found exactly as written. Target: under 200 ms with 10,000 pages; words on nearly every page may take up to 0.5 s.

## API and agents

- The web app uses the same HTTP API that is open to others. It is described with OpenAPI.
- **MCP server:** search, read, create, edit, move and comment on pages, query databases, change properties, read
  versions.
- People create personal tokens with an expiry date. Service accounts are owned by administrators and get grants like
  users. Every change records whether a person or an agent made it.
- **Reading** returns Markdown with block IDs, or blocks as JSON.
- **Writing** works on blocks: insert after, replace, delete, append. The server applies the change to the live
  document, so open editors show it immediately.

**Protection against outdated edits.** Merging alone is not enough here. An agent may read a block, a person changes
it, and the agent then replaces it based on the old text. Each block therefore comes with a short checksum, and a
replacement must name it. If the block has changed, the server refuses and returns the current text.

**Webhooks:** signed, repeated on failure, for changes to pages, properties and comments. Addresses in private networks
must be allowed explicitly.

## Publishing static sites

A _site_ publishes a page and everything below it as static HTML.

- **Settings per site:** root page, name, logo, accent colour, upload target, pattern for links and for file paths.
- **Upload:** SFTP with key authentication. The host key is checked against the configured one. A local folder is the
  second target type, mainly for tests.
- **On change:** saving a published page starts an export. Changes that arrive together are combined, and only one run
  per site is active.
- **Only differences are uploaded,** based on a list of checksums. Files are uploaded under a temporary name and then
  renamed. Media come first, then pages, then navigation. Deleted pages are removed last, so visitors never see a page
  with missing parts.
- **Link-only pages** are published but appear in no navigation, search index or other page.
- **Self-contained:** a published page loads nothing from other hosts. The export fails if it finds an external script,
  style, font or image.
- **Left out:** comments, names of editors, database properties marked as internal, pages with their own permissions.
  Links to pages that are not published become plain text. The page of a database row shows its content without the
  property list, because a property that nobody marked as internal is easily forgotten; a database view placed in a
  page shows the columns that the view chooses.
- **Renamed pages** keep their old address through a small redirect page.
- The site has its own full-text search (Pagefind) that runs in the visitor's browser.
- The page shows its public address and the result of the last upload.

## Security

- Mermaid runs in strict mode. Pasted and imported HTML is cleaned.
- Uploaded files are delivered through the application after a permission check. Types that browsers could execute are
  only offered as downloads.
- Strict Content Security Policy, protection against cross-site requests, origin check on the WebSocket.
- Requests from the server to configurable addresses (webhooks, import) are protected against reaching internal
  services.
- Bootstrap secrets are read from files. Secrets entered in the app, such as SFTP keys, are encrypted with a master
  key and never shown again.
- Limits for upload size, document size and requests per token.

## Operation

- One image with the app, plus PostgreSQL and S3-compatible storage. Database migrations run at start.
- Health checks, structured JSON logs, optional OpenTelemetry.
- Backups must cover PostgreSQL and file storage from the same point in time. Files are deleted only after a waiting
  period, so a slightly older database still finds them.
- The interface is available in English and German. Another language needs its text files and an entry in the language
  lists of the app, the mails and the published sites.

## Importers

Importers live in `packages/importers/<product>`. They are the only place that may name another product.

**Notion** is the first one.

- Reads through the official API with a read-only integration, not from an export file, because the API provides stable
  page IDs and typed database properties.
- Keeps the original page ID as the source ID, so old links can be mapped and an import can be repeated without
  duplicates.
- Runs in several passes: structure, databases and properties, content and files, then links and relations.
- Synced blocks become normal copies. Embedded blocks of unknown type become a visible placeholder, never a silent gap.
- Every run ends with a report: pages, blocks, files, relations, and everything that could not be carried over.
- Version history and permissions are not imported.

## Phases

### 0. Prototype

Proves the risky parts before anything else is built. The code may be thrown away.

Already tested in a script, with BlockNote 0.58, Yjs 13.6 and Node 24, without a browser or network:

| Test                                                                    | Result                                            |
| ----------------------------------------------------------------------- | ------------------------------------------------- |
| Server changes a block while a person types in the same block           | Both changes survive, both sides end up identical |
| Size of that change                                                     | 144 bytes; the whole document is 939 bytes        |
| Restore an old state as a new change                                    | Works, a second client follows                    |
| Markdown to blocks and back, with Mermaid, table, to-do and nested list | Content kept, small differences in formatting     |
| Change one block on a page with 3,000 blocks                            | 190 ms, 38 bytes                                  |

The prototype repeats this under real conditions. **It passes if:**

1. Two browsers and one agent edit the same page for ten minutes, and all three end up with the same content.
2. The server is killed during editing. After the restart, no text is missing that a connected browser had.
3. A restore works while two people are editing, and the version before it is still available.
4. An agent's change to an outdated block is refused.
5. When read access is withdrawn, the open connection ends within a few seconds.
6. A Mermaid block works in the browser, on the server and in Markdown.
7. The version-history extension works with our own storage.
8. While a page with 3,000 blocks is changed by the server, typing on other pages stays fluent. The 190 ms measured
   above block the process, so a worker thread may be needed.

If 1, 2 or 3 fails, we reconsider the editor before going on.

### 1. Wiki

Sign-in, groups, spaces, page tree with drag and drop, editor with all basic blocks, code, Mermaid, files, live editing,
versions, permissions, comments, mentions, notifications in the app and by email, page verification, search, trash,
German and English.

**Done when** a team can keep its documentation in it, and every permission rule has an automated test for the HTTP
API, live editing, search and files.

### 2. Agents and first import

HTTP API with tokens, MCP server, webhooks, importer for pages without databases. A trial import of real content shows
which block types are missing.

**Done when** an agent can maintain a page that people have open, and the import report shows no unexplained losses.

### 3. Databases

Properties, table and board, filters, sorting, grouping, relations, rollups, property log, database import. Then list,
calendar and timeline.

**Done when** a ticket database with sub-items and relations can be imported and used for daily work.

### 4. Publishing

Static export, SFTP upload, link-only pages, search on the site, redirects.

**Done when** a change appears on the site without manual work, and the site loads nothing from other hosts.

### 5. Release preparation

Licence, contribution rules, installation guide, security contact, fresh history.

## Testing

Live editing decides whether people trust the product, so it is tested much harder than usual. Every test that uses
random input prints its seed and can be repeated with it.

| Level | What it does |
|---|---|
| Unit and module tests | Every module against a real, empty database. One permission table runs against every entry point |
| Random merges | Thousands of random simultaneous edits on several replicas. All must end up identical, with no text lost |
| Parallel agents | Five agents edit the same page through MCP at the same time while people type in browsers. Each writes numbered marks; afterwards no mark may be missing or doubled |
| Soak test | Five agents and several browsers work for a long time on a set of pages: content, properties, moves, comments, versions |
| Failure tests | The server is killed during editing, the database and the storage disappear for a while, clients lose the network, clocks differ |
| Permission changes under load | Access is withdrawn and granted while people edit. Nothing may be read or written after the withdrawal |
| Load | Many open pages, pages with 3,000 blocks, databases with 10,000 rows. Response times are measured and compared with limits |
| Security | Pasted HTML, uploaded files, forged requests, addresses in private networks |
| End to end | The main tasks of a person in a real browser, in English and German, on a desktop and a phone size |

A change to the editor, Yjs or Hocuspocus versions needs the complete set.

## Risks

| Risk                                                                     | Answer                                                                                                    |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| BlockNote is before 1.0 and changes often                                | Fixed versions, upgrades only with the test suite, stored documents from every older version as test data |
| Yjs 14 is coming, and BlockNote already supports both                    | Start on 13. The server reads and writes documents in one module. Full snapshots allow a conversion later |
| Block types change over time                                             | Documents carry a schema version. Unknown blocks are kept and shown as a placeholder                      |
| Merging server changes relies on a low-level function of `y-prosemirror` | One wrapper, covered by tests with random simultaneous edits                                              |
| Permission mistakes                                                      | One decision module, the same test table for every entry point                                            |
| Large scope                                                              | Each phase is usable on its own                                                                           |

## Open points

1. Licence: AGPL-3.0 or Apache-2.0. Needed before the first release or outside contribution.
2. Formulas in databases: not built. Needed, and how powerful?
