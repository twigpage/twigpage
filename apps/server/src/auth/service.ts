import type { AppContext } from '../core/context.ts'
import type { AuthService } from '../core/services.ts'
import {
  actorForUser,
  authenticateSession,
  authenticateToken,
  credentialsValid,
  endSessions,
  issueToken,
  listTokens,
  revokeToken,
  revokeTokens,
} from './sessions.ts'

export function createAuthService(ctx: AppContext): AuthService {
  return {
    authenticateSession: (token) => authenticateSession(ctx, token),
    authenticateToken: (token) => authenticateToken(ctx, token),
    actorForUser: (userId) => actorForUser(ctx.db, userId),
    credentialsValid: (actor) => credentialsValid(ctx, actor),
    endSessions: (tx, userId) => endSessions(tx.db, userId),
    revokeTokens: (tx, userId) => revokeTokens(tx.db, userId),
    listTokens: (userId) => listTokens(ctx.db, userId),
    issueToken: (actor, userId, input) => issueToken(ctx.db, actor, userId, input),
    revokeToken: (userId, tokenId) => revokeToken(ctx.db, userId, tokenId),
  }
}
