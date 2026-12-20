import { Badge, Button, Group, PasswordInput, Select, Stack, Text, Textarea, TextInput } from '@mantine/core'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { ImportRun } from '@twigpage/schema/api'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client.ts'
import { keys, queries } from '../api/queries.ts'
import { useWhileOpen } from '../lib/gone.ts'
import { Modal } from '../lib/Modal.tsx'
import { notifyError } from '../lib/notify.ts'
import { useTime } from '../lib/time.ts'
import { PanelHeader } from '../shell/SectionLayout.tsx'
import { QueryState } from './common.tsx'
import { ImportReport } from './ImportReport.tsx'

const ACTIVE = new Set(['queued', 'running'])
const color = (status: ImportRun['status']) =>
  status === 'succeeded' ? 'teal' : status === 'failed' ? 'red' : status === 'running' ? 'blue' : 'gray'

export function Imports() {
  const { t } = useTranslation()
  const client = useQueryClient()
  const time = useTime()
  const runs = useQuery({
    queryKey: keys.imports(),
    queryFn: api.imports.list,
    // Imports report progress only through their run; ask again while one is active.
    refetchInterval: (query) => (query.state.data?.some((r) => ACTIVE.has(r.status)) ? 3000 : false),
  })
  const [starting, setStarting] = useState(false)
  return (
    <Stack gap="lg">
      <PanelHeader
        title={t('admin.imports')}
        description={t('admin.importsIntro')}
        actions={<Button onClick={() => setStarting(true)}>{t('admin.newImport')}</Button>}
      />
      <QueryState query={runs} empty={t('admin.noImports')} isEmpty={(d) => d.length === 0}>
        {(data) => (
          <Stack gap="xs">
            {data.map((run, index) => (
              <div key={run.id} className="tp-run" data-testid="import-run">
                <Group justify="space-between">
                  <Group gap="xs">
                    <Text fz="sm" fw={500}>
                      {run.source}
                    </Text>
                    <Badge variant="light" color={color(run.status)} tt="none">
                      {t(`admin.runStatus.${run.status}`)}
                    </Badge>
                  </Group>
                  <Group gap="xs">
                    <Text fz="xs" c="dimmed">
                      {time.date(run.createdAt, true)}
                    </Text>
                    {ACTIVE.has(run.status) && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        color="red"
                        onClick={() =>
                          api.imports
                            .cancel(run.id)
                            .then(() => void client.invalidateQueries({ queryKey: keys.imports() }), notifyError)
                        }
                      >
                        {t('admin.cancelImport')}
                      </Button>
                    )}
                  </Group>
                </Group>
                <ImportReport run={run} open={index === 0} />
              </div>
            ))}
          </Stack>
        )}
      </QueryState>
      <Modal opened={starting} onClose={() => setStarting(false)} title={t('admin.newImport')}>
        {starting && <ImportForm onDone={() => setStarting(false)} />}
      </Modal>
    </Stack>
  )
}

function ImportForm({ onDone }: { onDone(): void }) {
  const { t } = useTranslation()
  const close = useWhileOpen(onDone)
  const client = useQueryClient()
  const spaces = useQuery(queries.spaces()).data ?? []
  const [source, setSource] = useState('')
  const [token, setToken] = useState('')
  const [spaceId, setSpaceId] = useState<string | null>(spaces[0]?.id ?? null)
  const [roots, setRoots] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    try {
      await api.imports.start({
        source,
        token,
        spaceId,
        parentId: null,
        roots: roots
          .split('\n')
          .map((r) => r.trim())
          .filter(Boolean),
      })
      void client.invalidateQueries({ queryKey: keys.imports() })
      close()
    } catch (error) {
      notifyError(error)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={submit}>
      <Stack>
        <TextInput
          data-autofocus
          label={t('admin.importSource')}
          value={source}
          required
          onChange={(e) => setSource(e.currentTarget.value)}
        />
        <PasswordInput
          label={t('admin.importToken')}
          value={token}
          required
          onChange={(e) => setToken(e.currentTarget.value)}
          autoComplete="off"
        />
        <Select
          label={t('admin.importSpace')}
          value={spaceId}
          onChange={setSpaceId}
          allowDeselect={false}
          data={spaces.map((s) => ({ value: s.id, label: s.name }))}
        />
        <Textarea
          label={t('admin.importRoots')}
          autosize
          minRows={2}
          value={roots}
          onChange={(e) => setRoots(e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onDone}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" loading={busy} disabled={!token || !spaceId}>
            {t('admin.startImport')}
          </Button>
        </Group>
      </Stack>
    </form>
  )
}
