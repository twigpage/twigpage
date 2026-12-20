// Fails if an installed package has a licence we have not agreed to. With --notices it prints the third-party notices.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ALLOWED = new Set([
  'MIT',
  'MIT-0',
  'ISC',
  '0BSD',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'Apache-2.0',
  'MPL-2.0',
  'CC0-1.0',
  'CC-BY-4.0',
  'BlueOak-1.0.0',
  'Unlicense',
  'Python-2.0',
  'PSF-2.0',
  'Zlib',
  'WTFPL',
  'OFL-1.1',
])
// Every exception needs a reason. `licence` is the one we use the package under.
const EXCEPTIONS = {
  elkjs: {
    licence: 'GPL-3.0-or-later',
    reason:
      'Offered as EPL-2.0 or GPL-3.0-or-later. Twigpage is under AGPL-3.0, which can be combined with GPL-3.0 but not with EPL-2.0 alone; used unchanged, through Mermaid.',
  },
  khroma: {
    licence: 'MIT',
    reason: 'No licence field in package.json; the file "license" contains the MIT licence.',
    file: /MIT/,
  },
}

const listing = JSON.parse(
  execFileSync('pnpm', ['-r', 'licenses', 'list', '--json', '--long'], { encoding: 'utf8', maxBuffer: 256e6 }),
)
const packages = Object.values(listing).flat()

/** Evaluates an SPDX expression: `or` needs one agreed licence, `and` needs all. */
function agreed(expression) {
  const text = expression.replace(/^\(|\)$/g, '').trim()
  if (/\bOR\b/.test(text)) return text.split(/\s+OR\s+/).some((part) => agreed(part))
  if (/\bAND\b/.test(text)) return text.split(/\s+AND\s+/).every((part) => agreed(part))
  return ALLOWED.has(text.replace(/[()]/g, ''))
}

const problems = []
const notices = []
for (const item of packages) {
  const licence = item.license ?? 'Unknown'
  const exception = EXCEPTIONS[item.name]
  const folder = item.paths?.[0]
  const licenceFile =
    folder && existsSync(folder)
      ? readdirSync(folder, { withFileTypes: true }).find((e) => e.isFile() && /^(licen[cs]e|copying)/i.test(e.name))
          ?.name
      : undefined
  const text = licenceFile ? readFileSync(join(folder, licenceFile), 'utf8') : ''
  notices.push(
    `${item.name} ${(item.versions ?? []).join(', ')}\nLicence: ${exception?.licence ?? licence}\n${text.trim()}\n`,
  )
  if (exception && (!exception.file || exception.file.test(text))) continue
  if (!agreed(licence)) problems.push(`${item.name} ${(item.versions ?? []).join(', ')}: ${licence}`)
}
if (process.argv.includes('--notices')) console.log(notices.sort().join(`\n${'-'.repeat(80)}\n\n`))
if (problems.length > 0) {
  console.error(`Licences not agreed:\n${problems.sort().join('\n')}`)
  process.exit(1)
}
if (!process.argv.includes('--notices')) console.log(`Licences fine: ${packages.length} packages.`)
