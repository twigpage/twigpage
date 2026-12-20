import { COLLAB_REASONS, encodeCollabToken } from '@twigpage/schema/editor'
import type { EndReason } from './status.ts'

/**
 * What the browser sends when it opens the live connection. The session cookie proves who it is; the token carries the
 * schema version of this build, so the server can refuse an outdated app before it drops blocks.
 */
export const collabToken = (): string => encodeCollabToken(null)

/** How the browser reacts to a reason the server gives for refusing or ending a connection. */
export type CollabReaction = { kind: 'end'; reason: EndReason } | { kind: 'reconnect' } | { kind: 'retryLater' }

const REACTIONS: Record<string, CollabReaction> = {
  [COLLAB_REASONS.schemaVersion]: { kind: 'end', reason: 'schema_version' },
  [COLLAB_REASONS.unauthenticated]: { kind: 'end', reason: 'unauthenticated' },
  [COLLAB_REASONS.noAccess]: { kind: 'end', reason: 'access' },
  [COLLAB_REASONS.deleted]: { kind: 'end', reason: 'deleted' },
  [COLLAB_REASONS.tooLarge]: { kind: 'end', reason: 'too_large' },
  [COLLAB_REASONS.tooDeep]: { kind: 'end', reason: 'too_deep' },
  [COLLAB_REASONS.restored]: { kind: 'end', reason: 'restored' },
  // The connection comes back with the new permissions, possibly read-only or refused.
  [COLLAB_REASONS.accessChanged]: { kind: 'reconnect' },
  [COLLAB_REASONS.unavailable]: { kind: 'retryLater' },
}

/** Null for texts that are no reason of ours, for example the reason of a normal close. */
export function collabReaction(text: string | undefined | null): CollabReaction | null {
  if (!text) return null
  return REACTIONS[text.trim()] ?? null
}
