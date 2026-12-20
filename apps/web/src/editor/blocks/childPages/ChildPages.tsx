import type { ReactCustomBlockRenderProps } from '@blocknote/react'
import { Loader } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import type { childPagesConfig } from '@twigpage/schema/editor'
import { Database, FileText, FolderTree } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { queries } from '../../../api/queries.ts'
import { showsError } from '../../../databases/query-state.ts'
import { useOptionalEditorEnv } from '../../context.tsx'
import { PageLink } from '../shared/PageLink.tsx'
import './childPages.css'

type Props = ReactCustomBlockRenderProps<typeof childPagesConfig>

/** Links to the sub-pages of this page. Always current: the list comes from the page tree, not from the document. */
export function ChildPages(_props: Props) {
  const env = useOptionalEditorEnv()
  if (!env) return <ChildPagesEmpty />
  return <ChildPagesList spaceId={env.page.spaceId} pageId={env.page.id} />
}

function ChildPagesList({ spaceId, pageId }: { spaceId: string; pageId: string }) {
  const { t } = useTranslation()
  const children = useQuery(queries.children(spaceId, pageId))
  return (
    <div className="tp-child-pages" contentEditable={false} data-testid="child-pages">
      {children.isPending ? (
        <Loader size="xs" />
      ) : showsError(children) || !children.data ? (
        <div className="tp-muted-small">{t('editor.blocks.childPages.error')}</div>
      ) : children.data.length === 0 ? (
        <ChildPagesEmpty />
      ) : (
        <ul>
          {children.data.map((child) => (
            <li key={child.id}>
              <PageLink pageId={child.id} title={child.title} className="tp-child-page" testId="child-page-link">
                <span className="tp-child-page-icon" aria-hidden>
                  {child.icon && !child.icon.startsWith('tp-file:') ? (
                    child.icon
                  ) : child.kind === 'database' ? (
                    <Database size={16} />
                  ) : (
                    <FileText size={16} />
                  )}
                </span>
                <span className="tp-child-page-title">{child.title || t('editor.blocks.untitled')}</span>
              </PageLink>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function ChildPagesEmpty() {
  const { t } = useTranslation()
  return (
    <div className="tp-muted-small tp-child-pages-empty" contentEditable={false}>
      <FolderTree size={16} aria-hidden />
      {t('editor.blocks.childPages.empty')}
    </div>
  )
}
