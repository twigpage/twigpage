/**
 * Keyboard use of the table, like a spreadsheet. Pure functions, so the rules can be tested without a browser.
 * Rows and columns are indexes into what the table shows; groups and placeholders are not counted.
 */

export interface Cell {
  row: number
  col: number
}

export interface GridState {
  focus: Cell
  /** Other corner of a selected range; null when only the focused cell is selected. */
  anchor: Cell | null
}

export interface Bounds {
  rows: number
  cols: number
  /** Rows a page-up or page-down moves. */
  pageRows: number
}

export interface KeyInput {
  key: string
  shift?: boolean
  /** Ctrl, or Cmd on a Mac. */
  mod?: boolean
  alt?: boolean
}

export type GridAction =
  { type: 'move' } | { type: 'edit'; text?: string } | { type: 'clear' } | { type: 'open' } | { type: 'blur' }

export interface KeyResult {
  state: GridState
  action: GridAction | null
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n))

export function rangeOf(state: GridState): { top: number; left: number; bottom: number; right: number } {
  const a = state.anchor ?? state.focus
  return {
    top: Math.min(a.row, state.focus.row),
    bottom: Math.max(a.row, state.focus.row),
    left: Math.min(a.col, state.focus.col),
    right: Math.max(a.col, state.focus.col),
  }
}

export const inRange = (state: GridState, cell: Cell): boolean => {
  const r = rangeOf(state)
  return cell.row >= r.top && cell.row <= r.bottom && cell.col >= r.left && cell.col <= r.right
}

/** Keeps the state inside the table after rows or columns disappeared. */
export function clampState(state: GridState, bounds: Bounds): GridState {
  const fit = (c: Cell): Cell => ({
    row: clamp(c.row, 0, Math.max(0, bounds.rows - 1)),
    col: clamp(c.col, 0, Math.max(0, bounds.cols - 1)),
  })
  return { focus: fit(state.focus), anchor: state.anchor ? fit(state.anchor) : null }
}

function moved(state: GridState, to: Cell, extend: boolean, bounds: Bounds): GridState {
  const focus = { row: clamp(to.row, 0, bounds.rows - 1), col: clamp(to.col, 0, bounds.cols - 1) }
  if (extend) return { focus, anchor: state.anchor ?? state.focus }
  return { focus, anchor: null }
}

/** Handles a key press while no cell is being edited. Returns null for keys the grid leaves alone. */
export function gridKey(state: GridState, input: KeyInput, bounds: Bounds): KeyResult | null {
  if (bounds.rows === 0 || bounds.cols === 0) return null
  const { focus } = state
  const extend = Boolean(input.shift)
  const move = (to: Cell, withShift = extend): KeyResult => ({
    state: moved(state, to, withShift, bounds),
    action: { type: 'move' },
  })
  switch (input.key) {
    case 'ArrowUp':
      return move({ row: input.mod ? 0 : focus.row - 1, col: focus.col })
    case 'ArrowDown':
      return move({ row: input.mod ? bounds.rows - 1 : focus.row + 1, col: focus.col })
    case 'ArrowLeft':
      return move({ row: focus.row, col: input.mod ? 0 : focus.col - 1 })
    case 'ArrowRight':
      return move({ row: focus.row, col: input.mod ? bounds.cols - 1 : focus.col + 1 })
    case 'Home':
      return move({ row: input.mod ? 0 : focus.row, col: 0 })
    case 'End':
      return move({ row: input.mod ? bounds.rows - 1 : focus.row, col: bounds.cols - 1 })
    case 'PageUp':
      return move({ row: focus.row - bounds.pageRows, col: focus.col })
    case 'PageDown':
      return move({ row: focus.row + bounds.pageRows, col: focus.col })
    case 'Tab':
      return { state: { focus: tabbed(focus, input.shift ? -1 : 1, bounds), anchor: null }, action: { type: 'move' } }
    case 'Enter':
      if (input.mod) return { state, action: { type: 'open' } }
      return { state: { focus, anchor: null }, action: { type: 'edit' } }
    case 'F2':
      return { state: { focus, anchor: null }, action: { type: 'edit' } }
    case 'Escape':
      if (state.anchor) return { state: { focus, anchor: null }, action: { type: 'move' } }
      return { state, action: { type: 'blur' } }
    case 'Delete':
    case 'Backspace':
      return { state, action: { type: 'clear' } }
    case 'a':
    case 'A':
      if (input.mod)
        return {
          state: { anchor: { row: 0, col: 0 }, focus: { row: bounds.rows - 1, col: bounds.cols - 1 } },
          action: { type: 'move' },
        }
      break
  }
  if (input.key.length === 1 && !input.mod && !input.alt)
    return { state: { focus, anchor: null }, action: { type: 'edit', text: input.key } }
  return null
}

function tabbed(focus: Cell, step: 1 | -1, bounds: Bounds): Cell {
  let col = focus.col + step
  let row = focus.row
  if (col >= bounds.cols) {
    if (row + 1 >= bounds.rows) return focus
    col = 0
    row++
  } else if (col < 0) {
    if (row === 0) return focus
    col = bounds.cols - 1
    row--
  }
  return { row, col }
}

/** How an editor was left, and where the focus goes next. */
export type Commit = 'enter' | 'shift-enter' | 'tab' | 'shift-tab' | 'escape' | 'blur'

export function afterEdit(state: GridState, how: Commit, bounds: Bounds): GridState {
  const { focus } = state
  switch (how) {
    case 'enter':
      return { focus: { row: Math.min(bounds.rows - 1, focus.row + 1), col: focus.col }, anchor: null }
    case 'shift-enter':
      return { focus: { row: Math.max(0, focus.row - 1), col: focus.col }, anchor: null }
    case 'tab':
      return { focus: tabbed(focus, 1, bounds), anchor: null }
    case 'shift-tab':
      return { focus: tabbed(focus, -1, bounds), anchor: null }
    default:
      return { focus, anchor: null }
  }
}
