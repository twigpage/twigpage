import { createHmac } from 'node:crypto'
import { httpAllowed, type Lookup, OutboundAllowList, OutboundError, outboundRequest } from '../core/outbound.ts'
import type { Telemetry } from '../telemetry/index.ts'

export const TIMEOUT_MS = 10_000
/** Receivers only need to say yes or no; the answer is read up to this size for the error message and then dropped. */
const MAX_ANSWER_BYTES = 16 * 1024
const MAX_ERROR_CHARS = 300

/** For tests: replaces DNS, shortens the timeout. */
export const testHooks: { lookup?: Lookup; timeoutMs?: number } = {}

/** Checks an address when a webhook is saved, so that obvious mistakes show at once. Returns the problem, or null. */
export function checkTargetUrl(value: string, allow: readonly string[]): string | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'The address is not valid.'
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'The address must start with https://.'
  if (url.username || url.password) return 'The address must not contain a user name or password.'
  if (url.protocol === 'http:' && !httpAllowed(url, new OutboundAllowList(allow)))
    return `Plain http is not allowed for ${url.hostname}. Use https, or ask an administrator to add the host to OUTBOUND_ALLOW.`
  return null
}

/** `v1` of the signature header: HMAC-SHA256 of `<timestamp>.<body>` with the webhook secret, as hex. */
export const signature = (secret: string, timestamp: number, body: string): string =>
  createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')

export interface SendResult {
  ok: boolean
  responseStatus: number | null
  error: string | null
  durationMs: number
}

interface Message {
  url: string
  secret: string
  body: string
  deliveryId: string
  event: string
  allow: readonly string[]
}

export function sendSigned({ telemetry, ...message }: Message & { telemetry: Telemetry }): Promise<SendResult> {
  return telemetry.step({ kind: 'webhook.send', name: message.event }, async (note) => {
    const result = await send(message)
    if (result.responseStatus !== null) note({ status: result.responseStatus })
    if (!result.ok) note({ failed: result.responseStatus === null ? 'unreachable' : String(result.responseStatus) })
    return result
  })
}

async function send(input: Message): Promise<SendResult> {
  const started = performance.now()
  const timestamp = Math.floor(Date.now() / 1000)
  const took = () => Math.round(performance.now() - started)
  try {
    const answer = await outboundRequest(
      input.url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'Twigpage-Webhooks/1',
          'x-twigpage-event': input.event,
          'x-twigpage-delivery': input.deliveryId,
          'x-twigpage-signature': `t=${timestamp},v1=${signature(input.secret, timestamp, input.body)}`,
        },
        body: input.body,
      },
      {
        allow: new OutboundAllowList(input.allow),
        timeoutMs: testHooks.timeoutMs ?? TIMEOUT_MS,
        maxResponseBytes: MAX_ANSWER_BYTES,
        ...(testHooks.lookup ? { lookup: testHooks.lookup } : {}),
      },
    )
    if (answer.status >= 200 && answer.status < 300)
      return { ok: true, responseStatus: answer.status, error: null, durationMs: took() }
    const location = answer.headers.location
    const error =
      answer.status >= 300 && answer.status < 400
        ? `The receiver answered with a redirect${location ? ` to ${String(location).slice(0, 200)}` : ''}. Redirects are not followed; save the final address instead.`
        : `The receiver answered with status ${answer.status}${excerpt(answer.body)}.`
    return { ok: false, responseStatus: answer.status, error, durationMs: took() }
  } catch (error) {
    if (error instanceof OutboundError)
      return { ok: false, responseStatus: null, error: error.message, durationMs: took() }
    throw error
  }
}

function excerpt(body: Buffer): string {
  const text = body.toString('utf8').replace(/\s+/g, ' ').trim()
  if (!text) return ''
  return `: ${text.slice(0, MAX_ERROR_CHARS)}${text.length > MAX_ERROR_CHARS ? '…' : ''}`
}
