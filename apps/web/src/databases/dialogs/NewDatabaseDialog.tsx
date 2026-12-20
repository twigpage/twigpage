import { Alert, Button, FileButton, Group, SimpleGrid, Stack, Text, TextInput, UnstyledButton } from '@mantine/core'
import { modals } from '@mantine/modals'
import { notifications } from '@mantine/notifications'
import type { QueryClient } from '@tanstack/react-query'
import { Archive, Bug, CalendarClock, FileSpreadsheet, ListChecks, Table2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keys } from '../../api/queries.ts'
import { i18next } from '../../i18n/index.ts'
import { useOpen } from '../../lib/gone.ts'
import { notifyFailed } from '../../lib/LostText.tsx'
import { notifyCreated } from '../../lib/notify-action.tsx'
import { once } from '../../lib/once.ts'
import { useEscape } from '../../lib/topmost.ts'
import { dbApi } from '../api.ts'
import { dbKeys } from '../data.ts'
import { inferProperties, readCsvFile } from '../model/csv.ts'
import { csvMessage } from '../model/csv-messages.ts'
import '../databases.css'
import { DATABASE_TEMPLATES, type DatabaseTemplate, templatePlan } from './templates.ts'

const ICONS: Record<DatabaseTemplate, typeof Table2> = {
  empty: Table2,
  tasks: ListChecks,
  issues: Bug,
  inventory: Archive,
  meetings: CalendarClock,
}

class EmptyFile extends Error {}

interface Target {
  spaceId: string
  parentId: string | null
  client: QueryClient
  /** Called with the new database's id, to open it. */
  onCreated(databaseId: string): void
}

/** Opens the "New database" dialog: empty, from a CSV file, or from one of the templates. */
export function openNewDatabase(target: Target) {
  const id = 'new-database'
  modals.open({
    modalId: id,
    title: i18next.t('databases.newDatabase.title'),
    size: 620,
    centered: true,
    closeOnEscape: false,
    fullScreen: window.matchMedia('(max-width: 640px)').matches,
    children: <NewDatabaseForm target={target} onDone={() => modals.close(id)} />,
  })
}

function NewDatabaseForm({ target, onDone }: { target: Target; onDone(): void }) {
  const { t } = useTranslation()
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState<DatabaseTemplate | 'csv' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const open = useOpen()
  useEscape(onDone)

  const run = (kind: DatabaseTemplate | 'csv', work: () => Promise<string>) =>
    once('database', async () => {
      setBusy(kind)
      setError(null)
      try {
        const databaseId = await work()
        await target.client.invalidateQueries({ queryKey: keys.tree() })
        // Who has closed the dialog in the meantime does something else by now.
        if (open.current) {
          onDone()
          target.onCreated(databaseId)
        } else notifyCreated(t('databases.newDatabase.created'), () => target.onCreated(databaseId))
      } catch (e) {
        const message = e instanceof EmptyFile ? t('databases.import.empty') : csvMessage(t, e)
        if (open.current) setError(message)
        else notifyFailed({ message, text: title })
      } finally {
        setBusy(null)
      }
    })

  const fromTemplate = (template: DatabaseTemplate) =>
    run(template, async () => {
      const plan = templatePlan(template, t)
      const database = await dbApi.create({
        spaceId: target.spaceId,
        parentId: target.parentId,
        title: title.trim() || plan.title,
        properties: plan.properties,
      })
      await arrangeViews(database.id, plan.views)
      return database.id
    })

  const fromCsv = (file: File | null) => {
    if (!file) return
    void run('csv', async () => {
      const { bytes, rows } = await readCsvFile(file)
      if (rows.length === 0) throw new EmptyFile()
      const { properties } = inferProperties(rows)
      const database = await dbApi.create({
        spaceId: target.spaceId,
        parentId: target.parentId,
        title: title.trim() || file.name.replace(/\.(csv|tsv|txt)$/i, ''),
        properties,
      })
      // The properties exist with their guessed types now; the import fills them in and only adds what is missing.
      const { encoding } = await dbApi.importCsv(database.id, bytes)
      if (encoding.guessed)
        notifications.show({
          color: 'yellow',
          message: t('databases.import.guessed', { encoding: encoding.name }),
          autoClose: false,
        })
      return database.id
    })
  }

  /** The template's views follow the first table. The server picks their columns (a table shows every property). */
  const arrangeViews = async (databaseId: string, views: ReturnType<typeof templatePlan>['views']) => {
    if (views.length === 0) return
    const database = await dbApi.database(databaseId)
    const find = (name: string) => database.properties.find((p) => p.name === name)
    for (const view of views)
      await dbApi.createView(databaseId, { name: view.name, type: view.type, config: view.config(find) })
    target.client.removeQueries({ queryKey: dbKeys.database(databaseId) })
  }

  return (
    <Stack gap="md" data-testid="new-database">
      <TextInput
        label={t('databases.newDatabase.name')}
        placeholder={t('databases.newDatabase.namePlaceholder')}
        value={title}
        onChange={(e) => setTitle(e.currentTarget.value)}
        data-autofocus
        data-testid="new-database-title"
      />
      <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="xs">
        {DATABASE_TEMPLATES.map((template) => {
          const Icon = ICONS[template]
          return (
            <UnstyledButton
              key={template}
              className="tp-db-template"
              disabled={busy !== null}
              data-busy={busy === template || undefined}
              onClick={() => void fromTemplate(template)}
              data-testid={`new-database-${template}`}
            >
              <Icon size={20} strokeWidth={1.6} aria-hidden />
              <div>
                <Text fz="sm" fw={600}>
                  {t(`databases.newDatabase.${template}`)}
                </Text>
                <Text fz="xs" c="dimmed">
                  {t(`databases.newDatabase.${template}Hint`)}
                </Text>
              </div>
            </UnstyledButton>
          )
        })}
        <FileButton onChange={fromCsv} accept=".csv,.tsv,.txt,text/csv">
          {(props) => (
            <UnstyledButton
              {...props}
              className="tp-db-template"
              disabled={busy !== null}
              data-busy={busy === 'csv' || undefined}
              data-testid="new-database-csv"
            >
              <FileSpreadsheet size={20} strokeWidth={1.6} aria-hidden />
              <div>
                <Text fz="sm" fw={600}>
                  {t('databases.newDatabase.csv')}
                </Text>
                <Text fz="xs" c="dimmed">
                  {t('databases.newDatabase.csvHint')}
                </Text>
              </div>
            </UnstyledButton>
          )}
        </FileButton>
      </SimpleGrid>
      {busy && (
        <Text fz="sm" c="dimmed" role="status">
          {t('databases.newDatabase.creating')}
        </Text>
      )}
      {error && (
        <Alert color="red" variant="light" data-testid="new-database-error">
          {error}
        </Alert>
      )}
      <Group justify="flex-end">
        <Button variant="default" onClick={onDone}>
          {t('common.cancel')}
        </Button>
      </Group>
    </Stack>
  )
}
