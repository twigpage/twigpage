import type { SignedIn } from '../../support/fixtures.ts'
import { addRow, call, createDatabase, option } from '../databases/support.ts'

/** A page with every kind of block, for tests that look at a whole page (printing, barriers, colours). */

const LAST_WORDS = 'These are the last words of the page.'

/** A picture of 600 × 300 pixels with a frame and a diagonal, so that a cut or missing one is seen. */
const PICTURE = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300"><rect x="2" y="2" width="596" height="296" fill="#dbe4ff" stroke="#4263eb" stroke-width="4"/><path d="M0 300 600 0" stroke="#4263eb" stroke-width="3"/><text x="40" y="60" font-size="28" fill="#24272b">A picture</text></svg>`

/** Rows of the database on the page, called "Task number 1" and so on. */
export const ROWS = 30

interface Parts {
  databaseId: string
  /** A list, a board and a timeline of the database. */
  views: string[]
  picture: string
  otherPage: string
}

/** One part of the page: a heading and some twenty blocks. Every part has other words, so they can be told apart. */
function section(i: number, { databaseId, views, picture, otherPage }: Parts): string {
  const special: Record<number, string> = {
    1: `::toc\n\n::child-pages`,
    2: `::database{id="${databaseId}"}`,
    3: `![The caption of the picture](${picture} "picture.png")`,
    4: `::bookmark{url="https://example.com/guide" title="The guide" description="How everything works"}`,
    5: `::unknown{kind="poll" text="A vote from another tool"}`,
    6: `::::columns\n:::column\nLeft column of the page, with a few words in it.\n:::\n:::column\nRight column of the page, with a few words in it.\n:::\n::::`,
    7: `::audio{src="https://example.com/song.mp3" name="song.mp3"}\n\n::video{src="https://example.com/film.mp4" name="film.mp4"}\n\n::file{src="https://example.com/report.docx" name="report.docx"}`,
    ...Object.fromEntries(views.map((view, at) => [8 + at, `::database{id="${databaseId}" view="${view}"}`])),
  }
  return `## Section ${i}

Paragraph ${i}.1 with **bold**, *italic*, ~~struck~~ and \`inline code\`, and a [link ${i}](https://example.com/${i}). The quick brown fox jumps over the lazy dog, again and again, until the line is full and a second one begins.

${special[i] ?? `Paragraph ${i}.2: the quick brown fox jumps over the lazy dog.`}

- First point of ${i}
- Second point of ${i}
  - A point below it

1. First step of ${i}
2. Second step of ${i}

- [x] Finished task ${i}
- [ ] Open task ${i}

> A quote in section ${i}, said by somebody who knows.

### Details of ${i}

> [!${['NOTE', 'TIP', 'WARNING', 'CAUTION'][i % 4]}]
> Callout ${i} with a hint

\`\`\`typescript
export function compute${i}(value: number): number {
  // A long line: ${'it goes on and on '.repeat(8)}end of line ${i}
  return value * ${i}
}
\`\`\`

| Name | Value | Remark |
| --- | --- | --- |
| Row A of ${i} | ${i} | Some words about it |
| Row B of ${i} | ${i * 2} | More words |

:::toggle[Toggle ${i}]
Hidden text of toggle ${i}
:::

The area is $$a_${i}^2 + b^2$$ in total, see [the other page](/p/${otherPage}).

$$
\\sum_{k=1}^{${i}} k = \\frac{${i}(${i}+1)}{2}
$$

\`\`\`mermaid
graph LR
  A${i}[Start ${i}] --> B${i}{Choice ${i}} --> C${i}[End ${i}]
\`\`\`

---`
}

export interface FullPage {
  spaceId: string
  pageId: string
  /** In the last block of the page. */
  lastWords: string
}

export async function fullPage(owner: SignedIn, title: string, sections = 12): Promise<FullPage> {
  const space = await owner.api.createSpace(`${title} ${Math.random().toString(16).slice(2, 8)}`)
  const page = await owner.api.createPage(space.id, title)
  const otherPage = await owner.api.createPage(space.id, 'Another page', { parentId: page.id })
  const db = await createDatabase(owner, space.id, 'Tasks of the team')
  // More rows than fit in the window of a view inside a page.
  for (let i = 1; i <= ROWS; i++)
    await addRow(owner, space.id, db, `Task number ${i}`, {
      Status: option(db, 'Status', i % 2 ? 'In progress' : 'Done'),
      Tags: [option(db, 'Tags', 'Docs')],
      Due: { start: `2026-03-${String((i % 28) + 1).padStart(2, '0')}` },
      Estimate: i,
      Notes: `A longer note about task number ${i}`,
    })
  const views: string[] = []
  for (const type of ['list', 'board', 'timeline'])
    views.push((await call<{ id: string }>(owner, 'POST', `/databases/${db.id}/views`, { name: type, type })).id)
  const ref = await owner.api.upload(page.id, {
    name: 'picture.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(PICTURE),
  })
  const parts = { databaseId: db.id, views, picture: ref, otherPage: otherPage.id }
  const markdown = Array.from({ length: sections }, (_, i) => section(i + 1, parts)).join('\n\n')
  await call(owner, 'POST', `/pages/${page.id}/edits`, {
    operations: [{ op: 'append', markdown: `${markdown}\n\n${LAST_WORDS}` }],
  })
  await owner.api.call('PATCH', `/pages/${page.id}`, { cover: 'gradient:2', icon: '📗' })
  return { spaceId: space.id, pageId: page.id, lastWords: LAST_WORDS }
}
