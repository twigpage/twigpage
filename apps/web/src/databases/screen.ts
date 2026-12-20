import { useLocalStorage } from '@mantine/hooks'
import { createContext, useContext } from 'react'
import { createStore, type StoreApi, useStore } from 'zustand'
import type { PeekMode } from './context.tsx'
import type { PropertyDialogTarget } from './properties/PropertyDialog.tsx'

/**
 * State of one database on the screen: open dialogs and chips. A page can show several databases at once (embedded
 * views), so every screen has its own store.
 */
export interface ScreenState {
  filtersShown: boolean
  setFiltersShown(shown: boolean): void
  /** Index of a filter chip that opens at once, after it was added. */
  openChip: number | null
  setOpenChip(index: number | null): void
  dialog: 'properties' | 'import' | null
  setDialog(dialog: ScreenState['dialog']): void
  property: PropertyDialogTarget | null
  editProperty(target: PropertyDialogTarget | null): void
}

export const createScreenStore = () =>
  createStore<ScreenState>((set) => ({
    filtersShown: true,
    setFiltersShown: (filtersShown) => set({ filtersShown }),
    openChip: null,
    setOpenChip: (openChip) => set({ openChip }),
    dialog: null,
    setDialog: (dialog) => set({ dialog }),
    property: null,
    editProperty: (property) => set({ property }),
  }))

export const ScreenContext = createContext<StoreApi<ScreenState> | null>(null)

export function useScreen(): ScreenState {
  const store = useContext(ScreenContext)
  if (!store) throw new Error('useScreen used outside a database screen')
  return useStore(store)
}

/** How rows open: as a side panel, in the centre, or as a full page. A personal preference. */
export const usePeekMode = () =>
  useLocalStorage<PeekMode>({ key: 'twigpage.row-open-mode', defaultValue: 'side', getInitialValueInEffect: false })
