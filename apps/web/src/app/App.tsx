import { localStorageColorSchemeManager, MantineProvider } from '@mantine/core'
import { ModalsProvider } from '@mantine/modals'
import { Notifications } from '@mantine/notifications'
import { QueryClientProvider, useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RouterProvider } from 'react-router'
import { createQueryClient, queries } from '../api/queries.ts'
import { buildTheme, cssVariablesResolver } from '../theme/theme.ts'
import { createRouter } from './router.tsx'

const colorSchemeManager = localStorageColorSchemeManager({ key: 'twigpage.color-scheme' })

function ThemedApp() {
  const instance = useQuery(queries.instance())
  const { t } = useTranslation()
  const accent = instance.data?.accentColor
  const close = t('common.close')
  const theme = useMemo(() => buildTheme(accent, { close }), [accent, close])
  const [router] = useState(createRouter)
  return (
    <MantineProvider
      theme={theme}
      defaultColorScheme="auto"
      colorSchemeManager={colorSchemeManager}
      cssVariablesResolver={cssVariablesResolver}
    >
      {/* Centred: on the left the messages would cover the page tree, which is often what they talk about. */}
      <Notifications position="bottom-center" limit={3} zIndex={1000} />
      <ModalsProvider>
        <RouterProvider router={router} />
      </ModalsProvider>
    </MantineProvider>
  )
}

export function App() {
  const [client] = useState(createQueryClient)
  return (
    <QueryClientProvider client={client}>
      <ThemedApp />
    </QueryClientProvider>
  )
}
