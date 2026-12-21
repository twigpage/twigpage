import { loadImporter } from '@twigpage/importers'
import { Id, ImportRun, StartImport } from '@twigpage/schema/api'
import { z } from 'zod'
import { nameOf } from '../core/audit-names.ts'
import { badRequest, notFound } from '../core/errors.ts'
import { newId } from '../core/ids.ts'
import type { Api, Routes } from '../core/routes.ts'
import { requireAdmin, requirePage, requireSpace } from '../permissions/index.ts'
import {
  RESUME_JOB,
  RUN_JOB,
  type RunOptions,
  removeOldRuns,
  resumeRuns,
  runImportJob,
  toApiRun,
  tokenPurpose,
} from './runs.ts'

export { removeOldRuns, resumeRuns, runImportJob } from './runs.ts'

export const CLEANUP_JOB = 'imports.cleanup'

const Params = z.object({ id: Id })
const DAY_SECONDS = 86_400

/**
 * Imports from other products, for administrators. A run is a background job that writes as the system (so nobody is
 * notified), keeps its progress in `import_runs` and continues after a restart. The access token for the source is
 * stored encrypted for the run only.
 */
export const routes: Routes = async (api, ctx) => {
  ctx.jobs.define<{ runId: string }>(RUN_JOB, (data, signal) => runImportJob(ctx, data.runId, signal), {
    concurrency: 1,
    // A run is continued by `imports.resume` from its checkpoint, not repeated by the queue.
    retryLimit: 0,
    timeoutSeconds: DAY_SECONDS,
  })
  ctx.jobs.define(RESUME_JOB, async () => void (await resumeRuns(ctx)), { schedule: '* * * * *', concurrency: 1 })
  ctx.jobs.define(CLEANUP_JOB, () => removeOldRuns(ctx), { schedule: '37 4 * * *' })

  await api.register(async (scope) => {
    const admin = scope as unknown as Api
    admin.addHook('preHandler', async (request) => requireAdmin(request.actor))

    admin.post(
      '/admin/imports',
      { schema: { body: StartImport, response: { 201: ImportRun } } },
      async (request, reply) => {
        const input = request.body
        const importer = await loadImporter(input.source)
        if (!importer) throw badRequest(`There is no importer for "${input.source}".`)
        const invalid = input.roots.findIndex((root) => !importer.validRoot(root))
        if (invalid >= 0) throw badRequest(`Root ${invalid + 1} is no page or database of ${importer.name}.`)
        const id = newId()
        const row = await ctx.transaction(request.actor, async (tx) => {
          await requireSpace(tx.db, tx.actor, input.spaceId, 'edit')
          if (input.parentId) {
            const { page } = await requirePage(tx.db, tx.actor, input.parentId, 'edit')
            if (page.space_id !== input.spaceId) throw badRequest('The parent page belongs to another space.')
            if (page.kind === 'database') throw badRequest('An import cannot go into a database.')
          }
          const options: RunOptions = { spaceId: input.spaceId, parentId: input.parentId, roots: input.roots }
          const created = await tx.db
            .insertInto('import_runs')
            .values({
              id,
              source: input.source,
              status: 'queued',
              options: JSON.stringify(options),
              token: ctx.secrets.seal(input.token, tokenPurpose(id)),
              step: 'Waiting',
              created_by: tx.actor.userId,
            })
            .returningAll()
            .executeTakeFirstOrThrow()
          await tx.audit(
            'import.started',
            { kind: 'import', id },
            { source: input.source, spaceId: input.spaceId, space: await nameOf(tx.db, 'space', input.spaceId) },
          )
          await ctx.jobs.enqueue(RUN_JOB, { runId: id }, { tx, key: `import:${id}` })
          return created
        })
        return reply.status(201).send(toApiRun(row))
      },
    )

    admin.get('/admin/imports', { schema: { response: { 200: z.array(ImportRun) } } }, async () => {
      const rows = await ctx.db.selectFrom('import_runs').selectAll().orderBy('created_at', 'desc').limit(100).execute()
      return rows.map(toApiRun)
    })

    admin.get('/admin/imports/:id', { schema: { params: Params, response: { 200: ImportRun } } }, async (request) => {
      const row = await ctx.db
        .selectFrom('import_runs')
        .selectAll()
        .where('id', '=', request.params.id)
        .executeTakeFirst()
      if (!row) throw notFound('Import')
      return toApiRun(row)
    })

    admin.post(
      '/admin/imports/:id/cancel',
      { schema: { params: Params, response: { 200: ImportRun } } },
      async (request) => {
        return ctx.transaction(request.actor, async (tx) => {
          const row = await tx.db
            .updateTable('import_runs')
            // A running worker notices at its next step and stops there; what it imported stays.
            .set({ status: 'cancelled', token: null, finished_at: new Date() })
            .where('id', '=', request.params.id)
            .where('status', 'in', ['queued', 'running'])
            .returningAll()
            .executeTakeFirst()
          if (row) {
            await tx.audit('import.cancelled', { kind: 'import', id: row.id })
            return toApiRun(row)
          }
          const existing = await tx.db
            .selectFrom('import_runs')
            .selectAll()
            .where('id', '=', request.params.id)
            .executeTakeFirst()
          if (!existing) throw notFound('Import')
          return toApiRun(existing)
        })
      },
    )
  })
}
