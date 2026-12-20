import type {
  Database,
  DataSource,
  Icon,
  Page,
  Parent,
  PropertySchema,
  RichText,
  UserRef,
} from '../../src/notion/types.ts'
import { FakeApi, type StoredBlock, sid } from './fake-api.ts'

/**
 * An invented workspace that uses every block, text and property type of the API, in the shapes a large real one has:
 * nested toggles, coloured headings, callouts, columns, tables, synced blocks (with a loop), databases with many status
 * options, relations, rollups, formulas, a wide database with awkward property names, wikis with verification,
 * templates, files with expiring links, and a page with pasted credentials. Names and data are made up.
 */

const plain = (
  content: string,
  extra: Partial<RichText['annotations']> = {},
  link: string | null = null,
): RichText => ({
  type: 'text',
  text: { content, link: link ? { url: link } : null },
  annotations: {
    bold: false,
    italic: false,
    strikethrough: false,
    underline: false,
    code: false,
    color: 'default',
    ...extra,
  },
  plain_text: content,
  href: link,
})
export const rt = (content: string, extra: Partial<RichText['annotations']> = {}, link: string | null = null) => [
  plain(content, extra, link),
]
const mention = (mentionValue: Record<string, unknown>, text: string, href: string | null = null): RichText => ({
  type: 'mention',
  mention: mentionValue as RichText['mention'],
  annotations: plain('').annotations,
  plain_text: text,
  href,
})
const compact = (id: string) => id.replaceAll('-', '')

export const USERS = {
  alice: {
    object: 'user',
    id: sid('user:alice'),
    type: 'person',
    name: 'Alice Example',
    person: { email: 'alice@example.com' },
  },
  bob: {
    object: 'user',
    id: sid('user:bob'),
    type: 'person',
    name: 'Bob Example',
    person: { email: 'bob@example.com' },
  },
  nameless: { object: 'user', id: sid('user:nameless'), type: 'person', name: null, person: {} },
  bot: { object: 'user', id: sid('user:bot'), type: 'bot', name: 'Helper integration' },
} satisfies Record<string, UserRef>

export const IDS = {
  handbook: sid('page:handbook'),
  guide: sid('page:guide'),
  guideTarget: sid('block:guide-target'),
  secrets: sid('page:secrets'),
  hidden: sid('page:hidden'),
  orphan: sid('page:orphan'),
  synced: sid('page:synced'),
  big: sid('page:big'),
  underRow: sid('page:under-row'),
  projectsDb: sid('db:projects'),
  projects: sid('ds:projects'),
  tasksDb: sid('db:tasks'),
  tasks: sid('ds:tasks'),
  wideDb: sid('db:wide'),
  wide: sid('ds:wide'),
  wikiDb: sid('db:wiki'),
  wiki: sid('ds:wiki'),
  wiki2Db: sid('db:wiki2'),
  wiki2: sid('ds:wiki2'),
  multiDb: sid('db:multi'),
  multiA: sid('ds:multi-a'),
  multiB: sid('ds:multi-b'),
  outside: sid('ds:outside'),
  linkedView: sid('db:linked-view'),
  syncOriginal: sid('block:sync-original'),
  gallery: sid('page:gallery'),
  loopA: sid('block:loop-a'),
  loopB: sid('block:loop-b'),
}

export interface WorkspaceOptions {
  /** Rows of the task database. */
  tasks?: number
  /** Adds a page with this many blocks. */
  bigPage?: number
  /** Extra plain properties of the task database (text, number, select, date, checkbox, in turn), for load runs. */
  taskExtras?: number
  /** Adds a page with this many child pages, which share this many small images, for load runs. */
  gallery?: { pages: number; images: number }
}

export function buildWorkspace(options: WorkspaceOptions = {}): FakeApi {
  const api = new FakeApi()
  for (const user of Object.values(USERS)) api.users.set(user.id, user)
  let counter = 0
  const block = (
    type: string,
    value: Record<string, unknown> = {},
    kids: StoredBlock[] = [],
    id?: string,
  ): StoredBlock => ({
    object: 'block',
    id: id ?? sid(`block:auto:${counter++}`),
    type,
    [type]: value,
    has_children: kids.length > 0,
    created_time: '2029-01-01T00:00:00.000Z',
    last_edited_time: '2029-01-01T00:00:00.000Z',
    in_trash: false,
    kids,
  })
  const text = (
    type: string,
    content: RichText[],
    extra: Record<string, unknown> = {},
    kids: StoredBlock[] = [],
    id?: string,
  ) => block(type, { rich_text: content, color: 'default', ...extra }, kids, id)
  const file = (key: string, bytes = 64) => {
    api.files.set(key, new Uint8Array(bytes).fill(key.length % 256))
    return { type: 'file', file: { url: `key:${key}`, expiry_time: '2030-01-01T01:00:00.000Z' } }
  }
  const page = (
    id: string,
    title: string,
    parent: Parent,
    extra: Partial<Page> = {},
    blocks: StoredBlock[] = [],
  ): Page => {
    const created = api.tick()
    const p: Page = {
      object: 'page',
      id,
      created_time: created,
      last_edited_time: created,
      created_by: { object: 'user', id: USERS.alice.id },
      last_edited_by: { object: 'user', id: USERS.bob.id },
      icon: null,
      cover: null,
      parent,
      in_trash: false,
      properties: { title: { id: 'title', type: 'title', title: rt(title) } },
      url: `https://www.notion.so/${title.replaceAll(' ', '-')}-${compact(id)}`,
      ...extra,
    }
    api.pages.set(id, p)
    api.content.set(id, blocks)
    return p
  }

  // Pages ------------------------------------------------------------------------------------------------------------
  const guideLinkForms = [
    `/Guide-${compact(IDS.guide)}`,
    `https://www.notion.so/acme-example/Guide-${compact(IDS.guide)}?pvs=4`,
    `https://app.notion.com/p/${compact(IDS.guide)}#${compact(IDS.guideTarget)}`,
    `https://www.notion.so/${IDS.guide}`,
    `https://www.notion.so/${compact(IDS.tasksDb)}?v=${compact(sid('view:1'))}`,
    `https://www.notion.so/${compact(IDS.handbook)}?p=${compact(IDS.guide)}&pm=s`,
  ]
  const toggleChildInToggle = sid('block:toggle-holder')
  const handbookBlocks: StoredBlock[] = [
    text('heading_1', rt('Team handbook'), { color: 'blue' }),
    text('heading_2', rt('Coloured toggle heading'), { is_toggleable: true, color: 'red_background' }, [
      text('toggle', rt('Level one'), {}, [
        text('toggle', rt('Level two'), {}, [
          text('toggle', rt('Level three'), {}, [text('paragraph', rt('Deep text'))]),
        ]),
      ]),
    ]),
    text('heading_3', rt('Small heading')),
    text('heading_4', rt('Smallest heading')),
    text('paragraph', [
      plain('Bold ', { bold: true }),
      plain('italic ', { italic: true }),
      plain('struck ', { strikethrough: true }),
      plain('underlined ', { underline: true }),
      plain('code ', { code: true }),
      plain('red ', { color: 'red' }),
      plain('marked ', { color: 'yellow_background' }),
      plain('external link', {}, 'https://example.com/docs'),
    ]),
    text(
      'paragraph',
      guideLinkForms.map((href, i) => plain(`form ${i} `, {}, href)),
    ),
    text('paragraph', [
      mention({ type: 'user', user: { object: 'user', id: USERS.alice.id } }, '@Alice Example'),
      plain(' and '),
      mention({ type: 'user', user: { object: 'user', id: USERS.bob.id } }, '@Bob Example'),
      plain(' and '),
      mention({ type: 'user', user: { object: 'user', id: USERS.nameless.id } }, '@Anonymous'),
      plain(' see '),
      mention({ type: 'page', page: { id: IDS.guide } }, 'Guide', `https://www.notion.so/${compact(IDS.guide)}`),
      plain(' and '),
      mention({ type: 'database', database: { id: IDS.tasksDb } }, 'Tasks'),
      plain(' due '),
      mention(
        { type: 'date', date: { start: '2030-02-01', end: '2030-02-03', time_zone: null } },
        '2030-02-01 → 2030-02-03',
      ),
      mention(
        { type: 'link_preview', link_preview: { url: 'https://example.com/preview' } },
        'https://example.com/preview',
      ),
      mention(
        {
          type: 'template_mention',
          template_mention: { type: 'template_mention_date', template_mention_date: 'today' },
        },
        '@Today',
      ),
      mention(
        { type: 'custom_emoji', custom_emoji: { id: sid('emoji:1'), name: 'party', url: 'key:emoji.png' } },
        ':party:',
      ),
      mention(
        { type: 'link_mention', link_mention: { href: 'https://example.com/article', title: 'An article' } },
        'An article',
      ),
      mention({ type: 'future_mention', future_mention: {} }, 'something new'),
      {
        type: 'equation',
        equation: { expression: 'E = mc^2' },
        plain_text: 'E = mc^2',
        href: null,
        annotations: plain('').annotations,
      },
    ]),
    text('bulleted_list_item', rt('First point'), {}, [text('bulleted_list_item', rt('Nested point'))]),
    text('numbered_list_item', rt('Third step'), { list_start_index: 3, list_format: 'letters' }),
    text('numbered_list_item', rt('Fourth step')),
    text('to_do', rt('Done item'), { checked: true }),
    text('to_do', rt('Open item'), { checked: false, color: 'green' }),
    text('quote', rt('A quote'), { color: 'gray' }, [text('paragraph', rt('Inside the quote'))]),
    text('callout', rt('Callout with emoji'), { icon: { type: 'emoji', emoji: '⚠️' }, color: 'yellow_background' }),
    text('callout', rt('Callout with custom emoji'), {
      icon: {
        type: 'custom_emoji',
        custom_emoji: { id: sid('emoji:2'), name: 'logo', url: 'https://example.com/logo.png' },
      },
      color: 'gray_background',
    }),
    text(
      'callout',
      rt('Callout with native icon'),
      { icon: { type: 'icon', icon: { name: 'pizza', color: 'blue' } }, color: 'red' },
      [text('paragraph', rt('Callout child'))],
    ),
    text('code', rt('const answer = 42\nconsole.log(answer)'), {
      language: 'javascript',
      caption: rt('Example script'),
    }),
    text('code', rt('graph TD\n  A --> B'), { language: 'mermaid' }),
    text('code', rt('<div onclick="alert(1)"><script>alert(2)</script></div>'), { language: 'html' }),
    text('code', rt('int x = 1;'), { language: 'java/c/c++/c#' }),
    text('code', rt('contract C {}'), { language: 'solidity' }),
    text('paragraph', rt('<b>Pasted raw HTML</b><img src=x onerror=alert(3)>')),
    block('equation', { expression: '\\int_0^1 x^2 \\, dx' }),
    block('divider'),
    block('table_of_contents', { color: 'default' }),
    block('breadcrumb'),
    block(
      'table',
      {
        table_width: 3,
        has_column_header: true,
        has_row_header: true,
        merged_cells: [{ row_index: 1, column_index: 1, row_span: 2, column_span: 2 }],
      },
      [0, 1, 2].map((r) =>
        block('table_row', { cells: [0, 1, 2].map((c) => rt(`r${r}c${c}`, c === 0 ? { bold: true } : {})) }),
      ),
    ),
    block('column_list', {}, [
      block('column', { width_ratio: 0.5 }, [
        text('paragraph', rt('Left column')),
        block('column_list', {}, [
          block('column', {}, [text('paragraph', rt('Nested left'))]),
          block('column', {}, [text('paragraph', rt('Nested right'))]),
        ]),
      ]),
      block('column', { width_ratio: 0.25 }, [text('paragraph', rt('Middle column'))]),
      block('column', { width_ratio: 0.25 }, [block('image', { ...file('diagram.png'), caption: rt('In a column') })]),
    ]),
    block('column_list', {}, [block('column', {}, [text('paragraph', rt('Only column'))])]),
    block('image', { ...file('photo.png', 2048), caption: rt('A photo') }),
    block('image', { type: 'external', external: { url: 'https://example.com/picture.png' }, caption: [] }),
    block('video', { ...file('clip.mp4', 512), caption: [] }),
    block('video', { type: 'external', external: { url: 'https://video.example.com/watch?v=abc' }, caption: [] }),
    block('audio', { type: 'external', external: { url: 'https://example.com/sound.mp3' }, caption: [] }),
    block('file', { ...file('manual.pdf', 300), name: 'Manual.pdf', caption: rt('The manual') }),
    block('pdf', { ...file('report.pdf', 200), caption: [] }),
    block('bookmark', { url: 'https://example.com/bookmark', caption: rt('Saved for later') }),
    block('link_preview', { url: 'https://example.com/preview-card' }),
    block('embed', { url: 'https://example.com/embedded' }),
    text(
      'toggle',
      rt('Toggle holding a child page'),
      {},
      [block('child_page', { title: 'Guide' }, [], IDS.guide)],
      toggleChildInToggle,
    ),
    block('child_database', { title: 'Tasks' }, [], IDS.tasksDb),
    block('child_database', { title: 'Projects' }, [], IDS.projectsDb),
    block('child_database', { title: 'Linked view of tasks' }, [], IDS.linkedView),
    block('link_to_page', { type: 'page_id', page_id: IDS.guide }),
    block('synced_block', { synced_from: null }, [text('paragraph', rt('Synced original text'))], IDS.syncOriginal),
    { ...block('synced_block', { synced_from: { type: 'block_id', block_id: IDS.syncOriginal } }), has_children: true },
    {
      ...block('synced_block', { synced_from: { type: 'block_id', block_id: sid('block:not-shared') } }),
      has_children: true,
    },
    text('template', rt('New meeting'), {}, [text('paragraph', rt('Agenda'))]),
    block('tab', {}, [
      text('paragraph', rt('First tab'), {}, [text('paragraph', rt('First tab content'))]),
      text('paragraph', rt('Second tab'), {}, [text('paragraph', rt('Second tab content'))]),
    ]),
    block('meeting_notes', {
      title: rt('Weekly sync'),
      status: 'notes_ready',
      children: { summary_block_id: sid('block:summary'), notes_block_id: sid('block:notes') },
    }),
    block('unsupported', { block_type: 'form' }),
    block('custom_block', { title: 'Widget', definition_id: sid('definition:1'), data_sources: [] }),
    block('future_block_type', { something: 'new' }, [text('paragraph', rt('Child of an unknown block'))]),
  ]
  page(
    IDS.handbook,
    'Team handbook',
    { type: 'workspace', workspace: true },
    {
      icon: { type: 'emoji', emoji: '📘' },
      cover: file('cover.png') as Page['cover'],
    },
    handbookBlocks,
  )
  // Blocks the meeting notes point to live outside the normal tree.
  api.content.set(sid('block:summary'), [text('paragraph', rt('Summary of the meeting'))])
  api.content.set(sid('block:notes'), [text('bulleted_list_item', rt('Note one'))])

  api.files.set('guide-emoji.png', new Uint8Array(32).fill(7))
  api.files.set('emoji.png', new Uint8Array(32).fill(8))
  page(
    IDS.guide,
    'Guide',
    { type: 'block_id', block_id: toggleChildInToggle },
    {
      icon: {
        type: 'custom_emoji',
        custom_emoji: { id: sid('emoji:3'), name: 'guide', url: 'key:guide-emoji.png' },
      } as Icon,
    },
    [
      text('heading_2', rt('Target section'), {}, [], IDS.guideTarget),
      text('paragraph', [
        plain('Back to the '),
        plain('handbook', {}, `https://www.notion.so/${compact(IDS.handbook)}`),
      ]),
      text('paragraph', [
        plain('A link to a page outside', {}, `https://www.notion.so/${compact(sid('page:never-shared'))}`),
      ]),
      block('child_page', { title: 'Hidden page' }, [], IDS.hidden),
    ],
  )
  page(IDS.hidden, 'Hidden page', { type: 'page_id', page_id: IDS.guide }, {}, [
    text('paragraph', [plain('Found through the content only. '), plain('Guide', {}, `/Guide-${compact(IDS.guide)}`)]),
  ])
  api.hiddenFromSearch.add(IDS.hidden)
  page(IDS.secrets, 'Server notes', { type: 'page_id', page_id: IDS.handbook }, {}, [
    text('paragraph', rt('password: hunter2isweak')),
    text(
      'code',
      rt('-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----'),
      { language: 'text' },
    ),
    text('paragraph', rt('Key AKIAABCDEFGHIJKLMNOP and ghp_abcdefghijklmnopqrstuvwxyz0123456789')),
    text('paragraph', rt('postgres://app:pa55word@db.example.com/app')),
    text('paragraph', rt('Password: <your password>')),
  ])
  page(IDS.orphan, 'Lost page', { type: 'page_id', page_id: sid('page:not-shared-parent') }, {}, [
    text('paragraph', rt('Orphan')),
  ])
  page(IDS.synced, 'Synced loops', { type: 'page_id', page_id: IDS.handbook }, {}, [
    block(
      'synced_block',
      { synced_from: null },
      [
        text('paragraph', rt('Loop A')),
        { ...block('synced_block', { synced_from: { type: 'block_id', block_id: IDS.loopB } }), has_children: true },
      ],
      IDS.loopA,
    ),
    block(
      'synced_block',
      { synced_from: null },
      [
        text('paragraph', rt('Loop B')),
        { ...block('synced_block', { synced_from: { type: 'block_id', block_id: IDS.loopA } }), has_children: true },
      ],
      IDS.loopB,
    ),
  ])
  api.unshared.add(sid('block:not-shared'))
  if (options.bigPage) {
    const many: StoredBlock[] = []
    for (let i = 0; i < options.bigPage; i++)
      many.push(text(i % 50 === 0 ? 'heading_2' : 'paragraph', rt(`Line ${i} of a long page`)))
    page(IDS.big, 'Long page', { type: 'page_id', page_id: IDS.handbook }, {}, many)
  }
  if (options.gallery) {
    const { pages, images } = options.gallery
    page(IDS.gallery, 'Gallery', { type: 'page_id', page_id: IDS.handbook })
    for (let p = 0; p < pages; p++) {
      const blocks: StoredBlock[] = [text('paragraph', rt(`Pictures, part ${p}`))]
      for (let i = p; i < images; i += pages)
        blocks.push(block('image', { ...file(`gallery-${i}.png`, 200 + (i % 50)), caption: rt(`Picture ${i}`) }))
      page(sid(`page:gallery:${p}`), `Gallery ${p}`, { type: 'page_id', page_id: IDS.gallery }, {}, blocks)
    }
  }

  // Databases --------------------------------------------------------------------------------------------------------
  const database = (
    id: string,
    title: string,
    parent: Parent,
    sources: { id: string; name: string }[],
    inline: boolean,
    extra: Partial<Database> = {},
  ) => {
    const time = api.tick()
    api.databases.set(id, {
      object: 'database',
      id,
      title: rt(title),
      description: [],
      icon: { type: 'emoji', emoji: '🗂️' },
      cover: null,
      parent,
      is_inline: inline,
      in_trash: false,
      data_sources: sources,
      created_time: time,
      last_edited_time: time,
      created_by: { object: 'user', id: USERS.alice.id },
      last_edited_by: { object: 'user', id: USERS.alice.id },
      ...extra,
    })
  }
  const source = (id: string, databaseId: string, title: string, properties: PropertySchema[]) => {
    const time = api.tick()
    const ds: DataSource = {
      object: 'data_source',
      id,
      title: rt(title),
      description: [],
      icon: null,
      parent: { type: 'database_id', database_id: databaseId },
      properties: Object.fromEntries(properties.map((p) => [p.name, p])),
      created_time: time,
      last_edited_time: time,
      in_trash: false,
    }
    api.dataSources.set(id, ds)
    return ds
  }
  const prop = (id: string, name: string, type: string, config: Record<string, unknown> = {}): PropertySchema => ({
    id,
    name,
    type,
    description: null,
    [type]: config,
  })
  const row = (
    dataSource: string,
    id: string,
    title: string,
    values: Record<string, unknown>,
    blocks: StoredBlock[] = [],
  ) => {
    const ds = api.dataSources.get(dataSource)!
    const properties: Page['properties'] = {}
    for (const p of Object.values(ds.properties)) {
      if (p.type === 'title') properties[p.name] = { id: p.id, type: 'title', title: rt(title) }
      else if (p.name in values) properties[p.name] = { id: p.id, type: p.type, [p.type]: values[p.name] }
      else properties[p.name] = { id: p.id, type: p.type, [p.type]: emptyValue(p.type) }
      if (p.type === 'relation') properties[p.name]!['has_more'] = false
    }
    return page(
      id,
      title,
      {
        type: 'data_source_id',
        data_source_id: dataSource,
        database_id: (ds.parent as { database_id: string }).database_id,
      },
      { properties },
      blocks,
    )
  }

  // 23 status options in three groups, as a large ticket database has.
  const statusNames = [
    'Backlog',
    'Idea',
    'Triage',
    'Planned',
    'Ready',
    'Not started',
    'Waiting', // to do
    'In progress',
    'In review',
    'Testing',
    'Blocked',
    'Deploying',
    'Feedback',
    'Rework',
    'Paused',
    'Escalated', // in progress
    'Done',
    'Released',
    'Closed',
    "Won't do",
    'Duplicate',
    'Archived',
    'Cancelled', // complete
  ]
  const statusOptions = statusNames.map((name, i) => ({
    id: `st${i}`,
    name,
    color: ['gray', 'blue', 'green'][i < 7 ? 0 : i < 16 ? 1 : 2],
  }))
  const groups = [
    { id: 'g1', name: 'To-do', color: 'gray', option_ids: statusOptions.slice(0, 7).map((o) => o.id) },
    { id: 'g2', name: 'In progress', color: 'blue', option_ids: statusOptions.slice(7, 16).map((o) => o.id) },
    { id: 'g3', name: 'Complete', color: 'green', option_ids: statusOptions.slice(16).map((o) => o.id) },
  ]

  database(
    IDS.projectsDb,
    'Projects',
    { type: 'page_id', page_id: IDS.handbook },
    [{ id: IDS.projects, name: 'Projects' }],
    false,
  )
  database(IDS.tasksDb, 'Tasks', { type: 'page_id', page_id: IDS.handbook }, [{ id: IDS.tasks, name: 'Tasks' }], true)
  source(IDS.projects, IDS.projectsDb, 'Projects', [
    prop('title', 'Name', 'title'),
    prop('pst', 'Status', 'status', {
      options: statusOptions.slice(0, 3),
      groups: [{ id: 'g', name: 'To-do', color: 'gray', option_ids: ['st0', 'st1', 'st2'] }],
      default_option: 'Backlog',
    }),
    prop('ptk', 'Tasks', 'relation', {
      data_source_id: IDS.tasks,
      database_id: IDS.tasksDb,
      type: 'dual_property',
      dual_property: { synced_property_id: 'tpr', synced_property_name: 'Project' },
    }),
    prop('pcn', 'Task count', 'rollup', {
      relation_property_id: 'ptk',
      relation_property_name: 'Tasks',
      rollup_property_id: 'title',
      rollup_property_name: 'Name',
      function: 'count',
    }),
    prop('psm', 'Total estimate', 'rollup', {
      relation_property_id: 'ptk',
      relation_property_name: 'Tasks',
      rollup_property_id: 'test',
      rollup_property_name: 'Estimate',
      function: 'sum',
    }),
    prop('pow', 'Owner', 'people'),
    prop('pfl', 'Attachments', 'files'),
    prop('pdt', 'Timeline', 'date'),
    prop('pur', 'Website', 'url'),
    prop('pem', 'Contact', 'email'),
    prop('pph', 'Phone', 'phone_number'),
    prop('pck', 'Active', 'checkbox'),
    prop('ptg', 'Tags', 'multi_select', {
      options: [
        { id: 'a', name: 'Internal', color: 'blue' },
        { id: 'b', name: 'Customer', color: 'red' },
      ],
    }),
    prop('pid', 'ID', 'unique_id', { prefix: 'PRJ' }),
    prop('pct', 'Created', 'created_time'),
    prop('pcb', 'Created by', 'created_by'),
    prop('pet', 'Edited', 'last_edited_time'),
    prop('peb', 'Edited by', 'last_edited_by'),
    prop('pou', 'Vendor', 'relation', {
      data_source_id: IDS.outside,
      database_id: sid('db:outside'),
      type: 'single_property',
      single_property: {},
    }),
  ])
  const extraKinds = ['rich_text', 'number', 'select', 'date', 'checkbox'] as const
  const extraTypes = Array.from({ length: options.taskExtras ?? 0 }, (_, n) => extraKinds[n % extraKinds.length]!)
  const extraOptions = ['Low', 'Middle', 'High'].map((name, n) => ({ id: `xo${n}`, name, color: 'gray' }))
  const extraValue = (type: string, i: number): unknown => {
    if (type === 'rich_text') return rt(`Note ${i}`)
    if (type === 'number') return i
    if (type === 'select') return extraOptions[i % 3]
    if (type === 'date')
      return { start: `2030-02-${String((i % 28) + 1).padStart(2, '0')}`, end: null, time_zone: null }
    return i % 2 === 0
  }
  source(IDS.tasks, IDS.tasksDb, 'Tasks', [
    prop('title', 'Task', 'title'),
    prop('tst', 'Status', 'status', { options: statusOptions, groups, default_option: 'Not started' }),
    prop('tpr', 'Project', 'relation', {
      data_source_id: IDS.projects,
      database_id: IDS.projectsDb,
      type: 'dual_property',
      dual_property: { synced_property_id: 'ptk', synced_property_name: 'Tasks' },
    }),
    prop('tpa', 'Parent item', 'relation', {
      data_source_id: IDS.tasks,
      database_id: IDS.tasksDb,
      type: 'dual_property',
      dual_property: { synced_property_id: 'tsu', synced_property_name: 'Sub-item' },
    }),
    prop('tsu', 'Sub-item', 'relation', {
      data_source_id: IDS.tasks,
      database_id: IDS.tasksDb,
      type: 'dual_property',
      dual_property: { synced_property_id: 'tpa', synced_property_name: 'Parent item' },
    }),
    prop('tbb', 'Blocked by', 'relation', {
      data_source_id: IDS.tasks,
      database_id: IDS.tasksDb,
      type: 'dual_property',
      dual_property: { synced_property_id: 'tbl', synced_property_name: 'Blocking' },
    }),
    prop('tbl', 'Blocking', 'relation', {
      data_source_id: IDS.tasks,
      database_id: IDS.tasksDb,
      type: 'dual_property',
      dual_property: { synced_property_id: 'tbb', synced_property_name: 'Blocked by' },
    }),
    prop('test', 'Estimate', 'number', { format: 'number' }),
    prop('tpn', 'Project name', 'rollup', {
      relation_property_id: 'tpr',
      relation_property_name: 'Project',
      rollup_property_id: 'title',
      rollup_property_name: 'Name',
      function: 'show_original',
    }),
    prop('tfn', 'Score', 'formula', { expression: 'prop("Estimate") * 2' }),
    prop('tfs', 'Label', 'formula', { expression: 'concat(prop("Task"), "!")' }),
    prop('tfd', 'Due soon', 'formula', { expression: 'dateAdd(now(), 3, "days")' }),
    prop('tfb', 'Large', 'formula', { expression: 'prop("Estimate") > 5' }),
    prop('tas', 'Assignees', 'people'),
    prop('tdu', 'Due', 'date'),
    prop('tbt', 'Start', 'button'),
    ...extraTypes.map((type, n) =>
      prop(`tx${n}`, `Extra ${n}`, type, type === 'select' ? { options: extraOptions } : {}),
    ),
  ])
  const projectIds = [0, 1, 2, 3, 4].map((i) => sid(`row:project:${i}`))
  const taskCount = options.tasks ?? 40
  const taskIds = Array.from({ length: taskCount }, (_, i) => sid(`row:task:${i}`))
  projectIds.forEach((id, i) => {
    const tasksOfProject = taskIds.filter((_, t) => t % 5 === i)
    row(
      IDS.projects,
      id,
      `Project ${i}`,
      {
        Status: statusOptions[i % 3],
        Tasks: tasksOfProject.map((t) => ({ id: t })),
        'Task count': { type: 'number', number: tasksOfProject.length, function: 'count' },
        'Total estimate': { type: 'number', number: tasksOfProject.length * 2, function: 'sum' },
        Owner:
          i === 0
            ? [USERS.alice, USERS.bob, { object: 'group', id: sid('group:1'), name: 'Engineering' }]
            : [USERS.alice],
        Attachments:
          i === 0
            ? [
                { name: 'brief.pdf', ...file(`brief-${i}.pdf`, 100) },
                { name: 'Elsewhere', type: 'external', external: { url: 'https://example.com/elsewhere.pdf' } },
              ]
            : [],
        Timeline: { start: '2030-03-01', end: '2030-04-01', time_zone: null },
        Website: 'https://example.com',
        Contact: 'team@example.com',
        Phone: '+1 555 0100',
        Active: i % 2 === 0,
        Tags: [{ id: 'a', name: 'Internal', color: 'blue' }],
        ID: { prefix: 'PRJ', number: i + 1 },
        Vendor: [{ id: sid('row:outside:1') }],
      },
      i === 0 ? [text('paragraph', rt('Project zero notes'))] : [],
    )
  })
  taskIds.forEach((id, i) => {
    const project = projectIds[i % 5]!
    row(
      IDS.tasks,
      id,
      `Task ${i}`,
      {
        Status: statusOptions[i % statusOptions.length],
        Project: [{ id: project }],
        'Parent item': i > 0 && i % 10 !== 0 ? [{ id: taskIds[i - (i % 10)]! }] : [],
        'Sub-item': i % 10 === 0 ? taskIds.slice(i + 1, i + 10).map((t) => ({ id: t })) : [],
        // One task depends on thirty others: more than a page answer holds.
        'Blocked by': i === 1 ? taskIds.filter((_, t) => t > 1 && t < 32).map((t) => ({ id: t })) : [],
        Blocking: i > 1 && i < 32 ? [{ id: taskIds[1]! }] : [],
        Estimate: i % 7,
        'Project name': {
          type: 'array',
          array: [{ type: 'title', title: rt(`Project ${i % 5}`) }],
          function: 'show_original',
        },
        Score: { type: 'number', number: (i % 7) * 2 },
        Label: { type: 'string', string: `Task ${i}!` },
        'Due soon': { type: 'date', date: { start: '2030-01-04T10:00:00.000Z', end: null } },
        Large: { type: 'boolean', boolean: i % 7 > 5 },
        Assignees: i % 3 === 0 ? [USERS.alice] : i % 3 === 1 ? [USERS.bob] : [],
        Due: i % 4 === 0 ? { start: '2030-05-01T09:30:00.000+02:00', end: null, time_zone: null } : null,
        ...Object.fromEntries(extraTypes.map((type, n) => [`Extra ${n}`, extraValue(type, i + n)])),
      },
      i < 3 ? [text('paragraph', rt(`Details of task ${i}`))] : [],
    )
  })
  const templateA = sid('template:bug')
  const templateB = sid('template:feature')
  row(IDS.tasks, templateA, 'Bug report', { Status: statusOptions[0] }, [text('heading_2', rt('Steps to reproduce'))])
  row(IDS.tasks, templateB, 'Feature request', { Status: statusOptions[0] }, [text('heading_2', rt('Motivation'))])
  // Templates are no rows: neither the search nor the query returns them.
  for (const id of [templateA, templateB]) api.templatePages.add(id)
  api.templates.set(IDS.tasks, [
    { id: templateA, name: 'Bug report', is_default: true },
    { id: templateB, name: 'Feature request', is_default: false },
  ])
  page(IDS.underRow, 'Meeting minutes', { type: 'page_id', page_id: projectIds[0]! }, {}, [
    text('paragraph', rt('Below a row')),
  ])

  // A database with 60 properties, with an empty name and names that only differ in case or spaces.
  database(
    IDS.wideDb,
    'Inventory',
    { type: 'page_id', page_id: IDS.handbook },
    [{ id: IDS.wide, name: 'Inventory' }],
    false,
  )
  const wideProps: PropertySchema[] = [prop('title', 'Item', 'title')]
  const kinds = [
    'rich_text',
    'number',
    'select',
    'multi_select',
    'date',
    'checkbox',
    'url',
    'email',
    'phone_number',
    'people',
  ]
  for (let i = 0; wideProps.length < 54; i++) {
    const kind = kinds[i % kinds.length]!
    wideProps.push(
      prop(
        `w${i}`,
        `Field ${i}`,
        kind,
        kind.includes('select')
          ? {
              options: [
                { id: `o${i}`, name: `Option ${i}`, color: 'purple' },
                { id: `e${i}`, name: ' ', color: 'default' },
              ],
            }
          : kind === 'number'
            ? { format: i % 3 === 0 ? 'yen' : 'percent' }
            : {},
      ),
    )
  }
  wideProps.push(prop('wem', '', 'rich_text'))
  wideProps.push(prop('ws1', 'Owner', 'rich_text'))
  wideProps.push(prop('ws2', 'owner ', 'rich_text'))
  wideProps.push(prop('wpl', 'Location', 'place'))
  wideProps.push(prop('wbt', 'Order', 'button'))
  wideProps.push(prop('wfx', 'Future', 'ai_summary', { anything: true }))
  source(IDS.wide, IDS.wideDb, 'Inventory', wideProps)
  for (let i = 0; i < 3; i++)
    row(IDS.wide, sid(`row:wide:${i}`), `Item ${i}`, {
      'Field 0': rt(`Text ${i}`),
      'Field 1': i * 1.5,
      'Field 2': { id: 'o2', name: 'Option 2', color: 'purple' },
      'Field 3': [
        { id: 'o3', name: 'Option 3', color: 'purple' },
        { id: 'unknown', name: 'Removed option', color: 'red' },
      ],
      '': rt('Value of the nameless property'),
      Owner: rt('First owner'),
      'owner ': rt('Second owner'),
      Location: {
        lat: 52.5,
        lon: 13.4,
        name: 'Office',
        address: 'Example Street 1',
        aws_place_id: null,
        google_place_id: null,
      },
      Future: { summary: 'generated' },
      'Field 9': [USERS.nameless, USERS.bot],
    })

  // Two wikis: verification and a self-relation, one of them inside the other.
  for (const [dbId, dsId, title, parent] of [
    [IDS.wikiDb, IDS.wiki, 'Knowledge base', { type: 'page_id', page_id: IDS.handbook }],
    [IDS.wiki2Db, IDS.wiki2, 'Runbooks', { type: 'page_id', page_id: IDS.handbook }],
  ] as const) {
    database(dbId, title, parent, [{ id: dsId, name: title }], false, { database_type: 'wiki' } as Partial<Database>)
    source(dsId, dbId, title, [
      prop('title', 'Page', 'title'),
      prop('vrf', 'Verification', 'verification'),
      prop('own', 'Owner', 'people'),
      prop('rel', 'Related pages', 'relation', {
        data_source_id: dsId,
        database_id: dbId,
        type: 'single_property',
        single_property: {},
      }),
      prop('tag', 'Tags', 'multi_select', { options: [{ id: 'x', name: 'How-to', color: 'green' }] }),
    ])
    const ids = [0, 1, 2].map((i) => sid(`row:${dsId}:${i}`))
    for (const [i, id] of ids.entries())
      row(
        dsId,
        id,
        `${title} article ${i}`,
        {
          Verification:
            i === 0
              ? {
                  state: 'verified',
                  verified_by: { object: 'user', id: USERS.alice.id },
                  date: { start: '2029-12-01T00:00:00.000Z', end: '2030-03-01T00:00:00.000Z', time_zone: null },
                }
              : i === 1
                ? {
                    state: 'expired',
                    verified_by: { object: 'user', id: USERS.bob.id },
                    date: { start: '2029-01-01T00:00:00.000Z', end: '2029-02-01T00:00:00.000Z', time_zone: null },
                  }
                : { state: 'unverified', verified_by: null, date: null },
          Owner: [USERS.alice],
          'Related pages': ids.filter((other) => other !== id).map((other) => ({ id: other })),
          Tags: [{ id: 'x', name: 'How-to', color: 'green' }],
        },
        [text('paragraph', rt(`Article ${i} of ${title}`))],
      )
  }

  // A database with two data sources.
  database(
    IDS.multiDb,
    'Requests',
    { type: 'page_id', page_id: IDS.handbook },
    [
      { id: IDS.multiA, name: 'Incoming' },
      { id: IDS.multiB, name: 'Handled' },
    ],
    false,
  )
  for (const [id, name] of [
    [IDS.multiA, 'Incoming'],
    [IDS.multiB, 'Handled'],
  ] as const) {
    source(id, IDS.multiDb, name, [
      prop('title', 'Request', 'title'),
      prop('prio', 'Priority', 'select', { options: [{ id: 'h', name: 'High', color: 'red' }] }),
    ])
    row(id, sid(`row:${id}:0`), `${name} request`, { Priority: { id: 'h', name: 'High', color: 'red' } })
  }

  return api
}

function emptyValue(type: string): unknown {
  switch (type) {
    case 'rich_text':
    case 'multi_select':
    case 'people':
    case 'files':
    case 'relation':
      return []
    case 'checkbox':
      return false
    case 'rollup':
      return { type: 'number', number: null, function: 'count' }
    case 'formula':
      return { type: 'string', string: null }
    default:
      return null
  }
}
