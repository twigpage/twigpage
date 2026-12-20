// Fails if a setting of apps/server/src/config.ts is missing in docs/configuration.md, or the guide lists one that
// does not exist. A setting counts as documented when it is the first cell of a table row: | `NAME` | ...
import { readFileSync } from 'node:fs'

const source = readFileSync('apps/server/src/config.ts', 'utf8')
const block = source.match(/z\.object\(\{([\s\S]*?)\n\}\)/)?.[1]
if (!block) {
  console.error('Could not find the settings object in apps/server/src/config.ts')
  process.exit(1)
}
const settings = [...block.matchAll(/^ {2}([A-Z][A-Z0-9_]*):/gm)].map((match) => match[1])
const guide = readFileSync('docs/configuration.md', 'utf8')
const documented = [...guide.matchAll(/^\|\s*`([A-Z][A-Z0-9_]*)`\s*\|/gm)].map((match) => match[1])

const missing = settings.filter((name) => !documented.includes(name))
const unknown = documented.filter((name) => !settings.includes(name))
for (const name of missing) console.error(`docs/configuration.md: ${name} is not documented`)
for (const name of unknown) console.error(`docs/configuration.md: ${name} is not a setting in config.ts`)
if (settings.length === 0 || missing.length > 0 || unknown.length > 0) process.exit(1)
console.log(`Configuration guide complete: ${settings.length} settings.`)
