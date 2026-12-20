import type { ReactCustomBlockRenderProps } from '@blocknote/react'
import { Button, Combobox, Group, Loader, Skeleton, Text, TextInput, useCombobox } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import type { databaseViewConfig } from '@twigpage/schema/editor'
import { Database, Plus } from 'lucide-react'
import { lazy, Suspense, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { errorKey } from '../../../api/errors.ts'
import { useOptionalEditorEnv } from '../../context.tsx'
import { useTurn } from '../../performance/heavyBlocks.ts'
import { DRAWING } from '../../print/printing.ts'
import { createDatabase, searchDatabases } from '../api.ts'
import './databaseView.css'

/** Loaded with the first view: most pages have none. */
const DatabaseViewBlock = lazy(() =>
  import('../../../databases/DatabasePage.tsx').then((module) => ({ default: module.DatabaseViewBlock })),
)

type Props = ReactCustomBlockRenderProps<typeof databaseViewConfig>

export function DatabaseView({ block, editor }: Props) {
  const { databaseId, viewId } = block.props
  if (databaseId) return <PlacedView databaseId={databaseId} viewId={viewId || null} />
  if (!editor.isEditable) return <EmptyDatabase />
  return (
    <DatabasePicker
      onChoose={(id, view) => editor.updateBlock(block, { props: { databaseId: id, viewId: view ?? '' } })}
    />
  )
}

function PlacedView({ databaseId, viewId }: { databaseId: string; viewId: string | null }) {
  const root = useRef<HTMLDivElement>(null)
  const turn = useTurn(root)
  const placeholder = <Skeleton h={144} radius="sm" {...{ [DRAWING]: '' }} />
  return (
    <div className="tp-database-view" contentEditable={false} data-testid="database-view" ref={root}>
      {turn ? (
        <Suspense fallback={placeholder}>
          <DatabaseViewBlock databaseId={databaseId} viewId={viewId} />
        </Suspense>
      ) : (
        placeholder
      )}
    </div>
  )
}

function EmptyDatabase() {
  const { t } = useTranslation()
  return (
    <div className="tp-block-card-empty" contentEditable={false}>
      <Database size={16} aria-hidden />
      {t('editor.blocks.database.none')}
    </div>
  )
}

function DatabasePicker({ onChoose }: { onChoose: (databaseId: string, viewId: string | null) => void }) {
  const { t } = useTranslation()
  const env = useOptionalEditorEnv()
  const [q, setQ] = useState('')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const combobox = useCombobox()
  const results = useQuery({
    queryKey: ['editor', 'database-search', q],
    queryFn: ({ signal }) => searchDatabases(q, signal),
    enabled: q.trim().length > 0,
  })
  const create = async () => {
    if (!env) return
    setCreating(true)
    setError(null)
    try {
      const created = await createDatabase({
        spaceId: env.page.spaceId,
        parentId: env.page.id,
        title: q.trim() || t('editor.blocks.database.newTitle'),
      })
      onChoose(created.id, created.views[0]?.id ?? null)
    } catch (caught) {
      setError(t(errorKey(caught)))
    } finally {
      setCreating(false)
    }
  }
  return (
    <div className="tp-block-card tp-database-picker" contentEditable={false} data-testid="database-picker">
      <Group gap={8} mb={8}>
        <Database size={16} aria-hidden />
        <Text size="sm" fw={600}>
          {t('editor.blocks.database.pick')}
        </Text>
      </Group>
      <Combobox store={combobox} onOptionSubmit={(id) => onChoose(id, null)} withinPortal>
        <Combobox.Target>
          <TextInput
            size="xs"
            value={q}
            placeholder={t('editor.blocks.database.search')}
            aria-label={t('editor.blocks.database.search')}
            onChange={(event) => {
              setQ(event.currentTarget.value)
              combobox.openDropdown()
            }}
            onFocus={() => combobox.openDropdown()}
            onBlur={() => combobox.closeDropdown()}
            onKeyDown={(event) => event.stopPropagation()}
            rightSection={results.isFetching ? <Loader size={12} /> : null}
            data-testid="database-search"
          />
        </Combobox.Target>
        <Combobox.Dropdown hidden={!q.trim()}>
          <Combobox.Options>
            {(results.data ?? []).map((database) => (
              <Combobox.Option value={database.id} key={database.id} data-testid="database-option">
                {database.icon ? `${database.icon} ` : ''}
                {database.title || t('editor.blocks.untitled')}
              </Combobox.Option>
            ))}
            {results.data && results.data.length === 0 ? (
              <Combobox.Empty>{t('editor.blocks.database.noMatch')}</Combobox.Empty>
            ) : null}
          </Combobox.Options>
        </Combobox.Dropdown>
      </Combobox>
      <Button
        mt={8}
        size="xs"
        variant="light"
        leftSection={<Plus size={14} />}
        loading={creating}
        disabled={!env}
        onClick={() => void create()}
        data-testid="database-create"
      >
        {q.trim() ? t('editor.blocks.database.createNamed', { title: q.trim() }) : t('editor.blocks.database.create')}
      </Button>
      {error ? (
        <Text size="xs" c="red" mt={6} role="alert">
          {error}
        </Text>
      ) : null}
    </div>
  )
}
