import type { UseQueryResult } from '@tanstack/react-query'
import type { AccessInfo, GrantSubject, GrantWithName, SaveGrants } from '@twigpage/schema/api'
import { useEffect, useRef, useState } from 'react'
import { isStale } from '../api/errors.ts'
import { i18next } from '../i18n/index.ts'
import { useOpen } from '../lib/gone.ts'
import { notifyNotSaved } from '../lib/LostText.tsx'
import { notifyError, notifySuccess } from '../lib/notify.ts'
import { followAccess, type GrantDraft, removeGrant, sameGrants, upsertGrant } from './grants.ts'

const bare = (grants: GrantWithName[]) => grants.map(({ subject, role }) => ({ subject, role }))

/**
 * The permissions of a space or page while somebody changes them. The server refuses a list that was made from an old
 * state; then the new state is loaded and the person's changes are put on top, to be looked at and saved again.
 *
 * `send` puts the saved permissions into the data of `access`: what is there is never older than what the draft is made
 * from. `name` is the space or page, for a refusal that arrives when the dialog is closed already.
 */
export function useGrantDraft(
  targetId: string,
  access: UseQueryResult<AccessInfo>,
  send: (body: SaveGrants) => Promise<AccessInfo>,
  name: string,
) {
  const [draft, setDraft] = useState<GrantDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const latest = useRef(draft)
  latest.current = draft
  const open = useOpen()
  const sending = useRef(false)
  const info = access.data
  const newest = useRef(info)
  newest.current = info
  // While a change is under way, the news can be about that change and nobody else's. They wait for the answer.
  useEffect(() => {
    if (info && !sending.current) setDraft((d) => followAccess(d, info, targetId))
  }, [info, targetId])

  const change = (next: (grants: GrantWithName[]) => GrantWithName[]) =>
    setDraft((d) => d && { ...d, grants: next(d.grants) })
  /** What the server has now, after it has refused a list. Null: the old list was not the reason, or it did not answer. */
  const reload = async (error: unknown): Promise<AccessInfo | null> => {
    if (!isStale(error)) return null
    const { data, isError } = await access.refetch()
    return isError ? null : (data ?? null)
  }
  return {
    draft,
    saving,
    /** Starts with the inherited permissions. */
    begin: () => info && setDraft({ base: info, grants: info.grants, overtaken: false }),
    reset: () => setDraft(null),
    set: (grant: GrantWithName) => change((grants) => upsertGrant(grants, grant)),
    remove: (subject: GrantSubject) => change((grants) => removeGrant(grants, subject)),
    /** Whether everything is saved. Not if the server refused it, or if the person has changed more meanwhile. */
    async save(): Promise<boolean> {
      const sent = draft
      if (!sent) return false
      setSaving(true)
      sending.current = true
      try {
        const { source, grants } = sent.base
        const saved = await send({ grants: bare(sent.grants), before: { source, grants: bare(grants) } })
        const wanted = latest.current?.grants ?? sent.grants
        if (sameGrants(wanted, sent.grants) || !open.current) return true
        setDraft((d) => d && { base: saved, grants: d.grants, overtaken: false })
        notifySuccess(i18next.t('common.savedNotAll'))
      } catch (error) {
        const now = await reload(error)
        const known = now ?? newest.current
        if (known) setDraft((d) => followAccess(d, known, targetId))
        if (now) setDraft((d) => d && { ...d, overtaken: true })
        if (!open.current) notifyNotSaved(i18next.t('share.permissionsOf', { name }), error)
        else if (!now) notifyError(error)
      } finally {
        sending.current = false
        setSaving(false)
      }
      return false
    },
  }
}
