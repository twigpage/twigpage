import { Button, Group, Text } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { type QueryClient, useQueryClient } from '@tanstack/react-query'
import type { Page } from '@twigpage/schema/api'
import { AlertTriangle, CloudUpload, MessageSquare } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useBlocker } from 'react-router'
import { keys } from '../api/queries.ts'
import { copyText } from '../lib/clipboard.ts'
import { Modal } from '../lib/Modal.tsx'
import { pagePath, placeOf } from '../lib/page-url.ts'
import { type Fate, knownTitle, lostWhenLeaving, type Unsent, useUnsentElsewhere } from '../lib/unsent.ts'

/** Work that is done within this time needs no sign. */
const PATIENCE_MS = 1500

const textOf = (list: readonly Unsent[], client: QueryClient): string =>
  list
    .map((one) => one.text?.(client) ?? '')
    .filter(Boolean)
    .join('\n\n')

/**
 * One button for everything on a page that only a copy brings back. What was copied is not asked about again, unless
 * it is to be `kept` because it can still be sent.
 */
export function CopyUnsent({
  list,
  label,
  onCopied,
  keep = false,
}: {
  list: readonly Unsent[]
  label: string
  onCopied?(): void
  keep?: boolean
}) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const copy = async () => {
    try {
      await copyText(textOf(list, client))
    } catch (error) {
      console.error('Copying unsent text failed', error)
      notifications.show({ color: 'red', message: t('editor.menus.actions.copyFailed') })
      return
    }
    notifications.show({ message: t('common.copied'), autoClose: 2000 })
    if (!keep) for (const one of list) one.discard?.()
    onCopied?.()
  }
  return (
    <Button size="compact-sm" variant="default" onClick={() => void copy()} data-testid="copy-unsent">
      {label}
    </Button>
  )
}

/**
 * What is not sent yet on pages that are not on the screen: being sent, refused by the server, or half-written
 * comments. The pages on the screen say it themselves.
 */
export function UnsentBanner() {
  const { t } = useTranslation()
  const client = useQueryClient()
  const list = useUnsentElsewhere()
  const [patient, setPatient] = useState(true)
  const any = list.length > 0
  useEffect(() => {
    setPatient(true)
    if (!any) return
    const timer = setTimeout(() => setPatient(false), PATIENCE_MS)
    return () => clearTimeout(timer)
  }, [any])

  const groups = new Map<string, { pageId: string; fate: Fate; list: Unsent[] }>()
  for (const one of list) {
    if (one.fate === 'sending' && patient) continue
    const key = `${one.pageId} ${one.fate}`
    const group = groups.get(key) ?? { pageId: one.pageId, fate: one.fate, list: [] }
    group.list.push(one)
    groups.set(key, group)
  }
  const titleOf = (pageId: string) => client.getQueryData<Page>(keys.page(pageId))?.title || knownTitle(pageId)
  const icons = {
    sending: <CloudUpload size={15} />,
    refused: <AlertTriangle size={15} />,
    kept: <MessageSquare size={15} />,
    displaced: <AlertTriangle size={15} />,
  }
  return [...groups].map(([key, { pageId, fate, list }]) => (
    <div key={key} className="tp-connection-banner" role="status" data-testid="unsent-banner" data-fate={fate}>
      {icons[fate]}
      <span>{t(`app.unsent.${fate}`)}</span>
      <Link to={pagePath(pageId, titleOf(pageId))}>{titleOf(pageId) || t('common.untitled')}</Link>
      {fate === 'refused' || fate === 'displaced' ? (
        <CopyUnsent list={list} label={t('editor.status.copyUnsaved')} />
      ) : null}
      {fate === 'sending' ? null : (
        <Button
          size="compact-sm"
          variant="subtle"
          color="gray"
          onClick={() => {
            for (const one of list) one.discard?.()
          }}
          data-testid="discard-unsent"
        >
          {t('app.unsent.discard')}
        </Button>
      )}
    </div>
  ))
}

/**
 * Asks before another page replaces text that the server refuses. Everything else that is not sent yet survives the
 * change of the page, so nobody is asked about that.
 */
export function LeaveGuard() {
  const { t } = useTranslation()
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      // A page whose title changes gets a new address; that is not leaving it.
      placeOf(currentLocation.pathname) !== placeOf(nextLocation.pathname) && lostWhenLeaving().length > 0,
  )
  const blocked = blocker.state === 'blocked'
  // What it is about, also while the dialog fades out.
  const [list, setList] = useState<readonly Unsent[]>([])
  useEffect(() => {
    if (blocked) setList(lostWhenLeaving())
  }, [blocked])
  const leave = () => {
    for (const one of list) one.discard?.()
    blocker.proceed?.()
  }
  return (
    <Modal
      opened={blocked}
      onClose={() => blocker.reset?.()}
      title={t('app.leave.title')}
      centered
      data-testid="leave-dialog"
    >
      <Text fz="sm" c="dimmed">
        {t('app.leave.text')}
      </Text>
      <Group justify="flex-end" mt="md" gap="xs">
        <Button size="compact-sm" variant="default" onClick={() => blocker.reset?.()} data-testid="leave-stay">
          {t('app.leave.stay')}
        </Button>
        <CopyUnsent list={list} label={t('app.leave.copy')} onCopied={() => blocker.proceed?.()} />
        <Button size="compact-sm" color="red" variant="light" onClick={leave} data-testid="leave-anyway">
          {t('app.leave.leave')}
        </Button>
      </Group>
    </Modal>
  )
}
