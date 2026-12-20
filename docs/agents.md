# Agents and MCP

AI agents work in the same pages as people, through the MCP server at `/mcp` or through the HTTP API at `/api/v1`.
They act with the permissions of the person (or service account) whose access token they use, and every change they
make is marked as made by an agent in the history, the activity and webhooks.

## 1. Create an access token

In the web app: **Settings → Access tokens → New token**.

- **Scope `read`**: the agent can search and read, nothing else. Its MCP client only sees the reading tools.
- **Scope `write`**: it can also create, edit, move, comment and upload, wherever your own role allows it.
- Choose an expiry date. The token (`twp_…`) is shown once; it can be revoked at any time on the same page.

Administrators can create **service accounts** (Administration → Service accounts) for agents that should not act as
a person. Give them access to spaces or pages like to any user, then create a token for them.

Each token may send a limited number of requests per minute (`TOKEN_RATE_LIMIT`, 600 by default). One MCP tool call
counts as one request.

## 2. Connect an MCP client

The server speaks MCP over Streamable HTTP, without sessions:

- Address: `https://wiki.example.com/mcp`
- Header: `Authorization: Bearer twp_…`

Most clients take a configuration like this one:

```json
{
  "mcpServers": {
    "wiki": {
      "type": "http",
      "url": "https://wiki.example.com/mcp",
      "headers": { "Authorization": "Bearer twp_your_token" }
    }
  }
}
```

Clients that only start local programs can use a bridge from stdio to Streamable HTTP with the same address and
header. Requests from web pages of other origins are refused, so a token cannot be used from a foreign website.

## What agents can do

| Tool | Purpose |
| --- | --- |
| `search` | Full-text search, optionally in one space or below one page |
| `list_pages` | Spaces, and the page tree with a chosen depth; databases with their number of rows |
| `get_page` | Title, path, properties and content as Markdown: long pages in parts, only one section, or only the headings |
| `create_page`, `update_page`, `move_page` | New pages (also database rows), title and icon, moves |
| `edit_page` | Block operations on the content: append, insert, replace, delete, replace text, fill a table cell, add or remove a table row, set properties, move a block or (`section: true`) a heading with its whole section |
| `delete_page`, `restore_page` | Trash and back. Nothing is deleted permanently |
| `get_database`, `query_database`, `update_properties` | Schema with filter operators, rows with filters and sorting, property values by name for one or many rows |
| `list_comments`, `add_comment`, `reply_comment`, `resolve_comment` | Comments on pages, blocks and passages |
| `list_versions`, `get_version` | Version history, and what changed between two versions |
| `get_file`, `upload_file` | Files on pages (uploads up to 5 MB; larger ones through the HTTP API) |
| `list_users` | People, for mentions and person properties |
| `list_notifications`, `mark_notifications_read` | What is new for the person behind the token: mentions, replies, assignments |

There are no tools for permissions, administration or permanent deletion. Only administrators delete pages for good, in
the trash or through the HTTP API; a token of anybody else is refused.

### Finding and reading

- **Search:** pages with all words come first. Small words such as `the` or `und` are not needed for a hit, but pages
  that have them rank higher. A word is also found inside a compound word: `Rechnung` in `Reisekostenabrechnung`. If
  fewer than three pages have all words, pages with similar spelling and pages with more than half of the words follow,
  marked as less exact (`match` in the HTTP API). If no page has all or most of the words, as with a whole question in
  other words than the page uses, the pages with the words that say most follow: a word that few of the found pages have
  counts more than a common one. Such hits are marked "not all words found" with the words they miss (`missing` in the
  HTTP API). Words of up to four letters must be written right. Codes and versions such as `A5-022` or `2.4.1` are found
  as written, and quotes find an exact phrase. In snippets, a link to a page shows as `↗` with the title of the page, or
  `↗` alone if you may not open that page.
- **Addresses:** where a tool takes the id of a page it also takes the address of the page, as people copy it from the
  browser: `https://wiki.example.com/p/team-handbook-<id>`. Only the id at the end counts, so an address with an older
  title works as well. The address that `get_page`, `create_page` and `restore_page` name carries the title of the
  moment; keep the id, not the address, to find a page again.
- **Only the headings:** `get_page` with `format: "outline"` lists the headings of a page in reading order, also those
  inside columns and toggles. Each comes with its id and with the characters of its section, so an agent sees what a
  section costs before it reads it: on a manual with 1,200 blocks the list has about 3,000 characters instead of
  150,000. With `section` it lists the headings below one heading. In the HTTP API: `GET /pages/<id>/content` and
  `GET /versions/<id>/content` with `format=outline`.
- **One section:** `get_page` with `section`, the id of a heading, reads that heading and everything up to the next
  heading of the same or a higher level. Instead of the id, the text of the heading works if exactly one heading of the
  page has it (`Goals`, also `## goals`); otherwise the answer lists the headings with their ids. Checksums are the same
  as in the whole page. The HTTP API has the same parameter on `GET /pages/<id>/content`.

### Rows of databases

Agents write names: of properties, options, people and linked rows. A name that does not exist is refused, and the answer
lists those that do. If two options or rows have the same name, the answer gives their ids. `query_database` with a
`viewId` and `where` returns the rows of the view that also fit the conditions. `get_database` shows which filter operators fit each property and whether a date takes a time or an
end. `update_properties` changes up to 100 rows of one database at once with `rows`: all of them or none, and the answer
names the rows with mistakes.

### Comments

A `quote` that is not in the block is refused, and the answer shows the text the block has now. Passages in tables cannot
be marked, so such a comment belongs to the whole table, and the answer says so. `list_comments` shows where the quoted
text has changed since or its block is gone. In the HTTP API, `passage.required` refuses a missing passage; without it
the comment belongs to the whole block.

### Safe edits

`get_page` returns content where every block starts with `<!-- block <id> <checksum> -->`. Replacing or deleting a
block needs that checksum. If a person changed the block after the agent read it, the edit is refused and the answer
contains the current block, so the agent can check its change and repeat it. Open editors show agent edits at once.
What people type while an edit is being made counts too: if it is in a block that the edit removes, moves or replaces,
the edit is worked out and checked again. Words that reach the server only after the edit, because they were still on
their way, go into the block at its new place. If the block is gone or has new content, the words are not on the page:
they are kept in a version, and the person who typed them sees them in a notice with a button to copy them.

- **Nested blocks:** a checksum covers a block with everything nested in it. Replacing a block keeps its nested blocks,
  unless the new content has nested blocks itself: then those are the complete new ones, and the ones repeated unchanged
  keep their ids and comments. `removeNested` removes them on purpose. The answer names every removed block.
- **Text and table cells:** `replace_text` changes a passage that occurs exactly once in a block or in the cells of a
  table, and `set_cell` writes one cell. Both read the new text as Markdown and need no checksum: they are refused if
  the old text is not there (any more), and `set_cell` without `old` only fills an empty cell. Text can be given as
  `get_page` shows it, with the address of a link, `\|` in a table and `{background=yellow}` in front of a cell. A row
  or column is named by its number or by the whole text of its first cell. `replace_text` keeps the type of the block:
  `### ` at the start of the new text stays text, and the answer says so; `replace` changes the type. A refused
  `set_cell` says what the cell holds now, in the form `old` takes.
- **Table rows:** `add_row` adds a row after the row `after` (number or text of its first cell), or at the end, with
  `cells` from the left as in `set_cell`. `delete_row` removes a row and needs `old`, the present text of each of its
  cells: if one differs, nothing changes. Tables with cells that span several rows only change with `replace`.
- **Adding:** `append` adds at the end of the page; with `section`, the id of a heading or its text as for `get_page`,
  at the end of its section (before the next heading of the same or a higher level); with `parentId` nested in a block, such as a list item or a
  foldable heading. Several `insert`s after the same block in one call appear in the order given.
- **Properties:** `set_props` takes the names of the Markdown (`background`, `text`, `align`) or the own ones
  (`backgroundColor`, …). Colours are `default`, `gray`, `brown`, `orange`, `yellow`, `green`, `blue`, `purple`, `pink`
  and `red`.
- **Moving:** a block becomes the next sibling of `after`, so it goes into the block that holds `after`. With `section`,
  a heading takes everything along up to the next heading of the same or a higher level. A heading only goes into a
  list item if `parentId` names that item. `parentId: null` is the top level of the page: with `after: null` the block
  becomes the first one, with a top-level `after` it follows that block.
- **Columns:** next to a column there can only be another column. To add to a column, give it as `parentId` or a block
  inside it as `after`; to go below all columns, give the column list as `after`.
- **Answer:** the new checksums and the changed content in the form of `get_page`, with long content shortened; a new
  table with all its rows. The blocks are shown as stored: if a person typed into them while the edit was made, that
  is in the answer too. Edits of several agents are made one after the other, so a checksum can be outdated as soon as
  the next one arrives; `replace` and `delete` then show the current block. Operations that changed nothing are named. If the Markdown had something in it that a page
  cannot hold, such as an unknown attribute, the answer names it; `create_page` does the same. Links to pages that do
  not exist or that the agent cannot open are stored as written, and the answers of `create_page`, `edit_page`,
  `add_comment` and `reply_comment` name them.
- **Versions:** before an agent overwrites or removes text that a person may have written and that the latest version
  does not have, and before it replaces or removes more than a third of a page, the page is kept as a version. Edits
  that only add or move something or change how it looks need none. Words that arrive for a block that is gone are kept
  in a version of their own, whoever removed the block.

### Telling people

Mentioning somebody is how an agent hands over work: `@[Name](user:<id>)` in the content; `list_users` gives the ids.
A page that is created with content notifies everybody mentioned in it, each person once. A later edit notifies the
people it mentions anew. Only people who may see the page hear about it, and never the person whose token the agent
uses. Copies, pages from templates and imports notify nobody. Rows from a CSV file have no content; people who are set
in a person column of them hear about it like after any other change of that property.

## The HTTP API

The same token works for the HTTP API (`Authorization: Bearer twp_…`), described at `/api/v1/openapi.json`. Useful
for agents: `GET /pages/<id>/content?format=annotated` and `POST /pages/<id>/edits` (the same block operations), and
`POST /pages/<id>/files` for uploads of any size.

**Changes that replace a list or a setting as a whole** can undo what somebody else has changed since you read it. Send
what you started from in `before`, and the server refuses the request with status 409 and the code `conflict` if it is
no longer so. Nothing changes then; `details.changedSince` names what is different. Read it again and repeat your
change. Without `before`, the request replaces whatever is there.

| Request | `before` |
| --- | --- |
| `PUT /pages/<id>/grants`, `PUT /spaces/<id>/grants` | `source` and `grants` from the answer of `GET` at the same address |
| `PATCH /webhooks/<id>`, `PATCH /publish/sites/<id>` | the old values of the fields you change |
| `PATCH /databases/<id>/properties/<id>` | the old `type` and `config`, if you send a `definition` (its options, for example) |

**A change sent again after its answer got lost** (a timeout, a broken connection) could undo what somebody else has
changed in between. Send a new UUID for every change in the header `Idempotency-Key`, and the same one with every
attempt of it. If the server has already made the change with that key, it does not make it again and answers with the
current state. Keys belong to the person or token that sent them and are kept for a week. It works with
`PATCH /pages/<id>`, `PATCH /pages/<id>/properties` and `POST /databases/<id>/rows/bulk`.

The Markdown syntax is described in [markdown](markdown.md). For events, see [webhooks](webhooks.md).
