import { Button, Center, Code, Collapse, Group, Stack, Text, Title } from '@mantine/core'
import { CloudAlert } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useRouteError } from 'react-router'

/** Shown when rendering fails. Offers a reload and hides the technical details behind a toggle. */
export function CrashScreen({ error: given }: { error?: unknown }) {
  const routeError = useRouteError()
  const error = given ?? routeError
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const details = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return (
    <Center mih="100dvh" p="lg" role="alert">
      <Stack maw={460} gap="md" align="flex-start">
        <div className="tp-status-icon" aria-hidden>
          <CloudAlert size={32} />
        </div>
        <Title order={1} fz={24}>
          {t('app.crashTitle')}
        </Title>
        <Text c="dimmed">{t('app.crashText')}</Text>
        <Group gap="xs">
          <Button onClick={() => window.location.reload()}>{t('app.crashReload')}</Button>
          <Button variant="subtle" color="gray" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {t('app.crashDetails')}
          </Button>
        </Group>
        <Collapse expanded={open}>
          <Code block maw={460} style={{ whiteSpace: 'pre-wrap' }}>
            {details}
          </Code>
        </Collapse>
      </Stack>
    </Center>
  )
}
