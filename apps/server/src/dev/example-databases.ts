import type { Aggregate, Database, Page, Property, View, ViewConfig, ViewType } from '@twigpage/schema/api'

/**
 * The databases of the example workspace: projects and their tasks, linked with each other, with sub-tasks, a rollup,
 * a template and every kind of view. Dates are near today, so that calendar and timeline have something to show.
 */

interface Api {
  call<T = Record<string, unknown>>(method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown): Promise<T>
}

const DAY_MS = 86_400_000
/** The date `days` from today. */
const day = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10)
const period = (start: number, end: number | null = null) => ({
  start: day(start),
  end: end === null ? null : day(end),
})
const option = (id: string, name: string, color: string, group?: string) => ({
  id,
  name,
  color,
  ...(group ? { group } : {}),
})

const STATUS = {
  name: 'Status',
  type: 'status',
  config: {
    options: [
      option('todo', 'To do', 'gray', 'todo'),
      option('doing', 'In progress', 'blue', 'in_progress'),
      option('review', 'In review', 'yellow', 'in_progress'),
      option('done', 'Done', 'green', 'done'),
    ],
    defaultOptionId: 'todo',
  },
}

interface TaskRow {
  title: string
  status: string
  project: string
  owner?: string[]
  due?: [number, number?]
  estimate?: number
  tags?: string[]
  blocked?: boolean
  parent?: string
  icon?: string
  markdown?: string
}

const TASKS: TaskRow[] = [
  {
    title: 'Write the onboarding guide',
    status: 'doing',
    project: 'Better start for new people',
    owner: ['ben'],
    due: [-3, 4],
    estimate: 8,
    tags: ['docs'],
    icon: '🧭',
    markdown:
      'The guide covers the **first week**.\n\n- [x] Collect questions of the last three people who joined\n- [ ] First draft\n- [ ] Review\n',
  },
  {
    title: 'Collect questions',
    status: 'done',
    project: 'Better start for new people',
    owner: ['cleo'],
    due: [-3],
    estimate: 2,
    tags: ['docs'],
    parent: 'Write the onboarding guide',
  },
  {
    title: 'Draft the first week',
    status: 'doing',
    project: 'Better start for new people',
    owner: ['ben'],
    due: [0, 2],
    estimate: 5,
    tags: ['docs'],
    parent: 'Write the onboarding guide',
  },
  {
    title: 'Add search filters',
    status: 'doing',
    project: 'Find things faster',
    owner: ['ada', 'ben'],
    due: [1, 6],
    estimate: 5,
    tags: ['webapp', 'server'],
    icon: '🔍',
    markdown: 'Filter by space, person and date.\n\n```ts\nsearch({ q: "guide", space: "handbook" })\n```\n',
  },
  {
    title: 'Measure slow queries',
    status: 'todo',
    project: 'Find things faster',
    owner: ['ada'],
    due: [9],
    estimate: 3,
    tags: ['server'],
    blocked: true,
  },
  {
    title: 'Review the publishing flow',
    status: 'review',
    project: 'Public documentation',
    owner: ['cleo'],
    due: [3],
    estimate: 2,
    tags: ['docs'],
    icon: '📤',
  },
  {
    title: 'Choose colours and a logo',
    status: 'done',
    project: 'Public documentation',
    owner: ['ada'],
    due: [-9, -6],
    estimate: 3,
    tags: ['design'],
    icon: '🎨',
  },
  { title: 'Plan the next import', status: 'todo', project: 'Public documentation', due: [14, 18], estimate: 8 },
]

export async function createExampleDatabases(
  api: Api,
  spaceId: string,
  people: Readonly<Record<string, string>>,
): Promise<{ tasks: string; tasksView: string }> {
  const create = (title: string, icon: string, properties: unknown[]) =>
    api.call<Database>('POST', '/databases', { spaceId, parentId: null, title, icon, properties })
  const addProperty = (databaseId: string, property: unknown) =>
    api.call<Property>('POST', `/databases/${databaseId}/properties`, property)
  const row = (databaseId: string, body: Record<string, unknown>, set: Record<string, unknown>) =>
    api.call<Page>('POST', '/pages', { spaceId, parentId: databaseId, ...body, properties: { set } })

  const projects = await create('Project list', '🎯', [
    STATUS,
    { name: 'Lead', type: 'person', config: { single: true } },
    { name: 'Period', type: 'date', config: { withEnd: true } },
    { name: 'Budget', type: 'number', config: { format: 'euro' } },
  ])
  const tasks = await create('Tasks', '✅', [
    { name: 'Number', type: 'unique_id', config: { prefix: 'TASK' } },
    STATUS,
    { name: 'Owner', type: 'person', config: {} },
    { name: 'Due', type: 'date', config: { withEnd: true } },
    { name: 'Estimate', type: 'number', config: { format: 'integer' } },
    {
      name: 'Tags',
      type: 'multi_select',
      config: {
        options: [
          option('docs', 'Docs', 'purple'),
          option('webapp', 'Web', 'orange'),
          option('server', 'Server', 'pink'),
          option('design', 'Design', 'green'),
        ],
      },
    },
    { name: 'Blocked', type: 'checkbox', config: {} },
  ])
  const project = await addProperty(tasks.id, {
    name: 'Project',
    type: 'relation',
    config: { databaseId: projects.id, single: true },
    inverseName: 'Tasks',
  })
  const parent = await addProperty(tasks.id, {
    name: 'Parent task',
    type: 'relation',
    config: { databaseId: tasks.id, single: true, role: 'parent' },
    inverseName: 'Sub-tasks',
  })

  const ids = (database: Database) => (name: string) => {
    const found = name === 'title' ? 'title' : database.properties.find((property) => property.name === name)?.id
    if (!found) throw new Error(`The example database has no property "${name}"`)
    return found
  }
  const inProject = ids(await api.call<Database>('GET', `/databases/${projects.id}`))
  const inTask = ids(await api.call<Database>('GET', `/databases/${tasks.id}`))
  await addProperty(projects.id, {
    name: 'Hours',
    type: 'rollup',
    config: { relationId: inProject('Tasks'), propertyId: inTask('Estimate'), function: 'sum' },
  })

  const projectIds = new Map<string, string>()
  const projectRows: [string, string, string, string, [number, number], number, string][] = [
    ['Better start for new people', '🌱', 'doing', 'ben', [-20, 25], 4000, 'gradient:2'],
    ['Find things faster', '⚡', 'doing', 'ada', [-5, 40], 12_500, 'gradient:4'],
    ['Public documentation', '📚', 'review', 'cleo', [-45, 12], 7800.5, 'gradient:6'],
  ]
  for (const [title, icon, status, lead, [start, end], budget, cover] of projectRows) {
    const { id } = await row(
      projects.id,
      { title, icon, cover },
      {
        [inProject('Status')]: status,
        [inProject('Lead')]: [people[lead]],
        [inProject('Period')]: period(start, end),
        [inProject('Budget')]: budget,
      },
    )
    projectIds.set(title, id)
  }

  const taskIds = new Map<string, string>()
  for (const task of TASKS) {
    const { id } = await row(
      tasks.id,
      { title: task.title, icon: task.icon ?? null, ...(task.markdown ? { markdown: task.markdown } : {}) },
      {
        [inTask('Status')]: task.status,
        [inTask('Owner')]: (task.owner ?? []).map((person) => people[person]),
        [inTask('Due')]: task.due ? period(...task.due) : null,
        [inTask('Estimate')]: task.estimate ?? null,
        [inTask('Tags')]: task.tags ?? [],
        [inTask('Blocked')]: task.blocked ?? false,
        [project.id]: [projectIds.get(task.project)],
        ...(task.parent ? { [parent.id]: [taskIds.get(task.parent)] } : {}),
      },
    )
    taskIds.set(task.title, id)
  }

  const template = await api.call<{ id: string }>('POST', `/databases/${tasks.id}/templates`, {
    title: 'Bug report',
    icon: '🐞',
  })
  await api.call('POST', `/pages/${template.id}/edits`, {
    operations: [{ op: 'append', markdown: '## What happened?\n\n## What did you expect?\n\n## Steps\n\n1. \n' }],
  })

  const columns = (of: typeof inTask, names: string[], aggregates: Record<string, Aggregate> = {}) =>
    names.map((name) => ({ field: of(name), aggregate: aggregates[name] ?? null }))
  const view = (databaseId: string, name: string, type: ViewType, config: Partial<ViewConfigInput>) =>
    api.call<View>('POST', `/databases/${databaseId}/views`, { name, type, config })
  const everything = ['title', 'Number', 'Status', 'Owner', 'Due', 'Estimate', 'Tags', 'Project', 'Blocked']

  await api.call('PATCH', `/views/${tasks.views[0]!.id}`, {
    name: 'All tasks',
    config: { columns: columns(inTask, everything, { title: 'count', Estimate: 'sum' }), nested: true },
  })
  const open = await view(tasks.id, 'Open', 'table', {
    columns: columns(inTask, ['title', 'Status', 'Owner', 'Due', 'Project']),
    filter: { kind: 'condition', field: inTask('Status'), operator: 'not_in_group', value: ['done'] },
    sorts: [{ field: inTask('Due'), direction: 'asc' }],
  })
  await view(tasks.id, 'Board', 'board', {
    groupBy: inTask('Status'),
    columns: columns(inTask, ['title', 'Owner', 'Due', 'Tags']),
  })
  await view(tasks.id, 'By project', 'table', {
    groupBy: project.id,
    columns: columns(inTask, ['title', 'Status', 'Owner', 'Estimate'], { Estimate: 'sum' }),
  })
  await view(tasks.id, 'Calendar', 'calendar', {
    dateField: inTask('Due'),
    columns: columns(inTask, ['title', 'Status']),
  })
  await view(tasks.id, 'List', 'list', { columns: columns(inTask, ['title', 'Status', 'Due']) })

  const withHours = ids(await api.call<Database>('GET', `/databases/${projects.id}`))
  await api.call('PATCH', `/views/${projects.views[0]!.id}`, {
    name: 'All projects',
    config: {
      columns: columns(withHours, ['title', 'Status', 'Lead', 'Period', 'Budget', 'Hours', 'Tasks'], { Budget: 'sum' }),
    },
  })
  await view(projects.id, 'Timeline', 'timeline', { dateField: inProject('Period'), zoom: 'month' })
  await view(projects.id, 'Gallery', 'gallery', {
    cover: 'page_cover',
    columns: columns(withHours, ['title', 'Status', 'Lead']),
  })
  return { tasks: tasks.id, tasksView: open.id }
}

/** A view's settings as the API takes them: columns may leave out width and wrapping. */
type ViewConfigInput = Omit<ViewConfig, 'columns'> & { columns: { field: string; aggregate: Aggregate | null }[] }
