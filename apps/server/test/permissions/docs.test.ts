import { randomUUID } from 'node:crypto'
import { connect, textOf, typeInto, until } from '../docs/helpers.ts'
import { describePermissionCases, type PermissionAdapter } from './cases.ts'
import { allowed, sharedWorld } from './shared.ts'

/** Page content through the API, versions, and live editing over the WebSocket. */
const setup = sharedWorld({ listen: true })

const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] })

const content: PermissionAdapter = {
  async canRead(subject, pageId, world) {
    const reply = await subject.request<{ markdown?: string }>('GET', `/pages/${pageId}/content?format=markdown`)
    if (!allowed(reply.status)) return false
    const key = world.keyOf(pageId)!
    if (!JSON.stringify(reply.body).includes(world.word(key))) throw new Error('The content is not the page’s')
    return true
  },
  async canEdit(subject, pageId) {
    const operations = [{ op: 'append', blocks: [paragraph('added')] }]
    return allowed((await subject.request('POST', `/pages/${pageId}/edits`, { operations })).status)
  },
}
describePermissionCases('page content', content, setup)

const versions: PermissionAdapter = {
  async canRead(subject, pageId, world) {
    const list = allowed((await subject.request('GET', `/pages/${pageId}/versions`)).status)
    // A version the owner saved, read by its own id.
    const own = await world.subjects.owner.request<{ items: { id: string }[] }>('GET', `/pages/${pageId}/versions`)
    const versionId = own.status === 200 ? own.body.items[0]?.id : undefined
    if (versionId) {
      const read = allowed((await subject.request('GET', `/versions/${versionId}/content`)).status)
      if (read !== list) throw new Error('Version list and version content disagree')
    }
    return list
  },
  async canEdit(subject, pageId) {
    return allowed((await subject.request('POST', `/pages/${pageId}/versions`, { name: 'Checkpoint' })).status)
  },
}
describePermissionCases('versions', versions, async () => {
  const world = await setup()
  for (const pageId of Object.values(world.pages))
    await world.subjects.owner.request('POST', `/pages/${pageId}/versions`, { name: 'First' })
  return world
})

/** Opens the page live like a browser: synced with the page's text, refused, or (for some) read-only. */
async function openLive(world: Awaited<ReturnType<typeof setup>>, who: keyof typeof world.subjects, pageId: string) {
  const subject = world.subjects[who]
  const client = connect(
    world.app,
    pageId,
    subject.token ? { token: subject.token, noReconnect: true } : { user: subject.user, noReconnect: true },
  )
  let synced = false
  void client.synced.then(() => {
    synced = true
  })
  await until(() => synced || client.reasons.length > 0, 10_000, 'sync or refusal')
  return { client, synced }
}

const live: PermissionAdapter = {
  async canRead(subject, pageId, world) {
    const { client, synced } = await openLive(world, subject.who, pageId)
    try {
      if (synced && !textOf(client.fragment).includes(world.word(world.keyOf(pageId)!)))
        throw new Error('The live document is not the page’s')
      return synced
    } finally {
      client.destroy()
    }
  },
  async canEdit(subject, pageId, world) {
    const { client, synced } = await openLive(world, subject.who, pageId)
    try {
      if (!synced) return false
      // Write in any case: a read-only connection must not change the stored page either.
      const text = `live${randomUUID().replaceAll('-', '')}`
      if (!typeInto(client, 0, text)) throw new Error('Could not type into the document')
      if (client.readOnly) {
        await new Promise((resolve) => setTimeout(resolve, 300))
        await world.app.ctx.docs.flush()
        if (JSON.stringify(await world.app.ctx.docs.blocks(pageId)).includes(text))
          throw new Error('A read-only connection changed the page')
        return false
      }
      await until(async () => JSON.stringify(await world.app.ctx.docs.blocks(pageId)).includes(text), 10_000, 'save')
      return true
    } finally {
      client.destroy()
    }
  },
}
describePermissionCases('live editing', live, setup)
