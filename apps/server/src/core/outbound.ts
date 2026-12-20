import { lookup as dnsLookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'

/**
 * Requests from the server to addresses that people configure (webhooks, imports). They must not reach internal
 * services: the host name is resolved here, every address is checked, and the connection goes to exactly the checked
 * address, so a DNS answer that changes between check and connect (DNS rebinding) cannot slip through.
 *
 * Refused unless `OUTBOUND_ALLOW` names the host, the address or a range containing it: private, loopback, link-local
 * (with cloud metadata services), carrier-grade NAT, multicast, documentation and reserved ranges, and IPv6 forms that
 * carry or reach such an IPv4 address (IPv4-mapped and -translated, IPv4-compatible, NAT64, 6to4, Teredo).
 */

const BLOCKED_V4 = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
]
const BLOCKED_V6 = [
  '::/128',
  '::1/128',
  // IPv4-translated addresses (SIIT): like IPv4-mapped ones, they stand for an IPv4 host.
  '::ffff:0:0:0/96',
  // Local-use NAT64: reaches IPv4 hosts through a translator of the operator's own network.
  '64:ff9b:1::/48',
  '100::/64',
  // IETF protocol assignments, among them Teredo, which tunnels to IPv4.
  '2001::/23',
  '2001:db8::/32',
  'fc00::/7',
  'fe80::/10',
  'fec0::/10',
  'ff00::/8',
]

const blocked = new BlockList()
for (const range of BLOCKED_V4) blocked.addSubnet(range.split('/')[0]!, Number(range.split('/')[1]), 'ipv4')
for (const range of BLOCKED_V6) blocked.addSubnet(range.split('/')[0]!, Number(range.split('/')[1]), 'ipv6')

export type OutboundErrorCode = 'blocked' | 'dns' | 'timeout' | 'network' | 'invalid_url'
export class OutboundError extends Error {
  readonly code: OutboundErrorCode
  constructor(code: OutboundErrorCode, message: string) {
    super(message)
    this.name = 'OutboundError'
    this.code = code
  }
}

/** The eight 16-bit groups of an IPv6 address. */
function groups(address: string): number[] {
  let text = address.toLowerCase()
  // A trailing dotted IPv4 part (`::ffff:10.0.0.1`) becomes two groups.
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text)
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number]
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head, tail] = text.includes('::') ? text.split('::') : [text, null]
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const fill = tail === null ? [] : Array(8 - left.length - right.length).fill('0')
  return [...left, ...fill, ...right].map((part) => Number.parseInt(part || '0', 16))
}

const v4 = (high: number, low: number) => `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`

/** The IPv4 address an IPv6 address carries, if it is one of the forms that reach IPv4 hosts. */
export function embeddedIpv4(address: string): string | null {
  const g = groups(address)
  const zeros = (from: number, to: number) => g.slice(from, to).every((part) => part === 0)
  if (zeros(0, 5) && g[5] === 0xffff) return v4(g[6]!, g[7]!) // IPv4-mapped
  if (zeros(0, 6) && (g[6] !== 0 || g[7]! > 1)) return v4(g[6]!, g[7]!) // IPv4-compatible (deprecated)
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return v4(g[6]!, g[7]!) // NAT64
  if (g[0] === 0x2002) return v4(g[1]!, g[2]!) // 6to4
  return null
}

/** Whether an address is in a range that must not be reached without permission. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return blocked.check(address, 'ipv4')
  if (family === 6) {
    const inner = embeddedIpv4(address)
    if (inner !== null && blocked.check(inner, 'ipv4')) return true
    return blocked.check(address, 'ipv6')
  }
  return true
}

/** Entries of `OUTBOUND_ALLOW`: host names, addresses and ranges in CIDR notation. */
export class OutboundAllowList {
  readonly #hosts = new Set<string>()
  readonly #ranges = new BlockList()

  constructor(entries: readonly string[]) {
    for (const raw of entries) {
      const entry = raw
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
      if (!entry) continue
      const [address, bits] = entry.split('/') as [string, string | undefined]
      const family = isIP(address)
      if (family === 0) {
        this.#hosts.add(entry.replace(/\.$/, ''))
        continue
      }
      const type = family === 4 ? 'ipv4' : 'ipv6'
      if (bits === undefined) this.#ranges.addAddress(address, type)
      else this.#ranges.addSubnet(address, Number(bits), type)
    }
  }

  host(hostname: string): boolean {
    return this.#hosts.has(normalHost(hostname))
  }

  address(address: string): boolean {
    const family = isIP(address)
    if (family === 0) return false
    if (this.#ranges.check(address, family === 4 ? 'ipv4' : 'ipv6')) return true
    const inner = family === 6 ? embeddedIpv4(address) : null
    return inner !== null && this.#ranges.check(inner, 'ipv4')
  }
}

const normalHost = (hostname: string) =>
  hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')

export interface ResolvedAddress {
  address: string
  family: 4 | 6
}
export type Lookup = (hostname: string) => Promise<ResolvedAddress[]>
const systemLookup: Lookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }))

/**
 * Resolves a host and returns the address to connect to. Refuses if any address of the host is blocked: a name that
 * points to public and private addresses at once is not trustworthy.
 */
export async function resolveAllowed(
  hostname: string,
  allow: OutboundAllowList,
  lookup: Lookup = systemLookup,
): Promise<ResolvedAddress> {
  const host = normalHost(hostname)
  const literal = isIP(host)
  let addresses: ResolvedAddress[]
  if (literal) addresses = [{ address: host, family: literal === 6 ? 6 : 4 }]
  else {
    try {
      addresses = await lookup(host)
    } catch (error) {
      throw new OutboundError(
        'dns',
        `The host ${host} could not be resolved (${(error as NodeJS.ErrnoException).code ?? 'error'}).`,
      )
    }
    if (addresses.length === 0) throw new OutboundError('dns', `The host ${host} has no address.`)
  }
  const named = allow.host(host)
  for (const { address } of addresses) {
    if (isBlockedAddress(address) && !named && !allow.address(address))
      throw new OutboundError(
        'blocked',
        `The address ${address} of ${host} is in a private or reserved network. An administrator can allow it with OUTBOUND_ALLOW.`,
      )
  }
  return addresses[0]!
}

export interface OutboundRequest {
  method?: string
  headers?: Record<string, string>
  body?: string | Buffer
}
export interface OutboundOptions {
  /** Entries of `OUTBOUND_ALLOW`. */
  allow: OutboundAllowList
  /** For everything together: connecting, sending and reading the answer. */
  timeoutMs?: number
  /** Further bytes of the answer are not read; `truncated` says so. */
  maxResponseBytes?: number
  /** Plain HTTP only for hosts that the allow list names (by name, address or range). */
  allowHttp?: 'always' | 'allowed-hosts'
  /** Replaces DNS, for tests. */
  lookup?: Lookup
}
export interface OutboundResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
  truncated: boolean
}

/** Whether plain HTTP may be used for this host. Decided on the name in the address, before any DNS lookup. */
export function httpAllowed(url: URL, allow: OutboundAllowList): boolean {
  const host = normalHost(url.hostname)
  return allow.host(host) || allow.address(host)
}

/**
 * Sends one request. Redirects are never followed: the answer with status 3xx is returned like any other, so that a
 * redirect cannot lead to an address that was not checked.
 */
export async function outboundRequest(
  target: string | URL,
  request: OutboundRequest,
  options: OutboundOptions,
): Promise<OutboundResponse> {
  let url: URL
  try {
    url = new URL(target)
  } catch {
    throw new OutboundError('invalid_url', 'The address is not valid.')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new OutboundError('invalid_url', 'Only https and http addresses are possible.')
  if (url.protocol === 'http:' && options.allowHttp !== 'always' && !httpAllowed(url, options.allow))
    throw new OutboundError('blocked', `Plain http is not allowed for ${url.hostname}. Use https.`)

  const timeoutMs = options.timeoutMs ?? 10_000
  const maxBytes = options.maxResponseBytes ?? 1024 * 1024
  const deadline = AbortSignal.timeout(timeoutMs)
  const resolved = await withDeadline(resolveAllowed(url.hostname, options.allow, options.lookup), deadline, timeoutMs)

  return new Promise<OutboundResponse>((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http
    const req = client.request(
      url,
      {
        method: request.method ?? 'GET',
        headers: request.headers,
        signal: deadline,
        agent: false,
        // Connect to the address that was checked, whatever DNS says now.
        lookup: (_hostname, opts, callback) => {
          if ((opts as { all?: boolean }).all) callback(null, [resolved] as never)
          else callback(null, resolved.address, resolved.family)
        },
        ...(url.protocol === 'https:' ? { servername: isIP(normalHost(url.hostname)) ? undefined : url.hostname } : {}),
      },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        let truncated = false
        let done = false
        const finish = () => {
          if (done) return
          done = true
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks), truncated })
        }
        res.on('data', (chunk: Buffer) => {
          if (done) return
          const room = maxBytes - size
          if (chunk.length <= room) {
            chunks.push(chunk)
            size += chunk.length
            return
          }
          // Enough read: keep what fits, stop the transfer.
          chunks.push(chunk.subarray(0, room))
          size = maxBytes
          truncated = true
          finish()
          res.destroy()
        })
        res.on('end', finish)
        res.on('error', (error) => {
          if (done) return
          done = true
          reject(networkError(error, deadline, timeoutMs))
        })
      },
    )
    req.on('error', (error) => reject(networkError(error, deadline, timeoutMs)))
    req.end(request.body)
  })
}

function networkError(error: Error, deadline: AbortSignal, timeoutMs: number): OutboundError {
  if (deadline.aborted) return new OutboundError('timeout', `No complete answer within ${timeoutMs / 1000} seconds.`)
  const code = (error as NodeJS.ErrnoException).code
  return new OutboundError('network', code ? `Connection failed (${code}).` : `Connection failed: ${error.message}`)
}

function withDeadline<T>(promise: Promise<T>, deadline: AbortSignal, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new OutboundError('timeout', `No complete answer within ${timeoutMs / 1000} seconds.`))
    if (deadline.aborted) return abort()
    deadline.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => deadline.removeEventListener('abort', abort))
  })
}
