import { Alert, Button, FileButton, Group, List, ScrollArea, Stack, Table, Text } from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import { notifications } from '@mantine/notifications'
import { useQueryClient } from '@tanstack/react-query'
import type { ImportResult } from '@twigpage/schema/api'
import { FileSpreadsheet } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Modal } from '../../lib/Modal.tsx'
import { PHONE_QUERY } from '../../shell/Layout.tsx'
import { useViewActions } from '../actions.ts'
import { dbApi } from '../api.ts'
import { useDb, useView } from '../context.tsx'
import { dbKeys } from '../data.ts'
import { readCsvFile } from '../model/csv.ts'
import { csvMessage } from '../model/csv-messages.ts'

/**
 * Imports a CSV file into the database: columns are matched by name, unknown ones become text properties. The result
 * lists what could not be read, line by line, so nothing is lost without notice.
 */
export function ImportDialog({ opened, onClose }: { opened: boolean; onClose(): void }) {
  const { t } = useTranslation()
  const { database } = useDb()
  const { view } = useView()
  const { patchView } = useViewActions(database.id)
  const client = useQueryClient()
  const isPhone = useMediaQuery(PHONE_QUERY)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<ImportResult | null>(null)

  // A large file takes a while. Who closes the dialog or leaves the page meanwhile is told the result in a message.
  const watched = useRef(false)
  useEffect(() => {
    watched.current = opened
    return () => {
      watched.current = false
    }
  }, [opened])

  const close = () => {
    setResult(null)
    setError(null)
    onClose()
  }
  const upload = async (file: File | null) => {
    if (!file) return
    setBusy(true)
    setError(null)
    try {
      const { bytes, rows } = await readCsvFile(file)
      if (rows.length < 2) {
        setError(t('databases.import.empty'))
        return
      }
      const imported = await dbApi.importCsv(database.id, bytes)
      setResult(imported)
      if (!watched.current) {
        const lines = imported.rows.filter((r) => r.problems.length > 0).map((r) => r.line)
        notifications.show({
          title: database.title || t('common.untitled'),
          message: [
            t('databases.import.created', { count: imported.created }),
            lines.length > 0
              ? t('databases.import.unread', {
                  lines: lines.slice(0, 20).join(', ') + (lines.length > 20 ? ', …' : ''),
                })
              : '',
          ].join(' '),
          color: lines.length > 0 ? 'yellow' : undefined,
          autoClose: lines.length > 0 ? false : undefined,
        })
      }
      // New columns appear in the view the person imported from, so they can see what arrived. Table views have them
      // from the server already.
      if (imported.createdProperties.length > 0 && view.type !== 'table')
        await patchView(view.id, {
          columns: imported.createdProperties.map((p) => ({ field: p.id, shown: true })),
        })
      await client.invalidateQueries({ queryKey: dbKeys.database(database.id) })
      await client.invalidateQueries({ queryKey: dbKeys.rowsOf(database.id) })
    } catch (e) {
      const message = csvMessage(t, e)
      setError(message)
      if (!watched.current)
        notifications.show({
          title: `${database.title || t('common.untitled')}: ${t('databases.import.title')}`,
          message,
          color: 'red',
          autoClose: false,
        })
    } finally {
      setBusy(false)
    }
  }
  const problems = result?.rows.filter((r) => r.problems.length > 0) ?? []

  return (
    <Modal opened={opened} onClose={close} title={t('databases.import.title')} size={620} fullScreen={isPhone} centered>
      <Stack gap="md" data-testid="import-dialog">
        {!result && (
          <>
            <Text fz="sm" c="dimmed">
              {t('databases.import.hint')}
            </Text>
            <FileButton onChange={(file) => void upload(file)} accept=".csv,.tsv,.txt,text/csv">
              {(props) => (
                <Button
                  {...props}
                  leftSection={<FileSpreadsheet size={16} />}
                  loading={busy}
                  data-testid="import-choose"
                >
                  {t('databases.import.choose')}
                </Button>
              )}
            </FileButton>
          </>
        )}
        {error && (
          <Alert color="red" variant="light">
            {error}
          </Alert>
        )}
        {result && (
          <>
            <Text fz="sm" data-testid="import-result">
              {t('databases.import.created', { count: result.created })}
            </Text>
            {result.encoding.guessed && (
              <Alert color="yellow" variant="light" data-testid="import-encoding">
                {t('databases.import.guessed', { encoding: result.encoding.name })}
              </Alert>
            )}
            {result.createdProperties.length > 0 && (
              <Text fz="sm" c="dimmed">
                {t('databases.import.newProperties', { names: result.createdProperties.map((p) => p.name).join(', ') })}
              </Text>
            )}
            {result.ignoredColumns.length > 0 && (
              <Text fz="sm" c="dimmed">
                {t('databases.import.ignored', { names: result.ignoredColumns.join(', ') })}
              </Text>
            )}
            {problems.length > 0 && (
              <ScrollArea.Autosize mah={280}>
                <Table fz="xs" withTableBorder data-testid="import-problems">
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th w={70}>{t('databases.import.line')}</Table.Th>
                      <Table.Th>{t('databases.import.problem')}</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {problems.map((row) => (
                      <Table.Tr key={row.line}>
                        <Table.Td>{row.line}</Table.Td>
                        <Table.Td>
                          <List size="xs" spacing={2}>
                            {row.problems.map((p, i) => (
                              // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list from one import result
                              <List.Item key={i}>
                                {p.column}: {p.message}
                              </List.Item>
                            ))}
                          </List>
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </ScrollArea.Autosize>
            )}
            <Group justify="flex-end">
              <Button onClick={close} data-testid="import-done">
                {t('common.close')}
              </Button>
            </Group>
          </>
        )}
      </Stack>
    </Modal>
  )
}
