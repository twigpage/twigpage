import { Skeleton, Stack } from '@mantine/core'
import { useTranslation } from 'react-i18next'

export function EditorSkeleton() {
  const { t } = useTranslation()
  return (
    <Stack
      gap="sm"
      className="tp-editor-skeleton"
      role="status"
      aria-busy="true"
      aria-label={t('editor.status.connecting')}
    >
      <Skeleton height={14} width="70%" radius="sm" />
      <Skeleton height={14} width="90%" radius="sm" />
      <Skeleton height={14} width="55%" radius="sm" />
      <Skeleton height={14} width="80%" radius="sm" />
    </Stack>
  )
}
