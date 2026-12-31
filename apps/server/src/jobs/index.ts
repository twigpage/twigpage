import type { Transaction } from 'kysely'
import { CompiledQuery } from 'kysely'
import type pg from 'pg'
import { PgBoss } from 'pg-boss'
import type { Logger } from 'pino'
import type { EnqueueOptions, JobOptions, JobService } from '../core/services.ts'
import type { DB } from '../db/index.ts'
import { type Telemetry, telemetryOff } from '../telemetry/index.ts'

interface Definition {
  handler: (data: never, signal: AbortSignal) => Promise<void>
  options: JobOptions
}

/** Background jobs in PostgreSQL (pg-boss). A job runs at least once, so handlers must tolerate repetition. */
export class PgBossJobs implements JobService {
  readonly #pool: pg.Pool
  readonly #boss: PgBoss
  readonly #log: Logger
  readonly #telemetry: Telemetry
  readonly #definitions = new Map<string, Definition>()
  readonly #sending = new Map<string, { now: Promise<void>; next: Promise<void> | null }>()
  #ready: Promise<void> | null = null

  constructor(pool: pg.Pool, log: Logger, telemetry: Telemetry = telemetryOff) {
    this.#pool = pool
    this.#log = log
    this.#telemetry = telemetry
    this.#boss = new PgBoss({
      db: { executeSql: (text, values) => pool.query(text, values as unknown[]) },
      schema: 'jobs',
    })
    this.#boss.on('error', (error) => log.error({ err: error }, 'Job queue error'))
  }

  define<T extends object>(
    name: string,
    handler: (data: T, signal: AbortSignal) => Promise<void>,
    options: JobOptions = {},
  ): void {
    if (this.#definitions.has(name)) throw new Error(`Job ${name} is defined twice`)
    if (this.#ready) throw new Error('Jobs must be defined before the start')
    this.#definitions.set(name, { handler, options })
  }

  #prepare(): Promise<void> {
    this.#ready ??= (async () => {
      await this.#boss.start()
      for (const [name, { options }] of this.#definitions) {
        const queue = {
          retryLimit: options.retryLimit ?? 3,
          retryDelay: options.retryDelaySeconds ?? 10,
          retryBackoff: options.retryBackoff ?? true,
          expireInSeconds: options.timeoutSeconds ?? 900,
          deleteAfterSeconds: 86_400,
        }
        // `short`: with a key, at most one waiting job.
        if (await this.#boss.getQueue(name)) await this.#boss.updateQueue(name, queue)
        else await this.#boss.createQueue(name, { ...queue, policy: 'short' })
      }
    })()
    return this.#ready
  }

  async enqueue(name: string, data: object, options: EnqueueOptions = {}): Promise<void> {
    if (!this.#definitions.has(name)) throw new Error(`Unknown job ${name}`)
    await this.#prepare()
    if (options.key === undefined || options.tx || options.delaySeconds) return this.#send(name, data, options)
    return this.#sendOnce(`${name} ${options.key}`, () => this.#send(name, data, options))
  }

  /**
   * An import changes thousands of pages in one transaction, and every event wakes the same consumers. Calls that come
   * while the same job is being written share one more write after it: only that one is sure to see their changes.
   */
  #sendOnce(key: string, send: () => Promise<void>): Promise<void> {
    const sending = this.#sending.get(key)
    if (sending) {
      sending.next ??= sending.now
        .catch(() => {})
        .then(() => {
          this.#sending.delete(key)
          return this.#sendOnce(key, send)
        })
      return sending.next
    }
    const entry = { now: send(), next: null as Promise<void> | null }
    this.#sending.set(key, entry)
    const done = () => {
      if (!entry.next && this.#sending.get(key) === entry) this.#sending.delete(key)
    }
    entry.now.then(done, done)
    return entry.now
  }

  async #send(name: string, data: object, options: EnqueueOptions): Promise<void> {
    const trx = options.tx?.db as Transaction<DB> | undefined
    await this.#boss.send(name, data, {
      // The policy `short` allows one waiting job per key, so jobs without a key need their own.
      singletonKey: options.key ?? crypto.randomUUID(),
      ...(options.delaySeconds ? { startAfter: options.delaySeconds } : {}),
      ...(trx ? { db: { executeSql: (text, values) => executeIn(trx, text, values) } } : {}),
    })
  }

  async unfinished<T extends object>(name: string): Promise<T[]> {
    await this.#prepare()
    const { rows } = await this.#pool.query<{ data: T }>(
      `select data from jobs.job where name = $1 and state < 'completed'`,
      [name],
    )
    return rows.map((row) => row.data)
  }

  async start(): Promise<void> {
    await this.#prepare()
    for (const [name, { options }] of this.#definitions) {
      await this.#boss.work(
        name,
        { pollingIntervalSeconds: 1, batchSize: 1, localConcurrency: options.concurrency ?? 1 },
        async ([job]) => {
          if (job) await this.#run(name, job.data as object, job.signal)
        },
      )
      if (options.schedule) await this.#boss.schedule(name, options.schedule, {}, { tz: 'UTC' })
    }
  }

  async stop(): Promise<void> {
    if (this.#ready) await this.#boss.stop({ graceful: true, timeout: 20_000 })
  }

  async drain(): Promise<void> {
    await this.#prepare()
    for (let found = true; found; ) {
      found = false
      for (const name of this.#definitions.keys()) {
        for (const job of await this.#boss.fetch(name, { batchSize: 50 })) {
          found = true
          try {
            await this.#run(name, job.data as object, new AbortController().signal)
            await this.#boss.complete(name, job.id)
          } catch (error) {
            await this.#boss.fail(name, job.id, { message: (error as Error).message })
          }
        }
      }
    }
  }

  #run(name: string, data: object, signal: AbortSignal): Promise<void> {
    return this.#telemetry.step({ kind: 'job', name, root: true }, () => this.#handle(name, data, signal))
  }

  async #handle(name: string, data: object, signal: AbortSignal): Promise<void> {
    const started = performance.now()
    try {
      await this.#definitions.get(name)!.handler(data as never, signal)
      this.#log.debug({ job: name, ms: Math.round(performance.now() - started) }, 'Job done')
    } catch (error) {
      this.#log.error({ err: error, job: name }, 'Job failed')
      throw error
    }
  }
}

/**
 * Runs a statement of pg-boss on the connection of a Kysely transaction: its text as it is, with its numbered
 * parameters. Nothing here reads the SQL, so a `$1` inside a string or one that occurs twice stays what it was.
 */
export async function executeIn(
  trx: Transaction<DB>,
  text: string,
  values: readonly unknown[] = [],
): Promise<{ rows: unknown[] }> {
  const { rows } = await trx.executeQuery(CompiledQuery.raw(text, [...values]))
  return { rows: rows as unknown[] }
}
