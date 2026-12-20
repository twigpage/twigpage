import { useStore } from 'zustand'
import { createStore, type StoreApi } from 'zustand/vanilla'

/** Dialogs and bars of the menus. One store per editor, so two open editors never share a dialog. */
export interface MenusState {
  shortcutsOpen: boolean
  findOpen: boolean
  /** Blocks chosen for "move to another page"; null while the dialog is closed. */
  moveBlockIds: string[] | null
}

const stores = new WeakMap<object, StoreApi<MenusState>>()

export function menusStore(editor: object): StoreApi<MenusState> {
  let store = stores.get(editor)
  if (!store) {
    store = createStore<MenusState>(() => ({ shortcutsOpen: false, findOpen: false, moveBlockIds: null }))
    stores.set(editor, store)
  }
  return store
}

export function useMenus<T>(editor: object, selector: (state: MenusState) => T): T {
  return useStore(menusStore(editor), selector)
}

export const setMenus = (editor: object, patch: Partial<MenusState>): void => menusStore(editor).setState(patch)
