import { useQueryClient } from '@tanstack/react-query'
import type { Database, Property, UpdateView, View, ViewConfig, ViewType } from '@twigpage/schema/api'
import { useCallback } from 'react'
import { isStale } from '../api/errors.ts'
import { dbApi } from './api.ts'
import { dbKeys, notifyRefused, updateDatabaseCache } from './data.ts'
import { changeView } from './view-changes.ts'

/**
 * Changes of a view, shown at once and saved for everyone. Others may change the same view at the same time: send only
 * what the person changed, for columns and hidden groups in `columns` and `groups`.
 */
export function useViewActions(databaseId: string) {
  const client = useQueryClient()

  const patchView = useCallback(
    async (viewId: string, change: UpdateView) => {
      try {
        const saved = await changeView(client, databaseId, viewId, change)
        // Filters, sorts and groups decide which rows show.
        if (change.config || change.type) void client.invalidateQueries({ queryKey: dbKeys.rowsOf(databaseId) })
        return saved
      } catch (error) {
        notifyRefused(error, change.name)
        return null
      }
    },
    [client, databaseId],
  )

  const createView = useCallback(
    async (input: { name: string; type: ViewType; config?: Partial<ViewConfig> }) => {
      try {
        const view = await dbApi.createView(databaseId, input)
        updateDatabaseCache(client, databaseId, (db) => ({
          ...db,
          views: [...db.views.filter((v) => v.id !== view.id), view],
        }))
        return view
      } catch (error) {
        notifyRefused(error)
        return null
      }
    },
    [client, databaseId],
  )

  const deleteView = useCallback(
    async (viewId: string) => {
      const before = client.getQueryData<Database>(dbKeys.database(databaseId))
      updateDatabaseCache(client, databaseId, (db) => ({ ...db, views: db.views.filter((v) => v.id !== viewId) }))
      try {
        await dbApi.deleteView(viewId)
        return true
      } catch (error) {
        const view = before?.views.find((v) => v.id === viewId)
        if (view)
          updateDatabaseCache(client, databaseId, (db) =>
            db.views.some((v) => v.id === viewId) ? db : { ...db, views: [...db.views, view] },
          )
        // Its place, and what has changed meanwhile.
        void client.invalidateQueries({ queryKey: dbKeys.database(databaseId) })
        notifyRefused(error)
        return false
      }
    },
    [client, databaseId],
  )

  return { patchView, createView, deleteView }
}

/** Properties: created, changed and deleted with the cache kept in step. */
export function usePropertyActions(databaseId: string) {
  const client = useQueryClient()
  const replace = (prop: Property) =>
    updateDatabaseCache(client, databaseId, (db) => ({
      ...db,
      properties: db.properties.some((p) => p.id === prop.id)
        ? db.properties.map((p) => (p.id === prop.id ? prop : p))
        : [...db.properties, prop],
    }))
  const refreshRows = () => void client.invalidateQueries({ queryKey: dbKeys.rowsOf(databaseId) })
  const currentProperty = async (id: string): Promise<Property | null> => {
    try {
      const prop = (await dbApi.database(databaseId)).properties.find((p) => p.id === id)
      if (prop) replace(prop)
      return prop ?? null
    } catch {
      // The refusal is reported then; it says the same.
      return null
    }
  }

  return {
    /** `text` is the name that somebody typed, for the message if no field holds it any more. */
    async create(
      input: Parameters<typeof dbApi.createProperty>[1],
      view?: View,
      at?: { after: string },
      text?: () => string | undefined,
    ) {
      try {
        const prop = await dbApi.createProperty(databaseId, input)
        replace(prop)
        if (view) {
          // A new property shows in the view it was added from, where it was asked for. The server has added it to
          // the end of every table view already.
          await changeView(client, databaseId, view.id, { columns: [{ field: prop.id, shown: true, ...at }] })
        }
        // The other table views have the new column now (and a relation's other database has its other side).
        void client.invalidateQueries({ queryKey: dbKeys.database(databaseId) })
        return prop
      } catch (error) {
        notifyRefused(error, text?.())
        return null
      }
    },
    /**
     * `onStale` gets the property as it is now, if somebody else has changed it since the person has read it. It says
     * whether it could show that; otherwise the refusal is reported.
     */
    async update(
      propertyId: string,
      change: Parameters<typeof dbApi.updateProperty>[2],
      { onStale, text }: { onStale?: (now: Property) => boolean; text?: () => string | undefined } = {},
    ) {
      try {
        const prop = await dbApi.updateProperty(databaseId, propertyId, change)
        replace(prop)
        if (change.definition) refreshRows()
        if (change.after !== undefined) void client.invalidateQueries({ queryKey: dbKeys.database(databaseId) })
        return prop
      } catch (error) {
        const now = onStale && isStale(error) ? await currentProperty(propertyId) : null
        if (!now || !onStale?.(now)) notifyRefused(error, text?.())
        return null
      }
    },
    async remove(propertyId: string) {
      const before = client.getQueryData<Database>(dbKeys.database(databaseId))
      updateDatabaseCache(client, databaseId, (db) => ({
        ...db,
        properties: db.properties.filter((p) => p.id !== propertyId),
      }))
      try {
        await dbApi.deleteProperty(databaseId, propertyId)
        void client.invalidateQueries({ queryKey: dbKeys.deleted(databaseId) })
        refreshRows()
        return true
      } catch (error) {
        const prop = before?.properties.find((p) => p.id === propertyId)
        if (prop) replace(prop)
        void client.invalidateQueries({ queryKey: dbKeys.database(databaseId) })
        notifyRefused(error)
        return false
      }
    },
    async restore(propertyId: string) {
      try {
        const prop = await dbApi.restoreProperty(databaseId, propertyId)
        replace(prop)
        void client.invalidateQueries({ queryKey: dbKeys.deleted(databaseId) })
        refreshRows()
        return prop
      } catch (error) {
        notifyRefused(error)
        return null
      }
    },
  }
}
