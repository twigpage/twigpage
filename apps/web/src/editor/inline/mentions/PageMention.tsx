import { createReactInlineContentSpec } from '@blocknote/react'
import { useQuery } from '@tanstack/react-query'
import { pageMentionConfig } from '@twigpage/schema/editor'
import { Lock } from 'lucide-react'
import type { MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { isApiError } from '../../../api/errors.ts'
import { queries } from '../../../api/queries.ts'
import { PageIcon } from '../../../lib/PageIcon.tsx'
import { isUuid, pagePath } from '../../../lib/page-url.ts'
import { navigateToPage } from '../../menus/navigation.tsx'

/**
 * A link to another page that always shows the page's current title and icon. The title comes from the API, which
 * answers `not_found` for pages the reader may not see, so a hidden page never shows its title here.
 */
export function PageMentionChip({ pageId, blockId }: { pageId: string; blockId: string }) {
  const { t } = useTranslation()
  const valid = isUuid(pageId)
  const page = useQuery({ ...queries.page(pageId), enabled: valid })
  const hidden =
    !valid || (page.isError && isApiError(page.error) && ['not_found', 'forbidden'].includes(page.error.code))
  const open = (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return
    event.preventDefault()
    navigateToPage(pageId, blockId || null, page.data?.title)
  }
  if (hidden)
    return (
      <span className="tp-mention tp-page-mention" data-hidden="true" data-testid="page-mention" data-page-id={pageId}>
        <Lock size={13} aria-hidden />
        <span className="tp-mention-text">{t('editor.mentions.noAccess')}</span>
      </span>
    )
  const title = page.data
    ? page.data.title || t('common.untitled')
    : page.isError
      ? t('editor.mentions.unavailable')
      : '…'
  return (
    <a
      href={pagePath(pageId, page.data?.title, blockId || null)}
      className="tp-mention tp-page-mention"
      data-testid="page-mention"
      data-page-id={pageId}
      onClick={open}
      draggable={false}
    >
      <PageIcon icon={page.data?.icon ?? null} kind={page.data?.kind} size={14} />
      <span className="tp-mention-text">{title}</span>
    </a>
  )
}

const readProp = (el: HTMLElement, name: string) => el.getAttribute(`data-prop-${name}`) ?? ''

export const pageMentionSpec = createReactInlineContentSpec(pageMentionConfig, {
  render: ({ inlineContent }) => (
    <PageMentionChip pageId={inlineContent.props.pageId} blockId={inlineContent.props.blockId} />
  ),
  // Copying out of the editor keeps a plain link that other programs understand.
  toExternalHTML: ({ inlineContent }) => (
    <a
      href={pagePath(inlineContent.props.pageId, null, inlineContent.props.blockId || null)}
      data-tp-inline="pageMention"
      data-prop-page-id={inlineContent.props.pageId}
      data-prop-block-id={inlineContent.props.blockId}
    >
      ↗
    </a>
  ),
  parse: (el) =>
    el.dataset['tpInline'] === 'pageMention'
      ? { pageId: readProp(el, 'page-id'), blockId: readProp(el, 'block-id') }
      : undefined,
})
