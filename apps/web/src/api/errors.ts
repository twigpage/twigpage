import type { ErrorCode } from '@twigpage/schema/api'

/** Every failed request becomes an `ApiError`, so screens can show one kind of message. */
export class ApiError extends Error {
  readonly code: ErrorCode | 'network' | 'invalid_response'
  readonly status: number
  readonly details: unknown

  constructor(code: ApiError['code'], message: string, status: number, details?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
    this.details = details
  }
}

export const isApiError = (error: unknown): error is ApiError => error instanceof ApiError

export const hasCode = (error: unknown, code: ApiError['code']): boolean => isApiError(error) && error.code === code

/** Refused because somebody else has changed the object since this person read it. */
export const isStale = (error: unknown): boolean =>
  isApiError(error) &&
  error.code === 'conflict' &&
  typeof error.details === 'object' &&
  error.details !== null &&
  'changedSince' in error.details

/** Translation key for an error, for toasts and inline messages. */
export function errorKey(error: unknown): string {
  if (!isApiError(error)) return 'errors.generic'
  switch (error.code) {
    case 'network':
      return 'errors.network'
    case 'forbidden':
      return 'errors.forbidden'
    case 'not_found':
      return 'errors.notFound'
    case 'conflict':
      return 'errors.conflict'
    case 'too_large':
      return 'errors.tooLarge'
    case 'rate_limited':
      return 'errors.rateLimited'
    case 'bad_request':
      return 'errors.badRequest'
    case 'unauthenticated':
      return 'errors.unauthenticated'
    default:
      return 'errors.generic'
  }
}
