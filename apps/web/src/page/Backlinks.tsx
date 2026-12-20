import { Collapse, Text, UnstyledButton } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, Link2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { queries } from '../api/queries.ts'
import { PageIcon } from '../lib/PageIcon.tsx'
import { pagePath } from '../lib/page-url.ts'

/** Pages that link to or mention this page, below the body. Folded to keep the page calm; nothing without links. */
export function Backlinks({ pageId }: { pageId: string }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const links = useQuery(queries.backlinks(pageId))
  if (!links.data) return null
  // One entry per linking page; several links from the same page add nothing here.
  const pages = [...new Map(links.data.map((l) => [l.page.id, l])).values()]
  if (pages.length === 0) return null
  return (
    <section className="tp-backlinks" aria-label={t('page.backlinks')} data-testid="backlinks">
      <UnstyledButton className="tp-backlinks-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <Link2 size={14} />
        <Text fz="sm" c="dimmed">
          {t('page.backlinksCount', { count: pages.length })}
        </Text>
        <ChevronRight size={14} className="tp-section-chevron" data-open={open || undefined} />
      </UnstyledButton>
      <Collapse expanded={open}>
        <ul className="tp-backlink-list">
          {pages.map((link) => (
            <li key={link.page.id}>
              <Link to={pagePath(link.page.id, link.page.title, link.blockId)} className="tp-flat-item">
                <span className="tp-flat-icon">
                  <PageIcon icon={link.page.icon} />
                </span>
                <span className="tp-tree-title">{link.page.title || t('common.untitled')}</span>
                <span className="tp-flat-meta">{t(`page.backlinkKind.${link.kind}`)}</span>
              </Link>
            </li>
          ))}
        </ul>
      </Collapse>
    </section>
  )
}
