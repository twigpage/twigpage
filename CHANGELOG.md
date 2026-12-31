# Changes

What changed for people who run or use Twigpage. Newest first. Steps that an update needs are marked **Update**.

## Unreleased

First version:

- Spaces and a page tree with permissions for people and groups, verified pages, favourites, templates, German and
  English, light and dark.
- Page addresses show the title, for example `/p/team-handbook-0193a5b2-…`: in the address bar, in copied links, in
  mails, in webhooks and in what agents get. Only the id at the end says which page opens. A link with an older title,
  with another title or with none still leads to the page, and the address bar then shows the title of today. Titles
  appear in lower case with the letters a to z, digits and dashes (`ä` as `ae`); a page whose title has none of these
  has the id alone. A link keeps the title the page had when the link was made, and shows it to whoever gets the link.
- Trash that can be searched; only administrators delete for good. Pages that are restored or imported keep their
  restrictions: nobody sees more than before.
- Deleted spaces are hidden from everybody until an administrator restores them as they were, or deletes them for good.
- Cleans up by itself: files nobody uses (the storage bucket must belong to one installation alone), expired sessions
  and tokens, old records of webhooks, imports and publishing. Versions, the trash and the audit log are kept.
- Live editing for several people, with comments, mentions, code, formulas, Mermaid diagrams, files and columns.
  "Saved" appears when the text is written to the database. The words of two people who write at the same place stay
  whole, and go where the caret was just put, also when a change of somebody else arrives in that moment. The caret,
  and the rest of the sentence, stay in the line when somebody else or an agent changes its type, nests, unnests or
  moves it, and go along with the text when somebody splits the line or joins it with another one. Words typed into a
  block that somebody moves go with it; if it was removed, they are kept in a version and their author can copy them.
  Two people who move one block, change its type, nest below it or remove columns at the same moment lose no text and
  no image, and the line is there once, with the words of both, unless both wrote in it and changed it while they were
  offline. An image that is selected stays selected, and no other one instead, when somebody else moves or changes it.
  A tab opened before an update no longer deletes blocks or text whose type or formatting it does not know. A change
  that nests blocks deeper than a page allows is refused with a notice, so no change can make a page impossible to
  open. The name of somebody else shows at their caret for as long as they write, and two seconds longer; before, it
  came only when their caret moved or the mouse rested on it. A person has the same colour everywhere: at the caret,
  in comments, in lists of people and in the cells of a database.
- Version history with named versions, comparison and restore. The history and the comments of a page stand in a
  panel at the right edge of the window, as high as the window; before, the panel stood beside the text, in the middle
  of a wide screen. Beside a panel and in a narrow window the page no longer reaches a few pixels past the edge, and a
  picture or video that somebody made wide is shown as wide as the text at most, where it was cut off on a phone.
- What somebody types is not lost without notice: text that could not be saved is offered for copying, also after a
  lost connection, a restored version or a change of somebody else. Lists such as permissions are never overwritten
  with an old state. The small window of a comment, a formula in a line or a cell that somebody writes in stays in
  view when others push its place out of the window; a click beside a formula keeps what was typed, Escape gives it up.
- Databases with table, board, list, gallery, calendar and timeline; relations, rollups, sub-items, templates, CSV.
  A board or a grouped table shows the group of the rows without a value only while there are such rows; the options
  keep their columns when they are empty, unless empty groups are hidden. In a table, columns for dates and people
  start wide enough for a range of two dates and for two names; a cell that cannot show all of its value shows it
  when the mouse rests on it, and chips that do not fit fade out at the edge. A click on the tab of another view
  switches to it; only the tab that is open shows its menu. A date pasted into a cell is read by the rules of an
  import, with times in one's own time zone: seconds stay, `Jänner` and `Maerz` are months, and an impossible time or
  day such as `23:59:60` or 30 February is left out instead of refused by the server. A pasted name in quotes, such as
  `"Red, dark"`, is one option, person or page, as in a conversion; a pasted name that matches an option exactly takes
  that option before one that differs only in case. Agents get the filter operators of a property in the order of the
  menu. A filter that only one person sees leaves out a condition the server would refuse, such as a day that does not
  exist, instead of failing as a whole.
- Full-text search in German and English; exact hits come before similar titles. A question whose words are not all
  on any page finds the pages with the words that say most, marked "Not all words found" with the missing words. Links
  to pages show in snippets as "↗" and the title, if the reader may see that page; a code is marked only where it is
  whole.
- Printing and saving as PDF from the browser, for single pages.
- The audit log names for every entry the IP address the request came from and the time to the second. Behind a
  reverse proxy set `TRUST_PROXY`, or every entry names the proxy. What the server does by itself has no address. The
  addresses are kept as long as the entries (see [docs/operation.md](docs/operation.md)). Every entry keeps the name
  of what it is about as it was then, pages by their title, so it still says what it was about after a rename or a
  deletion; details such as the names in a list of permissions or the name before a rename show below the entry.
  Moving a page to the trash and restoring it, and creating and changing a space, are recorded too. What one action
  writes is listed in the order it happened.
- Sign-in through OpenID Connect; groups from the provider.
- HTTP API, MCP server for agents, service accounts, webhooks. Agents can read only the headings of a long page with the
  size of each section, then only the section they need. They can add at the end of a heading's section, also named by
  its text, add and remove table rows, and move nested blocks to the top level; their answers name links that lead
  nowhere and edits that changed nothing, and show blocks as stored, also when people typed into them at that moment. A
  refused cell change says what the cell holds. A call that changes nothing because its input is not enough is an error.
- Publishing as a static site into a folder or through SFTP, updated on every change; link-only pages stay out of
  navigation and search. A new site asks search engines to stay away and gives pages addresses of title and id, such
  as `Getting-started-0123…cdef`; the new placeholder `{title}` keeps the case of the title. The id can be the only key
  of an address, so that old links survive a new title (see the publishing guide). A new SFTP site with a key made by
  Twigpage waits for *Publish now*, so that nobody is told about a failure before the key is on the server. The list
  of sites shows how the last run went. Long words and addresses wrap on phones, coloured blocks have some room around
  their text, browsers no longer ask for a missing `/favicon.ico`, Gantt charts keep readable text, and notes about
  diagrams name the page. A page's share dialog says "Last attempt" for a run that failed, not "Last published". The
  compose file passes on `OUTBOUND_ALLOW`, for SFTP servers in your own network. The nginx example of the publishing
  guide sends an address with a slash at its end on to the page and answers for a folder with the site's 404 page.
  Folders that removed files leave empty are removed from the target, so a site that is deleted with its files, or
  moved to another target, leaves nothing behind.
- Scripts for backup and restore of the database and the files (`deploy/backup.sh`, `deploy/restore.sh`), also onto a
  new server. **Update:** copy both scripts again. The older ones left the files out without saying so when
  `BACKUP_DIR` or the folder given to `restore.sh` was an absolute path; `restore.sh` stopped on a new server before
  the app started, and took a backup whose files were missing. A backup that failed now says so, and `restore.sh`
  refuses it.
- Optional traces and metrics for an OpenTelemetry collector.
- Import from another wiki product.
- Licence: GNU Affero General Public License, version 3. The sign-in page and the settings link the source code
  (`SOURCE_URL`) and the licences of the packages in the build; the image carries both files in `/app`.
