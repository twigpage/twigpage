import type { Database, Property, View } from '@twigpage/schema/api'
import { createContext, useContext } from 'react'
import type { Draft, RowSpec } from './data.ts'

export type PeekMode = 'side' | 'center' | 'page'

export interface OpenRowOptions {
  /** Ids in the order shown, for "previous" and "next". */
  order?: string[]
  /** A new row: its title gets the focus. */
  isNew?: boolean
}

export interface DatabaseEnv {
  database: Database
  spaceId: string
  canEdit: boolean
  /** The signed-in person, for "me" in filters. */
  me: string
  /** Embedded in a page body: compact, no page-level chrome. */
  compact: boolean
  openRow(rowId: string, options?: OpenRowOptions): void
}

export const DatabaseContext = createContext<DatabaseEnv | null>(null)

export function useDb(): DatabaseEnv {
  const env = useContext(DatabaseContext)
  if (!env) throw new Error('useDb used outside a database')
  return env
}

/** One view with what the person changed for themselves. */
export interface ViewEnv {
  view: View
  draft: Draft | undefined
  /** The rows of the whole view (no group, no parent). */
  spec: RowSpec
  /** Visible properties in order, without the title. */
  columns: Property[]
}

export const ViewContext = createContext<ViewEnv | null>(null)

export function useView(): ViewEnv {
  const env = useContext(ViewContext)
  if (!env) throw new Error('useView used outside a view')
  return env
}

/** Properties shown by a view, in its order. The title is always there and comes first. */
export function visibleColumns(database: Database, view: View): Property[] {
  const byId = new Map(database.properties.map((p) => [p.id, p]))
  return view.config.columns.flatMap((c) => {
    const prop = c.field === 'title' ? undefined : byId.get(c.field)
    return prop ? [prop] : []
  })
}
