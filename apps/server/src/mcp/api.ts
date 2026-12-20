import type { ErrorCode } from '@twigpage/schema/api'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { INTERNAL_HEADER, INTERNAL_KEY } from '../core/internal.ts'
import type { Api } from '../core/routes.ts'

/** An error a tool reports to the model: what went wrong, and what to do next. */
export class ToolError extends Error {
  readonly code: ErrorCode | 'invalid_input'
  readonly details: unknown
  constructor(code: ErrorCode | 'invalid_input', message: string, details?: unknown) {
    super(message)
    this.name = 'ToolError'
    this.code = code
    this.details = details
  }
}

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
export type Query = Record<string, string | number | boolean | undefined | null>

/**
 * Everything one MCP request may use. Tools work through the HTTP API with the caller's own token, so they get exactly
 * the permissions, validation and side effects (events, notifications, the `agent` mark) of the API. Only content of
 * files goes through `ctx.files`, which checks permissions with the same actor.
 */
export interface Session {
  ctx: AppContext
  actor: Actor
  call<T = unknown>(method: Method, path: string, options?: { query?: Query; body?: unknown }): Promise<T>
}

/**
 * `address`: where the MCP request came from. The requests to the own API carry it on, so that the audit log names the
 * caller and not this server.
 */
export function createSession(
  http: Api,
  ctx: AppContext,
  actor: Actor,
  authorization: string,
  address: string | null = null,
): Session {
  return {
    ctx,
    actor,
    async call<T>(method: Method, path: string, options: { query?: Query; body?: unknown } = {}): Promise<T> {
      const params = new URLSearchParams()
      for (const [key, value] of Object.entries(options.query ?? {}))
        if (value !== undefined && value !== null) params.set(key, String(value))
      const search = params.size ? `?${params}` : ''
      const response = await http.inject({
        method,
        url: `/api/v1${path}${search}`,
        headers: {
          authorization,
          [INTERNAL_HEADER]: INTERNAL_KEY,
          ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(options.body === undefined ? {} : { payload: JSON.stringify(options.body) }),
        ...(address ? { remoteAddress: address } : {}),
      })
      const json: unknown = response.headers['content-type']?.toString().includes('json') ? response.json() : null
      if (response.statusCode < 300) return json as T
      const error = (json as { error?: { code?: ErrorCode; message?: string; details?: unknown } } | null)?.error
      throw new ToolError(
        error?.code ?? 'internal',
        error?.message ?? `The request failed (${response.statusCode}).`,
        error?.details,
      )
    },
  }
}
