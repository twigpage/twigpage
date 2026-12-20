import type { CompiledQuery, OperationNode } from 'kysely'

const VERBS = new Set(['select', 'insert', 'update', 'delete', 'with', 'begin', 'commit', 'rollback', 'lock', 'set'])

/**
 * Operation and table of a statement. The SQL text stays here: parameters are separate from it, but raw fragments may
 * hold literal values.
 */
export function describe(query: CompiledQuery): { operation: string; table: string | null } {
  const verb = /^\s*(\w+)/.exec(query.sql)?.[1]?.toLowerCase() ?? ''
  return { operation: VERBS.has(verb) ? verb : 'other', table: tableOf(query.query) ?? changedTable(query.sql) }
}

/** The table of a change written as text. It follows the first words, so nothing before it can be a value. */
const changedTable = (text: string): string | null =>
  /^\s*(?:insert\s+into|update|delete\s+from)\s+"?([a-z_]+)"?(?![\w.])/i.exec(text)?.[1]?.toLowerCase() ?? null

/** Nodes that lead from a statement to its (first) table. Anything else, such as a subquery, has no single table. */
interface Path {
  kind: OperationNode['kind']
  from?: Path
  froms?: readonly Path[]
  into?: Path
  table?: Path
  node?: Path
  identifier?: { name: string }
}

function tableOf(query: OperationNode): string | null {
  const root = query as Path
  let node: Path | undefined
  if (root.kind === 'SelectQueryNode' || root.kind === 'DeleteQueryNode') node = root.from?.froms?.[0]
  else if (root.kind === 'InsertQueryNode') node = root.into
  else if (root.kind === 'UpdateQueryNode') node = root.table
  if (node?.kind === 'AliasNode') node = node.node
  return node?.kind === 'TableNode' ? (node.table?.identifier?.name ?? null) : null
}
