import { Button, Center, Stack, Text, Title } from '@mantine/core'
import { useQueryClient } from '@tanstack/react-query'
import { FileQuestion, Lock } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router'
import { api } from '../api/client.ts'
import { errorKey, hasCode } from '../api/errors.ts'
import { notifyError } from '../lib/notify.ts'
import { pagePath } from '../lib/page-url.ts'
import { TopBar } from '../shell/TopBar.tsx'
import { useCurrentUser } from './current-user.ts'

interface StatusProps {
  icon: ReactNode
  title: string
  text: string
  children?: ReactNode
}

function StatusPage({ icon, title, text, children }: StatusProps) {
  const { t } = useTranslation()
  return (
    <>
      {/* Without it there would be no way to the sidebar on a phone. */}
      <TopBar />
      <Center mih="60vh" p="lg">
        <Stack maw={420} gap="sm" align="center" ta="center">
          <div className="tp-status-icon" aria-hidden>
            {icon}
          </div>
          <Title order={1} fz={24}>
            {title}
          </Title>
          <Text c="dimmed">{text}</Text>
          <Button component={Link} to="/" mt="sm">
            {t('common.goHome')}
          </Button>
          {children}
        </Stack>
      </Center>
    </>
  )
}

/**
 * Administrators may give themselves access to any page, which the audit log records. A page that is hidden and one that
 * does not exist look the same here: only the answer to the request tells them apart.
 */
function AdminAccess({ pageId }: { pageId: string }) {
  const { t } = useTranslation()
  const me = useCurrentUser()
  const client = useQueryClient()
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const [missing, setMissing] = useState(false)
  if (!me.isAdmin) return null

  const giveAccess = async () => {
    setBusy(true)
    setMissing(false)
    try {
      await api.admin.giveMyselfAccess(pageId)
      // The page, its place in the tree, search and favourites: all of them may show more now.
      void client.invalidateQueries()
      navigate(pagePath(pageId, null), { replace: true })
    } catch (error) {
      if (hasCode(error, 'not_found')) setMissing(true)
      else notifyError(error)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Stack gap={6} align="center" mt="md" data-testid="admin-access">
      <Button variant="default" leftSection={<Lock size={15} />} loading={busy} onClick={() => void giveAccess()}>
        {t('app.adminAccess')}
      </Button>
      <Text fz="xs" c="dimmed">
        {t('app.adminAccessHint')}
      </Text>
      <Text fz="sm" c="red" role="status">
        {missing && t('app.adminAccessMissing')}
      </Text>
    </Stack>
  )
}

/** `pageId`: the page somebody looked for, if the address names one. */
export function NotFoundPage({ pageId }: { pageId?: string }) {
  const { t } = useTranslation()
  return (
    <StatusPage icon={<FileQuestion size={32} />} title={t('app.notFoundTitle')} text={t('app.notFoundText')}>
      {pageId && <AdminAccess pageId={pageId} />}
    </StatusPage>
  )
}

export function NoAccessPage({ text, pageId }: { text?: string; pageId?: string }) {
  const { t } = useTranslation()
  return (
    <StatusPage icon={<Lock size={32} />} title={t('app.noAccessTitle')} text={text ?? t('app.noAccessText')}>
      {pageId && <AdminAccess pageId={pageId} />}
    </StatusPage>
  )
}

/** Whether the server says that something is not there for this person, rather than that it is in trouble. */
export const isMissing = (error: unknown): boolean =>
  (['not_found', 'forbidden', 'bad_request'] as const).some((code) => hasCode(error, code))

/** The server could not answer. Says nothing about the page itself, which may well be there. */
export function LoadErrorPage({ error, onRetry }: { error: unknown; onRetry(): void }) {
  const { t } = useTranslation()
  return (
    <>
      <TopBar />
      <Stack align="center" py={80} px="md" gap="sm" ta="center" data-testid="load-error">
        <Text c="dimmed">{t(errorKey(error))}</Text>
        <Button variant="light" onClick={onRetry}>
          {t('common.retry')}
        </Button>
      </Stack>
    </>
  )
}
