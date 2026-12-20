# Importing from Notion

Administrators can bring pages and databases over from Notion. The import runs in the background, can be repeated to
take over later changes, and reports everything it could not carry over as it was. It never deletes anything here.

## Before you start

1. In Notion, create an internal integration (Settings, Connections, Develop or manage integrations) with the
   capabilities *Read content* and *Read user information including email addresses*. Copy its secret.
2. Share the pages and databases you want to import with the integration (page menu, Connections). Pages below a
   shared page are included.
3. Here, choose the space (and if you like the page) the import goes into. You need the role `edit` there.

The integration secret is stored encrypted for the run only and deleted when the run ends, whatever the outcome.
Twigpage only sends it to the Notion API.

## Starting a run

`POST /api/v1/admin/imports` (administrators only):

```json
{ "source": "notion", "token": "<integration secret>", "spaceId": "<space id>", "parentId": null, "roots": [] }
```

- `roots` limits the import to pages or databases, given as ids or addresses (`https://www.notion.so/Title-<id>`,
  workspace addresses, `notion.site` addresses, with or without `?v=` or `#block`). Empty means everything the
  integration can read.
- `GET /api/v1/admin/imports` lists the latest runs, `GET /api/v1/admin/imports/<id>` shows one with its step, counts
  and problems. `POST /api/v1/admin/imports/<id>/cancel` stops a run at its next step; what it imported stays.

A run keeps its progress. When the server stops or restarts during a run, the run continues from where it was within
about a minute after the next start. Imports notify nobody: mentions, assignments and changes made by an import send
no notifications.

## What is imported

- **Pages** with icon, cover, creation time and author (people are matched by email address), and their place in the
  tree. Pages below rows of a database stay below those rows.
- **Content**: every block type Notion offers. Headings, lists, to-dos, toggles, quotes, callouts, code (Mermaid
  becomes a diagram), equations, tables (with header rows and columns and merged cells), columns, dividers, images,
  files, video, audio, bookmarks, embeds (as bookmarks), synced blocks (as copies), tables of contents, child pages and
  links to pages. Text keeps bold, italic, underline, strikethrough, code, colours, links, mentions of pages, people
  and dates, and inline equations.
- **Files** that Notion hosts are downloaded and stored here, up to `MAX_UPLOAD_MB`. Files that are only links to other
  sites stay links.
- **Databases** with their properties, rows, row templates and the default template. Relations, including two-way
  relations, sub-items and dependencies, rollups, select and status options with their groups, people, dates with and
  without time, files, verification and unique ids (rows keep their number).
- **Links** between imported pages, in every address form Notion uses, become links within Twigpage.

## What changes on the way

| Notion | Here |
|---|---|
| Formulas, and rollups that have no equivalent here | A property with the current values (a snapshot), described as such. They do not recalculate. |
| Created time, edited time, created by, edited by, button properties | Not imported as properties: Twigpage keeps these itself. |
| People without an account here | Their names in an extra text property "(names)". |
| A database with several data sources | A page with one database per data source. |
| Linked database views | A placeholder block with the original data: the API does not say which database they show. |
| Views, filters and sorts of databases | Not available through the API; each database gets a table view. |
| Breadcrumbs, template buttons, tabs | Breadcrumbs are left out, template buttons become toggles, tabs become headings with their content. |
| Anything new or unknown | A placeholder block with the original data (up to 20,000 characters), reported. |

## Running it again

A second run finds everything it imported before by its Notion id and updates it, instead of making copies:

- Pages changed only in Notion are updated; the old content is kept as a version (`before_import`).
- Pages changed only here stay as they are.
- Pages changed on both sides stay as they are here and are reported as `changed_on_both_sides`.
- Pages deleted in Notion are reported (`deleted_in_source`), not deleted here. Pages moved in Notion stay where they
  are here.
- Pages in the trash here stay in the trash, also when they changed in Notion (`deleted_here`). A new Notion page
  below such a page goes to the nearest page above it that is not in the trash, or to the top of the space, and is
  reported (`placed_elsewhere`). Nobody sees it there who could not see it at its own place: if needed it gets the
  permissions of that place as its own. If that place was deleted for good, only whoever started the import sees the
  page. New rows of a database in the trash are not imported. A deleted space counts like the trash.
- Properties follow the Notion schema: a renamed or changed property in Notion is renamed or converted here.

A run in which nothing changed on either side writes nothing.

An error with a single page, row, file or property does not stop the run: the object is reported as `item_failed`,
the run goes on, and the next run tries the object again. Only when 25 objects in a row fail, or nothing at all could
be imported, does the run stop with an error, because then something general is wrong (for example the database or the
storage of this server). A token that Notion refuses stops the run at once.

Titles, names and texts may contain characters that the database here cannot store (the character NUL, or half of a
character pair). The import leaves out NUL and replaces broken pairs with the character �.

## The report

Each problem has a kind, a count and up to 20 examples with the page here and the address in Notion. The administration
shows a sentence for each kind; the API gives out these codes:

| Kind | Meaning |
|---|---|
| `unsupported_block`, `unsupported_mention`, `unsupported_text` | Something new or unknown, kept as a placeholder or as text. |
| `property_snapshot`, `property_skipped`, `property_renamed` | A property became a snapshot, was left out or got another name. |
| `option_missing`, `date_time_zone`, `list_format`, `code_language` | A value or setting that could not be kept exactly. |
| `person_not_found` | A person in Notion has no account here with the same email address. |
| `relation_target_missing`, `relation_shortened`, `value_refused` | A link to a row that was not imported, links beyond what the property holds here, or a value the database rules refuse (for example a loop of sub-items). |
| `external_file`, `file_too_large`, `file_failed`, `icon_external`, `icon_unsupported`, `callout_icon` | A file or icon that stays a link or could not be stored. |
| `synced_block_copy`, `synced_block_loop`, `synced_block_unavailable` | Synced blocks became copies; loops were cut. |
| `bookmark`, `embed`, `video_as_link`, `breadcrumb`, `tabs`, `template_button`, `template_mention`, `meeting_notes` | Blocks that changed their form. |
| `link_outside_import` | A link to a Notion page that was not imported; it still points to Notion. |
| `changed_on_both_sides`, `deleted_in_source`, `deleted_here`, `placed_elsewhere` | See "Running it again". |
| `item_failed` | A page, row, property or other object could not be imported because of an error here or in Notion. The message names the error; the next run tries again. |
| `page_not_placed`, `parent_not_shared`, `root_invalid`, `root_unavailable`, `search_incomplete`, `database_unavailable`, `templates_unavailable`, `database_sources`, `database_description` | Pages or databases the integration could not reach completely. Share more with it and run again. |
| `suspected_credential` | A page seems to contain a password or access key. The report names the page and the kind, never the value. Check the page. |

## Limits

- Notion allows about three requests per second. The import keeps to that and waits when Notion asks it to, so a
  large workspace takes a while: every page needs at least two requests, so 10,000 pages take a few hours.
- File links from Notion expire after an hour; the import downloads files at once and fetches a fresh link when one
  has expired.
- The server only connects to the Notion API and to the file hosts it names. Addresses in private networks are refused
  unless `OUTBOUND_ALLOW` names them (see [configuration](configuration.md)).
