import { cp, mkdir, readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { build } from 'esbuild'

/**
 * `pnpm --filter @twigpage/server build`: one bundle `dist/main.js` that runs with plain `node`, the document worker
 * `dist/docs-worker.js` next to it (see `docs/pool.ts`), the publishing worker `dist/publish-worker.js`, the migrations
 * in `dist/migrations` (see `db/index.ts`), and in `dist/node_modules` the few packages that publishing loads as files.
 * `pnpm --filter @twigpage/server check:bundle` then starts the bundle against the development services.
 */
const root = new URL('../../', import.meta.url)
const path = (relative: string) => new URL(relative, root).pathname
const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  )

const pkg = JSON.parse(await readFile(path('package.json'), 'utf8')) as { version: string }
await rm(path('dist'), { recursive: true, force: true })

const entryPoints: Record<string, string> = { main: path('src/main.ts') }
if (await exists(path('src/docs/worker.ts'))) entryPoints['docs-worker'] = path('src/docs/worker.ts')
if (await exists(path('src/publishing/worker.ts'))) entryPoints['publish-worker'] = path('src/publishing/worker.ts')

const result = await build({
  entryPoints,
  outdir: path('dist'),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  sourcemap: true,
  metafile: true,
  legalComments: 'linked',
  logLevel: 'warning',
  define: { __TWIGPAGE_VERSION__: JSON.stringify(pkg.version) },
  // Optional native parts that the libraries load only when present.
  external: ['pg-native', 'bufferutil', 'utf-8-validate', 'cpu-features', '*.node', 'pagefind', 'playwright-core'],
  // Some bundled libraries are CommonJS: they call `require` for Node's own modules and use `__dirname`.
  banner: {
    js: [
      "import { createRequire as __twigpageRequire } from 'node:module';",
      'const require = __twigpageRequire(import.meta.url);',
      'const __filename = import.meta.filename;',
      'const __dirname = import.meta.dirname;',
    ].join(' '),
  },
})
await cp(path('src/db/migrations'), path('dist/migrations'), { recursive: true })

/*
 * Publishing needs these as files at run time: programs that start other programs, a script that runs in Chromium,
 * and style sheets with fonts. They are copied in the installed versions, so the lockfile decides here as well.
 */
async function copyPackage(name: string, from: string, parts?: readonly string[]): Promise<void> {
  const target = join(path('dist/node_modules'), name)
  await mkdir(dirname(target), { recursive: true })
  if (!parts) return cp(from, target, { recursive: true, dereference: true })
  for (const part of ['package.json', ...parts]) await cp(join(from, part), join(target, part), { recursive: true })
}
const installed = (name: string) => realpath(path(`../../packages/publisher/node_modules/${name}`))
await copyPackage('playwright-core', await installed('playwright-core'))
await copyPackage('mermaid', await installed('mermaid'), ['dist/mermaid.min.js'])
await copyPackage('katex', await installed('katex'), ['dist/katex.min.css', 'dist/fonts'])
const pagefind = await installed('pagefind')
await copyPackage('pagefind', pagefind)
// Its program for this platform is a package of its own next to it.
const platforms = await readdir(join(dirname(pagefind), '@pagefind'))
if (platforms.length === 0) throw new Error('No Pagefind program for this platform is installed')
for (const name of platforms)
  await copyPackage(`@pagefind/${name}`, await realpath(join(dirname(pagefind), '@pagefind', name)))

const outputs = Object.entries(result.metafile.outputs).filter(([file]) => file.endsWith('.js'))
for (const [file, output] of outputs)
  console.log(`${file.replace(/^.*\/dist\//, 'dist/')}: ${(output.bytes / 1024 / 1024).toFixed(1)} MB`)
