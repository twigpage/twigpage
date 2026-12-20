import { parsePageRef } from '@twigpage/schema'
import { beforeAll, describe, expect, test } from 'vitest'
import { type ImportBlock, inlineText, walkBlocks } from '../../src/common/blocks.ts'
import type { MemoryPage, MemoryTarget } from '../../src/common/memory-target.ts'
import type { ImportResult } from '../../src/notion/importer.ts'
import type { FakeApi } from './fake-api.ts'
import { newTarget, run } from './helpers.ts'
import { buildWorkspace, IDS, USERS } from './workspace.ts'

const ALICE = '0b5a6b4e-0000-4000-8000-000000000001'

let api: FakeApi
let target: MemoryTarget
let result: ImportResult

beforeAll(async () => {
  api = buildWorkspace()
  target = newTarget()
  result = await run(api, target)
})

const page = (title: string): MemoryPage => {
  const found = [...target.pages.values()].filter((p) => p.title === title)
  expect(found, title).toHaveLength(1)
  return found[0]!
}
const blocks = (title: string): ImportBlock[] => {
  const out: ImportBlock[] = []
  walkBlocks(page(title).content, (b) => out.push(b))
  return out
}
const problem = (kind: string) => result.problems.find((p) => p.kind === kind)
const property = (database: string, name: string) => {
  const found = target.propertiesOf(page(database).id).find((p) => p.name === name)
  expect(found, `${database}.${name}`).toBeDefined()
  return found!
}
const value = (row: string, database: string, name: string) => page(row).values[property(database, name).id]

describe('a complete import into memory', () => {
  test('counts what it carried over', () => {
    expect(result.counts).toMatchObject({ pages: 8, databases: 7, rows: 58, relations: expect.any(Number) })
    expect(result.counts.blocks).toBeGreaterThan(100)
    expect(result.counts.files).toBeGreaterThanOrEqual(8)
    expect(result.counts.relations).toBeGreaterThan(100)
  })

  test('builds the tree: pages, child pages inside blocks, databases, rows, pages below rows', () => {
    const handbook = page('Team handbook')
    expect(handbook.parentId).toBeNull()
    expect(page('Guide').parentId).toBe(handbook.id)
    expect(page('Hidden page').parentId).toBe(page('Guide').id)
    expect(page('Tasks').kind).toBe('database')
    expect(page('Tasks').parentId).toBe(handbook.id)
    expect(page('Task 3').parentId).toBe(page('Tasks').id)
    expect(page('Meeting minutes').parentId).toBe(page('Project 0').id)
    expect(page('Lost page').parentId).toBeNull()
    expect(problem('parent_not_shared')?.examples[0]?.text).toContain('Lost page')
    // Child pages are placed in the order in which the content shows them.
    const order = target.children(handbook.id).map((p) => p.title)
    expect(order.indexOf('Guide')).toBeLessThan(order.indexOf('Tasks'))
    expect(order.indexOf('Tasks')).toBeLessThan(order.indexOf('Projects'))
  })

  test('a database with several data sources becomes a page with one database each', () => {
    const container = page('Requests')
    expect(container.kind).toBe('page')
    expect(target.children(container.id).map((p) => [p.title, p.kind])).toEqual([
      ['Incoming', 'database'],
      ['Handled', 'database'],
    ])
    expect(problem('database_sources')).toBeDefined()
  })

  test('keeps source ids, times and people where they exist here', () => {
    const handbook = page('Team handbook')
    expect(handbook.sourceId).toBe(IDS.handbook)
    expect(handbook.sourceUrl).toContain(IDS.handbook.replaceAll('-', ''))
    expect(handbook.createdAt).toBe(api.pages.get(IDS.handbook)!.created_time)
    expect(handbook.createdBy).toBe(ALICE)
    // The last editor has no account here.
    expect(handbook.updatedBy).toBeNull()
    expect(
      problem('person_not_found')
        ?.examples.map((e) => e.text)
        .join(),
    ).toContain('Bob Example')
  })

  test('icons and covers: emoji, uploaded and custom ones', () => {
    expect(page('Team handbook').icon).toBe('📘')
    expect(page('Team handbook').cover).toMatch(/^tp-file:/)
    expect(page('Guide').icon).toMatch(/^tp-file:/)
    const iconFile = target.files.get(page('Guide').icon!.slice('tp-file:'.length))!
    expect(iconFile.pageId).toBe(page('Guide').id)
    expect(iconFile.name).toBe('guide.png')
  })

  test('maps headings, colours, toggles nested three deep, lists and to-dos', () => {
    const all = blocks('Team handbook')
    const heading = all.find((b) => b.type === 'heading' && inlineText(b.content) === 'Coloured toggle heading')!
    expect(heading.props).toMatchObject({ level: 2, isToggleable: true, backgroundColor: 'red' })
    const level3 = all.find((b) => inlineText(b.content) === 'Level three')!
    expect(level3.type).toBe('toggleListItem')
    expect(level3.children?.[0]?.content).toEqual([{ type: 'text', text: 'Deep text', styles: {} }])
    expect(heading.children?.[0]?.children?.[0]?.children?.[0]).toBe(level3)
    expect(all.find((b) => inlineText(b.content) === 'Smallest heading')?.props).toMatchObject({ level: 4 })
    expect(all.find((b) => inlineText(b.content) === 'Third step')?.props).toMatchObject({ start: 3 })
    expect(problem('list_format')).toBeDefined()
    expect(all.find((b) => inlineText(b.content) === 'Done item')?.props).toMatchObject({ checked: true })
    expect(all.find((b) => inlineText(b.content) === 'Open item')?.props).toMatchObject({
      checked: false,
      textColor: 'green',
    })
    expect(all.find((b) => inlineText(b.content) === 'Nested point')?.type).toBe('bulletListItem')
  })

  test('keeps text styles, colours, inline formulas, mentions and dates', () => {
    const styled = blocks('Team handbook').find((b) => inlineText(b.content).startsWith('Bold'))!
    expect(styled.content).toEqual([
      { type: 'text', text: 'Bold ', styles: { bold: true } },
      { type: 'text', text: 'italic ', styles: { italic: true } },
      { type: 'text', text: 'struck ', styles: { strike: true } },
      { type: 'text', text: 'underlined ', styles: { underline: true } },
      { type: 'text', text: 'code ', styles: { code: true } },
      { type: 'text', text: 'red ', styles: { textColor: 'red' } },
      { type: 'text', text: 'marked ', styles: { backgroundColor: 'yellow' } },
      {
        type: 'link',
        href: 'https://example.com/docs',
        content: [{ type: 'text', text: 'external link', styles: {} }],
      },
    ])
    const mentions = blocks('Team handbook').find(
      (b) => Array.isArray(b.content) && b.content.some((c) => c.type === 'userMention'),
    )!
    const content = mentions.content as Exclude<ImportBlock['content'], string | undefined>
    expect(content).toContainEqual({ type: 'userMention', props: { userId: ALICE } })
    expect(inlineText(content)).toContain('@Bob Example')
    expect(inlineText(content)).toContain('@Unknown person')
    expect(content).toContainEqual({ type: 'pageMention', props: { pageId: page('Guide').id, blockId: '' } })
    expect(content).toContainEqual({ type: 'pageMention', props: { pageId: page('Tasks').id, blockId: '' } })
    expect(content).toContainEqual({ type: 'dateMention', props: { date: '2030-02-01', end: '2030-02-03' } })
    expect(content).toContainEqual({ type: 'inlineMath', props: { source: 'E = mc^2' } })
    expect(problem('template_mention')).toBeDefined()
    expect(problem('unsupported_mention')?.examples[0]?.text).toContain('future_mention')
  })

  test('converts every address form of links to imported pages and blocks', () => {
    const linkBlock = blocks('Team handbook').find((b) => inlineText(b.content).startsWith('form 0'))!
    const hrefs = (linkBlock.content as { type: string; href?: string }[])
      .filter((c) => c.type === 'link')
      .map((c) => c.href!)
    const refs = hrefs.map((href) => parsePageRef(href))
    expect(refs.every((r) => r !== null)).toBe(true)
    const guide = page('Guide').id
    expect(refs).toContainEqual({ pageId: guide, blockId: null })
    expect(refs).toContainEqual({ pageId: guide, blockId: IDS.guideTarget })
    expect(refs).toContainEqual({ pageId: page('Tasks').id, blockId: null })
    // The linked block keeps its source id, so the link points to it.
    expect(blocks('Guide').some((b) => b.id === IDS.guideTarget)).toBe(true)
    // A link to a page found only later through the content was converted in the last pass.
    const back = blocks('Hidden page').flatMap((b) => (Array.isArray(b.content) ? b.content : []))
    expect(back).toContainEqual({
      type: 'link',
      href: `tp-page:${guide}`,
      content: [{ type: 'text', text: 'Guide', styles: {} }],
    })
    expect(problem('link_outside_import')?.count).toBe(1)
  })

  test('callouts, quotes, code, Mermaid, formulas, raw HTML as text', () => {
    const all = blocks('Team handbook')
    expect(all.find((b) => inlineText(b.content) === 'Callout with emoji')?.props).toEqual({
      icon: '⚠️',
      textColor: 'default',
      backgroundColor: 'yellow',
    })
    const native = all.find((b) => inlineText(b.content) === 'Callout with native icon')!
    expect(native.children?.[0]?.content).toEqual([{ type: 'text', text: 'Callout child', styles: {} }])
    expect(problem('callout_icon')?.count).toBe(2)
    expect(all.find((b) => inlineText(b.content) === 'A quote')?.children).toHaveLength(1)
    const code = all.find((b) => b.type === 'codeBlock' && String(b.content).includes('answer'))!
    expect(code.props).toEqual({ language: 'javascript' })
    expect(all[all.indexOf(code) + 1]?.content).toEqual([
      { type: 'text', text: 'Example script', styles: { italic: true } },
    ])
    expect(all.find((b) => b.type === 'mermaid')?.content).toBe('graph TD\n  A --> B')
    expect(all.find((b) => b.type === 'math')?.content).toBe('\\int_0^1 x^2 \\, dx')
    const html = all.find((b) => b.type === 'codeBlock' && String(b.content).includes('<script>'))!
    expect(html.props).toEqual({ language: 'html' })
    const pasted = all.find((b) => inlineText(b.content).includes('Pasted raw HTML'))!
    expect(pasted.content).toEqual([
      { type: 'text', text: '<b>Pasted raw HTML</b><img src=x onerror=alert(3)>', styles: {} },
    ])
    expect(all.find((b) => String(b.content) === 'contract C {}')?.props).toEqual({ language: 'text' })
  })

  test('tables keep headers and merged cells', () => {
    const table = blocks('Team handbook').find((b) => b.type === 'table')!
    const content = table.content as Extract<ImportBlock['content'], { type: 'tableContent' }>
    expect(content.headerRows).toBe(1)
    expect(content.headerCols).toBe(1)
    expect(content.rows.map((r) => r.cells.length)).toEqual([3, 2, 1])
    expect(content.rows[1]!.cells[1]!.props).toEqual({ colspan: 2, rowspan: 2 })
    expect(content.rows[0]!.cells[0]!.content).toEqual([{ type: 'text', text: 'r0c0', styles: { bold: true } }])
  })

  test('columns keep their ratios; nested and single columns dissolve', () => {
    const list = blocks('Team handbook').find((b) => b.type === 'columnList')!
    expect(list.children?.map((c) => c.props?.['width'])).toEqual([0.5, 0.25, 0.25])
    const left = list.children![0]!.children!.map((b) => inlineText(b.content))
    expect(left).toEqual(['Left column', 'Nested left', 'Nested right'])
    expect(problem('nested_columns')).toBeDefined()
    expect(blocks('Team handbook').some((b) => inlineText(b.content) === 'Only column')).toBe(true)
    expect(blocks('Team handbook').filter((b) => b.type === 'columnList')).toHaveLength(1)
  })

  test('files are stored; links to other sites stay; videos from other sites become link cards', () => {
    const all = blocks('Team handbook')
    const photo = all.find((b) => b.type === 'image' && b.props?.['caption'] === 'A photo')!
    const fileId = String(photo.props!['url']).slice('tp-file:'.length)
    expect(target.files.get(fileId)).toMatchObject({
      name: 'photo.png',
      mime: 'image/png',
      pageId: page('Team handbook').id,
    })
    expect(target.files.get(fileId)!.body.byteLength).toBe(2048)
    expect(all.find((b) => b.type === 'image' && String(b.props?.['url']).startsWith('https://'))?.props?.['url']).toBe(
      'https://example.com/picture.png',
    )
    expect(all.find((b) => b.type === 'video')?.props?.['url']).toMatch(/^tp-file:/)
    expect(all.find((b) => b.type === 'audio')?.props?.['url']).toBe('https://example.com/sound.mp3')
    expect(all.filter((b) => b.type === 'file').map((b) => b.props?.['name'])).toEqual(['Manual.pdf', 'report.pdf'])
    expect(
      all.find((b) => b.type === 'bookmark' && b.props?.['url'] === 'https://video.example.com/watch?v=abc'),
    ).toBeDefined()
    expect(
      all.find((b) => b.type === 'bookmark' && b.props?.['url'] === 'https://example.com/bookmark')?.props,
    ).toMatchObject({
      description: 'Saved for later',
    })
    expect(problem('embed')).toBeDefined()
  })

  test('child pages and inline databases stay at their place; linked views are reported', () => {
    const all = blocks('Team handbook')
    const toggle = all.find((b) => inlineText(b.content) === 'Toggle holding a child page')!
    expect(toggle.children?.[0]?.content).toEqual([
      { type: 'pageMention', props: { pageId: page('Guide').id, blockId: '' } },
    ])
    expect(all.find((b) => b.type === 'databaseView')?.props).toEqual({ databaseId: page('Tasks').id, viewId: '' })
    expect(
      all.some(
        (b) =>
          Array.isArray(b.content) &&
          b.content.some((c) => c.type === 'pageMention' && c.props['pageId'] === page('Projects').id),
      ),
    ).toBe(true)
    const linked = all.find((b) => b.type === 'unknown' && b.props?.['kind'] === 'child_database')!
    expect(linked.props?.['text']).toContain('Linked view of tasks')
    expect(problem('linked_database')).toBeDefined()
  })

  test('synced blocks become copies with their own ids; loops and missing originals are reported', () => {
    const all = blocks('Team handbook')
    const copies = all.filter((b) => inlineText(b.content) === 'Synced original text')
    expect(copies).toHaveLength(2)
    expect(new Set(copies.map((b) => b.id)).size).toBe(2)
    expect(problem('synced_block_unavailable')).toBeDefined()
    const loops = blocks('Synced loops')
    expect(loops.filter((b) => inlineText(b.content) === 'Loop A').length).toBeGreaterThanOrEqual(2)
    expect(loops.some((b) => b.type === 'unknown' && b.props?.['kind'] === 'synced_block')).toBe(true)
    expect(problem('synced_block_loop')).toBeDefined()
    const ids = loops.map((b) => b.id).filter(Boolean)
    expect(new Set(ids).size).toBe(ids.length)
  })

  test('tabs, templates, meeting notes and unknown blocks leave nothing out silently', () => {
    const all = blocks('Team handbook')
    const texts = all.map((b) => inlineText(b.content))
    expect(texts).toEqual(expect.arrayContaining(['First tab', 'First tab content', 'Second tab content']))
    expect(texts).toEqual(
      expect.arrayContaining(['New meeting', 'Agenda', 'Weekly sync', 'Summary of the meeting', 'Note one']),
    )
    const unknown = all.filter((b) => b.type === 'unknown').map((b) => b.props?.['kind'])
    expect(unknown).toEqual(expect.arrayContaining(['form', 'custom_block', 'future_block_type']))
    const future = all.find((b) => b.props?.['kind'] === 'future_block_type')!
    expect(JSON.parse(String(future.props?.['data']))).toMatchObject({
      type: 'future_block_type',
      future_block_type: { something: 'new' },
    })
    expect(texts).toContain('Child of an unknown block')
    expect(problem('unsupported_block')?.count).toBeGreaterThanOrEqual(3)
    expect(problem('breadcrumb')).toBeDefined()
    expect(problem('tabs')).toBeDefined()
  })

  test('every source block shows up in the content or in the report', () => {
    const types = new Set<string>()
    const collect = (list: { type: string; kids?: unknown[] }[]) => {
      for (const b of list) {
        types.add(b.type)
        if (b.kids) collect(b.kids as never)
      }
    }
    for (const list of api.content.values()) collect(list as never)
    const reported = new Set(result.problems.map((p) => p.kind))
    const written = new Set<string>()
    for (const p of target.pages.values()) walkBlocks(p.content, (b) => written.add(b.type))
    const mapped: Record<string, string> = {
      paragraph: 'paragraph',
      heading_1: 'heading',
      heading_4: 'heading',
      bulleted_list_item: 'bulletListItem',
      numbered_list_item: 'numberedListItem',
      to_do: 'checkListItem',
      toggle: 'toggleListItem',
      quote: 'quote',
      callout: 'callout',
      code: 'codeBlock',
      equation: 'math',
      divider: 'divider',
      table_of_contents: 'tableOfContents',
      table: 'table',
      column_list: 'columnList',
      image: 'image',
      video: 'video',
      audio: 'audio',
      file: 'file',
      bookmark: 'bookmark',
      child_database: 'databaseView',
    }
    for (const [from, to] of Object.entries(mapped)) {
      expect(types.has(from), from).toBe(true)
      expect(written.has(to), to).toBe(true)
    }
    for (const kind of ['breadcrumb', 'tabs', 'template_button', 'meeting_notes', 'embed', 'unsupported_block'])
      expect(reported.has(kind), kind).toBe(true)
  })

  test('maps database properties, with 23 status options in three groups', () => {
    const status = property('Tasks', 'Status')
    expect(status.definition.type).toBe('status')
    const config = (status.definition as Extract<typeof status.definition, { type: 'status' }>).config
    expect(config.options).toHaveLength(23)
    const groups = config.options.map((o) => o.group)
    expect(groups.filter((g) => g === 'todo')).toHaveLength(7)
    expect(groups.filter((g) => g === 'in_progress')).toHaveLength(9)
    expect(groups.filter((g) => g === 'done')).toHaveLength(7)
    expect(config.options.find((o) => o.id === config.defaultOptionId)?.name).toBe('Not started')
    expect(target.propertiesOf(page('Projects').id).map((p) => [p.name, p.definition.type])).toEqual(
      expect.arrayContaining([
        ['Owner', 'person'],
        ['Attachments', 'files'],
        ['Timeline', 'date'],
        ['Website', 'url'],
        ['Contact', 'email'],
        ['Phone', 'phone'],
        ['Active', 'checkbox'],
        ['Tags', 'multi_select'],
        ['ID', 'unique_id'],
        ['Created', 'created_time'],
        ['Created by', 'created_by'],
        ['Edited', 'edited_time'],
        ['Edited by', 'edited_by'],
        ['Tasks', 'relation'],
        ['Task count', 'rollup'],
        ['Total estimate', 'rollup'],
        ['Vendor', 'text'],
      ]),
    )
    expect(property('Projects', 'Timeline').definition).toEqual({
      type: 'date',
      config: { withTime: false, withEnd: true },
    })
    expect(property('Tasks', 'Due').definition).toEqual({ type: 'date', config: { withTime: true, withEnd: false } })
    expect(property('Projects', 'ID').definition).toEqual({ type: 'unique_id', config: { prefix: 'PRJ' } })
    expect(page('Project 2').rowNumber).toBe(3)
  })

  test('two-way relations exist once with their inverse; sub-items and dependencies get their roles', () => {
    const tasks = property('Projects', 'Tasks')
    const project = property('Tasks', 'Project')
    expect(tasks.definition).toMatchObject({
      type: 'relation',
      config: { databaseId: page('Tasks').id, inverseId: project.id },
    })
    expect(project.definition).toMatchObject({
      type: 'relation',
      config: { databaseId: page('Projects').id, inverseId: tasks.id },
    })
    expect(property('Tasks', 'Parent item').definition).toMatchObject({ config: { role: 'parent' } })
    expect(property('Tasks', 'Blocked by').definition).toMatchObject({ config: { role: 'blocked_by' } })
    // Thirty links: more than the 25 a page answer holds.
    const blockedBy = target.relations.get(`${page('Task 1').id} ${property('Tasks', 'Blocked by').id}`)
    expect(blockedBy).toHaveLength(30)
    const projectTasks = target.relations.get(`${page('Project 0').id} ${tasks.id}`)
    expect(projectTasks).toHaveLength(8)
    // Only one side of each two-way relation is written.
    expect(target.relations.has(`${page('Task 0').id} ${project.id}`)).toBe(false)
  })

  test('rollups are rebuilt where possible; formulas and others become reported snapshots', () => {
    expect(property('Projects', 'Task count').definition).toEqual({
      type: 'rollup',
      config: { relationId: property('Projects', 'Tasks').id, propertyId: 'title', function: 'count' },
    })
    expect(property('Projects', 'Total estimate').definition).toMatchObject({
      config: { propertyId: property('Tasks', 'Estimate').id, function: 'sum' },
    })
    expect(property('Tasks', 'Project name').definition).toMatchObject({
      type: 'rollup',
      config: { relationId: property('Tasks', 'Project').id, function: 'show_original' },
    })
    expect(property('Tasks', 'Score').definition.type).toBe('number')
    expect(property('Tasks', 'Label').definition.type).toBe('text')
    expect(property('Tasks', 'Due soon').definition.type).toBe('date')
    expect(property('Tasks', 'Large').definition.type).toBe('checkbox')
    expect(value('Task 4', 'Tasks', 'Score')).toBe(8)
    expect(value('Task 4', 'Tasks', 'Label')).toBe('Task 4!')
    expect(value('Task 4', 'Tasks', 'Due soon')).toEqual({ start: '2030-01-04T10:00:00.000Z', end: null })
    expect(value('Task 6', 'Tasks', 'Large')).toBe(true)
    expect(value('Project 1', 'Projects', 'Vendor')).toMatch(/^https:\/\//)
    expect(property('Tasks', 'Score').description).toContain('prop("Estimate") * 2')
    expect(
      problem('property_snapshot')
        ?.examples.map((e) => e.text)
        .join('\n'),
    ).toContain('formula')
    expect(target.propertiesOf(page('Tasks').id).some((p) => p.name === 'Start')).toBe(false)
    expect(problem('property_skipped')?.examples[0]?.text).toContain('Start')
  })

  test('values: options, people by email only, names as text, files, dates', () => {
    const status = property('Tasks', 'Status').definition as { config: { options: { id: string; name: string }[] } }
    const statusOf = (title: string) =>
      status.config.options.find((o) => o.id === value(title, 'Tasks', 'Status'))?.name
    expect(statusOf('Task 7')).toBe('In progress')
    expect(value('Task 0', 'Tasks', 'Assignees')).toEqual([ALICE])
    expect(value('Task 1', 'Tasks', 'Assignees')).toEqual([])
    expect(value('Task 1', 'Tasks', 'Assignees (names)')).toBe('Bob Example')
    expect(value('Project 0', 'Projects', 'Owner')).toEqual([ALICE])
    expect(value('Project 0', 'Projects', 'Owner (names)')).toBe('Bob Example, Engineering')
    const attachments = value('Project 0', 'Projects', 'Attachments') as string[]
    expect(attachments).toHaveLength(1)
    expect(target.files.get(attachments[0]!)?.name).toBe('brief.pdf')
    expect(
      problem('external_file')
        ?.examples.map((e) => e.text)
        .join(),
    ).toContain('elsewhere.pdf')
    expect(value('Project 0', 'Projects', 'Timeline')).toEqual({ start: '2030-03-01', end: '2030-04-01' })
    expect(value('Project 0', 'Projects', 'Website')).toBe('https://example.com')
    expect(value('Project 1', 'Projects', 'Active')).toBe(false)
    expect(value('Task 0', 'Tasks', 'Due')).toEqual({ start: '2030-05-01T09:30:00.000+02:00', end: null })
  })

  test('a wide database: empty and duplicate-looking names, places, unknown types, unknown options', () => {
    const names = target.propertiesOf(page('Inventory').id).map((p) => p.name)
    expect(names).toHaveLength(59)
    expect(names).toContain('Untitled property')
    expect(names).toContain('Owner')
    expect(names).toContain('owner (2)')
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length)
    expect(problem('property_renamed')?.count).toBe(2)
    expect(value('Item 1', 'Inventory', 'Untitled property')).toBe('Value of the nameless property')
    expect(value('Item 1', 'Inventory', 'owner (2)')).toBe('Second owner')
    expect(value('Item 1', 'Inventory', 'Location')).toBe('Office, Example Street 1, 52.5, 13.4')
    expect(value('Item 1', 'Inventory', 'Future')).toContain('generated')
    expect(value('Item 1', 'Inventory', 'Field 3')).toHaveLength(1)
    expect(problem('option_missing')?.examples[0]?.text).toContain('Removed option')
    expect(value('Item 1', 'Inventory', 'Field 9 (names)')).toBe('Unknown person, Helper integration')
    expect(property('Inventory', 'Field 1').definition).toEqual({
      type: 'number',
      config: { format: 'percent', decimals: null },
    })
  })

  test('wikis: verification and self-relations', () => {
    expect(page('Knowledge base article 0').verification).toEqual({
      state: 'verified',
      verifiedBy: ALICE,
      verifiedAt: '2029-12-01T00:00:00.000Z',
      expiresAt: '2030-03-01T00:00:00.000Z',
    })
    expect(page('Runbooks article 1').verification).toMatchObject({ state: 'expired', verifiedBy: null })
    expect(page('Runbooks article 2').verification).toMatchObject({ state: 'unverified' })
    expect(target.propertiesOf(page('Runbooks').id).some((p) => p.name === 'Verification')).toBe(false)
    const related = property('Knowledge base', 'Related pages')
    expect(related.definition).toMatchObject({ config: { databaseId: page('Knowledge base').id, inverseId: null } })
    expect(target.relations.get(`${page('Knowledge base article 0').id} ${related.id}`)).toHaveLength(2)
  })

  test('templates become template rows; the default one is the default', () => {
    const bug = page('Bug report')
    expect(bug).toMatchObject({ kind: 'row', template: true, parentId: page('Tasks').id })
    expect(inlineText(bug.content[0]?.content)).toBe('Steps to reproduce')
    expect(page('Tasks').defaultTemplateId).toBe(bug.id)
    expect(page('Feature request').template).toBe(true)
  })

  test('row content is imported', () => {
    expect(inlineText(page('Task 2').content[0]?.content)).toBe('Details of task 2')
    expect(inlineText(page('Knowledge base article 2').content[0]?.content)).toBe('Article 2 of Knowledge base')
  })

  test('suspected credentials are reported by page and kind, never with the value', () => {
    const found = problem('suspected_credential')!
    const onSecrets = found.examples.filter((e) => e.pageId === page('Server notes').id).map((e) => e.text)
    expect(onSecrets.join('\n')).toMatch(/private key/)
    expect(onSecrets.join('\n')).toMatch(/password/)
    expect(onSecrets.join('\n')).toMatch(/cloud access key/)
    expect(onSecrets.join('\n')).toMatch(/password in address/)
    const report = JSON.stringify(result.problems)
    for (const secret of ['hunter2', 'AKIAABCDEF', 'ghp_abc', 'pa55word', 'b3BlbnNzaC1rZXk'])
      expect(report).not.toContain(secret)
    expect(found.examples.some((e) => e.pageId === page('Team handbook').id)).toBe(false)
  })

  test('every problem points to a page or a source address, and the users are as invented', () => {
    for (const summary of result.problems)
      for (const example of summary.examples) expect(example.pageId ?? example.sourceUrl ?? summary.kind).toBeTruthy()
    expect(USERS.alice.person.email).toMatch(/example\.com$/)
  })
})
