import type { Fate } from '../../lib/unsent.ts'

/**
 * What the person sees about the connection of the open page. Kept as a small pure reducer so that every transition can
 * be tested without a socket.
 *
 * `ended` states are final: the provider is stopped and the editor becomes read-only. Only `resumed` leads out of some
 * of them, when there is a reason to ask the server again. Everything else may change again.
 */
export type ConnectionPhase =
  | 'connecting'
  | 'synced'
  | 'offline'
  | 'accessWithdrawn'
  | 'deleted'
  | 'outdated'
  | 'unauthenticated'
  | 'tooLarge'
  | 'tooDeep'
  | 'restored'

export interface ConnectionState {
  phase: ConnectionPhase
  /**
   * Everything written in this tab is in the database. False from the first local change until the server says so
   * (`SAVED_MESSAGE`); that the server has received a change is not enough.
   */
  persisted: boolean
  /** The person has changed something since the page was opened. */
  wrote: boolean
  /** The server only allows reading (roles `view` and `comment`). */
  readOnly: boolean
  /** The document has been synced at least once since the page was opened. */
  everSynced: boolean
  /** Nothing can be typed any more and the person has copied what is in this tab, so nothing is lost with it. */
  copied: boolean
  /**
   * Words the person typed into a block that somebody else moved or removed, by the id of the server's message. They
   * are not on the page. Until the person has seen them.
   */
  displaced: Readonly<Record<string, string>>
}

export type ConnectionEvent =
  | { type: 'status'; status: 'connecting' | 'connected' | 'disconnected' }
  | { type: 'synced' }
  /** Somebody changed the document in this tab. */
  | { type: 'changed' }
  /** The server has written everything this tab sent to the database. */
  | { type: 'persisted' }
  | { type: 'scope'; readOnly: boolean }
  | { type: 'ended'; reason: EndReason }
  /** The server could not load the document for now; the connection is tried again. */
  | { type: 'unavailable' }
  /** The person has the text of this tab on the clipboard. */
  | { type: 'copied' }
  /** The server has no place on the page for these words. With the same id they replace the ones from before. */
  | { type: 'displaced'; id: string; text: string }
  /** The person has seen the words without a place, or copied them. */
  | { type: 'displacedSeen' }
  /** The person does not want it saved any more, for example because they sign out. */
  | { type: 'givenUp' }
  /** The person has signed in again or opens the page again: the server is asked once more. */
  | { type: 'resumed' }

export type EndReason =
  | 'access'
  | 'deleted'
  | 'schema_version'
  | 'unauthenticated'
  | 'too_large'
  /** The last change nested blocks deeper than a page allows; it was not applied. Reloading shows the saved page. */
  | 'too_deep'
  /** The database was restored from a backup and has an older state of the page than this tab. */
  | 'restored'

export const initialConnectionState: ConnectionState = {
  phase: 'connecting',
  persisted: true,
  wrote: false,
  readOnly: false,
  everSynced: false,
  copied: false,
  displaced: {},
}

const FINAL: ReadonlySet<ConnectionPhase> = new Set([
  'accessWithdrawn',
  'deleted',
  'outdated',
  'unauthenticated',
  'tooLarge',
  'tooDeep',
  'restored',
])

/** Ends the server may take back: access given again, a page taken out of the trash, a new session, more room. */
const RESUMABLE: ReadonlySet<ConnectionPhase> = new Set(['accessWithdrawn', 'deleted', 'unauthenticated', 'tooLarge'])

export const isFinal = (phase: ConnectionPhase): boolean => FINAL.has(phase)

const PHASE_OF_END: Record<EndReason, ConnectionPhase> = {
  access: 'accessWithdrawn',
  deleted: 'deleted',
  schema_version: 'outdated',
  unauthenticated: 'unauthenticated',
  too_large: 'tooLarge',
  too_deep: 'tooDeep',
  restored: 'restored',
}

export function reduceConnection(state: ConnectionState, event: ConnectionEvent): ConnectionState {
  // Nothing can be typed any more, so a copy made now stays complete.
  if (event.type === 'copied') return isFinal(state.phase) || state.readOnly ? { ...state, copied: true } : state
  if (event.type === 'displaced') return { ...state, displaced: { ...state.displaced, [event.id]: event.text } }
  if (event.type === 'displacedSeen') return { ...state, displaced: {} }
  if (event.type === 'givenUp') return state.persisted ? state : { ...state, persisted: true }
  if (event.type === 'resumed')
    return RESUMABLE.has(state.phase) ? { ...state, phase: 'offline', copied: false } : state
  if (isFinal(state.phase)) return state
  switch (event.type) {
    case 'status':
      if (event.status === 'disconnected') return { ...state, phase: 'offline' }
      // A new socket must sync again before the page counts as synced.
      if (event.status === 'connecting') return { ...state, phase: state.everSynced ? 'offline' : 'connecting' }
      return state
    case 'synced':
      return { ...state, phase: 'synced', everSynced: true }
    // Both return the same state when nothing changes: `changed` comes with every key.
    case 'changed':
      return state.persisted && !state.readOnly ? { ...state, persisted: false, wrote: true } : state
    case 'persisted':
      return state.persisted ? state : { ...state, persisted: true }
    case 'scope':
      return { ...state, readOnly: event.readOnly, copied: event.readOnly && state.copied }
    case 'ended':
      return {
        ...state,
        phase: PHASE_OF_END[event.reason],
        // The restored database may lack everything written here, also what was saved before.
        // The refused change is not saved, and nothing after it can be.
        persisted: state.persisted && !(event.reason === 'restored' && state.wrote) && event.reason !== 'too_deep',
      }
    case 'unavailable':
      return { ...state, phase: 'offline' }
  }
}

/** The short label shown in the top bar. */
export type SaveIndicator = 'connecting' | 'saving' | 'saved' | 'offline' | 'readOnly' | 'notSaved' | 'ended'

export function saveIndicator(state: ConnectionState): SaveIndicator {
  if (isFinal(state.phase)) return state.persisted ? 'ended' : 'notSaved'
  if (state.phase === 'offline') return 'offline'
  if (state.phase === 'connecting') return 'connecting'
  if (state.readOnly) return state.persisted ? 'readOnly' : 'notSaved'
  return state.persisted ? 'saved' : 'saving'
}

/** What becomes of the text in this tab that is not on the server; null if there is none, or the person has a copy. */
export function fateOfText(state: ConnectionState): Fate | null {
  if (state.persisted || state.copied) return null
  // After an ended session it is sent as soon as the person has signed in again.
  if (state.phase === 'unauthenticated') return 'sending'
  return isFinal(state.phase) || state.readOnly ? 'refused' : 'sending'
}

/** The words without a place on the page, or an empty text. */
export const displacedText = (state: ConnectionState): string => Object.values(state.displaced).join('\n')

/** Whether the person may type. Offline typing is allowed: the changes are sent when the connection returns. */
export const canType = (state: ConnectionState, role: 'view' | 'comment' | 'edit' | 'full'): boolean =>
  !isFinal(state.phase) && !state.readOnly && (role === 'edit' || role === 'full')
