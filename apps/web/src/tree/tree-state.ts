import { create } from 'zustand'

const KEY = 'twigpage.tree.expanded'
const SPACES_KEY = 'twigpage.tree.collapsed-spaces'
const MAX_REMEMBERED = 2000

function loadSet(key: string): Set<string> {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '[]') as unknown
    return new Set(Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [])
  } catch {
    return new Set()
  }
}

function saveSet(key: string, set: Set<string>) {
  // Keep the newest entries only, so the stored list cannot grow without limit.
  localStorage.setItem(key, JSON.stringify([...set].slice(-MAX_REMEMBERED)))
}

interface TreeState {
  /** Expanded pages, remembered across visits. */
  expanded: Set<string>
  /** Spaces whose tree is folded away in the sidebar. */
  collapsedSpaces: Set<string>
  /** Row being renamed inline. */
  renamingId: string | null
  setExpanded(id: string, expanded: boolean): void
  expandAll(ids: string[]): void
  toggleSpace(spaceId: string): void
  setRenaming(id: string | null): void
}

export const useTreeState = create<TreeState>((set, get) => ({
  expanded: loadSet(KEY),
  collapsedSpaces: loadSet(SPACES_KEY),
  renamingId: null,
  setExpanded: (id, expanded) => {
    const next = new Set(get().expanded)
    next.delete(id)
    if (expanded) next.add(id)
    saveSet(KEY, next)
    set({ expanded: next })
  },
  expandAll: (ids) => {
    const next = new Set(get().expanded)
    for (const id of ids) next.add(id)
    saveSet(KEY, next)
    set({ expanded: next })
  },
  toggleSpace: (spaceId) => {
    const next = new Set(get().collapsedSpaces)
    if (next.has(spaceId)) next.delete(spaceId)
    else next.add(spaceId)
    saveSet(SPACES_KEY, next)
    set({ collapsedSpaces: next })
  },
  setRenaming: (id) => set({ renamingId: id }),
}))
