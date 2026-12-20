import type { CompiledQuery } from 'kysely'
import { expect, it } from 'vitest'
import { describe as describeStatement } from '../../src/telemetry/statement.ts'

const described = (sql: string) =>
  describeStatement({ sql, query: { kind: 'RawNode' }, parameters: [] } as unknown as CompiledQuery)

it('names the table of changes that are written as text', () => {
  expect(described('\n      insert into pages (id, title) select * from unnest($1)')).toEqual({
    operation: 'insert',
    table: 'pages',
  })
  expect(described('update "pages" p set position = $1').table).toBe('pages')
  expect(described('UPDATE page_docs set revision = 1').table).toBe('page_docs')
  expect(described('delete from page_links where from_page = $1').table).toBe('page_links')
})

it('names no table where the text could say something else', () => {
  for (const sql of [
    "select 'update secret'",
    'with gone as (delete from events returning seq) select 1',
    'update other.things set a = 1',
    "insert into 'secret'",
  ])
    expect(described(sql).table).toBeNull()
})
