import { availableParallelism } from 'node:os'
import { Worker } from 'node:worker_threads'
import type { Logger } from 'pino'
import { AppError } from '../core/errors.ts'
import { type Note, type Telemetry, telemetryOff } from '../telemetry/index.ts'
import type { Results, Task, TaskError } from './tasks.ts'

/**
 * A few worker threads for the CPU-heavy work on documents: converting a page with thousands of blocks takes 100 ms
 * and more, which would stop every other connection meanwhile.
 *
 * Each worker runs one task at a time; the others wait in the pool's queue. A worker that runs out of its memory
 * limit or takes longer than the time limit is ended and replaced: only its own task fails (with `too_large`), and the
 * queue goes on with a fresh worker. So a hostile or broken document costs one task, never the server.
 *
 * From TypeScript source the worker is `worker.ts`; in the esbuild bundle it must be built as its own entry point
 * `docs-worker.js` in the same folder as the bundle that contains this file.
 */
const WORKER_URL = import.meta.url.endsWith('.ts')
  ? new URL('./worker.ts', import.meta.url)
  : new URL('./docs-worker.js', import.meta.url)

export interface PoolOptions {
  size?: number
  /** Heap limit of one worker. Measured: 10,000 blocks need between 64 and 128 MB, 49,000 blocks fit in 512 MB. */
  maxHeapMb?: number
  /** Time limit of one task. Measured: building or reading 10,000 blocks takes about 0.5 s, 49,000 about 3 s. */
  taskTimeoutMs?: number
  telemetry?: Telemetry
}

interface Job {
  id: number
  task: Task
  queuedAt: number
  note: Note
  resolve: (value: never) => void
  reject: (error: Error) => void
}
interface Slot {
  worker: Worker
  job: Job | null
  timer: NodeJS.Timeout | null
}

export class WorkerPool {
  readonly #slots: (Slot | undefined)[] = []
  readonly #queue: Job[] = []
  readonly #size: number
  readonly #maxHeapMb: number
  readonly #timeoutMs: number
  readonly #log: Logger
  readonly #telemetry: Telemetry
  #ids = 0
  #closed = false

  constructor(log: Logger, options: PoolOptions = {}) {
    this.#log = log
    this.#size = options.size ?? Math.max(1, Math.min(4, availableParallelism() - 1))
    this.#maxHeapMb = options.maxHeapMb ?? 512
    this.#timeoutMs = options.taskTimeoutMs ?? 30_000
    this.#telemetry = options.telemetry ?? telemetryOff
    this.#telemetry.gauge('worker.busy', () => this.#slots.filter((slot) => slot?.job).length)
    this.#telemetry.gauge('worker.waiting', () => this.#queue.length)
  }

  #spawn(index: number): Slot {
    const worker = new Worker(WORKER_URL, {
      resourceLimits: { maxOldGenerationSizeMb: this.#maxHeapMb, maxYoungGenerationSizeMb: 32 },
    })
    const slot: Slot = { worker, job: null, timer: null }
    // An idle worker must not keep the process alive.
    worker.unref()
    worker.on('message', ({ id, result, error }: { id: number; result?: unknown; error?: TaskError }) => {
      const job = slot.job
      if (!job || job.id !== id) return
      this.#finish(slot)
      if (error) job.reject(fromTaskError(error))
      else job.resolve(result as never)
      this.#dispatch()
    })
    // Out of memory arrives as an error, then an exit; either one ends the worker and fails only its task.
    worker.on('error', (error) => this.#lost(index, slot, error, tooLarge()))
    worker.on('exit', (code) => this.#lost(index, slot, new Error(`Document worker stopped with code ${code}`), null))
    this.#slots[index] = slot
    return slot
  }

  #finish(slot: Slot): void {
    if (slot.timer) clearTimeout(slot.timer)
    slot.timer = null
    slot.job = null
    slot.worker.unref()
  }

  /** A worker that is gone: its task fails, a new worker takes the queue. */
  #lost(index: number, slot: Slot, cause: Error, error: Error | null): void {
    if (this.#slots[index] !== slot) return
    this.#slots[index] = undefined
    const job = slot.job
    this.#finish(slot)
    if (!this.#closed) this.#log.error({ err: cause, task: job?.task.kind }, 'Document worker failed')
    job?.reject(error ?? (this.#closed ? new Error('The document worker pool is closed') : tooLarge()))
    void slot.worker.terminate()
    if (!this.#closed) this.#dispatch()
  }

  #dispatch(): void {
    for (let index = 0; index < this.#size && this.#queue.length > 0; index++) {
      const current = this.#slots[index]
      if (current?.job) continue
      const slot = current ?? this.#spawn(index)
      const job = this.#queue.shift()!
      slot.job = job
      job.note({ waitedMs: Math.round(performance.now() - job.queuedAt) })
      slot.worker.ref()
      slot.timer = setTimeout(() => {
        this.#lost(
          index,
          slot,
          new Error(`Document task ${job.task.kind} took longer than ${this.#timeoutMs} ms`),
          tooLarge(),
        )
      }, this.#timeoutMs)
      slot.worker.postMessage({ id: job.id, task: job.task })
    }
  }

  /** Runs a task on the next free worker. Input buffers are copied, so the caller may keep using them. */
  run<K extends Task['kind']>(task: Extract<Task, { kind: K }>): Promise<Results[K]> {
    if (this.#closed) return Promise.reject(new Error('The document worker pool is closed'))
    return this.#telemetry.step(
      { kind: 'worker.task', name: task.kind },
      (note) =>
        new Promise<Results[K]>((resolve, reject) => {
          const queuedAt = performance.now()
          this.#queue.push({
            id: ++this.#ids,
            task,
            queuedAt,
            note,
            resolve: resolve as (value: never) => void,
            reject,
          })
          this.#dispatch()
        }),
    )
  }

  async close(): Promise<void> {
    this.#closed = true
    for (const job of this.#queue.splice(0)) job.reject(new Error('The document worker pool is closed'))
    await Promise.all(this.#slots.map((slot) => slot?.worker.terminate()))
  }
}

const tooLarge = () =>
  new AppError('too_large', 'The page is too large or too complex to process. Split it into several pages.')

function fromTaskError(error: TaskError): Error {
  const failure = error.code
    ? new AppError(error.code, error.message, error.details)
    : new Error(`Document worker: ${error.message}`)
  return Object.assign(failure, { [TASK_FAILURE]: true })
}

const TASK_FAILURE = Symbol('task failure')

/**
 * Whether the task itself threw, for its input: it fails again with the same input. Not for a worker that was away,
 * too slow or ran out of memory.
 */
export const isTaskFailure = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && TASK_FAILURE in error
