import type { ErrorCode } from '@twigpage/schema/api'

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  stale_block: 409,
  too_large: 413,
  unsupported_type: 415,
  rate_limited: 429,
  schema_version: 409,
  internal: 500,
}

/** An error that is meant for the caller. Everything else becomes `internal` without details. */
export class AppError extends Error {
  readonly code: ErrorCode
  readonly details: unknown
  readonly status: number
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message)
    this.code = code
    this.details = details
    this.name = 'AppError'
    this.status = STATUS[code]
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError('bad_request', message, details)
export const forbidden = (message = 'You do not have access.') => new AppError('forbidden', message)
export const conflict = (message: string, details?: unknown) => new AppError('conflict', message, details)
/** Also used when somebody may not see an object, so that its existence stays hidden. */
export const notFound = (what = 'Page') => new AppError('not_found', `${what} not found.`)
