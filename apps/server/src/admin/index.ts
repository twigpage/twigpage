import {
  AdminAccess,
  AdminUser,
  AdminUserQuery,
  ApiToken,
  AuditEntry,
  AuditQuery,
  CreatedToken,
  CreateServiceAccount,
  CreateToken,
  cursorPage,
  Group,
  GroupMember,
  Id,
  Ok,
  SaveGroup,
  UpdateUser,
} from '@twigpage/schema/api'
import { z } from 'zod'
import { issueToken, listTokens, revokeToken } from '../auth/sessions.ts'
import { nameOf } from '../core/audit-names.ts'
import { notFound } from '../core/errors.ts'
import type { Api, Routes } from '../core/routes.ts'
import { requireAdmin } from '../permissions/index.ts'
import { grantSelfAccess, listAudit } from './access.ts'
import {
  addMember,
  createGroup,
  deleteGroup,
  getGroup,
  listGroups,
  listMembers,
  removeMember,
  updateGroup,
} from './groups.ts'
import { createServiceAccount, endUserSessions, listUsers, requireServiceAccount, updateUser } from './users.ts'

const ok = { ok: true as const }
const UserParams = z.object({ id: Id })
const GroupParams = z.object({ id: Id })
const MemberParams = z.object({ id: Id, userId: Id })
const TokenParams = z.object({ id: Id, tokenId: Id })

export const routes: Routes = async (api, ctx) => {
  const { db } = ctx
  // Everything here is administration; read-only tokens are refused as well (see `requireAdmin`).
  await api.register(async (scope) => {
    const admin = scope as unknown as Api
    admin.addHook('preHandler', async (request) => requireAdmin(request.actor))

    admin.get(
      '/admin/users',
      { schema: { querystring: AdminUserQuery, response: { 200: z.array(AdminUser) } } },
      async (request) => listUsers(db, request.query),
    )
    admin.patch(
      '/admin/users/:id',
      { schema: { params: UserParams, body: UpdateUser, response: { 200: AdminUser } } },
      async (request) => updateUser(ctx, request.actor, request.params.id, request.body),
    )
    admin.delete(
      '/admin/users/:id/sessions',
      { schema: { params: UserParams, response: { 200: Ok } } },
      async (request) => {
        await endUserSessions(ctx, request.actor, request.params.id)
        return ok
      },
    )
    admin.post(
      '/admin/service-accounts',
      { schema: { body: CreateServiceAccount, response: { 201: AdminUser } } },
      async (request, reply) =>
        reply.status(201).send(await createServiceAccount(ctx, request.actor, request.body.name)),
    )

    admin.get(
      '/admin/users/:id/tokens',
      { schema: { params: UserParams, response: { 200: z.array(ApiToken) } } },
      async (request) => {
        await requireServiceAccount(db, request.params.id)
        return listTokens(db, request.params.id)
      },
    )
    admin.post(
      '/admin/users/:id/tokens',
      { schema: { params: UserParams, body: CreateToken, response: { 201: CreatedToken } } },
      async (request, reply) => {
        await requireServiceAccount(db, request.params.id)
        const created = await issueToken(db, request.actor, request.params.id, request.body)
        await ctx.transaction(request.actor, async (tx) =>
          tx.audit(
            'token.created',
            { kind: 'token', id: created.id },
            {
              userId: request.params.id,
              userName: await nameOf(tx.db, 'user', request.params.id),
              name: created.name,
              scope: created.scope,
            },
          ),
        )
        return reply.status(201).send(created)
      },
    )
    admin.delete(
      '/admin/users/:id/tokens/:tokenId',
      { schema: { params: TokenParams, response: { 200: Ok } } },
      async (request) => {
        await requireServiceAccount(db, request.params.id)
        const { id: userId, tokenId } = request.params
        const name = await revokeToken(db, userId, tokenId)
        if (name === null) throw notFound('Token')
        await ctx.transaction(request.actor, async (tx) => {
          await tx.audit(
            'token.revoked',
            { kind: 'token', id: tokenId },
            { userId, userName: await nameOf(tx.db, 'user', userId), name },
          )
          await tx.emit('access.changed', { targetIds: [], userIds: [userId] })
        })
        return ok
      },
    )

    admin.get('/admin/groups', { schema: { response: { 200: z.array(Group) } } }, async () => listGroups(db))
    admin.post('/admin/groups', { schema: { body: SaveGroup, response: { 201: Group } } }, async (request, reply) =>
      reply.status(201).send(await createGroup(ctx, request.actor, request.body)),
    )
    admin.patch(
      '/admin/groups/:id',
      { schema: { params: GroupParams, body: SaveGroup.partial(), response: { 200: Group } } },
      async (request) => updateGroup(ctx, request.actor, request.params.id, request.body),
    )
    admin.delete('/admin/groups/:id', { schema: { params: GroupParams, response: { 200: Ok } } }, async (request) => {
      await deleteGroup(ctx, request.actor, request.params.id)
      return ok
    })
    admin.get(
      '/admin/groups/:id/members',
      { schema: { params: GroupParams, response: { 200: z.array(GroupMember) } } },
      async (request) => listMembers(db, request.params.id),
    )
    admin.put(
      '/admin/groups/:id/members/:userId',
      { schema: { params: MemberParams, response: { 200: Group } } },
      async (request) => {
        await addMember(ctx, request.actor, request.params.id, request.params.userId)
        return getGroup(db, request.params.id)
      },
    )
    admin.delete(
      '/admin/groups/:id/members/:userId',
      { schema: { params: MemberParams, response: { 200: Group } } },
      async (request) => {
        await removeMember(ctx, request.actor, request.params.id, request.params.userId)
        return getGroup(db, request.params.id)
      },
    )

    admin.get(
      '/admin/audit',
      { schema: { querystring: AuditQuery, response: { 200: cursorPage(AuditEntry) } } },
      async (request) => listAudit(db, request.query),
    )
    admin.post('/admin/access', { schema: { body: AdminAccess, response: { 200: Ok } } }, async (request) => {
      await grantSelfAccess(ctx, request.actor, request.body.targetId)
      return ok
    })
  })
}
