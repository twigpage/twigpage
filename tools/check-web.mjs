#!/usr/bin/env node
/**
 * Refuses two things in the web app that work while developing and fail later:
 *
 * - `:has()` in style sheets. Chromium keeps one shared list of what can change the result of such rules, so one
 *   `:has()` on an element around the editor makes every key restyle the whole page: on a page with 3,000 blocks that
 *   was 580 ms per key.
 * - Browser functions that exist only over HTTPS and on localhost. Opened over plain HTTP under a host name, as in a
 *   first trial, they are missing and break the screen that calls them.
 */
import { readdir, readFile } from 'node:fs/promises'

const root = new URL('../apps/web/src/', import.meta.url)
const SECURE_ONLY = /\bcrypto\.(randomUUID|subtle)\b|\bnavigator\.(clipboard|serviceWorker|storage|locks)\b/
/** Files that check for a secure context and have another way without it. */
const WITH_FALLBACK = ['lib/clipboard.ts']

const comments = /\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm
const lines = async (file) =>
  (await readFile(new URL(file, root), 'utf8')).replaceAll(comments, (c) => c.replaceAll(/[^\n]/g, ' ')).split('\n')

const styles = []
const functions = []
for (const file of await readdir(root, { recursive: true })) {
  const where = (i, line) => `apps/web/src/${file}:${i + 1}: ${line.trim()}`
  if (file.endsWith('.css')) {
    for (const [i, line] of (await lines(file)).entries()) if (line.includes(':has(')) styles.push(where(i, line))
  } else if (/\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !WITH_FALLBACK.includes(file)) {
    for (const [i, line] of (await lines(file)).entries()) if (SECURE_ONLY.test(line)) functions.push(where(i, line))
  }
}
if (styles.length)
  console.error(`:has() slows down typing on long pages; use an attribute or class instead:\n  ${styles.join('\n  ')}`)
if (functions.length)
  console.error(
    `Missing over plain HTTP; use lib/ids.ts, lib/clipboard.ts or another way instead:\n  ${functions.join('\n  ')}`,
  )
if (styles.length || functions.length) process.exit(1)
console.log('Web app fine: no :has() around the editor, no functions that need HTTPS.')
