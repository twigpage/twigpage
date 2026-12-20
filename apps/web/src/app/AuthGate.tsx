import { Center, Loader, useMantineColorScheme } from '@mantine/core'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { Navigate, Outlet, useLocation, useNavigate } from 'react-router'
import { hasCode } from '../api/errors.ts'
import { startLiveEvents } from '../api/live-events.ts'
import { queries } from '../api/queries.ts'
import { session } from '../api/session.ts'
import { continueSession, useSessionEnded } from '../api/session-check.ts'
import { browserLanguage, setLanguage } from '../i18n/index.ts'
import { allUnsent } from '../lib/unsent.ts'
import { CrashScreen } from './CrashScreen.tsx'
import { CurrentUserContext } from './current-user.ts'

/**
 * Everything below needs a session. Loads the current person, applies their language and theme, opens the live event
 * stream, and sends people to the sign-in page when the session ends. While something is not sent yet the app stays
 * open instead: they sign in in another tab, and everything goes on here when they come back.
 */
export function AuthGate() {
  const me = useQuery({ ...queries.me(), retry: (count, error) => !hasCode(error, 'unauthenticated') && count < 2 })
  const instance = useQuery(queries.instance())
  const client = useQueryClient()
  const location = useLocation()
  const navigate = useNavigate()
  const { setColorScheme } = useMantineColorScheme()

  useEffect(() => {
    if (!me.data) return
    const other = session.person !== null && me.data.user.id !== session.person
    // Somebody else has signed in in another tab: nothing that the person before left unsent is sent as them.
    if (other && allUnsent().length > 0) {
      if (!session.ended) session.expired(true)
      return
    }
    session.signedIn(me.data.user.id, me.data.csrfToken)
    if (session.ended) session.renewed(me.data.csrfToken)
    // Nothing of the person before stays on the screen.
    if (other) client.clear()
  }, [me.data, client])

  // Own choice first, then the browser's language if the app has it, then the installation's default.
  const locale =
    me.data?.settings.locale ?? (instance.data ? (browserLanguage() ?? instance.data.defaultLocale) : undefined)
  useEffect(() => {
    if (locale) void setLanguage(locale)
  }, [locale])

  const theme = me.data?.settings.theme
  useEffect(() => {
    if (theme) setColorScheme(theme === 'system' ? 'auto' : theme)
  }, [theme, setColorScheme])

  const userId = me.data?.user.id
  const ended = useSessionEnded()
  useEffect(() => (userId && !ended ? startLiveEvents(client) : undefined), [userId, ended, client])
  useEffect(() => {
    if (!userId || !ended) return
    const look = () => {
      if (document.visibilityState === 'visible') void continueSession(client)
    }
    window.addEventListener('focus', look)
    document.addEventListener('visibilitychange', look)
    return () => {
      window.removeEventListener('focus', look)
      document.removeEventListener('visibilitychange', look)
    }
  }, [userId, ended, client])

  useEffect(
    () =>
      session.onExpired(() => {
        if (allUnsent().length > 0) return
        const here = `${window.location.pathname}${window.location.search}${window.location.hash}`
        client.clear()
        navigate(`/sign-in?reason=expired&returnTo=${encodeURIComponent(here)}`, { replace: true })
      }),
    [client, navigate],
  )
  // The person was loaded before and is now refused: the session has ended in the meantime.
  const refused = Boolean(me.data) && hasCode(me.error, 'unauthenticated')
  useEffect(() => {
    if (refused) session.expired()
  }, [refused])

  if (me.isPending) {
    return (
      <Center mih="100dvh">
        <Loader size="sm" type="dots" />
      </Center>
    )
  }
  if (me.isError && !me.data) {
    if (hasCode(me.error, 'unauthenticated')) {
      const here = `${location.pathname}${location.search}${location.hash}`
      const returnTo = here === '/' ? '' : `?returnTo=${encodeURIComponent(here)}`
      return <Navigate to={`/sign-in${returnTo}`} replace />
    }
    return <CrashScreen error={me.error} />
  }
  // A failed reload says nothing about the session. The app stays, with the open editor and what was typed in it.
  return (
    <CurrentUserContext value={me.data}>
      <Outlet />
    </CurrentUserContext>
  )
}
