import { useRef, useState } from 'react'
import { useOpen } from './gone.ts'
import { rebaseFields, sameValue } from './rebase.ts'

interface FormDraft<T> {
  /** What the server had when the changes began. */
  base: T
  form: T
  /** Somebody else has changed the object meanwhile: `base` is their state, `form` the same with the own changes. */
  overtaken: boolean
  /** Names of own changes that have no place in the new state any more. */
  lost: string[]
}

export interface HowToMerge<T> {
  rebase?(before: T, mine: T, now: T): T
  /** Names of the changes from `before` to `mine` that are missing in `result`. */
  lost?(before: T, mine: T, result: T): string[]
}

/**
 * The fields of a form for something that others can change at the same time. People go on typing while a change is
 * being saved, so an answer is always merged into what the form holds by then, not into what was sent.
 */
export function useFormDraft<T extends object>(start: () => T, { rebase = rebaseFields, lost }: HowToMerge<T> = {}) {
  const [draft, setDraft] = useState<FormDraft<T>>(() => {
    const base = start()
    return { base, form: base, overtaken: false, lost: [] }
  })
  const latest = useRef(draft)
  latest.current = draft
  const open = useOpen()
  return {
    ...draft,
    open,
    set: (change: Partial<T>) => setDraft((d) => ({ ...d, form: { ...d.form, ...change } })),
    /** The server has saved the form as it was when `sent`, as `now`. Whether that is everything the form holds. */
    saved(sent: T, now: T): boolean {
      const complete = !open.current || sameValue(latest.current.form, sent)
      setDraft(({ form }) => ({ base: now, form: rebase(sent, form, now), overtaken: false, lost: [] }))
      return complete
    },
    /** Somebody else was faster: shows their state with the own changes on top, to be looked at and saved again. */
    overtake: (now: T) =>
      setDraft((d) => {
        const form = rebase(d.base, d.form, now)
        // What was lost before stays named, too: the person may not have read it yet.
        const names = [...d.lost, ...(lost?.(d.base, d.form, form) ?? [])]
        return { base: now, form, overtaken: true, lost: [...new Set(names)] }
      }),
  }
}
