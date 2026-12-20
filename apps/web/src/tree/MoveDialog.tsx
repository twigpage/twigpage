import { Group, Loader, Text, TextInput } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import { roleAtLeast } from '@twigpage/schema/api'
import { CornerDownRight, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client.ts'
import { keys, queries } from '../api/queries.ts'
import { Modal } from '../lib/Modal.tsx'
import { PageIcon } from '../lib/PageIcon.tsx'
import { useRecentPages } from '../lib/recent.ts'
import { useDebounced } from '../lib/useDebounced.ts'
import { useEnter } from '../lib/useEnter.ts'
import { useUi } from '../shell/ui-store.ts'
import { toTreeNode, useMovePage } from './actions.tsx'

interface Target {
  key: string
  spaceId: string
  parentId: string | null
  label: string
  icon: string | null
  path: string
  isSpace: boolean
}

export function MoveDialog() {
  const { t } = useTranslation()
  const pageId = useUi((s) => s.movingPageId)
  const close = () => useUi.getState().openMove(null)
  const page = useQuery({ ...queries.page(pageId ?? ''), enabled: Boolean(pageId) })
  return (
    <Modal
      opened={Boolean(pageId)}
      onClose={close}
      size={520}
      title={page.data ? t('move.title', { title: page.data.title || t('common.untitled') }) : ''}
      data-testid="move-dialog"
    >
      {pageId && page.data && <MoveBody pageId={pageId} onDone={close} />}
      {pageId && page.isPending && (
        <Group justify="center" py="xl">
          <Loader size="sm" type="dots" />
        </Group>
      )}
    </Modal>
  )
}

function MoveBody({ pageId, onDone }: { pageId: string; onDone(): void }) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const q = useDebounced(query.trim(), 150)
  const page = useQuery(queries.page(pageId)).data!
  const spaces = useQuery(queries.spaces()).data ?? []
  const recent = useRecentPages().pages
  const move = useMovePage()
  const hits = useQuery({
    queryKey: [...keys.searchAll(), 'titles', q, 20],
    queryFn: ({ signal }) => api.searchTitles(q, 20, signal),
    enabled: q.length > 0,
  })

  const targets: Target[] = useMemo(() => {
    const spaceTargets = spaces
      .filter((s) => roleAtLeast(s.role, 'edit'))
      .filter((s) => !q || s.name.toLowerCase().includes(q.toLowerCase()))
      .map((s) => ({
        key: `space:${s.id}`,
        spaceId: s.id,
        parentId: null,
        label: t('move.topLevel', { space: s.name }),
        icon: s.icon,
        path: '',
        isSpace: true,
      }))
    const pages = q
      ? (hits.data ?? [])
          // Neither the page itself nor anything below it can take it.
          .filter((h) => h.id !== pageId && !h.breadcrumbs.some((b) => b.id === pageId))
          .filter((h) => h.kind === 'page')
          .map((h) => ({
            key: h.id,
            spaceId: h.spaceId,
            parentId: h.id,
            label: h.title || t('common.untitled'),
            icon: h.icon,
            path: h.breadcrumbs.map((b) => b.title).join(' / '),
            isSpace: false,
          }))
      : recent
          .filter((r) => r.id !== pageId && r.id !== page.parentId && r.kind === 'page')
          .slice(0, 6)
          .map((r) => ({
            key: r.id,
            spaceId: r.spaceId,
            parentId: r.id,
            label: r.title || t('common.untitled'),
            icon: r.icon,
            path: '',
            isSpace: false,
          }))
    return [...spaceTargets, ...pages]
  }, [spaces, q, hits.data, recent, pageId, page.parentId, t])

  const choose = (target: Target) => {
    onDone()
    void move(toTreeNode(page), { spaceId: target.spaceId, parentId: target.parentId })
  }
  const ready = q === query.trim() && (!q || !hits.isPending)
  const enter = useEnter(query.trim(), ready, () => {
    if (targets[selected]) choose(targets[selected])
  })
  const select = (index: number) => {
    enter.choose()
    setSelected(Math.max(0, Math.min(targets.length - 1, index)))
  }

  return (
    <div>
      <TextInput
        data-autofocus
        leftSection={enter.waiting ? <Loader size={14} /> : <Search size={16} />}
        placeholder={t('move.search')}
        aria-label={t('move.search')}
        value={query}
        onChange={(e) => {
          setQuery(e.currentTarget.value)
          setSelected(0)
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') select(selected + 1)
          else if (e.key === 'ArrowUp') select(selected - 1)
          else if (e.key === 'Enter' && !e.nativeEvent.isComposing) enter.press()
          else return
          e.preventDefault()
        }}
        mb="sm"
        data-testid="move-search"
      />
      <div className="tp-move-list" role="listbox" aria-label={t('move.search')}>
        {targets.length === 0 && !hits.isFetching && (
          <Text c="dimmed" fz="sm" ta="center" py="lg">
            {t('move.noResults')}
          </Text>
        )}
        {targets.map((target, index) => (
          <div
            key={target.key}
            role="option"
            tabIndex={-1}
            aria-selected={index === selected}
            className="tp-search-result"
            data-testid="move-target"
            onMouseMove={() => index !== selected && select(index)}
            onClick={() => choose(target)}
            onKeyDown={() => {}}
          >
            <span className="tp-search-icon">
              {target.isSpace ? (
                target.icon ? (
                  <span aria-hidden>{target.icon}</span>
                ) : (
                  <CornerDownRight size={16} />
                )
              ) : (
                <PageIcon icon={target.icon} size={18} />
              )}
            </span>
            <div className="tp-search-text">
              <div className="tp-search-title">
                <span>{target.label}</span>
                {target.path && <span className="tp-search-path">{target.path}</span>}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
