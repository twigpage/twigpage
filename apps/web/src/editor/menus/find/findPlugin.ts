import { createExtension } from '@blocknote/core'
import { type EditorState, Plugin, PluginKey, type Transaction } from 'prosemirror-state'
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view'
import { scrollToElement } from '../../performance/scrollTo.ts'
import { setMenus } from '../store.ts'

type PMNode = EditorState['doc']

export interface FindMatch {
  from: number
  to: number
}

/** Leaf inline nodes (mentions, inline math) take one position; they count as one character that never matches. */
const LEAF = '\uFFFC'

/** Places in one block of text. `position` is the document position in front of the block. */
function matchesIn(node: PMNode, position: number, needle: string): FindMatch[] {
  let text = ''
  node.forEach((child) => {
    text += child.isText ? child.text! : LEAF.repeat(child.nodeSize)
  })
  const haystack = text.toLocaleLowerCase()
  // Lower-casing keeps the length for the scripts people write in; if not, positions would be off, so skip.
  if (haystack.length !== text.length) return []
  const matches: FindMatch[] = []
  for (let index = haystack.indexOf(needle); index !== -1; index = haystack.indexOf(needle, index + needle.length))
    matches.push({ from: position + 1 + index, to: position + 1 + index + needle.length })
  return matches
}

/** All places where the query occurs in the text, ignoring case. Matches never span two blocks. */
export function findMatches(doc: PMNode, query: string): FindMatch[] {
  const needle = query.toLocaleLowerCase()
  if (!needle) return []
  const matches: FindMatch[] = []
  doc.descendants((node, position) => {
    if (!node.isTextblock) return true
    matches.push(...matchesIn(node, position, needle))
    return false
  })
  return matches
}

export interface FindState {
  query: string
  matches: FindMatch[]
  /** Index of the current match, -1 without matches. */
  current: number
  marks: DecorationSet
}

export const findKey = new PluginKey<FindState>('twigpageFind')

type FindMeta = { query?: string; current?: number }

const empty: FindState = { query: '', matches: [], current: -1, marks: DecorationSet.empty }

const markOf = (match: FindMatch, current: boolean): Decoration =>
  Decoration.inline(match.from, match.to, {
    class: current ? 'tp-find-match tp-find-current' : 'tp-find-match',
  })

const currentOf = (matches: FindMatch[], wanted: number): number =>
  matches.length === 0 ? -1 : Math.min(Math.max(wanted, 0), matches.length - 1)

function next(state: FindState, tr: Transaction): FindState {
  const meta = tr.getMeta(findKey) as FindMeta | undefined
  const query = meta?.query ?? state.query
  if (!query) return state.query ? empty : state
  if (meta?.query !== undefined) return search(tr.doc, query, meta.current ?? state.current)
  const moved = tr.docChanged ? followChange(state, tr) : state
  return meta?.current === undefined ? moved : choose(moved, tr.doc, currentOf(moved.matches, meta.current))
}

function search(doc: PMNode, query: string, wanted: number): FindState {
  const matches = findMatches(doc, query)
  const current = currentOf(matches, wanted)
  const marks = DecorationSet.create(
    doc,
    matches.map((match, index) => markOf(match, index === current)),
  )
  return { query, matches, current, marks }
}

/** Searches again only in the blocks that changed; a long page can have thousands of matches. */
function followChange(state: FindState, tr: Transaction): FindState {
  const needle = state.query.toLocaleLowerCase()
  const changed = changedText(tr)
  const isKept = ({ from, to }: FindMatch) =>
    from < to && !changed.some((range) => from >= range.from && to <= range.to)
  const moved = state.matches.map(({ from, to }) => ({ from: tr.mapping.map(from, 1), to: tr.mapping.map(to, -1) }))
  const found = changed.flatMap(({ node, from }) => matchesIn(node, from, needle))
  const matches = [...moved.filter(isKept), ...found].sort((a, b) => a.from - b.from)
  let marks = state.marks.map(tr.mapping, tr.doc)
  for (const { from, to } of changed) marks = marks.remove(marks.find(from, to))
  marks = marks.add(
    tr.doc,
    found.map((match) => markOf(match, false)),
  )
  // The same match stays the current one, also when others appear or disappear in front of it.
  const same = matches.findIndex((match) => match.from === moved[state.current]?.from)
  const next = { query: state.query, matches, current: -1, marks }
  return choose(next, tr.doc, same === -1 ? currentOf(matches, state.current) : same)
}

/** Moves the mark of the current match. */
function choose(state: FindState, doc: PMNode, current: number): FindState {
  let { marks } = state
  for (const index of new Set([state.current, current])) {
    const match = state.matches[index]
    if (!match) continue
    // `find` also returns the neighbours that touch the match.
    const own = marks.find(match.from, match.to).filter(({ from, to }) => from === match.from && to === match.to)
    marks = marks.remove(own).add(doc, [markOf(match, index === current)])
  }
  return { ...state, current, marks }
}

interface TextRange {
  node: PMNode
  from: number
  to: number
}

/** The blocks of text a transaction touched, in the new document. */
function changedText(tr: Transaction): TextRange[] {
  const found = new Map<number, TextRange>()
  tr.mapping.maps.forEach((map, index) => {
    const after = tr.mapping.slice(index + 1)
    map.forEach((_oldStart, _oldEnd, start, end) => {
      const from = Math.max(0, after.map(start, -1))
      const to = Math.min(tr.doc.content.size, after.map(end, 1))
      tr.doc.nodesBetween(from, to, (node, position) => {
        if (!node.isTextblock) return true
        found.set(position, { node, from: position, to: position + node.nodeSize })
        return false
      })
    })
  })
  return [...found.values()]
}

export const findPlugin = new Plugin<FindState>({
  key: findKey,
  state: { init: () => empty, apply: (tr, state) => next(state, tr) },
  props: { decorations: (state) => findKey.getState(state)?.marks },
})

export function setFind(view: EditorView, meta: FindMeta): void {
  view.dispatch(view.state.tr.setMeta(findKey, meta))
}

export function stepFind(view: EditorView, direction: 1 | -1): void {
  const state = findKey.getState(view.state)
  if (!state || state.matches.length === 0) return
  const current = (state.current + direction + state.matches.length) % state.matches.length
  setFind(view, { current })
}

/** Scrolls the current match into the middle of the screen without moving the text cursor. */
export function revealCurrent(view: EditorView): void {
  const state = findKey.getState(view.state)
  const match = state && state.current >= 0 ? state.matches[state.current] : undefined
  if (!match) return
  const { node } = view.domAtPos(match.from)
  const element = node instanceof HTMLElement ? node : node.parentElement
  if (element) scrollToElement(element)
}

export const findExtension = createExtension({
  key: 'twigpageFind',
  prosemirrorPlugins: [findPlugin],
  keyboardShortcuts: {
    'Mod-f': ({ editor }) => {
      setMenus(editor, { findOpen: true })
      return true
    },
    'Mod-/': ({ editor }) => {
      setMenus(editor, { shortcutsOpen: true })
      return true
    },
  },
})
