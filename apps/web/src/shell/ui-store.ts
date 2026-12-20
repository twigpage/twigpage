import { create } from 'zustand'

const WIDTH_KEY = 'twigpage.sidebar.width'
const COLLAPSED_KEY = 'twigpage.sidebar.collapsed'
export const SIDEBAR_MIN = 220
export const SIDEBAR_MAX = 480
const SIDEBAR_DEFAULT = 272

const clampWidth = (width: number) => Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(width)))

function storedWidth(): number {
  const value = Number(localStorage.getItem(WIDTH_KEY))
  return Number.isFinite(value) && value > 0 ? clampWidth(value) : SIDEBAR_DEFAULT
}

export type Dialog = 'search' | 'trash' | null

interface UiState {
  sidebarWidth: number
  sidebarCollapsed: boolean
  /** The drawer on phones. */
  drawerOpen: boolean
  dialog: Dialog
  /** Page the "Move to…" dialog is open for. */
  movingPageId: string | null
  setSidebarWidth(width: number): void
  setSidebarCollapsed(collapsed: boolean): void
  setDrawerOpen(open: boolean): void
  openDialog(dialog: Dialog): void
  openMove(pageId: string | null): void
}

export const useUi = create<UiState>((set) => ({
  sidebarWidth: storedWidth(),
  sidebarCollapsed: localStorage.getItem(COLLAPSED_KEY) === 'true',
  drawerOpen: false,
  dialog: null,
  movingPageId: null,
  setSidebarWidth: (width) => {
    const value = clampWidth(width)
    localStorage.setItem(WIDTH_KEY, String(value))
    set({ sidebarWidth: value })
  },
  setSidebarCollapsed: (collapsed) => {
    localStorage.setItem(COLLAPSED_KEY, String(collapsed))
    set({ sidebarCollapsed: collapsed })
  },
  setDrawerOpen: (open) => set({ drawerOpen: open }),
  openDialog: (dialog) => set({ dialog, drawerOpen: false }),
  openMove: (pageId) => set({ movingPageId: pageId, drawerOpen: false }),
}))
