import type { UserDirectory } from '../core/services.ts'
import type { Db } from '../db/index.ts'

export const userDirectory = (db: Db): UserDirectory => ({
  async authors(refs) {
    const ids = [...new Set(refs.flatMap((r) => (r.userId ? [r.userId] : [])))]
    const users = ids.length
      ? await db.selectFrom('users').select(['id', 'name', 'kind', 'avatar_url']).where('id', 'in', ids).execute()
      : []
    const byId = new Map(users.map((u) => [u.id, { id: u.id, name: u.name, kind: u.kind, avatarUrl: u.avatar_url }]))
    return refs.map((r) => ({ user: (r.userId && byId.get(r.userId)) || null, agent: r.agent }))
  },
})
