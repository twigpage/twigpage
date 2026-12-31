import { sql } from 'kysely'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'
import { lockRelation } from './change.ts'
import { inverseOf, loadSchema, type Prop, relationDef, type Schema, type Storage, storageOf } from './model.ts'

/**
 * Keeps the schemas of all databases that a copy has to do with as they are until the end of the transaction: those of
 * the pages and those they are related to. Otherwise a property that is being converted would be copied with its new
 * type and the old values. Waits for a conversion that runs, so call it before reading the pages.
 */
export async function keepSchemas(tx: Tx, pageIds: readonly string[]): Promise<void> {
  const hold = () =>
    sql`
      with own as (
        select coalesce(database_id, id) as id from pages
        where id = any(${pageIds as string[]}::uuid[]) and (kind = 'database' or database_id is not null)
      )
      select 1 from databases where page_id in (
        select id from own
        union select (p.config ->> 'databaseId')::uuid from properties p where p.database_id in (select id from own)
          and p.type = 'relation'
      ) order by page_id for key share`.execute(tx.db)
  // The second time for a property that became a relation while the first one waited for its conversion.
  if ((await hold()).rows.length > 0) await hold()
}

/**
 * For copies of pages, once every copy exists: databases copied together point to each other's copies and default
 * templates again, and copied rows get the links of their originals. `copies`: original page id → id of its copy.
 */
export async function linkCopies(tx: Tx, copies: ReadonlyMap<string, string>): Promise<void> {
  await copyRelations(tx, copies)
  const originals = [...copies.keys()]
  const targets = [...copies.values()]
  await sql`
    with map as (select * from unnest(${originals}::uuid[], ${targets}::uuid[]) as m(original, copy))
    update databases d set default_template_id = template.copy
    from map source
    join databases o on o.page_id = source.original
    join map template on template.original = o.default_template_id
    where d.page_id = source.copy`.execute(tx.db)
}

/**
 * Links of copied rows: links between copies point to the copies, links to other pages stay. Databases copied together
 * point to each other's copies again, with their inverse properties, instead of the one-way relation `copySchema`
 * leaves behind.
 */
async function copyRelations(tx: Tx, copies: ReadonlyMap<string, string>): Promise<void> {
  const { db } = tx
  const originals = [...copies.keys()]
  const targets = [...copies.values()]

  const { rows: relations } = await sql<{ database_id: string; id: string; config: Record<string, unknown> }>`
    select p.database_id, p.id, p.config from properties p
    where p.database_id = any(${originals}::uuid[]) and p.type = 'relation'`.execute(db)
  for (const prop of relations) {
    const target = copies.get(String(prop.config['databaseId']))
    if (!target || prop.config['databaseId'] === prop.database_id) continue
    await sql`update properties set config = ${JSON.stringify({ ...prop.config, databaseId: target })}::jsonb
      where database_id = ${copies.get(prop.database_id)!}::uuid and id = ${prop.id}`.execute(db)
  }

  const { rows } = await sql<{ original: string; copy: string; before: string; after: string }>`
    select m.original, m.copy, o.database_id as before, c.database_id as after
    from unnest(${originals}::uuid[], ${targets}::uuid[]) as m(original, copy)
    join pages o on o.id = m.original join pages c on c.id = m.copy
    where o.database_id is not null and c.database_id is not null`.execute(db)
  // Only rows that keep their schema: the same database, or its copy.
  const kept = rows.filter((row) => row.after === row.before || row.after === copies.get(row.before))
  const schemas = new Map<string, Schema>()
  for (const id of new Set(kept.flatMap((row) => [row.before, row.after]))) schemas.set(id, await loadSchema(db, id))

  const tasks = [...Map.groupBy(kept, (row) => `${row.before} ${row.after}`).values()].flatMap((group) => {
    const before = schemas.get(group[0]!.before)!
    const after = schemas.get(group[0]!.after)!
    return after.props.flatMap((prop) => {
      const original = before.all.get(prop.id)
      if (prop.def.type !== 'relation' || original?.def.type !== 'relation') return []
      const inverse = inverseOf(after, prop)
      return [
        {
          group,
          prop,
          inverse,
          read: storageOf(original, inverseOf(before, original)),
          write: storageOf(prop, inverse),
        },
      ]
    })
  })
  // In the same order as every other change of several relations.
  const keys = new Map(tasks.map(({ write }) => [`${write.databaseId}${write.propertyId}`, write]))
  for (const [, storage] of [...keys].sort(([a], [b]) => a.localeCompare(b))) await lockRelation(tx, storage)
  for (const { group, prop, inverse, read, write } of tasks)
    await copyLinks(
      db,
      group.map((row) => row.original),
      group.map((row) => row.copy),
      copies,
      { prop, inverse, read, write },
    )
}

async function copyLinks(
  db: Db,
  rows: string[],
  rowCopies: string[],
  copies: ReadonlyMap<string, string>,
  { prop, inverse, read, write }: { prop: Prop; inverse: Prop | undefined; read: Storage; write: Storage },
): Promise<void> {
  // A page whose side allows one link keeps its link to the original instead of getting a second one.
  const inverseSingle = inverse?.def.type === 'relation' && inverse.def.config.single
  const [owner, linked] = read.forward ? ['from_page', 'to_page'] : ['to_page', 'from_page']
  const [source, target] = write.forward ? ['from_page', 'to_page'] : ['to_page', 'from_page']
  // With the times of the originals, because links are listed by them.
  await sql`
    insert into relations (database_id, property_id, ${sql.ref(source)}, ${sql.ref(target)}, created_at)
    select ${write.databaseId}::uuid, ${write.propertyId}::text, m.copy, p.id, r.created_at
    from unnest(${rows}::uuid[], ${rowCopies}::uuid[]) as m(original, copy)
    join relations r on r.database_id = ${read.databaseId}::uuid and r.property_id = ${read.propertyId}
      and ${sql.ref(`r.${owner}`)} = m.original
    left join unnest(${[...copies.keys()]}::uuid[], ${[...copies.values()]}::uuid[]) as c(original, copy)
      on c.original = ${sql.ref(`r.${linked}`)}
    join pages p on p.id = coalesce(c.copy, ${sql.ref(`r.${linked}`)})
      and p.database_id = ${relationDef(prop).databaseId}::uuid
    where c.copy is not null or not ${inverseSingle ?? false}::boolean
    on conflict do nothing`.execute(db)
}
