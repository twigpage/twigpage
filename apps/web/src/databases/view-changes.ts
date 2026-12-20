import type { QueryClient } from '@tanstack/react-query'
import {
  changeColumns,
  changeGroups,
  type Database,
  type UpdateView,
  type View,
  type ViewConfig,
} from '@twigpage/schema/api'
import { keys } from '../api/queries.ts'
import { createPending } from '../lib/pending.ts'
import { setUnsent } from '../lib/unsent.ts'
import { dbApi } from './api.ts'

interface Step {
  readonly databaseId: string
  readonly viewId: string
  readonly change: UpdateView
  /** Loads the database again from the server. */
  readonly reload: () => void
  /**
   * The database was loaded while it was on its way. The server may have saved it before or after what that holds, so
   * its answer cannot be trusted: the database is loaded again after it.
   */
  overlapped: boolean
}

const pending = createPending<Step>()
/** The views with changes on their way, as the server has them. */
const known = new Map<string, View>()
/** The last request for each view. The next one starts when it is answered. */
const last = new Map<string, Promise<unknown>>()

/** What a view looks like after a change, as the server works it out as well. */
function changedConfig(before: ViewConfig, { config, columns, groups }: UpdateView): ViewConfig {
  const next = { ...before, ...config } as ViewConfig
  return {
    ...next,
    columns: changeColumns(next.columns, columns ?? []),
    hiddenGroups: changeGroups(next.hiddenGroups, groups ?? []),
  }
}

function apply(db: Database, { viewId, change }: Step): Database {
  const views = db.views.map((view) =>
    view.id === viewId
      ? {
          ...view,
          ...(change.name ? { name: change.name } : {}),
          ...(change.type ? { type: change.type } : {}),
          config: changedConfig(view.config, change),
        }
      : view,
  )
  const moving = views.find((view) => view.id === viewId)
  if (change.after === undefined || !moving) return { ...db, views }
  const rest = views.filter((view) => view.id !== viewId)
  const index = change.after === null ? 0 : rest.findIndex((view) => view.id === change.after) + 1
  rest.splice(index, 0, moving)
  return { ...db, views: rest }
}

/** To be called when a database is requested. The function it returns puts the changes on top that the answer lacks. */
export function requestDatabase(): (db: Database) => Database {
  const missing = pending.requested()
  return (db) => {
    const steps = missing().filter((step) => step.databaseId === db.id)
    for (const step of steps)
      if (pending.waiting.includes(step)) step.overlapped = true
      else step.reload()
    for (const { viewId } of pending.waiting) {
      const view = db.views.find((one) => one.id === viewId)
      if (view) known.set(viewId, view)
    }
    return steps.reduce(apply, db)
  }
}

/**
 * Changes a view on the screen at once and for everyone on the server. Changes of one view are sent one after the
 * other: answers that overtake each other would bring back what was changed in between. A refusal takes back this change
 * only.
 */
export async function changeView(
  client: QueryClient,
  databaseId: string,
  viewId: string,
  change: UpdateView,
): Promise<View> {
  const key = keys.database(databaseId)
  const update = (next: (db: Database) => Database) => client.setQueryData<Database>(key, (db) => (db ? next(db) : db))
  const step: Step = {
    databaseId,
    viewId,
    change,
    reload: () => void client.invalidateQueries({ queryKey: key }),
    overlapped: false,
  }
  const view = client.getQueryData<Database>(key)?.views.find((one) => one.id === viewId)
  if (view && !known.has(viewId)) known.set(viewId, view)
  pending.add(step)
  setUnsent(`view:${viewId}`, { kind: 'cell', pageId: databaseId, fate: 'sending' })
  update((db) => apply(db, step))

  const request = (last.get(viewId) ?? Promise.resolve()).then(() => dbApi.updateView(viewId, change))
  const settled = request.then(
    () => undefined,
    () => undefined,
  )
  last.set(viewId, settled)
  /** The view as the server has it, with the changes that still wait. */
  const settle = (now: View | undefined, saved: boolean) => {
    pending.remove(step, saved)
    const next = pending.waiting.filter((other) => other.viewId === viewId)
    if (next.length === 0) {
      known.delete(viewId)
      setUnsent(`view:${viewId}`, null)
    } else if (now) known.set(viewId, now)
    if (now) update((db) => next.reduce(apply, { ...db, views: db.views.map((v) => (v.id === viewId ? now : v)) }))
    if (last.get(viewId) === settled) last.delete(viewId)
  }
  try {
    const saved = await request
    settle(step.overlapped ? undefined : saved, true)
    if (step.overlapped) step.reload()
    return saved
  } catch (error) {
    settle(known.get(viewId), false)
    // The place among the other views, and whatever else has changed.
    void client.invalidateQueries({ queryKey: key })
    throw error
  }
}
