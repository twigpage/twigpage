import type { QueryClient } from '@tanstack/react-query'
import { prepareCodeColours } from '../blocks/code/highlightPlugin.ts'
import { DRAWING } from './printing.ts'

const UNFINISHED = `[${DRAWING}], [aria-busy="true"]`
const CHECK_MS = 60
/** So many checks in a row have to find nothing: a database view that appears begins to load its rows a moment later. */
const QUIET_CHECKS = 4

/**
 * Waits until everything in the editor that is drawn late is there: diagrams, formulas, database views, pictures, names
 * of pages and people, colours of code. False if something is still missing after `limit` milliseconds.
 */
export async function drawEverything(root: HTMLElement, client: QueryClient, limit = 30_000): Promise<boolean> {
  const end = performance.now() + limit
  const inTime = async (work: Promise<unknown>): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(0, end - performance.now()))
    })
    const done = await Promise.race([work.then(() => true), late])
    clearTimeout(timer)
    return done
  }
  const colours = prepareCodeColours(root)
  let quiet = 0
  while (quiet < QUIET_CHECKS) {
    if (!root.isConnected || performance.now() > end) return false
    await new Promise((resolve) => setTimeout(resolve, CHECK_MS))
    quiet = client.isFetching() === 0 && !root.querySelector(UNFINISHED) ? quiet + 1 : 0
  }
  fitTables(root)
  const pictures = [...root.ownerDocument.images].map((image) => {
    image.loading = 'eager'
    // A picture that cannot be loaded is no reason to wait.
    return image.decode().catch(() => undefined)
  })
  return inTime(Promise.all([colours, root.ownerDocument.fonts.ready, ...pictures]))
}

/** What an upright A4 sheet has between its margins (`src/print/print.css`), in CSS pixels. */
const PAPER_WIDTH = 680
/** Smaller text could not be read; below that the columns become narrower. */
const MIN_ZOOM = 0.65

/** A database table that is wider than the paper is printed smaller. */
function fitTables(root: HTMLElement): void {
  for (const table of root.querySelectorAll<HTMLElement>('.tp-database-view .tp-table-scroll')) {
    const zoom = Math.min(1, Math.max(MIN_ZOOM, PAPER_WIDTH / table.scrollWidth))
    table.style.setProperty('--tp-print-zoom', zoom.toFixed(3))
  }
}
