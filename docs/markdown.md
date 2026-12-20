# Markdown in Twigpage

Pages can be read and written as Markdown (API, MCP, import). Standard Markdown (CommonMark and GitHub Flavored
Markdown) is used wherever it exists. Everything else uses a small set of **directives**: `:name[label]{attrs}` within
text, `::name[label]{attrs}` on a line of its own, and `:::name[label]{attrs}` … `:::` around blocks. Reading a page
and writing it back keeps it unchanged, apart from block ids.

## Standard Markdown

| Block | Markdown |
|---|---|
| Heading 1–6 | `# Title` … `###### Title` |
| Paragraph | Text. A line ending in `\` is a line break. |
| Bullet, numbered, to-do list | `- item`, `1. item` (another first number sets the start), `- [ ] open` / `- [x] done`. Indent children under the item. |
| Quote | `> text`; further `>` paragraphs are children of the quote |
| Code | ```` ```python ```` … ```` ``` ```` |
| Mermaid diagram | ```` ```mermaid ```` … ```` ``` ```` |
| Math block (LaTeX) | `$$` on its own line, the formula, `$$` |
| Divider | `---` |
| Table | GitHub table; alignment via `:-:` and `--:` |
| Image | `![caption](tp-file:<file id> "file name")`, optionally followed by `{width=320 align=center}` |

Inline: `**bold**`, `*italic*`, `~~strike~~`, `` `code` ``, `<u>underline</u>`, `[text](https://example.com)`,
formula `$x^2$`.

### Formulas

Formulas are LaTeX, between `$` within a line or between two lines `$$`. Every backslash is kept and written once:
`$25\,\text{cm}$`, `$\{1, 2\}$`. `$$x^2$$` within a line, `\(x^2\)`, and `\[` and `\]` on lines of their own are
read as well.

A dollar sign opens a formula only if no letter or digit stands before it and no space after it, and closes one only if
no space stands before it and no digit after it. So amounts like `$5 and $10`, `US$5` or `5$` stay text. Write `\$`
where a dollar sign would still be taken for a formula. In a Markdown table, `|` within a formula is written `\|`, as
everywhere in a cell; the LaTeX command `\|` is `\\|` there (or `\Vert`).

The text of a link and the caption of an image or file hold plain text: a formula stays there as it was written.

## Twigpage syntax

```markdown
:::callout{icon="⚠️" background=yellow}
Callout text. Further paragraphs and blocks are its children.
:::

:::toggle[Click to open]
Hidden content.
:::

:::toggle[Toggle heading]{level=2}
Content of a heading that folds.
:::

::::columns
:::column{width=2}
Left column, twice as wide.
:::

:::column
Right column.
:::
::::

::toc
::child-pages
::database[Tasks]{id=<database id> view=<view id>}
::bookmark{url="https://example.com" title="Example" description="A page"}
::video[Caption]{src=tp-file:<file id> name=clip.mp4 width=480}
::audio[Caption]{src=tp-file:<file id> name=talk.mp3}
::file[Caption]{src=tp-file:<file id> name=report.pdf}
```

| What | Markdown |
|---|---|
| Link to a page | `[Title](page:<page id>)`, to a block: `[Title](page:<page id>#<block id>)` |
| Mention a person | `@[Name](user:<user id>)` |
| Date | `:date[2030-01-31]`, a range: `:date[2030-01-31]{end=2030-02-02}` |
| Coloured text | `:color[text]{text=red background=yellow}` |
| Formula where dollars do not work | `:math[ x]`, for example with a space at the start or end; `:math{source="…"}` for any source |
| Block colour and alignment | `{align=center text=red background=yellow}` at the start of a paragraph, heading, list item or quote |
| Table cell colour and alignment | `{background=yellow align=right}` at the start of the cell |
| Table header row/column | `::table{header-rows=0 header-cols=1}` on the line before the table (one header row is the default) |
| Children of a paragraph, heading, code block, … | `:::indent` … `:::` right after the block |
| Empty paragraph | `<br>` on a line of its own |
| Unsupported imported content | `::unknown{kind=… text=…}` |

Notes:

- Colours: `default`, `gray`, `brown`, `red`, `orange`, `yellow`, `green`, `blue`, `purple`, `pink`. Alignment: `left`,
  `center`, `right`, `justify`. Attribute values with spaces or special characters go in double quotes.
- A container that holds other containers needs more colons than they have (`::::columns` around `:::column`).
- Tables with merged cells are written as HTML (`<table>`, `<td colspan="2">`), with Markdown inside the cells.
- When reading, the page's own ids in `<!-- block <id> <checksum> -->` comments are ignored; any HTML comment is.
- Characters are escaped with `\` only where they would be read as markup: a paragraph that begins with `1. May` is
  written as `1\. May`, and text in stars as `\*text\*`, but `9.5`, `08:00`, `[A3-001]`, `snake_case` and `5 * 3` stay as
  they are. Leading and trailing spaces are written as `&#32;`.

## Lenient reading

Markdown written by people or language models is accepted as well:

- Loose lists, setext headings (`===`), indented code, reference links, and footnotes (kept as `[1]` text, also when
  nothing refers to them).
- GitHub alerts (`> [!NOTE]`, `> [!WARNING]`, …) and admonitions (`:::note`, `:::tip`, `:::warning`, …) become callouts.
- `<details>` with a `<summary>` becomes a toggle, with a heading in the summary (`<summary><h2>…`) a toggle heading.
  `:::details` is another name for `:::toggle`.
- The title of a toggle or callout can also be an attribute: `:::toggle{title="Click to open"}`, or `label="…"`.
- `<b>`, `<i>`, `<u>`, `<s>`, `<code>`, `<br>` and `<a href>` work; other HTML tags are reduced to their text.
- Bare `https://` addresses become links; `www.example.com` without `https://` stays text.

Reading never fails; what cannot be understood stays as text. What is left out, such as an unknown attribute, an
`<img>` tag or the definition of an address that no link uses, is reported: `markdownToBlocks(markdown, { onWarning })`
calls `onWarning` with one sentence for each case.
