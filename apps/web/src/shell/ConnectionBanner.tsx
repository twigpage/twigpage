import { notifications } from '@mantine/notifications'
import { CloudOff, RefreshCw, UserX } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useConnection } from '../api/live-events.ts'
import { session, signInUrl } from '../api/session.ts'
import { useSessionEnded } from '../api/session-check.ts'
import { useUnsentAnywhere } from '../lib/unsent.ts'
import { CopyUnsent } from './UnsentWork.tsx'

/**
 * Thin banner while the browser is offline, the event stream is reconnecting, or the session has ended with something
 * unsent in the app. Short hiccups are not shown: the banner waits two seconds before it says that it reconnects.
 */
export function ConnectionBanner() {
  const { t } = useTranslation()
  const { online, events } = useConnection()
  const ended = useSessionEnded()
  const unsent = useUnsentAnywhere()
  const problem = !online ? 'offline' : events === 'reconnecting' ? 'reconnecting' : null
  const [visible, setVisible] = useState<typeof problem>(null)
  const wasVisible = useRef(false)

  useEffect(() => {
    if (!problem) {
      setVisible(null)
      return
    }
    const timer = setTimeout(() => setVisible(problem), 2000)
    return () => clearTimeout(timer)
  }, [problem])

  useEffect(() => {
    if (visible) wasVisible.current = true
    else if (wasVisible.current) {
      wasVisible.current = false
      notifications.show({ message: t('app.reconnected'), color: 'teal', autoClose: 2500 })
    }
  }, [visible, t])

  if (ended && online)
    return (
      <div className="tp-connection-banner" role="alert" data-testid="session-ended">
        <UserX size={15} />
        <span>{t(session.byOther ? 'app.signedInOther' : 'app.signedOut')}</span>
        <a href={signInUrl('/')} target="_blank" rel="noopener">
          {t('auth.signIn')}
        </a>
        {unsent.some((one) => one.text) ? (
          <CopyUnsent list={unsent} label={t('editor.status.copyUnsaved')} keep />
        ) : null}
      </div>
    )
  if (!visible) return null
  return (
    <div className="tp-connection-banner" role="status" data-testid="connection-banner">
      {visible === 'offline' ? <CloudOff size={15} /> : <RefreshCw size={15} className="tp-spin" />}
      <span>{visible === 'offline' ? t('app.offline') : t('app.reconnecting')}</span>
    </div>
  )
}
