import type { ChangeProperties, Property, Row, RowResult } from '@twigpage/schema/api'
import { useSyncExternalStore } from 'react'
import { isApiError } from '../api/errors.ts'
import { useConnection } from '../api/live-events.ts'
import { session } from '../api/session.ts'
import { createPending } from '../lib/pending.ts'
import { setUnsent } from '../lib/unsent.ts'
import { applyChange, type CellValue, type Refs } from './model/values.ts'

/**
 * Changes of rows on their way to the server: shown at once, sent in the order in which they were made, and sent again
 * if the server cannot be reached. Outside of the tables, so that they arrive also when the person has gone to another
 * page meanwhile. Titles of rows go with the other typed titles (`title-saver.ts`).
 */
interface Step {
  readonly databaseId: string
  readonly rows: ReadonlyMap<string, ChangeProperties>
  /**
   * What somebody typed in it, for a message or the clipboard. Taken when it is made: its property may be deleted
   * before the server answers.
   */
  readonly text: string
  /** The answer, if it holds the row as it is now. */
  send(): Promise<RowResult | null>
  /** Puts rows into everything on the screen that shows them. */
  show(rows: ReadonlyMap<string, Row>, refs?: Partial<Refs>): void
  /** Loads the rows again from the server. */
  reload(): void
  /** The end of it: saved, refused by the server, or given up. Trouble with the connection is no end. */
  done(result: unknown): void
  state: 'waiting' | 'sending' | 'late'
  attempts: number
  /**
   * Rows were loaded while it was on its way. The server may have saved it before or after what they hold, so neither
   * they nor its answer can be trusted: the rows are loaded again after the answer.
   */
  overlapped: boolean
  /** The person has given it up: it is not sent again. */
  givenUp: boolean
}

/** What a change ends with when the person has given it up. */
export const GIVEN_UP = Symbol('given up')

/** A paste changes many rows; the browser and the server have other things to do as well. */
const AT_ONCE = 4
const RETRY_DELAY = 5000
/** A change that makes the server fail again and again must not hold back those after it for ever. */
const MAX_FAILURES = 5

/** The server was not reached, or could not answer now: the same change can succeed later. */
const isTrouble = (error: unknown): boolean =>
  isApiError(error) && (['network', 'rate_limited', 'unauthenticated'].includes(error.code) || error.status >= 500)

const pending = createPending<Step>()
/** The rows with changes on their way, as the server has them. */
const known = new Map<string, Row>()
const listeners = new Set<() => void>()
let timer: ReturnType<typeof setTimeout> | undefined
/** Loads asked for by answers that arrived together. */
const reloads = new Set<() => void>()

function reloadSoon(step: Step) {
  if (reloads.size === 0)
    queueMicrotask(() => {
      const all = [...reloads]
      reloads.clear()
      for (const reload of all) reload()
    })
  reloads.add(step.reload)
}

const apply = (row: Row, change: ChangeProperties): Row => ({
  ...row,
  properties: applyChange(row.properties as Record<string, CellValue>, change) as Row['properties'],
})

const onTop = (row: Row, steps: readonly Step[]): Row =>
  steps.reduce((result, step) => {
    const change = step.rows.get(row.id)
    return change ? apply(result, change) : result
  }, row)

/** To be called when rows are requested. The function it returns completes the rows of the answer. */
export function requestRows(): (row: Row) => Row {
  const missing = pending.requested()
  return (row) => {
    const steps = missing().filter((step) => step.rows.has(row.id))
    if (steps.length === 0) return row
    const waiting = new Set(pending.waiting)
    for (const step of steps)
      if (!waiting.has(step)) reloadSoon(step)
      else if (step.state !== 'waiting') step.overlapped = true
    if (steps.some((step) => waiting.has(step)))
      known.set(
        row.id,
        onTop(
          row,
          steps.filter((step) => !waiting.has(step)),
        ),
      )
    return onTop(row, steps)
  }
}

const TYPED = ['text', 'number', 'url', 'email', 'phone']

/**
 * The text in a change that somebody typed, for a message or the clipboard. Chosen values are no text. A value of a
 * property that is not known (any more) is offered too: it may have been typed.
 */
export function typedText(properties: readonly Property[], change: ChangeProperties): string {
  return Object.entries(change.set ?? {})
    .flatMap(([id, value]) => {
      const prop = properties.find((one) => one.id === id)
      if (prop && !TYPED.includes(prop.type)) return []
      return typeof value === 'string' || typeof value === 'number' ? [String(value)] : []
    })
    .join('\n')
}

/** Gives up the changes of a database that are not sent yet. One that is under way can no longer be stopped. */
function giveUp(databaseId: string) {
  for (const step of [...pending.waiting])
    if (step.databaseId === databaseId) {
      step.givenUp = true
      if (step.state !== 'sending') finish(step, null, GIVEN_UP)
    }
}

function changed(databaseId: string) {
  const mine = () => pending.waiting.filter((step) => step.databaseId === databaseId && !step.givenUp)
  setUnsent(
    `rows:${databaseId}`,
    mine().length === 0
      ? null
      : {
          kind: 'cell',
          pageId: databaseId,
          fate: 'sending',
          text: () =>
            mine()
              .map((step) => step.text)
              .filter(Boolean)
              .join('\n'),
          discard: () => giveUp(databaseId),
        },
  )
  for (const listener of listeners) listener()
}

/**
 * Shows a change and sends it. The promise is settled when the server has answered: with nothing if it saved the change,
 * with the error if it refused it, or with `GIVEN_UP`. While the server cannot be reached, it stays open.
 */
export function sendRows(
  step: Pick<Step, 'databaseId' | 'rows' | 'text' | 'send' | 'show' | 'reload'> & {
    current(rowId: string): Row | undefined
  },
  refs?: Partial<Refs>,
): Promise<unknown> {
  const shown = new Map<string, Row>()
  for (const [rowId, change] of step.rows) {
    const row = step.current(rowId)
    if (!row) continue
    if (!known.has(rowId)) known.set(rowId, row)
    shown.set(rowId, apply(row, change))
  }
  step.show(shown, refs)
  return new Promise((resolve) => {
    pending.add({
      ...step,
      state: 'waiting',
      attempts: 0,
      overlapped: false,
      givenUp: false,
      done(result) {
        changed(step.databaseId)
        resolve(result)
      },
    })
    changed(step.databaseId)
    pump()
  })
}

/** Starts everything that may run: changes of the same row wait for each other. */
function pump(again = false) {
  if (session.ended) return retryLater()
  const taken = new Set<string>()
  let running = pending.waiting.filter((step) => step.state === 'sending').length
  for (const step of [...pending.waiting]) {
    const ids = [...step.rows.keys()]
    const free = step.state === 'waiting' || (again && step.state === 'late')
    const start = free && running < AT_ONCE && !ids.some((id) => taken.has(id))
    for (const id of ids) taken.add(id)
    if (!start) continue
    running += 1
    void run(step)
  }
}

function retryLater() {
  clearTimeout(timer)
  timer = setTimeout(() => pump(true), RETRY_DELAY)
}

async function run(step: Step) {
  step.state = 'sending'
  let answer: RowResult | null = null
  let error: unknown = null
  try {
    answer = await step.send()
  } catch (reason) {
    error = reason ?? new Error('unknown')
  }
  if (error) {
    if (isApiError(error) && error.status === 500) step.attempts += 1
    if (isTrouble(error) && step.givenUp) error = GIVEN_UP
    else if (isTrouble(error) && step.attempts < MAX_FAILURES) {
      step.state = 'late'
      for (const listener of listeners) listener()
      retryLater()
      return pump()
    }
  }
  finish(step, answer, error)
  pump()
}

/** Shows the rows as the server has them now, with the changes that still wait on top. */
function finish(step: Step, answer: RowResult | null, error: unknown) {
  pending.remove(step, !error)
  const trusted = step.overlapped ? null : answer
  const shown = new Map<string, Row>()
  for (const [rowId, change] of step.rows) {
    const before = known.get(rowId)
    const row = trusted?.row.id === rowId ? trusted.row : before && !error ? apply(before, change) : before
    if (!row) continue
    const next = pending.waiting.filter((other) => other.rows.has(rowId))
    if (next.length > 0) known.set(rowId, row)
    else known.delete(rowId)
    shown.set(rowId, onTop(row, next))
  }
  step.show(shown, trusted ?? undefined)
  if (step.overlapped && !error) reloadSoon(step)
  step.done(error)
}

// The connection is back: no need to wait for the next attempt.
useConnection.subscribe(({ online, events }) => {
  if (online && events === 'open') pump(true)
})

/** Whether changes of a database wait because the server could not be reached. */
export const useLateRows = (databaseId: string): boolean =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => pending.waiting.some((step) => step.databaseId === databaseId && step.state === 'late'),
  )
