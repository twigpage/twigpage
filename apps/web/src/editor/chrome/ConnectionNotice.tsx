import { Alert, Button, Group, Text } from '@mantine/core'
import { CloudOff, Copy, FileWarning, History, LockKeyhole, MapPinOff, RefreshCw, Trash2, UserX } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { signInUrl } from '../../api/session.ts'
import { CopyUnsent } from '../../shell/UnsentWork.tsx'
import type { PageConnection } from '../collab/connection.ts'
import { displacedText } from '../collab/status.ts'
import { useConnectionValue } from '../collab/useConnection.ts'
import { useCopyMarkdown } from '../menus/actions/copyMarkdown.ts'

/** Explains states in which the page behaves differently from normal editing, and names words that are not on it. */
export function ConnectionNotice({ connection }: { connection: PageConnection }) {
  return (
    <>
      <DisplacedNotice connection={connection} />
      <PhaseNotice connection={connection} />
    </>
  )
}

/** Words for which the server had no place, because somebody else moved or removed their block at that moment. */
function DisplacedNotice({ connection }: { connection: PageConnection }) {
  const { t } = useTranslation()
  const words = useConnectionValue(connection, displacedText)
  if (words === '') return null
  const unsent = {
    kind: 'text',
    pageId: connection.pageId,
    fate: 'displaced',
    text: () => words,
    discard: connection.displacedSeen,
  } as const
  return (
    <Alert
      className="tp-editor-notice"
      color="yellow"
      icon={<MapPinOff size={18} />}
      role="alert"
      data-testid="editor-displaced"
      withCloseButton
      closeButtonLabel={t('common.close')}
      onClose={connection.displacedSeen}
    >
      {t('editor.status.displacedText')}
      <Text fz="sm" c="bright" my={6} lineClamp={6} className="tp-displaced-words" data-testid="displaced-words">
        {words}
      </Text>
      <CopyUnsent list={[unsent]} label={t('editor.status.copyUnsaved')} />
    </Alert>
  )
}

function PhaseNotice({ connection }: { connection: PageConnection }) {
  const { t } = useTranslation()
  const phase = useConnectionValue(connection, (state) => state.phase)
  const everSynced = useConnectionValue(connection, (state) => state.everSynced)
  const persisted = useConnectionValue(connection, (state) => state.persisted)
  const refused = useConnectionValue(
    connection,
    (state) => state.phase === 'synced' && state.readOnly && !state.persisted,
  )
  const reload = (
    <Button size="xs" onClick={() => window.location.reload()}>
      {t('editor.status.reload')}
    </Button>
  )
  switch (phase) {
    case 'offline':
      return (
        <Alert className="tp-editor-notice" color="yellow" icon={<CloudOff size={18} />} data-testid="editor-offline">
          {everSynced ? t('editor.status.offlineHint') : t('editor.status.offlineNotLoaded')}
        </Alert>
      )
    case 'accessWithdrawn':
      return (
        <EndNotice
          connection={connection}
          icon={<LockKeyhole size={18} />}
          title={t('editor.status.accessTitle')}
          text={t('editor.status.accessText')}
          unsaved={!persisted}
        />
      )
    case 'deleted':
      return (
        <EndNotice
          connection={connection}
          icon={<Trash2 size={18} />}
          title={t('editor.status.deletedTitle')}
          text={t('editor.status.deletedText')}
          unsaved={!persisted}
        />
      )
    case 'outdated':
      return (
        <EndNotice
          connection={connection}
          color="blue"
          testId="editor-outdated"
          icon={<RefreshCw size={18} />}
          title={t('editor.status.outdatedTitle')}
          text={t('editor.status.outdatedText')}
          unsaved={!persisted}
          action={reload}
        />
      )
    case 'tooLarge':
      return (
        <EndNotice
          connection={connection}
          icon={<FileWarning size={18} />}
          title={t('editor.status.tooLargeTitle')}
          text={t('editor.status.tooLargeText')}
          unsaved={!persisted}
        />
      )
    case 'tooDeep':
      return (
        <EndNotice
          connection={connection}
          testId="editor-too-deep"
          icon={<FileWarning size={18} />}
          title={t('editor.status.tooDeepTitle')}
          text={t('editor.status.tooDeepText')}
          unsaved="known"
          action={reload}
        />
      )
    case 'restored':
      return (
        <EndNotice
          connection={connection}
          testId="editor-restored"
          icon={<History size={18} />}
          title={t('editor.status.restoredTitle')}
          text={t('editor.status.restoredText')}
          // What was saved is missing on the server as well, and the text says so.
          unsaved="known"
          action={reload}
        />
      )
    case 'unauthenticated':
      return (
        <EndNotice
          connection={connection}
          icon={<UserX size={18} />}
          title={t('editor.status.signedOutTitle')}
          text={t(persisted ? 'editor.status.signedOutText' : 'editor.status.signedOutUnsaved')}
          unsaved={persisted ? false : 'known'}
          action={
            // In a tab of its own: this one keeps what is not sent yet, and sends it when the person comes back.
            <Button size="xs" component="a" target="_blank" href={signInUrl(window.location.pathname)}>
              {t('editor.status.signIn')}
            </Button>
          }
        />
      )
    default:
      return refused ? (
        <EndNotice
          connection={connection}
          testId="editor-not-saved"
          icon={<LockKeyhole size={18} />}
          title={t('editor.status.lowerRoleTitle')}
          text={t('editor.status.lowerRoleText')}
          unsaved
        />
      ) : null
  }
}

interface EndNoticeProps {
  connection: PageConnection
  icon: ReactNode
  title: string
  text: string
  /** The tab has text that is not on the server; it can be copied. `known`: `text` explains it already. */
  unsaved: boolean | 'known'
  action?: ReactNode
  color?: string
  testId?: string
}

function EndNotice(props: EndNoticeProps) {
  const { connection, icon, title, text, unsaved, action, color = 'red', testId = 'editor-ended' } = props
  const { t } = useTranslation()
  const copyMarkdown = useCopyMarkdown()
  const copy = async () => {
    if (await copyMarkdown()) connection.textCopied()
  }
  return (
    <Alert className="tp-editor-notice" color={color} icon={icon} data-testid={testId} title={title}>
      <Group justify="space-between" gap="sm">
        <span>
          {text}
          {unsaved === true ? ` ${t('editor.status.notSavedHint')}` : null}
        </span>
        {unsaved || action ? (
          <Group gap="xs">
            {unsaved ? (
              <Button
                size="xs"
                variant="default"
                leftSection={<Copy size={14} />}
                onClick={copy}
                data-testid="copy-unsaved"
              >
                {t('editor.status.copyUnsaved')}
              </Button>
            ) : null}
            {action}
          </Group>
        ) : null}
      </Group>
    </Alert>
  )
}
