import { MemoryTarget } from '../../src/common/memory-target.ts'
import { ApiClient } from '../../src/notion/client.ts'
import { type ImportOptions, runImport } from '../../src/notion/importer.ts'
import { type FakeApi, TOKEN } from './fake-api.ts'
import { USERS } from './workspace.ts'

/** A memory target that knows one of the source's people by email, as an existing account here. */
export const newTarget = () => new MemoryTarget({ [USERS.alice.person.email]: '0b5a6b4e-0000-4000-8000-000000000001' })

export const client = (api: FakeApi, extra: Partial<ConstructorParameters<typeof ApiClient>[0]> = {}) =>
  new ApiClient({
    token: TOKEN,
    baseUrl: api.baseUrl,
    fetch: api.fetch,
    requestsPerSecond: 10_000,
    sleep: async () => {},
    ...extra,
  })

export const run = (api: FakeApi, target: MemoryTarget, extra: Partial<ImportOptions> = {}) =>
  runImport({ client: client(api), target, checkpoints: target, ...extra })

/**
 * The imported state with local ids replaced by source ids and names, so that two runs can be compared although they
 * created different local ids.
 */
export function normalise(target: MemoryTarget): unknown {
  const names = new Map<string, string>()
  for (const page of target.pages.values()) names.set(page.id, `page:${page.sourceId}`)
  for (const file of target.files.values()) names.set(file.id, `file:${file.sourceId}:${file.name}`)
  for (const property of target.properties.values()) names.set(property.id, `property:${property.sourceId}`)
  const pages = [...target.pages.values()]
    .map((p) => ({
      source: p.sourceId,
      kind: p.kind,
      parent: p.parentId,
      title: p.title,
      icon: p.icon,
      cover: p.cover,
      template: p.template,
      rowNumber: p.rowNumber,
      values: p.values,
      content: p.content,
      verification: p.verification,
      defaultTemplate: p.defaultTemplateId,
      createdAt: p.createdAt,
      createdBy: p.createdBy,
      siblings: target.children(p.parentId).map((c) => c.sourceId),
    }))
    .sort((a, b) => a.source.localeCompare(b.source))
  const properties = [...target.properties.values()]
    .map((p) => ({ database: p.databaseId, source: p.sourceId, name: p.name, definition: p.definition }))
    .sort((a, b) => `${a.database}${a.source}`.localeCompare(`${b.database}${b.source}`))
  const relations = [...target.relations.entries()].sort(([a], [b]) => a.localeCompare(b))
  const files = [...target.files.values()].map((f) => [f.pageId, f.sourceId, f.name, f.sha256]).sort()
  let json = JSON.stringify({ pages, properties, relations, files })
  json = json.replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[a-z0-9]{8}\b/g,
    (id) => names.get(id) ?? id,
  )
  const parsed = JSON.parse(json) as Record<'pages' | 'properties' | 'relations' | 'files', unknown[]>
  for (const list of Object.values(parsed)) list.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  return parsed
}
