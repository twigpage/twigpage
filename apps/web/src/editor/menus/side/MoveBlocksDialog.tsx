import { Alert, Group, Loader, Stack, Text, TextInput, UnstyledButton } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { useQuery } from '@tanstack/react-query'
import { Search } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { errorKey } from '../../../api/errors.ts'
import { Modal } from '../../../lib/Modal.tsx'
import { PageIcon } from '../../../lib/PageIcon.tsx'
import { useDebounced } from '../../../lib/useDebounced.ts'
import { useEditorEnv } from '../../context.tsx'
import { mentionApi } from '../../inline/mentions/api.ts'
import { menusApi } from '../api.ts'
import { setMenus, useMenus } from '../store.ts'

/** Picks a page and moves the chosen blocks there. The server saves both pages in one transaction. */
export function MoveBlocksDialog() {
  const { editor } = useEditorEnv()
  const { t } = useTranslation()
  const blockIds = useMenus(editor, (state) => state.moveBlockIds)
  const close = () => setMenus(editor, { moveBlockIds: null })
  return (
    <Modal
      opened={blockIds !== null}
      onClose={close}
      title={t('editor.menus.move.title', { count: blockIds?.length ?? 0 })}
      size={480}
      data-testid="move-blocks-dialog"
    >
      {blockIds ? <MoveBody blockIds={blockIds} onDone={close} /> : null}
    </Modal>
  )
}

function MoveBody({ blockIds, onDone }: { blockIds: string[]; onDone: () => void }) {
  const { pageId } = useEditorEnv()
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const q = useDebounced(query.trim(), 200)
  const [error, setError] = useState<string | null>(null)
  const [moving, setMoving] = useState<string | null>(null)
  const results = useQuery({
    queryKey: ['editor', 'move-target', q],
    queryFn: ({ signal }) => mentionApi.searchPages(q, signal),
    enabled: q.length > 0,
  })
  const targets = (results.data?.hits ?? []).filter((hit) => hit.page.id !== pageId)

  const move = async (targetPageId: string, title: string) => {
    setMoving(targetPageId)
    setError(null)
    try {
      await menusApi.moveBlocks(pageId, { blockIds, targetPageId })
      notifications.show({ message: t('editor.menus.move.done', { title: title || t('common.untitled') }) })
      onDone()
    } catch (failure) {
      console.error('Moving blocks failed', failure)
      setError(t(errorKey(failure)))
      setMoving(null)
    }
  }

  return (
    <Stack gap="sm">
      <TextInput
        data-autofocus
        leftSection={<Search size={16} />}
        placeholder={t('editor.menus.move.search')}
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        data-testid="move-blocks-search"
      />
      {error ? (
        <Alert color="red" variant="light">
          {error}
        </Alert>
      ) : null}
      {results.isFetching ? (
        <Group justify="center" py="sm">
          <Loader size="sm" />
        </Group>
      ) : null}
      {q && results.isSuccess && targets.length === 0 ? (
        <Text c="dimmed" size="sm" ta="center" py="sm">
          {t('editor.menus.move.none')}
        </Text>
      ) : null}
      {!q ? (
        <Text c="dimmed" size="sm">
          {t('editor.menus.move.hint')}
        </Text>
      ) : null}
      <Stack gap={2}>
        {targets.map((hit) => (
          <UnstyledButton
            key={hit.page.id}
            className="tp-move-target"
            disabled={moving !== null}
            onClick={() => void move(hit.page.id, hit.page.title)}
            data-testid="move-blocks-target"
          >
            <Group gap="sm" wrap="nowrap">
              <PageIcon icon={hit.page.icon} kind={hit.page.kind} size={18} />
              <div style={{ minWidth: 0 }}>
                <Text size="sm" truncate>
                  {hit.page.title || t('common.untitled')}
                </Text>
                {hit.breadcrumbs.length ? (
                  <Text size="xs" c="dimmed" truncate>
                    {hit.breadcrumbs.map((crumb) => crumb.title || t('common.untitled')).join(' / ')}
                  </Text>
                ) : null}
              </div>
              {moving === hit.page.id ? <Loader size="xs" ml="auto" /> : null}
            </Group>
          </UnstyledButton>
        ))}
      </Stack>
    </Stack>
  )
}
