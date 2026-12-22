import { ActionIcon, Group, Skeleton, Stack, Text, Tooltip } from '@mantine/core'
import { useMediaQuery } from '@mantine/hooks'
import { useQuery } from '@tanstack/react-query'
import { roleAtLeast } from '@twigpage/schema/api'
import { ChevronDown, ChevronUp, Maximize2, X } from 'lucide-react'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { queries } from '../../api/queries.ts'
import { Drawer, Modal } from '../../lib/Modal.tsx'
import { PageIcon } from '../../lib/PageIcon.tsx'
import { pagePath } from '../../lib/page-url.ts'
import { TitleInput } from '../../page/TitleInput.tsx'
import { PHONE_QUERY } from '../../shell/Layout.tsx'
import { SidePanelSlotContext } from '../../shell/side-panel-slot.tsx'
import { PageMenuExtrasContext, TopBarSlotContext } from '../../shell/top-bar-slot.tsx'
import type { PeekMode } from '../context.tsx'
import { accessGone, showsError } from '../query-state.ts'
import { RowProperties } from './RowProperties.tsx'

const PageEditor = lazy(() => import('../../editor/PageEditor.tsx').then((m) => ({ default: m.PageEditor })))

export interface Peek {
  rowId: string
  order: string[]
  isNew: boolean
}

/**
 * A row opened over its database: as a panel on the right or in the centre. Previous and next walk through the rows in
 * the order the view shows them (also with Ctrl+Up and Ctrl+Down).
 */
export function RowPeek({
  peek,
  mode,
  onClose,
  onMove,
}: {
  peek: Peek | null
  mode: PeekMode
  onClose(): void
  onMove(rowId: string): void
}) {
  const { t } = useTranslation()
  const isPhone = useMediaQuery(PHONE_QUERY)
  const name = { content: { 'aria-label': t('databases.peek.label') } }
  // The dialog's focus trap focuses its first button when it opens; a new row wants the cursor in its title instead.
  const focusTitle = () => {
    if (peek?.isNew)
      document.querySelector<HTMLTextAreaElement>('[data-testid="peek-content"] .tp-peek-title textarea')?.focus()
  }
  const content = peek ? <PeekContent key={peek.rowId} peek={peek} onClose={onClose} onMove={onMove} /> : null
  if (mode === 'center' || isPhone)
    return (
      <Modal
        opened={peek !== null}
        onClose={onClose}
        size={980}
        fullScreen={isPhone}
        withCloseButton={false}
        padding={0}
        radius="lg"
        classNames={{ body: 'tp-peek-body' }}
        attributes={name}
        data-testid="row-peek"
        transitionProps={{ duration: 120 }}
        onEnterTransitionEnd={focusTitle}
      >
        {content}
      </Modal>
    )
  return (
    <Drawer
      opened={peek !== null}
      onClose={onClose}
      position="right"
      size="min(760px, 92vw)"
      withCloseButton={false}
      padding={0}
      classNames={{ body: 'tp-peek-body' }}
      attributes={name}
      overlayProps={{ backgroundOpacity: 0.08 }}
      data-testid="row-peek"
      transitionProps={{ duration: 140 }}
      onEnterTransitionEnd={focusTitle}
    >
      {content}
    </Drawer>
  )
}

function PeekContent({ peek, onClose, onMove }: { peek: Peek; onClose(): void; onMove(rowId: string): void }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const page = useQuery(queries.page(peek.rowId))
  const index = peek.order.indexOf(peek.rowId)
  const previous = index > 0 ? peek.order[index - 1] : undefined
  const next = index !== -1 && index < peek.order.length - 1 ? peek.order[index + 1] : undefined
  const bodyRef = useRef<HTMLDivElement>(null)
  const [slot, setSlot] = useState<HTMLElement | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      if (e.key === 'ArrowUp' && previous) {
        e.preventDefault()
        onMove(previous)
      } else if (e.key === 'ArrowDown' && next) {
        e.preventDefault()
        onMove(next)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [previous, next, onMove])

  // A new row starts with the cursor in its title.
  useEffect(() => {
    if (peek.isNew && page.data) bodyRef.current?.querySelector<HTMLTextAreaElement>('.tp-peek-title textarea')?.focus()
  }, [peek.isNew, page.data])

  return (
    // The row's editor puts its controls into this panel's bar, not into the top bar of the database page below.
    <TopBarSlotContext value={slot}>
      <PageMenuExtrasContext value={null}>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: onFocus only passes the dialog's first focus on to the title. */}
        <div
          className="tp-peek"
          ref={bodyRef}
          data-testid="peek-content"
          data-row-id={peek.rowId}
          // The dialog focuses this instead of its close button, so typing never lands there before the title has the
          // cursor (a new row's title is focused once it is loaded).
          tabIndex={-1}
          data-autofocus={peek.isNew || undefined}
          // When the dialog focuses this element (on opening, maybe after the title already had the cursor), the cursor
          // goes on into the title.
          onFocus={(e) => {
            if (peek.isNew && e.target === e.currentTarget)
              e.currentTarget.querySelector<HTMLTextAreaElement>('.tp-peek-title textarea')?.focus()
          }}
        >
          <Group justify="space-between" className="tp-peek-bar" gap="xs" wrap="nowrap">
            <Group gap={2} wrap="nowrap">
              <Tooltip label={t('databases.peek.close')}>
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  aria-label={t('databases.peek.close')}
                  onClick={onClose}
                  data-testid="peek-close"
                >
                  <X size={17} />
                </ActionIcon>
              </Tooltip>
              <Tooltip label={t('databases.peek.openPage')}>
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  aria-label={t('databases.peek.openPage')}
                  onClick={() => navigate(pagePath(peek.rowId, null))}
                  data-testid="peek-full"
                >
                  <Maximize2 size={15} />
                </ActionIcon>
              </Tooltip>
            </Group>
            <div ref={setSlot} className="tp-peek-slot" />
            {peek.order.length > 1 && index !== -1 && (
              <Group gap={2} wrap="nowrap">
                <Text fz="xs" c="dimmed" mr={4} style={{ whiteSpace: 'nowrap' }}>
                  {index + 1} / {peek.order.length}
                </Text>
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  disabled={!previous}
                  aria-label={t('databases.peek.previous')}
                  onClick={() => previous && onMove(previous)}
                  data-testid="peek-previous"
                >
                  <ChevronUp size={17} />
                </ActionIcon>
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  disabled={!next}
                  aria-label={t('databases.peek.next')}
                  onClick={() => next && onMove(next)}
                  data-testid="peek-next"
                >
                  <ChevronDown size={17} />
                </ActionIcon>
              </Group>
            )}
          </Group>
          {page.isPending ? (
            <Stack p="xl" gap="md">
              <Skeleton h={34} w="60%" />
              <Skeleton h={14} w="40%" />
              <Skeleton h={14} w="50%" />
            </Stack>
          ) : showsError(page) || !page.data ? (
            <Text p="xl" c="dimmed" data-testid="peek-error">
              {accessGone(page) ? t('errors.notFound') : t('errors.generic')}
            </Text>
          ) : (
            <div className="tp-peek-page">
              {page.data.icon && (
                <div className="tp-peek-icon">
                  <PageIcon icon={page.data.icon} size={40} />
                </div>
              )}
              <div className="tp-peek-title">
                <TitleInput
                  page={page.data}
                  readOnly={!roleAtLeast(page.data.role, 'edit') || Boolean(page.data.deletedAt)}
                />
              </div>
              <RowProperties page={page.data} />
              <div className="tp-peek-editor">
                <Suspense fallback={<Skeleton h={14} w="70%" mt="md" />}>
                  {/* The row's side panels stay beside its text, not at the edge of the window behind this panel. */}
                  <SidePanelSlotContext value={null}>
                    <PageEditor page={page.data} />
                  </SidePanelSlotContext>
                </Suspense>
              </div>
            </div>
          )}
        </div>
      </PageMenuExtrasContext>
    </TopBarSlotContext>
  )
}
