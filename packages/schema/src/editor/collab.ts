import { SCHEMA_VERSION } from './constants.ts'

/**
 * Live editing: what browser and server agree on for a Hocuspocus connection (`/collab`, document name = page id).
 */

/** WebSocket path on the application's own origin. */
export const COLLAB_PATH = '/collab'

/**
 * Sent as the Hocuspocus token, encoded with `encodeCollabToken`. `token` is an access token (`twp_…`) for clients
 * without a session cookie, otherwise null.
 */
export interface CollabToken {
  schemaVersion: number
  token: string | null
}

export const encodeCollabToken = (token: string | null = null, schemaVersion = SCHEMA_VERSION): string =>
  JSON.stringify({ schemaVersion, token } satisfies CollabToken)

/** Null if the text is not a collab token. */
export function parseCollabToken(raw: string): CollabToken | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const { schemaVersion, token } = value as Record<string, unknown>
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion)) return null
  if (token !== null && token !== undefined && typeof token !== 'string') return null
  return { schemaVersion, token: token ?? null }
}

/**
 * Reasons the server gives when it refuses or ends a connection (`onAuthenticationFailed` / close event of the
 * provider). The client reacts differently to each: reload the app, sign in again, show "no access", retry later.
 */
/**
 * Stateless message (Hocuspocus `sendStateless`) the server sends to a connection when everything that connection
 * sent is written to the database: after each store that covers its last change, and right after connecting when
 * nothing of the page waits to be stored. A browser shows "Saved" only if this message arrives while it has no
 * changes the server has not acknowledged (`unsyncedChanges === 0`) and it made no change since; any local change
 * means "Saving…" again until the next such message. Messages travel in order on one connection, so a message that
 * was sent before the server applied a change always arrives before that change's acknowledgement.
 */
export const SAVED_MESSAGE = 'twigpage:saved'

/**
 * Stateless message to the author of words that have no place on the page any more: they were typed into a block that
 * somebody else moved, changed or removed before the words arrived. The server keeps them in a version of the page;
 * `SAVED_MESSAGE` waits for that. If more words follow, the message comes again with the same `id` and all of them.
 */
export interface LostWordsMessage {
  id: string
  text: string
}
const LOST_WORDS = 'twigpage:lost-words:'

export const encodeLostWords = (message: LostWordsMessage): string => LOST_WORDS + JSON.stringify(message)

/** Null if the payload is another message. */
export function parseLostWords(payload: string): LostWordsMessage | null {
  return payload.startsWith(LOST_WORDS) ? (JSON.parse(payload.slice(LOST_WORDS.length)) as LostWordsMessage) : null
}

export const COLLAB_REASONS = {
  /** The browser runs another block schema than the server: reload the app. */
  schemaVersion: 'schema-version',
  /** No valid session or token. */
  unauthenticated: 'unauthenticated',
  /** The page does not exist or may not be seen; both look the same. */
  noAccess: 'no-access',
  /** Permissions changed while connected: connect again to get the new mode (for example read-only). */
  accessChanged: 'access-changed',
  /** The page was moved to the trash or deleted for good. */
  deleted: 'deleted',
  /** The document could not be loaded. Nothing was changed; try again later. */
  unavailable: 'unavailable',
  /** The document reached the size limit and takes no more changes. */
  tooLarge: 'too-large',
  /** A change nested blocks deeper than a page allows (`MAX_DOC_DEPTH`). It was not applied; the page stays as it was. */
  tooDeep: 'too-deep',
  /**
   * The stored page is older than this browser's copy: the database was restored from a backup. The browser's state
   * is not merged; it should drop its copy, reload the page, and offer its own unsaved text for copying.
   */
  restored: 'restored',
} as const
export type CollabReason = (typeof COLLAB_REASONS)[keyof typeof COLLAB_REASONS]

/**
 * Options of `BlockNoteEditor.create` that change the ProseMirror schema. Browser and server must pass the same ones,
 * together with the comment mark (the browser through `CommentsExtension`, the server through the plain mark).
 */
export const EDITOR_SCHEMA_OPTIONS = {
  tables: { splitCells: false, cellBackgroundColor: false, cellTextColor: false, headers: false },
} as const

interface SpecLike {
  spec: Record<string, unknown>
}
interface SchemaLike {
  nodes: Record<string, SpecLike>
  marks: Record<string, SpecLike>
}

/**
 * Everything of a ProseMirror schema that decides the document structure, as stable JSON. Server and browser must
 * produce the same text; rendering functions are left out on purpose.
 */
export function describeSchema(schema: SchemaLike): string {
  const pick = (spec: Record<string, unknown>) => {
    const attrs = spec['attrs'] as Record<string, { default?: unknown }> | undefined
    return {
      content: spec['content'] ?? null,
      marks: spec['marks'] ?? null,
      group: spec['group'] ?? null,
      inline: spec['inline'] ?? false,
      atom: spec['atom'] ?? false,
      excludes: spec['excludes'] ?? null,
      inclusive: spec['inclusive'] ?? null,
      attrs: Object.fromEntries(
        Object.entries(attrs ?? {})
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, attr]) => [name, attr.default ?? null]),
      ),
    }
  }
  const all = (specs: Record<string, SpecLike>) =>
    Object.fromEntries(
      Object.entries(specs)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, type]) => [name, pick(type.spec)]),
    )
  return JSON.stringify({ nodes: all(schema.nodes), marks: all(schema.marks) })
}
