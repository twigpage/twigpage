import type pg from 'pg'
import type { Logger } from 'pino'
import type { Config } from '../config.ts'
import type { Db } from '../db/index.ts'
import type { EventBus } from './events.ts'
import type { SecretBox } from './secrets.ts'
import type {
  AuthService,
  DatabaseService,
  DocService,
  FileService,
  JobService,
  MailService,
  NotificationService,
  PageService,
  SearchService,
  UserDirectory,
} from './services.ts'
import type { ObjectStorage } from './storage.ts'
import type { Telemetry } from './telemetry.ts'
import type { RunTransaction } from './transaction.ts'

/** Everything a module needs. Built once at start, see `app.ts`. */
export interface AppContext {
  readonly config: Config
  readonly log: Logger
  readonly pool: pg.Pool
  readonly db: Db
  readonly bus: EventBus
  readonly secrets: SecretBox
  readonly storage: ObjectStorage
  readonly transaction: RunTransaction
  readonly jobs: JobService
  readonly docs: DocService
  readonly files: FileService
  readonly mail: MailService
  readonly notifications: NotificationService
  readonly databases: DatabaseService
  readonly pages: PageService
  readonly search: SearchService
  readonly auth: AuthService
  readonly users: UserDirectory
  /** Aborted when the application begins to stop: from then on, failures say nothing about the work that failed. */
  readonly stopping: AbortSignal
  /** Optional traces and metrics. May get names from the code, ids, counts and codes; never what people wrote. */
  readonly telemetry: Telemetry
}
