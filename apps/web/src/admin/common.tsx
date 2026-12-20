import { Alert, Skeleton, Stack, Text } from '@mantine/core'
import type { UseQueryResult } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { errorKey, hasCode } from '../api/errors.ts'

/**
 * Loading, error and empty states of an administration list. A route the server does not offer yet answers
 * `not_found`, which is shown as "not available" instead of an error.
 */
export function QueryState<T>({
  query,
  empty,
  isEmpty,
  children,
}: {
  query: UseQueryResult<T>
  empty: string
  isEmpty(data: T): boolean
  children(data: T): ReactNode
}) {
  const { t } = useTranslation()
  if (query.isPending) {
    return (
      <Stack gap="xs" aria-busy="true">
        <Skeleton h={36} />
        <Skeleton h={36} />
        <Skeleton h={36} />
      </Stack>
    )
  }
  // What is there stays when only loading it again fails: a form in the list may hold something that is not saved yet.
  if (query.data === undefined) {
    return (
      <Alert color={hasCode(query.error, 'not_found') ? 'gray' : 'red'} variant="light">
        {hasCode(query.error, 'not_found') ? t('admin.notAvailable') : t(errorKey(query.error))}
      </Alert>
    )
  }
  if (isEmpty(query.data)) {
    return (
      <Text c="dimmed" fz="sm" py="lg">
        {empty}
      </Text>
    )
  }
  return <>{children(query.data)}</>
}
