import { Tooltip } from '@mantine/core'
import type { Color, Property, RollupValue } from '@twigpage/schema/api'
import { Check, FileText, Paperclip } from 'lucide-react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import { PageIcon } from '../../lib/PageIcon.tsx'
import {
  asDate,
  asList,
  type CellValue,
  formatDate,
  formatDatePoint,
  formatNumber,
  optionsOf,
  type Refs,
  rollupText,
} from '../model/values.ts'
import '../databases.css'
import { PersonAvatar } from '../../lib/PersonAvatar.tsx'

export function OptionPill({ name, color, onRemove }: { name: string; color: Color; onRemove?: () => void }) {
  return (
    <span className="tp-opt" data-color={color}>
      <span className="tp-opt-label">{name}</span>
      {onRemove && (
        <button
          type="button"
          className="tp-opt-remove"
          aria-label={`× ${name}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation()
            onRemove()
          }}
        >
          ×
        </button>
      )}
    </span>
  )
}

export function StatusPill({ name, color }: { name: string; color: Color }) {
  return (
    <span className="tp-opt tp-status" data-color={color}>
      <span className="tp-status-dot" />
      <span className="tp-opt-label">{name}</span>
    </span>
  )
}

export function PersonChip({
  id,
  name,
  avatarUrl,
  withName = true,
}: {
  id: string
  name: string
  avatarUrl: string | null
  withName?: boolean
}) {
  return (
    <span className="tp-person">
      {/* Beside the name the picture says nothing new, so screen readers skip the initials. */}
      <PersonAvatar user={{ id, name, avatarUrl }} size={18} alt={withName ? '' : name} aria-hidden={withName} />
      {withName && <span className="tp-person-name">{name}</span>}
    </span>
  )
}

/**
 * A value as it is shown in cells, cards and the property panel. Empty values show nothing. Inside something that is a
 * button itself (a card, a line of a list) links are `plain` text: a button must not hold other controls, and a click
 * there opens the row.
 */
export const CellView = memo(function CellView({
  prop,
  value,
  refs,
  plain = false,
}: {
  prop: Property
  value: CellValue
  refs: Refs
  plain?: boolean
}) {
  const { i18n, t } = useTranslation()
  const language = i18n.language
  if (value === null || value === undefined) {
    if (prop.type === 'checkbox') return <CheckboxView checked={false} />
    return null
  }
  switch (prop.type) {
    case 'text':
    case 'phone':
      return <span className="tp-cell-text">{String(value)}</span>
    case 'url':
      if (plain) return <span className="tp-cell-text">{String(value).replace(/^https?:\/\//, '')}</span>
      return (
        <a
          className="tp-cell-link"
          href={String(value)}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
        >
          {String(value).replace(/^https?:\/\//, '')}
        </a>
      )
    case 'email':
      if (plain) return <span className="tp-cell-text">{String(value)}</span>
      return (
        <a className="tp-cell-link" href={`mailto:${String(value)}`} onClick={(e) => e.stopPropagation()}>
          {String(value)}
        </a>
      )
    case 'number':
      return typeof value === 'number' ? (
        <span className="tp-cell-number">{formatNumber(value, prop.config, language)}</span>
      ) : null
    case 'unique_id':
      return typeof value === 'number' ? (
        <span className="tp-cell-number tp-cell-id">
          {prop.config.prefix}
          {value}
        </span>
      ) : null
    case 'select': {
      const option = optionsOf(prop).find((o) => o.id === value)
      return option ? <OptionPill name={option.name} color={option.color} /> : null
    }
    case 'status': {
      const option = optionsOf(prop).find((o) => o.id === value)
      return option ? <StatusPill name={option.name} color={option.color} /> : null
    }
    case 'multi_select': {
      const options = optionsOf(prop)
      return (
        <span className="tp-pills">
          {asList(value).map((id) => {
            const option = options.find((o) => o.id === id)
            return option ? <OptionPill key={id} name={option.name} color={option.color} /> : null
          })}
        </span>
      )
    }
    case 'date': {
      const date = asDate(value)
      return date ? <span className="tp-cell-text">{formatDate(date, language)}</span> : null
    }
    case 'created_time':
    case 'edited_time':
      return <span className="tp-cell-text tp-cell-dim">{formatDatePoint(String(value), language, true)}</span>
    case 'person':
      return (
        <span className="tp-pills">
          {asList(value).map((id) => {
            const user = refs.users[id]
            return (
              <PersonChip
                key={id}
                id={id}
                name={user?.name ?? t('common.unknownUser')}
                avatarUrl={user?.avatarUrl ?? null}
              />
            )
          })}
        </span>
      )
    case 'created_by':
    case 'edited_by': {
      const user = refs.users[String(value)]
      return (
        <PersonChip
          id={String(value)}
          name={user?.name ?? t('common.unknownUser')}
          avatarUrl={user?.avatarUrl ?? null}
        />
      )
    }
    case 'checkbox':
      return <CheckboxView checked={value === true} />
    case 'files':
      return (
        <span className="tp-pills">
          {asList(value).map((id) => {
            const file = refs.files[id]
            const name = file?.name ?? t('databases.cell.hiddenFile')
            if (plain || !file)
              return (
                <span key={id} className="tp-file-chip">
                  <Paperclip size={12} aria-hidden />
                  <span className="tp-file-name">{name}</span>
                </span>
              )
            return (
              <a
                key={id}
                className="tp-file-chip"
                href={`/api/v1/files/${id}/${encodeURIComponent(file.name)}`}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
              >
                <Paperclip size={12} aria-hidden />
                <span className="tp-file-name">{name}</span>
              </a>
            )
          })}
        </span>
      )
    case 'relation':
      return (
        <span className="tp-pills">
          {asList(value).map((id) => {
            const page = refs.pages[id]
            if (!page) return null
            return (
              <span key={id} className="tp-relation-chip">
                {page.icon ? <PageIcon icon={page.icon} size={13} /> : <FileText size={13} aria-hidden />}
                <span>{page.title || t('common.untitled')}</span>
              </span>
            )
          })}
        </span>
      )
    case 'rollup':
      return <span className="tp-cell-text tp-cell-dim">{rollupText(value as RollupValue, language)}</span>
  }
  return null
})

function CheckboxView({ checked }: { checked: boolean }) {
  const { t } = useTranslation()
  return (
    <span
      className="tp-checkbox"
      data-checked={checked || undefined}
      role="img"
      aria-label={checked ? t('databases.filter.checked') : t('databases.filter.unchecked')}
    >
      {checked && <Check size={12} strokeWidth={3} />}
    </span>
  )
}

export function TitleView({ title, icon, placeholder }: { title: string; icon: string | null; placeholder: string }) {
  return (
    <span className="tp-cell-title">
      {icon && <PageIcon icon={icon} size={16} />}
      <Tooltip label={title} disabled={title.length < 60} openDelay={600} multiline maw={420}>
        <span className={title ? 'tp-cell-title-text' : 'tp-cell-title-text tp-cell-placeholder'}>
          {title || placeholder}
        </span>
      </Tooltip>
    </span>
  )
}
