import { readFile } from 'node:fs/promises'
import { parentPort } from 'node:worker_threads'
import {
  buildSite,
  createMermaidRenderer,
  type DiagramRenderer,
  type FileInfo,
  type SiteInput,
  type SiteResult,
} from '@twigpage/publisher'

/**
 * Entry point of the publishing worker thread: renders a site, which takes seconds of CPU for a large one and would
 * stop live editing in the main thread. Files are asked for from the main thread, which checks permissions and keeps
 * the local copies. Must stay loadable without a TypeScript compiler and as its own esbuild entry point
 * (`publish-worker.js` next to the server bundle).
 */

export type BuildInput = Omit<SiteInput, 'files' | 'diagrams'>
export type ToWorker =
  | { type: 'build'; id: number; input: BuildInput; chromiumPath: string }
  | { type: 'file'; request: number; result: FileInfo | string | null; error?: string }
export type FromWorker =
  | { type: 'file'; id: number; request: number; fileId: string; want: 'info' | 'path' }
  | { type: 'done'; id: number; result: SiteResult }
  | { type: 'failed'; id: number; message: string }

const port = parentPort
if (!port) throw new Error('publishing/worker.ts must run in a worker thread')

let requests = 0
const waiting = new Map<
  number,
  { resolve: (value: FileInfo | string | null) => void; reject: (error: Error) => void }
>()
/** Diagrams drawn before, by source: drawing needs a browser, which takes a second to start. */
const diagrams = new Map<string, { svg: string } | { error: string }>()

function askFile(id: number, fileId: string, want: 'info' | 'path'): Promise<FileInfo | string | null> {
  const request = ++requests
  return new Promise((resolve, reject) => {
    waiting.set(request, { resolve, reject })
    port!.postMessage({ type: 'file', id, request, fileId, want } satisfies FromWorker)
  })
}

/** Draws only diagrams that are new; the browser starts only when there are any. */
function diagramRenderer(chromiumPath: string): DiagramRenderer & { close(): Promise<void> } {
  let browser: Awaited<ReturnType<typeof createMermaidRenderer>> | null = null
  return {
    async render(sources) {
      const missing = sources.filter((source) => !diagrams.has(source))
      if (missing.length) {
        try {
          browser ??= await createMermaidRenderer(chromiumPath ? { executablePath: chromiumPath } : {})
          const results = await browser.render(missing)
          for (const [i, source] of missing.entries()) diagrams.set(source, results[i] ?? { error: 'No result' })
        } catch (error) {
          // Without a browser the diagrams are shown as their source; the next run tries again.
          return sources.map(
            (source) => diagrams.get(source) ?? { error: `No browser to draw diagrams: ${(error as Error).message}` },
          )
        }
      }
      return sources.map((source) => diagrams.get(source)!)
    },
    async close() {
      await browser?.close()
    },
  }
}

async function build(id: number, input: BuildInput, chromiumPath: string): Promise<SiteResult> {
  const infos = new Map<string, Promise<FileInfo | string | null>>()
  const renderer = diagramRenderer(chromiumPath)
  try {
    const result = await buildSite({
      ...input,
      diagrams: renderer,
      files: {
        async info(fileId) {
          let entry = infos.get(fileId)
          if (!entry) {
            entry = askFile(id, fileId, 'info')
            infos.set(fileId, entry)
          }
          const info = await entry
          return info && typeof info === 'object' ? info : null
        },
        async read(fileId) {
          const path = await askFile(id, fileId, 'path')
          if (typeof path !== 'string') throw new Error(`File ${fileId} is not available.`)
          return new Uint8Array(await readFile(path))
        },
      },
    })
    // Functions do not cross to the main thread; it loads stored files itself, by `fileId`, when it uploads them.
    return { ...result, files: result.files.map(({ load: _load, ...file }) => file) }
  } finally {
    await renderer.close()
  }
}

port.on('message', (message: ToWorker) => {
  if (message.type === 'file') {
    const pending = waiting.get(message.request)
    waiting.delete(message.request)
    if (message.error) pending?.reject(new Error(message.error))
    else pending?.resolve(message.result)
    return
  }
  build(message.id, message.input, message.chromiumPath).then(
    (result) => port.postMessage({ type: 'done', id: message.id, result } satisfies FromWorker),
    (error: unknown) =>
      port.postMessage({
        type: 'failed',
        id: message.id,
        message: error instanceof Error ? error.message : String(error),
      } satisfies FromWorker),
  )
})
