/**
 * Numbers of Yjs clients: the server's are below 2^31, the browsers' from there on.
 *
 * Of two insertions at the same place that do not know each other, Yjs puts the one of the client with the lower number
 * first. When the server puts back letters that a change of somebody else took away (`Rescue` of the server), the
 * author may have typed on in the meantime, at the same place. So the letters that come back go before those typed
 * later, in every copy, and the sentence stays in order.
 */
const BROWSERS_FROM = 0x8000_0000

const random32 = (): number => globalThis.crypto.getRandomValues(new Uint32Array(1))[0]!

export const serverClientId = (): number => random32() % BROWSERS_FROM

export const browserClientId = (): number => BROWSERS_FROM + (random32() % BROWSERS_FROM)

export const isServerClientId = (client: number): boolean => client < BROWSERS_FROM
