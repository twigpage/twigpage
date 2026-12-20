// Fails if the repository contains something tied to one operator, or names another product outside its importer.
//
// The operator's own words come from outside (one regular expression per line), because a list in here would break the
// rule it checks: NEUTRALITY_TERMS (the list itself) or NEUTRALITY_TERMS_FILE (a path).
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'

const PRODUCTS = readdirSync('packages/importers/src', { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .filter((name) => !['common', 'shared', 'core'].includes(name))

const file = process.env.NEUTRALITY_TERMS_FILE
const operatorTerms = (process.env.NEUTRALITY_TERMS ?? (file ? readFileSync(file, 'utf8') : ''))
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'))

const rules = [
  ...operatorTerms.map((term) => ({ name: 'operator term', pattern: new RegExp(term, 'i'), allowed: () => false })),
  // The plan describes the importers, so it may name their products in that chapter.
  ...PRODUCTS.map((product) => ({
    name: `product name "${product}"`,
    pattern: new RegExp(`\\b${product}\\b`, 'i'),
    allowed: (path) =>
      path.startsWith(`packages/importers/src/${product}/`) ||
      path.startsWith(`packages/importers/test/${product}/`) ||
      path === 'docs/plans/PLAN.md' ||
      path === `docs/import-${product}.md`,
  })),
  {
    name: 'private IPv4 host',
    pattern: /\bhttps?:\/\/(10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+/,
    allowed: (path) => /\btest\b|\.test\./.test(path),
  },
  {
    name: 'internal host name',
    pattern: /\bhttps?:\/\/[a-z0-9.-]+\.(internal|corp|lan|intra)\b/i,
    allowed: (path) => /\btest\b|\.test\./.test(path),
  },
]

const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
  encoding: 'utf8',
  maxBuffer: 64e6,
})
  .split('\0')
  .filter(Boolean)
const problems = []
for (const path of tracked) {
  if (path === 'pnpm-lock.yaml') continue
  for (const rule of rules)
    if (rule.pattern.test(path) && !rule.allowed(path)) problems.push(`${path}: file name contains ${rule.name}`)
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    continue
  }
  if (text.includes('\0')) continue
  for (const [index, line] of text.split('\n').entries())
    for (const rule of rules)
      if (rule.pattern.test(line) && !rule.allowed(path))
        problems.push(`${path}:${index + 1}: ${rule.name}: ${line.trim().slice(0, 140)}`)
}
try {
  for (const message of execFileSync('git', ['log', '--format=%h %s %b%x00'], {
    encoding: 'utf8',
    maxBuffer: 64e6,
  }).split('\0'))
    for (const rule of rules)
      if (rule.pattern.test(message) && !rule.allowed(''))
        problems.push(`commit ${message.trim().slice(0, 80)}: ${rule.name}`)
} catch {
  // No history yet.
}
if (operatorTerms.length === 0)
  console.warn(
    'No operator terms given (NEUTRALITY_TERMS or NEUTRALITY_TERMS_FILE): only the general rules were checked.',
  )
if (problems.length > 0) {
  console.error(problems.join('\n'))
  console.error(`\n${problems.length} problems.`)
  process.exit(1)
}
console.log(
  `Neutral: ${tracked.length} files, ${operatorTerms.length} operator terms, ${PRODUCTS.length} product names.`,
)
