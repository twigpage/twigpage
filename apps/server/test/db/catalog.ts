import type pg from 'pg'

/** What the tests of migrations read from PostgreSQL's catalog, for the schema `public` that the migrations build. */

type Queryable = Pick<pg.ClientBase, 'query'>

/** Leaves out what an extension brings, such as the functions of pg_trgm: the extension line covers it. */
const OWN = (oid: string, catalog: string) => `not exists (select 1 from pg_depend d
  where d.classid = '${catalog}'::regclass and d.objid = ${oid} and d.deptype = 'e')`

const QUERIES = [
  `select 'extension ' || extname || ' ' || extversion || ' in ' || extnamespace::regnamespace from pg_extension`,
  `select 'relation ' || c.relname || ' kind ' || c.relkind::text || ' persistence ' || c.relpersistence::text
      || case when c.relrowsecurity then ' row security' else '' end
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S', 'c')
      and ${OWN('c.oid', 'pg_class')}`,
  // Columns by their place among the present ones: the order is part of the schema, for `select *` for example.
  `select 'column ' || c.relname || '.' || a.attname || ' #' || row_number() over (partition by c.oid order by a.attnum)
      || ' ' || format_type(a.atttypid, a.atttypmod) || case when a.attnotnull then ' not null' else '' end
      || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '')
      || case a.attidentity when 'a' then ' identity always' when 'd' then ' identity by default' else '' end
      || case a.attgenerated when 's' then ' generated stored' when 'v' then ' generated virtual' else '' end
      || case when a.attcollation <> t.typcollation then ' collate ' || co.collname else '' end
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_type t on t.oid = a.atttypid
      left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      left join pg_collation co on co.oid = a.attcollation
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f', 'c')
      and a.attnum > 0 and not a.attisdropped and ${OWN('c.oid', 'pg_class')}`,
  `select 'constraint ' || coalesce(conrelid::regclass::text, contypid::regtype::text) || ' ' || conname || ': '
      || pg_get_constraintdef(oid)
    from pg_constraint where connamespace = 'public'::regnamespace`,
  `select 'index ' || pg_get_indexdef(i.indexrelid)
    from pg_index i join pg_class c on c.oid = i.indexrelid
    where c.relnamespace = 'public'::regnamespace and ${OWN('i.indrelid', 'pg_class')}`,
  `select 'sequence ' || s.seqrelid::regclass || ' ' || format_type(s.seqtypid, null) || ' start ' || s.seqstart
      || ' increment ' || s.seqincrement || ' min ' || s.seqmin || ' max ' || s.seqmax || ' cache ' || s.seqcache
      || case when s.seqcycle then ' cycle' else '' end
    from pg_sequence s join pg_class c on c.oid = s.seqrelid where c.relnamespace = 'public'::regnamespace`,
  `select 'view ' || c.relname || ': ' || pg_get_viewdef(c.oid)
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('v', 'm')`,
  `select 'function ' || p.oid::regprocedure || ': ' || case when p.prokind in ('f', 'p', 'w')
      then pg_get_functiondef(p.oid) else p.prokind::text end
    from pg_proc p where p.pronamespace = 'public'::regnamespace and ${OWN('p.oid', 'pg_proc')}`,
  `select 'trigger ' || pg_get_triggerdef(t.oid)
    from pg_trigger t join pg_class c on c.oid = t.tgrelid
    where c.relnamespace = 'public'::regnamespace and not t.tgisinternal`,
  `select 'type ' || t.typname || ' ' || t.typtype::text || coalesce(': ' || (select string_agg(e.enumlabel, ', '
      order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid), '')
      || coalesce(' over ' || format_type(nullif(t.typbasetype, 0), t.typtypmod), '')
    from pg_type t where t.typnamespace = 'public'::regnamespace and t.typtype in ('e', 'd', 'r', 'm')
      and ${OWN('t.oid', 'pg_type')}`,
  `select 'policy ' || pol.polrelid::regclass || ' ' || pol.polname || ' ' || pol.polcmd::text || ' '
      || coalesce(pg_get_expr(pol.polqual, pol.polrelid), '') || ' ' || coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '')
    from pg_policy pol join pg_class c on c.oid = pol.polrelid where c.relnamespace = 'public'::regnamespace`,
  `select 'comment ' || c.relname || coalesce('.' || a.attname, '') || ': ' || d.description
    from pg_description d join pg_class c on d.classoid = 'pg_class'::regclass and c.oid = d.objoid
      left join pg_attribute a on a.attrelid = c.oid and a.attnum = d.objsubid and d.objsubid > 0
    where c.relnamespace = 'public'::regnamespace`,
]

/**
 * The schema that the migrations build, one line per object, sorted: extensions, tables, views and sequences, columns
 * with type, nullability, default, identity, generation and collation, constraints, indexes, functions with their
 * source, triggers, types, policies and comments.
 */
export async function schemaOf(client: Queryable): Promise<string[]> {
  const lines: string[] = []
  for (const query of QUERIES) {
    const { rows } = await client.query<{ line: string }>(`select line from (${query}) found(line)`)
    lines.push(...rows.map((row) => row.line))
  }
  return lines.sort()
}

/** The lines only one of both schemas has, for a readable message. Empty when they are the same. */
export function schemaDifference(expected: readonly string[], actual: readonly string[]): string {
  const missing = expected.filter((line) => !actual.includes(line))
  const extra = actual.filter((line) => !expected.includes(line))
  return [
    ...(missing.length ? ['Only after migrating in one go:', ...missing.map((line) => `  ${line}`)] : []),
    ...(extra.length ? ['Only after the upgrade:', ...extra.map((line) => `  ${line}`)] : []),
  ].join('\n')
}

export interface CatalogColumn {
  table: string
  column: string
  /** Name of the type; for arrays that of the element, with `isArray`. */
  type: string
  isArray: boolean
  notNull: boolean
  /** A default, an identity or a generated expression: the database fills the column when an insert leaves it out. */
  filled: boolean
  /** The values of a check `column in (...)`, if there is one. */
  allowed: string[] | null
}

/** The columns of every table in `public`. */
export async function columnsOf(client: Queryable): Promise<CatalogColumn[]> {
  const { rows } = await client.query<{
    table: string
    column: string
    type: string
    element: string | null
    not_null: boolean
    filled: boolean
    checks: string[] | null
  }>(`select c.relname as table, a.attname as column, t.typname as type, e.typname as element,
      a.attnotnull as not_null, a.atthasdef or a.attidentity <> '' or a.attgenerated <> '' as filled,
      (select array_agg(pg_get_constraintdef(k.oid)) from pg_constraint k
        where k.conrelid = c.oid and k.contype = 'c' and k.conkey = array[a.attnum]) as checks
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_type t on t.oid = a.atttypid
      left join pg_type e on e.oid = t.typelem and t.typcategory = 'A'
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped
    order by c.relname, a.attnum`)
  return rows.map((row) => ({
    table: row.table,
    column: row.column,
    type: row.element ?? row.type,
    isArray: row.element !== null,
    notNull: row.not_null,
    filled: row.filled,
    allowed: allowedValues(row.checks ?? []),
  }))
}

/** `CHECK ((kind = ANY (ARRAY['person'::text, 'service'::text])))`, as PostgreSQL writes `kind in (...)`. */
function allowedValues(checks: readonly string[]): string[] | null {
  for (const check of checks) {
    const match = /^CHECK \(\(\w+ = ANY \(ARRAY\[(.*)\]\)\)\)$/.exec(check)
    if (match) return [...match[1]!.matchAll(/'([^']*)'::text/g)].map((value) => value[1]!).sort()
  }
  return null
}
