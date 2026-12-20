import { describe, expect, it } from 'vitest'
import {
  embeddedIpv4,
  isBlockedAddress,
  OutboundAllowList,
  OutboundError,
  outboundRequest,
  resolveAllowed,
} from '../../src/core/outbound.ts'
import { Receiver } from './receiver.ts'

describe('outbound requests', () => {
  it('knows private, reserved and embedded addresses', () => {
    for (const address of [
      '10.0.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.31.255.255',
      '192.168.1.1',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      'fe80::1',
      'fd00:ec2::254',
      '::ffff:127.0.0.1',
      '::ffff:a00:1',
      '64:ff9b::a00:1',
      '2002:a00:1::',
    ])
      expect(isBlockedAddress(address), address).toBe(true)
    for (const address of ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946', '::ffff:93.184.216.34'])
      expect(isBlockedAddress(address), address).toBe(false)
    expect(embeddedIpv4('::ffff:10.1.2.3')).toBe('10.1.2.3')
  })

  it('allows what OUTBOUND_ALLOW names: hosts, addresses and ranges', async () => {
    const allow = new OutboundAllowList(['hooks.internal', '10.0.0.0/8', '192.168.1.5', 'fd00::/8'])
    const lookup = (address: string) => async () => [
      { address, family: address.includes(':') ? (6 as const) : (4 as const) },
    ]
    expect(await resolveAllowed('hooks.internal', allow, lookup('172.16.0.1'))).toMatchObject({ address: '172.16.0.1' })
    expect(await resolveAllowed('a.example.com', allow, lookup('10.9.9.9'))).toMatchObject({ address: '10.9.9.9' })
    expect(await resolveAllowed('a.example.com', allow, lookup('::ffff:10.9.9.9'))).toMatchObject({
      address: '::ffff:10.9.9.9',
    })
    expect(await resolveAllowed('192.168.1.5', allow)).toMatchObject({ address: '192.168.1.5' })
    await expect(resolveAllowed('192.168.1.6', allow)).rejects.toThrow(/private or reserved/)
    await expect(resolveAllowed('a.example.com', allow, lookup('169.254.169.254'))).rejects.toThrow(
      /private or reserved/,
    )
    // One bad address among good ones is enough to refuse.
    const mixed = async () => [
      { address: '93.184.216.34', family: 4 as const },
      { address: '127.0.0.1', family: 4 as const },
    ]
    await expect(resolveAllowed('a.example.com', allow, mixed)).rejects.toBeInstanceOf(OutboundError)
    await expect(resolveAllowed('nothing.invalid', allow)).rejects.toThrow(/could not be resolved/)
  })

  it('connects to the checked address, never follows redirects, and cuts long answers', async () => {
    const receiver = await new Receiver().start()
    try {
      receiver.behave = (req, res) => {
        res.statusCode = req.url === '/hook' ? 301 : 200
        res.setHeader('location', 'http://127.0.0.1/elsewhere')
        res.end('y'.repeat(50_000))
      }
      const port = new URL(receiver.url).port
      const allow = new OutboundAllowList(['127.0.0.1', 'hooks.example.com'])
      // The name resolves to the receiver only through the checked lookup.
      const answer = await outboundRequest(
        `http://hooks.example.com:${port}/hook`,
        {},
        { allow, maxResponseBytes: 1000, lookup: async () => [{ address: '127.0.0.1', family: 4 }] },
      )
      expect(answer.status).toBe(301)
      expect(answer.body.length).toBe(1000)
      expect(answer.truncated).toBe(true)
      expect(receiver.received).toHaveLength(1)
      expect(receiver.received[0]!.headers.host).toBe(`hooks.example.com:${port}`)
      await expect(outboundRequest(`http://example.com/`, {}, { allow })).rejects.toThrow(/Plain http is not allowed/)
    } finally {
      await receiver.stop()
    }
  })
})
