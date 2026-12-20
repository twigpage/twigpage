import { hasCode } from '../api/errors.ts'

type QueryState = { isError: boolean; error: unknown; data: unknown }

/** The server says the thing is gone or no longer readable: then an open view or panel closes. */
export const accessGone = (query: QueryState): boolean =>
  query.isError && (hasCode(query.error, 'not_found') || hasCode(query.error, 'forbidden'))

/**
 * Whether a query shows its error instead of its content. A failed reload (React Query sets `isError` and keeps
 * `data`) keeps what is open: closing an editor then would throw away what was typed and has not reached the server,
 * just while the server cannot be reached.
 */
export const showsError = (query: QueryState): boolean =>
  query.isError && (accessGone(query) || query.data === undefined)
