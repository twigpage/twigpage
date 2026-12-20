import { readFile } from 'node:fs/promises'
import { Worker } from 'node:worker_threads'
import type { SiteResult } from '@twigpage/publisher'
import type { Logger } from 'pino'
import type { FileProvider } from './files.ts'
import type { BuildInput, FromWorker, ToWorker } from './worker.ts'

/**
 * From TypeScript source the worker is `worker.ts`; in the esbuild bundle it is its own entry point `publish-worker.js`
 * in the same folder as the bundle (see `dev/build.ts`).
 */
const WORKER_URL = import.meta.url.endsWith('.ts')
  ? new URL('./worker.ts', import.meta.url)
  : new URL('./publish-worker.js', import.meta.url)

interface Pending {
  resolve: (result: SiteResult) => void
  reject: (error: Error) => void
  files: FileProvider
}

/**
 * One worker thread that renders sites, one build at a time per call; started on first use and stopped with the
 * application. Rendering hundreds of pages and the search index would otherwise block the main thread for seconds.
 */
export class SiteBuilder {
  readonly #log: Logger
  readonly #pending = new Map<number, Pending>()
  #worker: Worker | null = null
  #ids = 0
  #closed = false

  constructor(log: Logger) {
    this.#log = log
  }

  #spawn(): Worker {
    const worker = new Worker(WORKER_URL)
    worker.on('message', (message: FromWorker) => {
      const pending = this.#pending.get(message.id)
      if (!pending) return
      if (message.type === 'file') {
        const answer = message.want === 'info' ? pending.files.info(message.fileId) : pending.files.path(message.fileId)
        answer.then(
          (result) => worker.postMessage({ type: 'file', request: message.request, result } satisfies ToWorker),
          (error: unknown) =>
            worker.postMessage({
              type: 'file',
              request: message.request,
              result: null,
              error: error instanceof Error ? error.message : String(error),
            } satisfies ToWorker),
        )
        return
      }
      this.#pending.delete(message.id)
      if (this.#pending.size === 0) worker.unref()
      if (message.type === 'done') pending.resolve(message.result)
      else pending.reject(new Error(message.message))
    })
    const fail = (error: Error) => {
      for (const pending of this.#pending.values()) pending.reject(error)
      this.#pending.clear()
      if (this.#worker === worker) this.#worker = null
    }
    worker.on('error', (error) => {
      this.#log.error({ err: error }, 'Publishing worker failed')
      fail(error)
    })
    worker.on('exit', (code) => {
      if (!this.#closed) this.#log.error({ code }, 'Publishing worker stopped')
      fail(new Error(`The publishing worker stopped with code ${code}.`))
    })
    return worker
  }

  build(input: BuildInput, files: FileProvider, chromiumPath = ''): Promise<SiteResult> {
    if (this.#closed) return Promise.reject(new Error('The application is stopping.'))
    this.#worker ??= this.#spawn()
    const worker = this.#worker
    // A busy worker keeps the process alive; an idle one must not.
    worker.ref()
    const id = ++this.#ids
    return new Promise((resolve, reject) => {
      this.#pending.set(id, {
        resolve: (result) =>
          resolve({
            ...result,
            // Stored files come back without content; they are read from the local copy only if they are uploaded.
            files: result.files.map((file) =>
              file.content === null && file.fileId
                ? { ...file, load: async () => new Uint8Array(await readFile(await files.path(file.fileId!))) }
                : file,
            ),
          }),
        reject,
        files,
      })
      worker.postMessage({ type: 'build', id, input, chromiumPath } satisfies ToWorker)
    })
  }

  async close(): Promise<void> {
    this.#closed = true
    const worker = this.#worker
    this.#worker = null
    if (worker) await worker.terminate()
  }
}
