import type { ErrorCode } from '@twigpage/schema/api'

/** An error meant for the caller. Plain data, so that it can cross the worker boundary. */
export class DocError extends Error {
  readonly code: ErrorCode
  readonly details: unknown
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message)
    this.name = 'DocError'
    this.code = code
    this.details = details
  }
}

export const bad = (message: string, details?: unknown) => new DocError('bad_request', message, details)
