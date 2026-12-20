/** Sent to clients at the start. Short: models read it with every conversation. */
export const INSTRUCTIONS = `This is a team wiki. Spaces hold a tree of pages; a page can have pages below it. A database is a page whose rows are pages with properties (status, dates, people, …). You see and change only what the person behind your access token may; pages you cannot see behave as if they did not exist. Your changes are marked as made by an agent.

Typical work: search or list_pages to find a page, get_page to read it (long page: format "outline" for its headings, then section for the part you need), edit_page to change its content, create_page for new pages. For databases: get_database for the schema, query_database for rows, update_properties for values of one or many rows. list_notifications shows what is new for the person: mentions, replies, assignments.

Content is Markdown with a few additions:
- Headings, paragraphs, **bold**, *italic*, ~~strike~~, \`code\`, links, lists, > quotes, tables, --- dividers.
- To-dos: "- [ ] open" and "- [x] done". Code blocks with a language: \`\`\`python. Diagrams: \`\`\`mermaid.
- Link to a page: [Title](page:<pageId>). Mention a person: @[Name](user:<userId>). Date: :date[2030-01-31].
- Boxes: ":::callout" … ":::"; foldable: ":::toggle[Label]" … ":::". Children of list items are indented under the item; a line right below an item, without a blank line between, continues its text. Full syntax: docs/markdown.md in the project.
- Text that would otherwise be markup is escaped with a backslash, for example \\*.
- Formulas: $x^2$ in a line, or between lines with only $$. Write every backslash once: $\\alpha$.
- Files: upload_file, then ![Caption](tp-file:<id>) for images or ::file{src="tp-file:<id>" name="report.pdf"}.

Editing safely: get_page (annotated) puts "<!-- block <id> <checksum> -->" before every block. edit_page works on these blocks; replace and delete need the checksum you read. replace keeps nested blocks, replace_text takes inline Markdown, set_cell fills a table cell, add_row and delete_row change rows. If a person changed the block in the meantime, the edit is refused and you get the current blocks: read them, then repeat your edit. Prefer small edits of single blocks over rewriting a page, because people may be editing it at the same time.

Deleting moves pages to the trash, from where restore_page brings them back. Permissions and administration are not available here.`
