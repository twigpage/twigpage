import { describe, expect, it } from 'vitest'
import { isBlockedAddress } from '../../src/core/outbound.ts'

describe('outbound requests', () => {
  it('refuses the rarer IPv6 forms that reach IPv4 or internal networks', () => {
    for (const address of [
      // IPv4-translated (SIIT), local-use NAT64 and Teredo carry or reach IPv4 addresses.
      '::ffff:0:7f00:1',
      '::ffff:0:a00:1',
      '64:ff9b:1::a00:1',
      '2001:0:4136:e378:8000:63bf:80ff:fffe',
    ])
      expect(isBlockedAddress(address), address).toBe(true)
    // Ordinary public addresses stay reachable.
    for (const address of ['2606:2800:220:1:248:1893:25c8:1946', '2a00:1450:4001:80b::200e'])
      expect(isBlockedAddress(address), address).toBe(false)
  })

  it('normalises numeric IPv4 forms before the check', () => {
    for (const url of ['http://2130706433/', 'http://0x7f.1/', 'http://017700000001/', 'http://127.1/'])
      expect(isBlockedAddress(new URL(url).hostname), url).toBe(true)
  })
})
