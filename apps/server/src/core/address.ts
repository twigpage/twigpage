import { isIP } from 'node:net'

/**
 * The address a request came from, as the audit log stores it. Behind a proxy this is only the visitor's address if
 * `TRUST_PROXY` says how many proxies to believe. The header such proxies fill may hold any text, so only real
 * addresses pass; everything else counts as unknown.
 */
export function clientAddress(ip: string | null | undefined): string | null {
  if (!ip) return null
  // IPv4 that arrived on an IPv6 socket reads `::ffff:192.0.2.7`.
  const plain = /^::ffff:/i.test(ip) && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip
  return isIP(plain) ? plain.toLowerCase() : null
}
