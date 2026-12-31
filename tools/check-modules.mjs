// Fails if a file of the server imports from another module's folder. The rule is in docs/ARCHITECTURE.md ("Server"):
//
// - `core`, `db` and `permissions` are shared by every module. They use each other and nothing else.
// - A module (every other folder of apps/server/src) imports from its own folder, from these three and `config.ts`.
//   What it needs from another module it gets through `ctx` (the interfaces in `core/services.ts`) or through events.
// - `app.ts`, `modules.ts` and `main.ts` put the modules together, and the tools in `dev` build the application the
//   same way. They may import from every folder; no module imports from them.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize, relative, sep } from 'node:path'

const ROOT = 'apps/server/src'
const SHARED = new Set(['core', 'db', 'permissions'])
const ASSEMBLY = new Set(['app.ts', 'modules.ts', 'main.ts', 'dev'])
const FOR_ALL = new Set(['config.ts'])

/** `import … from`, `export … from`, `import '…'` and `import('…')` with a fixed path. */
const IMPORT =
  /(?:^|\n)[ \t]*(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|(?:^|\n)[ \t]*import\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g

function* sources(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) yield* sources(path)
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(entry.name)) yield path
  }
}

/** The folder below `src` a path belongs to, or the name of a file directly in `src`. */
const partOf = (path) => relative(ROOT, path).split(sep)[0]

const problems = []
let files = 0
for (const file of sources(ROOT)) {
  files++
  const own = partOf(file)
  const text = readFileSync(file, 'utf8')
  for (const match of text.matchAll(IMPORT)) {
    const specifier = match[1] ?? match[2] ?? match[3]
    if (!specifier.startsWith('.')) continue
    const target = normalize(join(dirname(file), specifier))
    const line = text.slice(0, match.index + match[0].lastIndexOf(specifier)).split('\n').length
    const where = `${file}:${line}`
    if (relative(ROOT, target).startsWith('..')) {
      problems.push(`${where}: ${specifier} leaves the server. Import a package by its name.`)
      continue
    }
    const other = partOf(target)
    if (other === own || ASSEMBLY.has(own)) continue
    if (ASSEMBLY.has(other)) {
      problems.push(`${where}: ${own} imports ${relative(ROOT, target)}, which puts the modules together.`)
      continue
    }
    if (FOR_ALL.has(other) || SHARED.has(other)) continue
    problems.push(
      SHARED.has(own)
        ? `${where}: ${own} is shared by every module and must not import ${relative(ROOT, target)}.`
        : `${where}: ${own} imports ${relative(ROOT, target)}. Use ctx (core/services.ts) or an event instead.`,
    )
  }
}

for (const problem of problems.sort()) console.error(problem)
if (files === 0 || problems.length > 0) {
  console.error(`${problems.length} imports cross the border of a module. The rule: docs/ARCHITECTURE.md, "Server".`)
  process.exit(1)
}
console.log(`Modules keep to their borders: ${files} files.`)
