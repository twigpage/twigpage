import type { CreateProperty, Property, ViewConfig, ViewType } from '@twigpage/schema/api'
import { newOptionId } from '../model/values.ts'

export const DATABASE_TEMPLATES = ['empty', 'tasks', 'issues', 'inventory', 'meetings'] as const
export type DatabaseTemplate = (typeof DATABASE_TEMPLATES)[number]

type T = (key: string) => string

interface TemplateView {
  name: string
  type: ViewType
  /** Properties are named here; their ids are only known once the database exists. */
  config(find: (name: string) => Property | undefined): Partial<ViewConfig>
}

export interface TemplatePlan {
  title: string
  properties: CreateProperty[]
  /** Extra views after the first table, which shows every property. */
  views: TemplateView[]
}

const options = (names: string[], colors: string[]) =>
  names.map((name, i) => ({ id: newOptionId(), name, color: (colors[i] ?? 'default') as 'default' }))

const status = (t: T, names: [string, string, string, ...string[]]) => ({
  type: 'status' as const,
  config: {
    options: [
      { id: newOptionId(), name: names[0], color: 'gray' as const, group: 'todo' as const },
      { id: newOptionId(), name: names[1], color: 'blue' as const, group: 'in_progress' as const },
      { id: newOptionId(), name: names[2], color: 'green' as const, group: 'done' as const },
      ...names.slice(3).map((name) => ({ id: newOptionId(), name, color: 'brown' as const, group: 'done' as const })),
    ],
    defaultOptionId: null,
  },
  name: t('databases.templateFields.status'),
})

const idOf = (prop: Property | undefined) => (prop ? { field: prop.id } : null)

/**
 * Neutral starting points. Names follow the interface language, so a German team gets German properties; after the
 * database exists they are ordinary properties anybody can rename.
 */
export function templatePlan(template: DatabaseTemplate, t: T): TemplatePlan {
  const f = (key: string) => t(`databases.templateFields.${key}`)
  switch (template) {
    case 'empty':
      return { title: '', properties: [], views: [] }
    case 'tasks':
      return {
        title: t('databases.newDatabase.tasks'),
        properties: [
          status(t, [t('databases.status.notStarted'), t('databases.status.inProgress'), t('databases.status.done')]),
          { name: f('assignee'), type: 'person', config: { single: false, notify: true } },
          { name: f('due'), type: 'date', config: { withTime: false, withEnd: false } },
          {
            name: f('priority'),
            type: 'select',
            config: { options: options([f('high'), f('medium'), f('low')], ['red', 'yellow', 'gray']) },
          },
        ],
        views: [
          {
            name: t('databases.viewType.board'),
            type: 'board',
            config: (find) => ({ groupBy: find(f('status'))?.id ?? null }),
          },
          {
            name: t('databases.viewType.calendar'),
            type: 'calendar',
            config: (find) => ({ dateField: find(f('due'))?.id ?? null }),
          },
        ],
      }
    case 'issues':
      return {
        title: t('databases.newDatabase.issues'),
        properties: [
          status(t, [f('open'), t('databases.status.inProgress'), f('fixed'), f('wontFix')]),
          {
            name: f('kind'),
            type: 'select',
            config: { options: options([f('bug'), f('feature'), f('question')], ['red', 'blue', 'purple']) },
          },
          {
            name: f('severity'),
            type: 'select',
            config: { options: options([f('critical'), f('major'), f('minor')], ['red', 'orange', 'gray']) },
          },
          { name: f('labels'), type: 'multi_select', config: { options: [] } },
          { name: f('assignee'), type: 'person', config: { single: true, notify: true } },
          { name: f('reportedBy'), type: 'created_by', config: {} },
          { name: f('reportedAt'), type: 'created_time', config: {} },
          { name: f('number'), type: 'unique_id', config: { prefix: 'ISS' } },
        ],
        views: [
          {
            name: t('databases.viewType.board'),
            type: 'board',
            config: (find) => ({ groupBy: find(f('status'))?.id ?? null }),
          },
        ],
      }
    case 'inventory':
      return {
        title: t('databases.newDatabase.inventory'),
        properties: [
          { name: f('category'), type: 'select', config: { options: [] } },
          { name: f('quantity'), type: 'number', config: { format: 'integer', decimals: null } },
          { name: f('price'), type: 'number', config: { format: 'euro', decimals: 2 } },
          { name: f('location'), type: 'text', config: {} },
          { name: f('inStock'), type: 'checkbox', config: {} },
          { name: f('lastChecked'), type: 'date', config: { withTime: false, withEnd: false } },
        ],
        views: [
          {
            name: t('databases.viewType.gallery'),
            type: 'gallery',
            config: (find) => ({
              cover: 'page_cover',
              columns: [{ field: 'title' }, idOf(find(f('category'))), idOf(find(f('quantity')))]
                .filter((c) => c !== null)
                .map((c) => ({ ...c, width: null, wrap: false, aggregate: null })),
            }),
          },
        ],
      }
    case 'meetings':
      return {
        title: t('databases.newDatabase.meetings'),
        properties: [
          { name: f('date'), type: 'date', config: { withTime: true, withEnd: false } },
          {
            name: f('meetingType'),
            type: 'select',
            config: {
              options: options(
                [f('weekly'), f('planning'), f('review'), f('oneOnOne')],
                ['blue', 'green', 'purple', 'orange'],
              ),
            },
          },
          { name: f('attendees'), type: 'person', config: { single: false, notify: false } },
          { name: f('createdBy'), type: 'created_by', config: {} },
        ],
        views: [
          {
            name: t('databases.viewType.calendar'),
            type: 'calendar',
            config: (find) => ({ dateField: find(f('date'))?.id ?? null }),
          },
          {
            name: t('databases.viewType.list'),
            type: 'list',
            config: (find) => ({ sorts: find(f('date')) ? [{ field: find(f('date'))!.id, direction: 'desc' }] : [] }),
          },
        ],
      }
  }
}
