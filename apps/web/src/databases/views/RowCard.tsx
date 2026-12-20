import type { Property, Row } from '@twigpage/schema/api'
import { forwardRef, memo } from 'react'
import { useTranslation } from 'react-i18next'
import { PageIcon } from '../../lib/PageIcon.tsx'
import { coverBackground } from '../../page/PageHeader.tsx'
import { CellView, TitleView } from '../cells/CellView.tsx'
import { isEmpty, type Refs } from '../model/values.ts'

/** A row as a card, for boards and galleries: cover, title and the non-empty visible properties. */
export const RowCard = memo(
  forwardRef<
    HTMLDivElement,
    {
      row: Row
      refs: Refs
      props: Property[]
      cover: 'none' | 'page_cover' | 'page_content'
      /** Cards side by side in a grid keep the same height: one without a cover shows its symbol there. */
      alwaysCover?: boolean
      onOpen(): void
      dragging?: boolean
    } & React.HTMLAttributes<HTMLDivElement>
  >(function RowCard({ row, refs, props, cover, alwaysCover, onOpen, dragging, ...rest }, ref) {
    const { t } = useTranslation()
    const shown = props.filter((p) => p.type === 'checkbox' || !isEmpty(row.properties[p.id]))
    return (
      // biome-ignore lint/a11y/useSemanticElements: a card holds blocks, which a <button> may not contain
      <div
        ref={ref}
        className="tp-card"
        data-dragging={dragging || undefined}
        tabIndex={0}
        role="button"
        data-testid="card"
        data-row-id={row.id}
        onClick={onOpen}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            onOpen()
          }
        }}
        {...rest}
      >
        {cover !== 'none' &&
          (row.cover ? (
            <div className="tp-card-cover" style={{ background: coverBackground(row.cover) }} />
          ) : (
            alwaysCover && (
              <div className="tp-card-cover tp-card-cover-empty">
                <PageIcon icon={row.icon} size={30} />
              </div>
            )
          ))}
        <div className="tp-card-body">
          <div className="tp-card-title">
            <TitleView title={row.title} icon={row.icon} placeholder={t('common.untitled')} />
          </div>
          {shown.map((prop) => (
            <div key={prop.id} className="tp-card-prop" title={prop.name}>
              <CellView prop={prop} value={row.properties[prop.id]} refs={refs} plain />
            </div>
          ))}
        </div>
      </div>
    )
  }),
)
