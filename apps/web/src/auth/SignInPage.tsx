import { Alert, Anchor, Box, Button, Center, Image, Paper, Skeleton, Stack, Text, Title } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import { SignInError } from '@twigpage/schema/api'
import { LogIn } from 'lucide-react'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useSearchParams } from 'react-router'
import { hasCode } from '../api/errors.ts'
import { queries } from '../api/queries.ts'
import { safeReturnTo, signInUrl } from '../api/session.ts'
import { browserLanguage, setLanguage } from '../i18n/index.ts'
import { NOTICES_PATH } from '../lib/about.ts'

/** What went wrong, in plain words. The server puts one of `SIGN_IN_ERRORS` into `?error=`. */
const ERROR_KEYS: Record<SignInError, string> = {
  provider_unavailable: 'auth.unavailable',
  login_expired: 'auth.tookTooLong',
  provider_denied: 'auth.denied',
  account_disabled: 'auth.disabled',
  sign_in_failed: 'auth.failed',
  too_many_sign_ins: 'auth.tooMany',
}

export function signInMessageKey(error: string | null, reason: string | null): string | null {
  if (reason === 'expired') return 'auth.expired'
  if (reason === 'signed-out') return 'auth.signedOut'
  if (!error) return null
  const known = SignInError.safeParse(error)
  return known.success ? ERROR_KEYS[known.data] : 'auth.failed'
}

export function SignInPage() {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const instance = useQuery(queries.instance())
  const me = useQuery({ ...queries.me(), retry: false })
  const returnTo = safeReturnTo(params.get('returnTo'))

  useEffect(() => {
    if (instance.data && !localStorage.getItem('twigpage.language'))
      void setLanguage(browserLanguage() ?? instance.data.defaultLocale)
  }, [instance.data])
  useEffect(() => {
    if (instance.data) document.title = instance.data.name
  }, [instance.data])

  if (me.data) return <Navigate to={returnTo} replace />
  const message = signInMessageKey(params.get('error'), params.get('reason'))
  // Nothing went wrong when somebody signed out or was away for a long time.
  const isInfo = params.has('reason')
  const name = instance.data?.name ?? ''

  return (
    <Center mih="100dvh" p="md" className="tp-signin">
      <Paper withBorder radius="lg" p={{ base: 'lg', sm: 40 }} w="100%" maw={400} shadow="sm">
        <Stack gap="lg" align="center" ta="center">
          {instance.isPending ? (
            <Skeleton h={56} w={56} radius="md" />
          ) : instance.data?.logoUrl ? (
            <Image src={instance.data.logoUrl} alt="" h={56} w="auto" fit="contain" />
          ) : (
            <Box className="tp-signin-mark" aria-hidden>
              {name.slice(0, 1).toUpperCase() || 'T'}
            </Box>
          )}
          <Stack gap={6}>
            {instance.isPending ? (
              <Skeleton h={28} w={220} />
            ) : (
              <Title order={1} fz={24} fw={650}>
                {t('auth.welcome', { name })}
              </Title>
            )}
            <Text c="dimmed" fz="sm">
              {t('auth.intro')}
            </Text>
          </Stack>
          {message && (
            <Alert w="100%" color={isInfo ? 'gray' : 'red'} variant="light" ta="left" role="status">
              {t(message)}
            </Alert>
          )}
          {instance.isError && !hasCode(instance.error, 'unauthenticated') && (
            <Alert w="100%" color="red" variant="light" ta="left">
              {t('errors.network')}
            </Alert>
          )}
          <Button
            component="a"
            href={signInUrl(returnTo)}
            size="md"
            fullWidth
            leftSection={<LogIn size={18} />}
            loading={instance.isPending}
            disabled={!instance.data}
          >
            {instance.data?.signInLabel || t('auth.signIn')}
          </Button>
          {instance.data && (
            <Text fz="xs" c="dimmed">
              {t('auth.version', { version: instance.data.version })}
              {' · '}
              <Anchor href={instance.data.sourceUrl} target="_blank" rel="noreferrer" c="dimmed" inherit>
                {t('about.source')}
              </Anchor>
              {' · '}
              <Anchor href={NOTICES_PATH} target="_blank" c="dimmed" inherit>
                {t('about.notices')}
              </Anchor>
            </Text>
          )}
        </Stack>
      </Paper>
    </Center>
  )
}
