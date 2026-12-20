import type { IncomingHttpHeaders } from 'node:http'
import { randomToken } from './ids.ts'

/**
 * Marks requests the server sends to its own API in the same process (the MCP server works through the HTTP API with
 * the caller's token). The key exists only in memory, so nobody outside can set it. Such requests are part of a request
 * that was already counted, so the rate limit leaves them out.
 */
export const INTERNAL_HEADER = 'x-twigpage-internal'
export const INTERNAL_KEY = randomToken(32)
export const isInternalRequest = (headers: IncomingHttpHeaders): boolean => headers[INTERNAL_HEADER] === INTERNAL_KEY
