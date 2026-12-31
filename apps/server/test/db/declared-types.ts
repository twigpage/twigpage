/**
 * Reads the hand-written table types of `src/db/types.ts`. The TypeScript package has no compiler API in JavaScript, and
 * the file is regular: imports, type aliases, interfaces with one member each line (or a few lines with brackets), and
 * comments. Anything else is an error, so that a new kind of line cannot be passed over unnoticed.
 */

export type TypeNode =
  | { kind: 'ref'; name: string; args: TypeNode[] }
  | { kind: 'literal'; value: string }
  | { kind: 'union'; items: TypeNode[] }
  | { kind: 'array'; item: TypeNode }
  /** `GrantSubject['kind']`. */
  | { kind: 'index'; base: string; key: string }

export interface DeclaredColumn {
  /** What a select gives. */
  select: TypeNode
  /** What an insert takes, `never` if nothing. */
  insert: TypeNode
  /** Through `JSONColumnType`: stored as json or jsonb. */
  json: boolean
}

export interface DeclaredTypes {
  /** Table name to column name to its type. */
  tables: Map<string, Map<string, DeclaredColumn>>
  aliases: Map<string, Alias>
}

export interface Alias {
  params: string[]
  body: TypeNode
}

const TOKEN = /\s*(?:('[^']*')|([A-Za-z_$][\w$]*)|(\[\]|[<>,|[\]()]))/y

function tokenize(text: string): string[] {
  const tokens: string[] = []
  TOKEN.lastIndex = 0
  while (TOKEN.lastIndex < text.length) {
    if (/^\s*$/.test(text.slice(TOKEN.lastIndex))) break
    const at = TOKEN.lastIndex
    const match = TOKEN.exec(text)
    if (!match) throw new Error(`Cannot read the type "${text}" at "${text.slice(at)}"`)
    tokens.push(match[1] ?? match[2] ?? match[3]!)
  }
  return tokens
}

export function parseType(text: string): TypeNode {
  const tokens = tokenize(text)
  let at = 0
  const fail = (what: string): never => {
    throw new Error(`Cannot read the type "${text}": ${what} at token ${at} (${tokens[at] ?? 'end'})`)
  }
  const expect = (token: string) => {
    if (tokens[at] !== token) fail(`expected ${token}`)
    at++
  }
  const union = (): TypeNode => {
    if (tokens[at] === '|') at++
    const items = [postfix()]
    while (tokens[at] === '|') {
      at++
      items.push(postfix())
    }
    return items.length === 1 ? items[0]! : { kind: 'union', items }
  }
  const postfix = (): TypeNode => {
    let node = primary()
    for (;;) {
      if (tokens[at] === '[]') {
        at++
        node = { kind: 'array', item: node }
      } else if (tokens[at] === '[' && node.kind === 'ref' && node.args.length === 0) {
        at++
        const key = tokens[at++] ?? fail('expected a key')
        if (!key.startsWith("'")) fail('expected a quoted key')
        expect(']')
        node = { kind: 'index', base: node.name, key: key.slice(1, -1) }
      } else return node
    }
  }
  const primary = (): TypeNode => {
    const token = tokens[at++] ?? fail('expected a type')
    if (token.startsWith("'")) return { kind: 'literal', value: token.slice(1, -1) }
    if (token === '(') {
      const inner = union()
      expect(')')
      return inner
    }
    if (!/^[A-Za-z_$]/.test(token)) fail('expected a name')
    const args: TypeNode[] = []
    if (tokens[at] === '<') {
      at++
      args.push(union())
      while (tokens[at] === ',') {
        at++
        args.push(union())
      }
      expect('>')
    }
    return { kind: 'ref', name: token, args }
  }
  const node = union()
  if (at !== tokens.length) fail('unexpected rest')
  return node
}

/** Whether brackets are balanced, so that a member or alias spanning several lines is complete. */
const balanced = (text: string) => {
  let depth = 0
  for (const char of text.replaceAll(/'[^']*'/g, '')) {
    if ('<([{'.includes(char)) depth++
    if ('>)]}'.includes(char)) depth--
  }
  return depth === 0
}

function substitute(node: TypeNode, bound: Map<string, TypeNode>): TypeNode {
  switch (node.kind) {
    case 'ref':
      if (node.args.length === 0 && bound.has(node.name)) return bound.get(node.name)!
      return { ...node, args: node.args.map((arg) => substitute(arg, bound)) }
    case 'union':
      return { kind: 'union', items: node.items.map((item) => substitute(item, bound)) }
    case 'array':
      return { kind: 'array', item: substitute(node.item, bound) }
    default:
      return node
  }
}

/** Expands the aliases of the file at the top of a type. */
function expand(node: TypeNode, aliases: ReadonlyMap<string, Alias>): TypeNode {
  if (node.kind !== 'ref' || !aliases.has(node.name)) return node
  const alias = aliases.get(node.name)!
  if (alias.params.length !== node.args.length) throw new Error(`${node.name} takes ${alias.params.length} arguments`)
  const bound = new Map(alias.params.map((param, i) => [param, node.args[i]!]))
  return expand(substitute(alias.body, bound), aliases)
}

const union = (...items: TypeNode[]): TypeNode => ({ kind: 'union', items })
const UNDEFINED: TypeNode = { kind: 'ref', name: 'undefined', args: [] }

/** What Kysely makes of a member type: `ColumnType`, `Generated` and `JSONColumnType`, or the plain type. */
function column(type: TypeNode, aliases: ReadonlyMap<string, Alias>): DeclaredColumn {
  const node = expand(type, aliases)
  if (node.kind === 'ref') {
    const [first, second] = node.args
    if (node.name === 'ColumnType') {
      if (!first || node.args.length > 3) throw new Error('ColumnType takes one to three arguments')
      return { select: first, insert: second ?? first, json: false }
    }
    if (node.name === 'Generated') {
      if (!first || node.args.length !== 1) throw new Error('Generated takes one argument')
      return { select: first, insert: union(first, UNDEFINED), json: false }
    }
    if (node.name === 'JSONColumnType') {
      if (!first || node.args.length > 3) throw new Error('JSONColumnType takes one to three arguments')
      return { select: first, insert: second ?? { kind: 'ref', name: 'string', args: [] }, json: true }
    }
  }
  return { select: node, insert: node, json: false }
}

/** Expands aliases inside a select type, so that `Null<string>` reads as `string | null`. */
export function flatten(node: TypeNode, aliases: ReadonlyMap<string, Alias> = new Map()): TypeNode[] {
  const expanded = expand(node, aliases)
  if (expanded.kind === 'union') return expanded.items.flatMap((item) => flatten(item, aliases))
  return [expanded]
}

export function readDeclaredTypes(source: string): DeclaredTypes {
  const aliases = new Map<string, Alias>()
  const interfaces = new Map<string, Map<string, TypeNode>>()
  const lines = source.split('\n')
  let i = 0
  const problem = (message: string): never => {
    throw new Error(`types.ts line ${i + 1}: ${message}: ${lines[i]}`)
  }
  /** The text from this line on until its brackets are balanced. */
  const statement = (first: string): string => {
    let text = first
    while (!balanced(text)) {
      i++
      if (i >= lines.length) problem('unbalanced brackets')
      text += ` ${lines[i]!.trim()}`
    }
    return text
  }
  let current: Map<string, TypeNode> | null = null
  let inComment = false
  for (; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (inComment) {
      if (line.endsWith('*/')) inComment = false
      continue
    }
    if (line === '' || line.startsWith('//') || (line.startsWith('/**') && line.endsWith('*/'))) continue
    if (line.startsWith('/*')) {
      inComment = true
      continue
    }
    if (current) {
      if (line === '}') {
        current = null
        continue
      }
      const member = /^(\w+): (.+)$/.exec(statement(line))
      if (!member) problem('not a member of the form `name: Type`')
      current.set(member![1]!, parseType(member![2]!))
      continue
    }
    if (line.startsWith('import ')) {
      while (!/ from '[^']+'$/.test(lines[i]!.trim())) {
        i++
        if (i >= lines.length) problem('an import without its end')
      }
      continue
    }
    const opening = /^export interface (\w+) \{$/.exec(line)
    if (opening) {
      current = new Map()
      interfaces.set(opening[1]!, current)
      continue
    }
    const alias = /^(?:export )?type (\w+)(?:<(.+?)>)? = (.+)$/.exec(statement(line))
    if (alias) {
      const params = alias[2] ? alias[2].split(',').map((param) => param.trim().split(/\s/)[0]!) : []
      aliases.set(alias[1]!, { params, body: parseType(alias[3]!) })
      continue
    }
    problem('a line this reader does not understand')
  }
  if (current) throw new Error('types.ts ends inside an interface')
  const db = interfaces.get('DB') ?? problem('no interface DB')
  const tables = new Map<string, Map<string, DeclaredColumn>>()
  for (const [table, type] of db!) {
    if (type.kind !== 'ref' || type.args.length > 0 || !interfaces.has(type.name))
      throw new Error(`DB.${table} is not one of the interfaces of the file`)
    const columns = new Map<string, DeclaredColumn>()
    for (const [name, member] of interfaces.get(type.name)!) {
      try {
        columns.set(name, column(member, aliases))
      } catch (error) {
        throw new Error(`${type.name}.${name}: ${(error as Error).message}`)
      }
    }
    tables.set(table, columns)
  }
  return { tables, aliases }
}
