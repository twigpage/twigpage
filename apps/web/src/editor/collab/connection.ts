import { HocuspocusProvider, WebSocketStatus } from '@hocuspocus/provider'
import type { QueryClient } from '@tanstack/react-query'
import { browserClientId, COLLAB_PATH, parseLostWords, SAVED_MESSAGE } from '@twigpage/schema/editor'
import * as Y from 'yjs'
import { checkSession } from '../../api/live-events.ts'
import { session } from '../../api/session.ts'
import { setUnsent } from '../../lib/unsent.ts'
import { readOwnCaret } from './ownCaret.ts'
import { type CollabReaction, collabReaction, collabToken } from './protocol.ts'
import {
  type ConnectionEvent,
  type ConnectionState,
  displacedText,
  fateOfText,
  initialConnectionState,
  isFinal,
  reduceConnection,
} from './status.ts'

/**
 * One live connection to the document of one page. Opened and closed through `pool.ts`, so that switching pages leaves
 * a socket, a document and listeners behind only as long as something has to be sent.
 */
export interface PageConnection {
  readonly pageId: string
  readonly doc: Y.Doc
  readonly provider: HocuspocusProvider
  getState(): ConnectionState
  subscribe(listener: () => void): () => void
  /** The person has copied the text of this tab after the connection ended. */
  textCopied(): void
  /** The person has seen or copied the words that have no place on the page any more. */
  displacedSeen(): void
  /** Asks the server again after an end that it may take back. */
  resume(): void
  /** Whether others see the person on the page. Not while it only sends what was left behind. */
  setPresent(present: boolean): void
  destroy(): void
}

export function collabUrl(location: Pick<Location, 'protocol' | 'host'> = window.location): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${COLLAB_PATH}`
}

const RETRY_UNAVAILABLE_MS = 5000

export interface ConnectOptions {
  url?: string
  /** The document as text, for copying it when no editor shows it. */
  text?(doc: Y.Doc, client: QueryClient): string
}

let connections = 0

export function connectPage(pageId: string, options: ConnectOptions = {}): PageConnection {
  const doc = new Y.Doc()
  // Letters that the server puts back go before those typed since (see `client-ids.ts`).
  doc.clientID = browserClientId()
  connections += 1
  const unsentKey = `text:${connections}`
  const displacedKey = `displaced:${connections}`
  let state = initialConnectionState
  const listeners = new Set<() => void>()
  let destroyed = false

  const dispatch = (event: ConnectionEvent) => {
    const next = reduceConnection(state, event)
    if (next === state) return
    const ended = !isFinal(state.phase) && isFinal(next.phase)
    state = next
    const fate = fateOfText(state)
    setUnsent(
      unsentKey,
      fate && {
        kind: 'text',
        pageId,
        fate,
        text: (client) => options.text?.(doc, client) ?? '',
        discard: () => dispatch({ type: 'givenUp' }),
      },
    )
    setUnsent(
      displacedKey,
      displacedText(state) === ''
        ? null
        : { kind: 'text', pageId, fate: 'displaced', text: () => displacedText(state), discard: displacedSeen },
    )
    for (const listener of listeners) listener()
    // After a final answer from the server, reconnecting would only be refused again.
    if (ended) queueMicrotask(() => stop())
  }

  const displacedSeen = () => dispatch({ type: 'displacedSeen' })

  // Merging keystrokes into one message per short window keeps the socket quiet without visible delay. But a change
  // that writes a block again (another type, a move) goes alone. If the letters typed just before were in the same
  // message, they would arrive deleted already, and the server could not tell them from letters their author took
  // back: somebody who does the same to that block at the same moment would have a copy without them, and as each
  // copy has something the other one lacks, the block would be there twice.
  let isRewriting = false
  doc.on('afterTransaction', (transaction: Y.Transaction) => {
    // Before the provider hears of the change.
    if (transaction.origin === provider || !deletesElements(transaction)) return
    isRewriting = true
    provider.flushPendingUpdates()
  })

  const provider: HocuspocusProvider = new HocuspocusProvider({
    url: options.url ?? collabUrl(),
    name: pageId,
    document: doc,
    token: collabToken,
    flushDelay: 50,
    // Called before the message is applied.
    onMessage: readOwnCaret,
    onStatus: ({ status }) =>
      dispatch({
        type: 'status',
        status:
          status === WebSocketStatus.Connected
            ? 'connected'
            : status === WebSocketStatus.Connecting
              ? 'connecting'
              : 'disconnected',
      }),
    onSynced: ({ state: synced }) => {
      if (synced) dispatch({ type: 'synced' })
    },
    onStateless: ({ payload }) => {
      const words = parseLostWords(payload)
      if (words) dispatch({ type: 'displaced', ...words })
      // Changes the server has not confirmed yet are newer than the state this message is about.
      if (payload === SAVED_MESSAGE && !provider.hasUnsyncedChanges) dispatch({ type: 'persisted' })
    },
    onAuthenticated: ({ scope }) => dispatch({ type: 'scope', readOnly: scope === 'readonly' }),
    // Everything final has a reason of its own. An unknown one can be a server in trouble, for example while its
    // database restarts; ending here would lose what was written offline.
    onAuthenticationFailed: ({ reason }) => react(collabReaction(reason) ?? { kind: 'retryLater' }),
    onClose: ({ event }) => {
      const reaction = collabReaction(event.reason)
      if (reaction) react(reaction)
    },
  })

  // Changes of others arrive with the provider as origin.
  doc.on('update', (_update: Uint8Array, origin: unknown) => {
    if (origin === provider) return
    dispatch({ type: 'changed' })
    // What is typed next is not part of that change either.
    if (isRewriting) provider.flushPendingUpdates()
    isRewriting = false
  })

  let retryTimer: ReturnType<typeof setTimeout> | undefined
  function react(reaction: CollabReaction) {
    if (reaction.kind === 'end') {
      dispatch({ type: 'ended', reason: reaction.reason })
      // The rest of the app has to know as well.
      if (reaction.reason === 'unauthenticated') void checkSession()
      return
    }
    if (reaction.kind === 'retryLater') dispatch({ type: 'unavailable' })
    // After a close the provider reconnects by itself; after a refusal on an open socket it has to ask again.
    clearTimeout(retryTimer)
    retryTimer = setTimeout(
      () => {
        if (!destroyed) void provider.authenticate()
      },
      reaction.kind === 'retryLater' ? RETRY_UNAVAILABLE_MS : 300,
    )
  }

  // Not called when the server was asked again in the meantime.
  function stop() {
    if (!destroyed && isFinal(state.phase)) provider.disconnect()
  }

  function resume() {
    if (destroyed || !isFinal(state.phase)) return
    dispatch({ type: 'resumed' })
    if (!isFinal(state.phase)) void provider.connect()
  }
  const stopListening = session.onRenewed(() => {
    if (state.phase === 'unauthenticated') resume()
  })

  return {
    pageId,
    doc,
    provider,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    textCopied: () => dispatch({ type: 'copied' }),
    displacedSeen,
    resume,
    setPresent(present) {
      // The editor only adds to a state that is there.
      provider.awareness?.setLocalState(present ? {} : null)
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      clearTimeout(retryTimer)
      stopListening()
      setUnsent(unsentKey, null)
      setUnsent(displacedKey, null)
      listeners.clear()
      provider.destroy()
      doc.destroy()
    },
  }
}

function deletesElements(transaction: Y.Transaction): boolean {
  let isFound = false
  if (transaction.deleteSet.clients.size > 0)
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
      isFound ||= struct instanceof Y.Item && struct.content instanceof Y.ContentType
    })
  return isFound
}
