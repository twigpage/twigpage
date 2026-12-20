import { Button, Group, Kbd, Loader, Select, Stack, Text, TextInput } from '@mantine/core'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import type { SearchHit, TitleHit } from '@twigpage/schema/api'
import { Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { api } from '../api/client.ts'
import { errorKey } from '../api/errors.ts'
import { keys, queries } from '../api/queries.ts'
import { Modal } from '../lib/Modal.tsx'
import { PageIcon } from '../lib/PageIcon.tsx'
import { pagePath } from '../lib/page-url.ts'
import { useRecentPages } from '../lib/recent.ts'
import { useDebounced } from '../lib/useDebounced.ts'
import { useEnter } from '../lib/useEnter.ts'
import { useUi } from '../shell/ui-store.ts'
import { Snippet } from './snippet.tsx'

interface Result {
  id: string
  title: string
  icon: string | null
  kind?: 'page' | 'database'
  path: string
  snippet?: string
  /** Words of the search that a page found with only some of them does not have. */
  missing?: string[]
  section: 'titles' | 'content' | 'recent'
}

export function SearchDialog() {
  const { t } = useTranslation()
  const open = useUi((s) => s.dialog === 'search')
  const openDialog = useUi((s) => s.openDialog)
  return (
    // Put together from its parts, because only then the dialog itself can have a name without a visible title.
    <Modal.Root opened={open} onClose={() => openDialog(null)} size={640} padding={0} yOffset="10vh">
      <Modal.Overlay />
      <Modal.Content className="tp-search-modal" aria-label={t('search.label')}>
        <Modal.Body>{open && <SearchBody onClose={() => openDialog(null)} />}</Modal.Body>
      </Modal.Content>
    </Modal.Root>
  )
}

/** Hits in the content: the first answer is small and fast, more come on request. */
const FIRST_HITS = 20
const MAX_HITS = 100

const breadcrumbText = (hit: SearchHit | TitleHit) => hit.breadcrumbs.map((b) => b.title).join(' / ')

function SearchBody({ onClose }: { onClose(): void }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const [spaceId, setSpaceId] = useState<string | null>(null)
  const [selected, setSelected] = useState(0)
  const [limit, setLimit] = useState(FIRST_HITS)
  const listRef = useRef<HTMLDivElement>(null)
  const spaces = useQuery(queries.spaces()).data ?? []
  const recent = useRecentPages().pages
  const q = query.trim()
  const quickQ = useDebounced(q, 80)
  const fullQ = useDebounced(q, 250)

  const titles = useQuery({
    queryKey: [...keys.searchAll(), 'titles', quickQ, 30],
    queryFn: ({ signal }) => api.searchTitles(quickQ, 30, signal),
    enabled: quickQ.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 10_000,
  })
  const content = useQuery({
    queryKey: [...keys.search(fullQ, spaceId, false), limit],
    queryFn: ({ signal }) => api.search({ q: fullQ, spaceId: spaceId ?? undefined, limit }, signal),
    enabled: fullQ.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 10_000,
  })

  const results: Result[] = useMemo(() => {
    if (!q) {
      return recent
        .filter((r) => !spaceId || r.spaceId === spaceId)
        .slice(0, 10)
        .map((r) => ({ id: r.id, title: r.title, icon: r.icon, kind: r.kind, path: '', section: 'recent' as const }))
    }
    // Title search has no space filter; it is narrowed here.
    const titleHits = (titles.data ?? [])
      .filter((h) => !spaceId || h.spaceId === spaceId)
      .slice(0, 6)
      .map((h) => ({
        id: h.id,
        title: h.title,
        icon: h.icon,
        kind: h.kind,
        path: breadcrumbText(h),
        section: 'titles' as const,
      }))
    const seen = new Set(titleHits.map((h) => h.id))
    const contentHits = (content.data?.hits ?? [])
      .filter((h) => !seen.has(h.page.id))
      .map((h) => ({
        id: h.page.id,
        title: h.page.title,
        icon: h.page.icon,
        kind: h.page.kind,
        path: breadcrumbText(h),
        snippet: h.snippet,
        ...(h.match === 'partial' ? { missing: h.missing ?? [] } : {}),
        section: 'content' as const,
      }))
    return [...titleHits, ...contentHits]
  }, [q, recent, spaceId, titles.data, content.data])

  const startAgain = () => {
    setSelected(0)
    setLimit(FIRST_HITS)
  }
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${selected}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  const open = (result: Result, newTab: boolean) => {
    if (newTab) {
      window.open(pagePath(result.id, result.title), '_blank', 'noopener')
      return
    }
    onClose()
    navigate(pagePath(result.id, result.title))
  }

  // Pages found by their title come first, so a hit there does not wait for the search in the content.
  const titlesReady = quickQ === q && !titles.isPending && !titles.isPlaceholderData
  const contentReady = fullQ === q && !content.isPending && !content.isPlaceholderData
  const inTitles = results[selected]?.section === 'titles'
  const newTab = useRef(false)
  const enter = useEnter(q, !q || (titlesReady && (inTitles || contentReady)), () => {
    const result = results[selected]
    if (result) open(result, newTab.current)
  })
  const select = (index: number) => {
    enter.choose()
    setSelected(Math.max(0, Math.min(results.length - 1, index)))
  }
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') select(selected + 1)
    else if (event.key === 'ArrowUp') select(selected - 1)
    else if (event.key === 'Home' && event.ctrlKey) select(0)
    else if (event.key === 'End' && event.ctrlKey) select(results.length - 1)
    else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      newTab.current = event.ctrlKey || event.metaKey
      enter.press()
    } else return
    event.preventDefault()
  }

  const loading = q.length > 0 && (titles.isFetching || content.isFetching || fullQ !== q)
  const error = q.length > 0 && !loading ? (titles.error ?? content.error) : null
  const nothing = q.length > 0 && !loading && !error && results.length === 0
  const more = q && !error && content.data && content.data.total > limit && limit < MAX_HITS
  const activeId = results[selected] ? `search-result-${selected}` : undefined

  return (
    <div className="tp-search">
      <Group gap={0} wrap="nowrap" className="tp-search-bar">
        <TextInput
          data-autofocus
          variant="unstyled"
          size="md"
          flex={1}
          leftSection={loading ? <Loader size={16} /> : <Search size={18} />}
          placeholder={t('search.placeholder')}
          value={query}
          onChange={(e) => {
            setQuery(e.currentTarget.value)
            startAgain()
          }}
          onKeyDown={onKeyDown}
          role="combobox"
          aria-expanded
          aria-controls="tp-search-results"
          aria-activedescendant={activeId}
          aria-autocomplete="list"
          aria-label={t('search.label')}
          data-testid="search-input"
        />
        <Select
          size="xs"
          className="tp-search-space"
          w={{ base: 'auto', xs: 170 }}
          aria-label={t('search.inSpace')}
          placeholder={t('search.allSpaces')}
          clearable
          value={spaceId}
          onChange={(id) => {
            setSpaceId(id)
            startAgain()
          }}
          data={spaces.map((s) => ({ value: s.id, label: s.name }))}
          comboboxProps={{ withinPortal: true }}
        />
      </Group>
      <div className="tp-search-results" ref={listRef}>
        {!q && results.length === 0 && (
          <Text c="dimmed" fz="sm" ta="center" py={40}>
            {t('search.noRecent')}
          </Text>
        )}
        {error && (
          <Stack gap="xs" align="center" py={32}>
            <Text c="red" fz="sm" role="alert">
              {t(errorKey(error))}
            </Text>
            <Button
              size="compact-sm"
              variant="light"
              onClick={() => {
                void titles.refetch()
                void content.refetch()
              }}
            >
              {t('common.retry')}
            </Button>
          </Stack>
        )}
        {nothing && (
          <div className="tp-search-empty">
            <Text fz="sm" fw={500}>
              {t('search.noResults', { q })}
            </Text>
            <Text fz="xs" c="dimmed">
              {t('search.noResultsHint')}
            </Text>
          </div>
        )}
        <div id="tp-search-results" {...(results.length ? { role: 'listbox', 'aria-label': t('search.label') } : {})}>
          {results.map((result, index) => {
            const header =
              index === 0 || results[index - 1]!.section !== result.section ? (
                <div className="tp-search-section" role="presentation" key={`h-${result.section}`}>
                  {result.section === 'recent'
                    ? t('search.recent')
                    : result.section === 'titles'
                      ? t('search.titles')
                      : t('search.fullText')}
                </div>
              ) : null
            return [
              header,
              <div
                key={`${result.section}-${result.id}`}
                id={`search-result-${index}`}
                data-index={index}
                role="option"
                tabIndex={-1}
                aria-selected={index === selected}
                className="tp-search-result"
                data-testid="search-result"
                onMouseMove={() => index !== selected && select(index)}
                onClick={(e) => open(result, e.ctrlKey || e.metaKey)}
                onKeyDown={() => {}}
              >
                <span className="tp-search-icon">
                  <PageIcon icon={result.icon} kind={result.kind} size={18} />
                </span>
                <div className="tp-search-text">
                  <div className="tp-search-title">
                    <span>{result.title || t('common.untitled')}</span>
                    {result.path && <span className="tp-search-path">{result.path}</span>}
                  </div>
                  {result.snippet && (
                    <div className="tp-search-snippet">
                      <Snippet text={result.snippet} />
                    </div>
                  )}
                  {result.missing && (
                    <Text fz={11} c="dimmed" data-testid="search-not-all-words">
                      {result.missing.length
                        ? t('search.notAllWordsMissing', { words: result.missing.join(', ') })
                        : t('search.notAllWords')}
                    </Text>
                  )}
                </div>
              </div>,
            ]
          })}
        </div>
        {more && (
          <Button variant="subtle" color="gray" size="xs" fullWidth onClick={() => setLimit(MAX_HITS)}>
            {t('search.more')}
          </Button>
        )}
      </div>
      <Group className="tp-search-footer" gap="md" justify="space-between">
        <Text fz={11} c="dimmed">
          <Kbd size="xs">↑</Kbd> <Kbd size="xs">↓</Kbd> <Kbd size="xs">↵</Kbd> {t('search.hint')}
        </Text>
        {q && content.data && (
          <Text fz={11} c="dimmed">
            {t('search.results', { count: content.data.total })}
          </Text>
        )}
      </Group>
    </div>
  )
}
