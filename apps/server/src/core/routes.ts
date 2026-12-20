import type {
  FastifyBaseLogger,
  FastifyInstance,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerDefault,
} from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import type { Actor } from './actor.ts'
import type { AppContext } from './context.ts'

export type Api = FastifyInstance<
  RawServerDefault,
  RawRequestDefaultExpression,
  RawReplyDefaultExpression,
  FastifyBaseLogger,
  ZodTypeProvider
>
/** Adds the routes of a module. Paths are relative to `/api/v1`. */
export type Routes = (api: Api, ctx: AppContext) => void | Promise<void>

declare module 'fastify' {
  interface FastifyRequest {
    /** Set for every route that is not marked as public. */
    actor: Actor
    csrfToken: string | null
  }
  interface FastifyContextConfig {
    /** The route works without sign-in. */
    public?: boolean
    /**
     * The route changes nothing although it is no GET (queries with a body). Only these accept tokens with the scope
     * `read` for other methods than GET and HEAD.
     */
    readOnly?: boolean
  }
}
