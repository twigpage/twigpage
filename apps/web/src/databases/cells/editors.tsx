import '@mantine/dates/styles.css'
import 'dayjs/locale/de'
import {
  ActionIcon,
  Button,
  FileButton,
  Group,
  Loader,
  Popover,
  ScrollArea,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
  UnstyledButton,
} from '@mantine/core'
import { DatePicker, TimeInput } from '@mantine/dates'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { ChangeProperties, DateValue, Property, PropertyDefinition, Row, SelectOption } from '@twigpage/schema/api'
import { localDateTime, parseNumber, parseUrl, validEmail, validPhone } from '@twigpage/schema/values'
import { Check, FileText, Plus, Search, Trash2, Upload, X } from 'lucide-react'
import { type ReactNode, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client.ts'
import { ApiError, isStale } from '../../api/errors.ts'
import { keys } from '../../api/queries.ts'
import { CurrentUserContext } from '../../app/current-user.ts'
import { i18next } from '../../i18n/index.ts'
import { CalendarSettings, useCalendarLabels } from '../../lib/CalendarSettings.tsx'
import { useGone, useOpen, useWhileOpen } from '../../lib/gone.ts'
import { newId } from '../../lib/ids.ts'
import { once } from '../../lib/once.ts'
import { PageIcon } from '../../lib/PageIcon.tsx'
import { staysInView } from '../../lib/room.ts'
import { setUnsent } from '../../lib/unsent.ts'
import { useDebounced } from '../../lib/useDebounced.ts'
import { useEnter } from '../../lib/useEnter.ts'
import { dbApi } from '../api.ts'
import { createRow, dbKeys, notifyRefused, updateDatabaseCache } from '../data.ts'
import { dayOfPoint } from '../model/dates.ts'
import type { Commit } from '../model/grid-keys.ts'
import {
  applyChange,
  asDate,
  asList,
  type CellValue,
  definitionOf,
  newOptionId,
  optionsOf,
  type Refs,
} from '../model/values.ts'
import { OptionPill, PersonChip, StatusPill } from './CellView.tsx'

export interface EditorProps {
  prop: Property
  row: Row
  refs: Refs
  databaseId: string
  /** The key that started editing, typed into the editor. */
  initialText?: string
  onChange(change: ChangeProperties, refs?: Partial<Refs>): void
  onClose(how: Commit): void
}

/** Types that have an editor; checkboxes toggle and computed types cannot be edited. */
export const hasEditor = (prop: Property): boolean =>
  !['checkbox', 'rollup', 'unique_id', 'created_time', 'created_by', 'edited_time', 'edited_by'].includes(prop.type)

/**
 * A floating editor over the element it belongs to. It covers the cell itself (negative offset), the way spreadsheets
 * show an editor in place.
 */
export function EditorPopover({
  label,
  children,
  onClose,
  width = 300,
  cover = false,
  anchorHeight = 0,
}: {
  /** What is edited, for screen readers. */
  label: string
  children: ReactNode
  onClose(): void
  width?: number | 'target'
  cover?: boolean
  anchorHeight?: number
}) {
  return (
    <Popover
      {...staysInView}
      opened
      onChange={(opened) => !opened && onClose()}
      position="bottom-start"
      offset={cover ? -anchorHeight : 4}
      width={width}
      shadow="md"
      radius="md"
      trapFocus={false}
      returnFocus={false}
      closeOnEscape={false}
      withinPortal
      zIndex={320}
      // The anchor is an empty mark, not the control that opens the editor: it gets no role and names nothing.
      withRoles={false}
    >
      <Popover.Target>
        <span className="tp-editor-anchor" />
      </Popover.Target>
      <Popover.Dropdown
        p={0}
        className="tp-editor"
        role="dialog"
        aria-label={label}
        onKeyDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </Popover.Dropdown>
    </Popover>
  )
}

/** The focus stays in the search field while the arrow keys move through the list below it; this says where they are. */
const comboboxProps = (listId: string, active: number, count: number) => ({
  role: 'combobox',
  'aria-expanded': true,
  'aria-autocomplete': 'list' as const,
  'aria-controls': listId,
  'aria-activedescendant': active < count ? `${listId}-${active}` : undefined,
})

const commitKey = (e: React.KeyboardEvent, multiline: boolean): Commit | null => {
  if (e.key === 'Escape') return 'escape'
  if (e.key === 'Tab') return e.shiftKey ? 'shift-tab' : 'tab'
  if (e.key === 'Enter' && !(multiline && e.shiftKey) && !e.nativeEvent.isComposing) return 'enter'
  return null
}

/**
 * Title and text-like values. Typing stays local. The text is saved when the editor is left, for whatever reason: also
 * when the page changes, or when the row disappears from the view.
 */
export function TextEditor({
  value,
  typed,
  databaseId,
  multiline,
  validate,
  placeholder,
  onCommit,
  onClose,
  meanwhile,
}: {
  /** What the cell holds. */
  value: string
  /** The key that started editing. It replaces the value. */
  typed?: string | undefined
  databaseId: string
  multiline: boolean
  validate?: (text: string) => boolean
  placeholder?: string
  onCommit(text: string): void
  onClose(how: Commit): void
  meanwhile?: ReactNode
}) {
  /** Others may change the value meanwhile. Who has typed nothing does not undo that. */
  const [before] = useState(value)
  const [text, setText] = useState(typed ?? value)
  const done = useRef(false)
  const invalid = validate ? text.trim() !== '' && !validate(text.trim()) : false
  const changed = text !== before
  const finish = (how: Commit) => {
    if (done.current) return
    if (how !== 'escape' && invalid) return
    done.current = true
    if (how !== 'escape' && changed) onCommit(text)
    onClose(how)
  }
  useGone(() => {
    if (done.current || !changed) return
    done.current = true
    if (invalid) notifyRefused(new ApiError('bad_request', i18next.t('errors.badRequest'), 400), text)
    else onCommit(text)
  })
  const unsentKey = useId()
  useEffect(() => {
    if (!changed) return
    setUnsent(`editor:${unsentKey}`, { kind: 'cell', pageId: databaseId, fate: 'sending' })
    return () => setUnsent(`editor:${unsentKey}`, null)
  }, [changed, databaseId, unsentKey])
  const ref = useRef<HTMLTextAreaElement & HTMLInputElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  const common = {
    ref,
    value: text,
    placeholder,
    error: invalid || undefined,
    'aria-invalid': invalid || undefined,
    'data-testid': 'cell-input',
    onChange: (e: React.ChangeEvent<HTMLTextAreaElement & HTMLInputElement>) => setText(e.currentTarget.value),
    onKeyDown: (e: React.KeyboardEvent) => {
      e.stopPropagation()
      const how = commitKey(e, multiline)
      if (how) {
        e.preventDefault()
        finish(how)
      }
    },
    onBlur: () => finish('blur'),
  }
  return (
    <div className="tp-text-editor">
      {multiline ? (
        <Textarea
          {...common}
          autosize
          minRows={1}
          maxRows={12}
          variant="unstyled"
          classNames={{ input: 'tp-text-editor-input' }}
        />
      ) : (
        <TextInput {...common} variant="unstyled" classNames={{ input: 'tp-text-editor-input' }} />
      )}
      {meanwhile}
    </div>
  )
}

/**
 * Notices a change by somebody else while this person edits the same value, and names who it was. `own` holds the
 * values that this editor has set itself.
 */
export function useMeanwhile(
  rowId: string,
  field: string,
  value: CellValue,
  own: ReadonlySet<string> = new Set(),
): ReactNode {
  const { t } = useTranslation()
  const me = useContext(CurrentUserContext)?.user.id
  const start = useRef(JSON.stringify(value ?? null))
  const now = JSON.stringify(value ?? null)
  const changed = now !== start.current && !own.has(now)
  const log = useQuery({
    queryKey: [...dbKeys.log(rowId), 'meanwhile', field],
    queryFn: () => dbApi.log(rowId),
    enabled: changed,
    staleTime: 0,
  })
  if (!changed) return null
  // The person's own changes from elsewhere are no news; those of their agents are.
  const entry = log.data?.items.find(
    (item) => item.field === field && (item.author.agent || item.author.user?.id !== me),
  )
  const name = entry?.author.user?.name ?? t('common.unknownUser')
  return (
    <Text className="tp-meanwhile" fz="xs" role="status" data-testid="edited-meanwhile">
      {t('databases.cell.editedMeanwhile', { name })}
    </Text>
  )
}

/** How often something was chosen for a cell, in any of its editors. */
const picks = new Map<string, number>()
const picked = (rowId: string, field: string) =>
  picks.set(`${rowId} ${field}`, (picks.get(`${rowId} ${field}`) ?? 0) + 1)

/**
 * For something that is chosen once it has been created. The function it returns says whether something else was
 * chosen for the cell since: that counts then, and the late one is not put over it.
 */
function watchPicks(rowId: string, field: string): () => boolean {
  const at = picks.get(`${rowId} ${field}`) ?? 0
  return () => (picks.get(`${rowId} ${field}`) ?? 0) !== at
}

/**
 * Registers something on its way to the server that the editor cannot show any more once it is closed: a new option,
 * a new row, a file. The function it returns says that it has arrived or failed.
 */
function onItsWay(databaseId: string, kind: 'cell' | 'upload', text?: string): () => void {
  const key = `on its way:${newId()}`
  setUnsent(key, { kind, pageId: databaseId, fate: 'sending', ...(text ? { text: () => text } : {}) })
  return () => setUnsent(key, null)
}

/** Editor for a value of any editable type. */
export function ValueEditor(given: EditorProps) {
  const onClose = useWhileOpen(given.onClose)
  const { prop, row, initialText, databaseId } = given
  const value = row.properties[prop.id] as CellValue
  const own = useRef(new Set<string>()).current
  const onChange = (change: ChangeProperties, refs?: Partial<Refs>) => {
    picked(row.id, prop.id)
    own.add(JSON.stringify(applyChange({ [prop.id]: value }, change)[prop.id] ?? null))
    given.onChange(change, refs)
  }
  const props = { ...given, onClose, onChange }
  const meanwhile = useMeanwhile(row.id, prop.id, value, own)
  switch (prop.type) {
    case 'text':
    case 'url':
    case 'email':
    case 'phone': {
      const validate =
        prop.type === 'url'
          ? (s: string) => parseUrl(s) !== null
          : prop.type === 'email'
            ? validEmail
            : prop.type === 'phone'
              ? validPhone
              : undefined
      return (
        <TextEditor
          value={typeof value === 'string' ? value : ''}
          typed={initialText}
          databaseId={databaseId}
          multiline={prop.type === 'text'}
          validate={validate}
          meanwhile={meanwhile}
          onClose={onClose}
          onCommit={(text) => {
            const trimmed = text.trim()
            const stored = prop.type === 'url' && trimmed ? parseUrl(trimmed) : prop.type === 'text' ? text : trimmed
            onChange({ set: { [prop.id]: stored ? stored : null } })
          }}
        />
      )
    }
    case 'number':
      return (
        <TextEditor
          value={typeof value === 'number' ? String(value) : ''}
          typed={initialText}
          databaseId={databaseId}
          multiline={false}
          validate={(s) => parseNumber(s) !== null}
          meanwhile={meanwhile}
          onClose={onClose}
          onCommit={(text) => onChange({ set: { [prop.id]: text.trim() ? parseNumber(text) : null } })}
        />
      )
    case 'select':
    case 'status':
    case 'multi_select':
      return <OptionsEditor {...props} meanwhile={meanwhile} />
    case 'date':
      return <DateEditor {...props} meanwhile={meanwhile} />
    case 'person':
      return <PeopleEditor {...props} />
    case 'relation':
      return <RelationEditor {...props} />
    case 'files':
      return <FilesEditor {...props} />
    default:
      return null
  }
}

// Options --------------------------------------------------------------------------------------------------------------

const COLORS = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'] as const

/** Adds an option to a property on the server and in the cache. Returns the new option, or null on refusal. */
export async function addOption(
  client: ReturnType<typeof useQueryClient>,
  databaseId: string,
  prop: Property,
  name: string,
  /** Whether the name is still in the field where it was typed. Otherwise a failure offers it in the message. */
  stillThere: () => boolean = () => true,
): Promise<SelectOption | null> {
  const wanted = name.trim().slice(0, 200)
  const replace = (next: Property) =>
    updateDatabaseCache(client, databaseId, (db) => ({
      ...db,
      properties: db.properties.map((p) => (p.id === next.id ? next : p)),
    }))
  let now = prop
  const arrived = onItsWay(databaseId, 'cell', wanted)
  try {
    // The whole list goes back to the server. If somebody else has changed it, it is read again, so that no option of
    // theirs is lost.
    for (let attempt = 1; ; attempt++) {
      if (now.type !== 'select' && now.type !== 'multi_select' && now.type !== 'status') return null
      const same = now.config.options.find((o) => o.name.toLowerCase() === wanted.toLowerCase())
      if (same) return same
      try {
        const { next, option } = withOption(now, wanted)
        replace(await dbApi.updateProperty(databaseId, prop.id, { definition: next, before: definitionOf(now) }))
        return option
      } catch (error) {
        if (!isStale(error) || attempt === 3) throw error
        const fresh = (await dbApi.database(databaseId)).properties.find((p) => p.id === prop.id)
        if (!fresh) throw error
        replace(fresh)
        now = fresh
      }
    }
  } catch (error) {
    notifyRefused(error, stillThere() ? undefined : wanted)
    return null
  } finally {
    arrived()
  }
}

type WithOptions = Extract<Property, { type: 'select' | 'multi_select' | 'status' }>

/** The definition of a property with one more option, in a colour that is not used yet. */
function withOption(prop: WithOptions, name: string): { next: PropertyDefinition; option: SelectOption } {
  const used = new Set(prop.config.options.map((o) => o.color))
  const color = COLORS.find((c) => !used.has(c)) ?? COLORS[prop.config.options.length % COLORS.length]!
  const option = { id: newOptionId(), name, color }
  if (prop.type !== 'status')
    return { next: { type: prop.type, config: { options: [...prop.config.options, option] } }, option }
  const options = [...prop.config.options, { ...option, group: 'todo' as const }]
  return { next: { type: 'status', config: { ...prop.config, options } }, option }
}

function OptionsEditor({
  prop,
  row,
  databaseId,
  initialText,
  onChange,
  onClose,
  meanwhile,
}: EditorProps & { meanwhile: ReactNode }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const [query, setQuery] = useState(initialText ?? '')
  const [active, setActive] = useState(0)
  const [busy, setBusy] = useState(false)
  const multi = prop.type === 'multi_select'
  const options = optionsOf(prop)
  const value = row.properties[prop.id] as CellValue
  const selected = multi ? asList(value) : typeof value === 'string' ? [value] : []
  const q = query.trim().toLowerCase()
  const shown = options.filter((o) => o.name.toLowerCase().includes(q))
  const exact = options.some((o) => o.name.toLowerCase() === q)
  const canCreate = q !== '' && !exact
  const count = shown.length + (canCreate ? 1 : 0)

  const choose = (option: SelectOption) => {
    if (multi) {
      onChange(
        selected.includes(option.id) ? { remove: { [prop.id]: [option.id] } } : { add: { [prop.id]: [option.id] } },
      )
      setQuery('')
      return
    }
    if (selected[0] !== option.id) onChange({ set: { [prop.id]: option.id } })
    onClose('enter')
  }
  const open = useOpen()
  const create = async () => {
    if (busy) return
    setBusy(true)
    const later = watchPicks(row.id, prop.id)
    const option = await addOption(client, databaseId, prop, query, () => open.current)
    setBusy(false)
    if (option) {
      if (multi) onChange({ add: { [prop.id]: [option.id] } })
      // Another option was chosen meanwhile: that one counts. The new one is in the list.
      else if (!later()) onChange({ set: { [prop.id]: option.id } })
      // Typed on while the option was being created: that is the search for the next one.
      setQuery((now) => (now === query ? '' : now))
      if (!multi) onClose('enter')
    }
  }
  const listId = useId()
  const pick = (index: number) => {
    if (index < shown.length) choose(shown[index]!)
    else if (canCreate) void create()
  }

  return (
    <Stack gap={0}>
      <div className="tp-editor-head">
        {selected.length > 0 && (
          <div className="tp-pills tp-editor-selected">
            {selected.map((id) => {
              const option = options.find((o) => o.id === id)
              if (!option) return null
              return (
                <OptionPill
                  key={id}
                  name={option.name}
                  color={option.color}
                  onRemove={() =>
                    multi ? onChange({ remove: { [prop.id]: [id] } }) : onChange({ set: { [prop.id]: null } })
                  }
                />
              )
            })}
          </div>
        )}
        <TextInput
          autoFocus
          variant="unstyled"
          size="sm"
          value={query}
          placeholder={t('databases.cell.searchOrCreate')}
          aria-label={t('databases.cell.searchOrCreate')}
          {...comboboxProps(listId, active, count)}
          data-testid="option-search"
          onChange={(e) => {
            setQuery(e.currentTarget.value)
            setActive(0)
          }}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setActive((a) => Math.min(count - 1, a + 1))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setActive((a) => Math.max(0, a - 1))
            } else if (e.key === 'Enter') {
              e.preventDefault()
              if (count > 0) pick(active)
              else onClose('enter')
            } else if (e.key === 'Escape') {
              e.preventDefault()
              onClose('escape')
            } else if (e.key === 'Tab') {
              e.preventDefault()
              // What was typed is not dropped: the highlighted entry is taken, as with Enter.
              if (q !== '' && count > 0) pick(active)
              onClose(e.shiftKey ? 'shift-tab' : 'tab')
            } else if (e.key === 'Backspace' && query === '' && selected.length) {
              const last = selected[selected.length - 1]!
              if (multi) onChange({ remove: { [prop.id]: [last] } })
              else onChange({ set: { [prop.id]: null } })
            }
          }}
        />
      </div>
      <ScrollArea.Autosize mah={280} type="auto" scrollbars="y">
        <div
          id={listId}
          className="tp-option-list"
          role="listbox"
          aria-label={prop.name}
          aria-multiselectable={multi || undefined}
        >
          {prop.type === 'status'
            ? (['todo', 'in_progress', 'done'] as const).map((group) => {
                const inGroup = shown.filter((o) => 'group' in o && o.group === group)
                if (!inGroup.length) return null
                return (
                  <div key={group}>
                    <Text className="tp-option-group">{t(`databases.statusGroup.${group}`)}</Text>
                    {inGroup.map((option) => (
                      <OptionRow
                        key={option.id}
                        id={`${listId}-${shown.indexOf(option)}`}
                        option={option}
                        status
                        active={shown.indexOf(option) === active}
                        selected={selected.includes(option.id)}
                        onPick={() => choose(option)}
                      />
                    ))}
                  </div>
                )
              })
            : shown.map((option, i) => (
                <OptionRow
                  key={option.id}
                  id={`${listId}-${i}`}
                  option={option}
                  active={i === active}
                  selected={selected.includes(option.id)}
                  onPick={() => choose(option)}
                />
              ))}
          {canCreate && (
            <UnstyledButton
              id={`${listId}-${shown.length}`}
              className="tp-option-row"
              role="option"
              aria-selected={false}
              data-active={active === shown.length || undefined}
              onClick={() => void create()}
              disabled={busy}
              data-testid="create-option"
            >
              {busy ? <Loader size={12} /> : <Plus size={14} />}
              <Text fz="sm">{t('databases.cell.createOption')}</Text>
              <OptionPill name={query.trim()} color="gray" />
            </UnstyledButton>
          )}
          {count === 0 && (
            <Text fz="sm" c="dimmed" px="sm" py={6}>
              {t('databases.cell.noOptions')}
            </Text>
          )}
        </div>
      </ScrollArea.Autosize>
      {meanwhile}
    </Stack>
  )
}

function OptionRow({
  id,
  option,
  active,
  selected,
  status,
  onPick,
}: {
  id: string
  option: SelectOption
  active: boolean
  selected: boolean
  status?: boolean
  onPick(): void
}) {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [active])
  return (
    <UnstyledButton
      ref={ref}
      id={id}
      className="tp-option-row"
      role="option"
      aria-selected={selected}
      data-active={active || undefined}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
    >
      {status ? (
        <StatusPill name={option.name} color={option.color} />
      ) : (
        <OptionPill name={option.name} color={option.color} />
      )}
      {selected && <Check size={14} className="tp-option-check" />}
    </UnstyledButton>
  )
}

// Dates ----------------------------------------------------------------------------------------------------------------

const timeOf = (point: string): string => {
  if (point.length <= 10) return '09:00'
  const date = new Date(point)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function toPoint(day: string, time: string | null): string {
  if (!time) return day
  const [h, m] = time.split(':').map(Number) as [number, number]
  return localDateTime(day, h, m)
}

export function DateEditor({
  prop,
  row,
  databaseId,
  onChange,
  onClose,
  meanwhile,
}: EditorProps & { meanwhile?: ReactNode }) {
  const { t } = useTranslation()
  const labels = useCalendarLabels()
  const stored = asDate(row.properties[prop.id] as CellValue)
  const config = prop.type === 'date' ? prop.config : { withTime: false, withEnd: false }
  const [withEnd, setWithEnd] = useState(Boolean(stored?.end) || config.withEnd)
  const [withTime, setWithTime] = useState(stored ? stored.start.length > 10 : config.withTime)
  const startDay = stored ? dayOfPoint(stored.start) : null
  const endDay = stored?.end ? dayOfPoint(stored.end) : null
  const [range, setRange] = useState<[string | null, string | null]>([startDay, endDay])
  const [startTime, setStartTime] = useState(stored ? timeOf(stored.start) : '09:00')
  const [endTime, setEndTime] = useState(stored?.end ? timeOf(stored.end) : '10:00')

  const state = { start: range[0], end: withEnd ? range[1] : null, withTime, startTime, endTime }
  const dateOf = (next: typeof state): DateValue | null =>
    next.start
      ? {
          start: toPoint(next.start, next.withTime ? next.startTime : null),
          end: next.end ? toPoint(next.end, next.withTime ? next.endTime : null) : null,
        }
      : null
  /** Compared with what this editor has saved, not with the cell: somebody else may have changed that meanwhile. */
  const saved = useRef(JSON.stringify(dateOf(state)))
  /**
   * What is picked is always sent, also the same day again after a refusal. When the editor is left, only what was typed
   * and not sent yet.
   */
  const save = (next: typeof state, picked = true) => {
    const value = dateOf(next)
    if (!value || (!picked && JSON.stringify(value) === saved.current)) return
    saved.current = JSON.stringify(value)
    onChange({ set: { [prop.id]: value } })
  }
  // A time that is typed and not sent yet counts as unsent until the editor is left.
  const typed = Boolean(dateOf(state)) && JSON.stringify(dateOf(state)) !== saved.current
  const unsentKey = useId()
  useEffect(() => {
    if (!typed) return
    setUnsent(`editor:${unsentKey}`, { kind: 'cell', pageId: databaseId, fate: 'sending' })
    return () => setUnsent(`editor:${unsentKey}`, null)
  }, [typed, databaseId, unsentKey])
  const done = useRef(false)
  const close = (how: Commit) => {
    // A time that was typed is saved when its field is left, and not every way out of the editor leaves the field.
    if (how !== 'escape') save(state, false)
    done.current = true
    onClose(how)
  }
  useGone(() => {
    if (!done.current) save(state, false)
  })

  return (
    <CalendarSettings>
      <Stack
        gap="xs"
        p="sm"
        onKeyDown={(e) => {
          if (e.key === 'Escape') close('escape')
          if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') close('enter')
        }}
      >
        {withEnd ? (
          <DatePicker
            type="range"
            allowSingleDateInRange
            value={range}
            defaultDate={range[0] ?? undefined}
            onChange={(value) => {
              setRange(value as [string | null, string | null])
              if (value[0] && value[1]) save({ ...state, start: value[0] as string, end: value[1] as string })
            }}
            size="sm"
            ariaLabels={labels}
          />
        ) : (
          <DatePicker
            value={range[0]}
            defaultDate={range[0] ?? undefined}
            onChange={(value) => {
              setRange([value as string | null, null])
              save({ ...state, start: value as string | null, end: null })
            }}
            size="sm"
            ariaLabels={labels}
          />
        )}
        {withTime && (
          <Group gap="xs" grow>
            <TimeInput
              size="xs"
              aria-label={t('databases.date.startTime')}
              value={startTime}
              onChange={(e) => setStartTime(e.currentTarget.value)}
              onBlur={() => save(state, false)}
            />
            {withEnd && (
              <TimeInput
                size="xs"
                aria-label={t('databases.date.endTime')}
                value={endTime}
                onChange={(e) => setEndTime(e.currentTarget.value)}
                onBlur={() => save(state, false)}
              />
            )}
          </Group>
        )}
        <Switch
          size="xs"
          label={t('databases.date.endDate')}
          checked={withEnd}
          onChange={(e) => {
            const on = e.currentTarget.checked
            setWithEnd(on)
            const end = on ? (range[1] ?? range[0]) : null
            setRange([range[0], end])
            save({ ...state, end })
          }}
        />
        <Switch
          size="xs"
          label={t('databases.date.includeTime')}
          checked={withTime}
          onChange={(e) => {
            const on = e.currentTarget.checked
            setWithTime(on)
            save({ ...state, withTime: on })
          }}
        />
        <Group justify="space-between" gap="xs">
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            leftSection={<Trash2 size={13} />}
            disabled={!stored}
            onClick={() => {
              done.current = true
              onChange({ set: { [prop.id]: null } })
              onClose('enter')
            }}
          >
            {t('databases.cell.clear')}
          </Button>
          <Button size="compact-xs" variant="light" onClick={() => close('enter')}>
            {t('common.done')}
          </Button>
        </Group>
        {meanwhile}
      </Stack>
    </CalendarSettings>
  )
}

// People ---------------------------------------------------------------------------------------------------------------

function SearchList<T extends { id: string }>({
  placeholder,
  items,
  loading,
  selected,
  render,
  onToggle,
  onClose,
  extra,
  query,
  setQuery,
  ready,
  emptyText,
}: {
  placeholder: string
  items: T[]
  loading: boolean
  selected: string[]
  render(item: T): ReactNode
  onToggle(item: T): void
  onClose(how: Commit): void
  extra?: { label: ReactNode; run(): void }
  query: string
  setQuery(q: string): void
  /** Whether `items` are the results of `query`, and not those of fewer letters. */
  ready: boolean
  emptyText: string
}) {
  const [active, setActive] = useState(0)
  const count = items.length + (extra ? 1 : 0)
  const enter = useEnter(query, ready, () => {
    if (active < items.length && items[active]) onToggle(items[active])
    else if (extra) extra.run()
    // Nothing fits what was typed: the text stays, so that the person sees why nothing happens.
    else if (!query.trim()) onClose('enter')
  })
  const listId = useId()
  return (
    <Stack gap={0}>
      <TextInput
        autoFocus
        variant="unstyled"
        className="tp-editor-head"
        leftSection={loading ? <Loader size={12} /> : <Search size={14} />}
        value={query}
        placeholder={placeholder}
        aria-label={placeholder}
        {...comboboxProps(listId, active, count)}
        data-testid="editor-search"
        onChange={(e) => {
          setQuery(e.currentTarget.value)
          setActive(0)
        }}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            enter.choose()
            setActive((a) => Math.min(count - 1, a + 1))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            enter.choose()
            setActive((a) => Math.max(0, a - 1))
          } else if (e.key === 'Enter') {
            e.preventDefault()
            enter.press()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            onClose('escape')
          } else if (e.key === 'Tab') {
            e.preventDefault()
            onClose(e.shiftKey ? 'shift-tab' : 'tab')
          }
        }}
      />
      <ScrollArea.Autosize mah={280} type="auto" scrollbars="y">
        <div id={listId} className="tp-option-list" role="listbox" aria-label={placeholder} aria-multiselectable>
          {items.map((item, i) => (
            <UnstyledButton
              key={item.id}
              id={`${listId}-${i}`}
              className="tp-option-row"
              role="option"
              aria-selected={selected.includes(item.id)}
              data-active={i === active || undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onToggle(item)}
            >
              {render(item)}
              {selected.includes(item.id) && <Check size={14} className="tp-option-check" />}
            </UnstyledButton>
          ))}
          {extra && (
            <UnstyledButton
              id={`${listId}-${items.length}`}
              className="tp-option-row"
              role="option"
              aria-selected={false}
              data-active={active === items.length || undefined}
              onClick={extra.run}
              data-testid="editor-extra"
            >
              {extra.label}
            </UnstyledButton>
          )}
          {count === 0 && !loading && (
            <Text fz="sm" c="dimmed" px="sm" py={6}>
              {emptyText}
            </Text>
          )}
        </div>
      </ScrollArea.Autosize>
    </Stack>
  )
}

function PeopleEditor({ prop, row, refs, onChange, onClose }: EditorProps) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const q = useDebounced(query.trim(), 150)
  const single = prop.type === 'person' && prop.config.single
  const selected = asList(row.properties[prop.id] as CellValue)
  const users = useQuery({
    queryKey: keys.people(`u:${q}`),
    queryFn: ({ signal }) => api.users(q, signal),
    staleTime: 30_000,
  })
  // The chosen people first, then the matches.
  const items = useMemo(() => {
    const chosen = selected.map((id) => ({
      id,
      name: refs.users[id]?.name ?? '',
      avatarUrl: refs.users[id]?.avatarUrl ?? null,
    }))
    const rest = (users.data ?? []).filter((u) => !selected.includes(u.id))
    return [...(q ? [] : chosen), ...rest.map((u) => ({ id: u.id, name: u.name, avatarUrl: u.avatarUrl }))]
  }, [users.data, selected, refs.users, q])
  return (
    <SearchList
      placeholder={t('databases.cell.searchPeople')}
      items={items}
      loading={users.isFetching}
      ready={q === query.trim() && !users.isPending}
      selected={selected}
      query={query}
      setQuery={setQuery}
      emptyText={t('share.searchNoResults')}
      onClose={onClose}
      render={(user) => <PersonChip id={user.id} name={user.name} avatarUrl={user.avatarUrl} />}
      onToggle={(user) => {
        const ref = {
          users: { [user.id]: { id: user.id, name: user.name, avatarUrl: user.avatarUrl, kind: 'person' as const } },
        }
        if (selected.includes(user.id)) onChange({ remove: { [prop.id]: [user.id] } })
        else if (single) {
          onChange({ add: { [prop.id]: [user.id] }, remove: selected.length ? { [prop.id]: selected } : {} }, ref)
          onClose('enter')
        } else onChange({ add: { [prop.id]: [user.id] } }, ref)
      }}
    />
  )
}

// Relations ------------------------------------------------------------------------------------------------------------

function RelationEditor({ prop, row, refs, onChange, onClose }: EditorProps) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const open = useOpen()
  const [query, setQuery] = useState('')
  const q = useDebounced(query.trim(), 150)
  const target = prop.type === 'relation' ? prop.config.databaseId : ''
  const single = prop.type === 'relation' && prop.config.single
  const selected = asList(row.properties[prop.id] as CellValue)
  const targetPage = useQuery({
    queryKey: keys.page(target),
    queryFn: ({ signal }) => api.page(target, signal),
    enabled: Boolean(target),
  })
  const results = useQuery({
    queryKey: [...dbKeys.rowsOf(target), 'search', q],
    queryFn: ({ signal }) => dbApi.query(target, { search: q || undefined, limit: 30, timeZone: 'UTC' }, signal),
    enabled: Boolean(target),
    staleTime: 10_000,
  })
  const items = useMemo(() => {
    const chosen = q ? [] : selected.flatMap((id) => (refs.pages[id] ? [refs.pages[id]!] : []))
    const rest = (results.data?.rows ?? []).filter((r) => !chosen.some((c) => c.id === r.id) && r.id !== row.id)
    return [...chosen, ...rest.map((r) => ({ id: r.id, title: r.title, icon: r.icon }))]
  }, [results.data, selected, refs.pages, q, row.id])
  const toggle = (page: { id: string; title: string; icon: string | null }) => {
    const ref = { pages: { [page.id]: page } }
    if (selected.includes(page.id)) onChange({ remove: { [prop.id]: [page.id] } })
    else if (single) {
      onChange({ add: { [prop.id]: [page.id] }, remove: selected.length ? { [prop.id]: selected } : {} }, ref)
      onClose('enter')
    } else onChange({ add: { [prop.id]: [page.id] } }, ref)
  }
  const canCreate =
    q !== '' && Boolean(targetPage.data) && targetPage.data?.role !== 'view' && targetPage.data?.role !== 'comment'
  return (
    <SearchList
      placeholder={t('databases.cell.searchRows')}
      items={items}
      loading={results.isFetching}
      ready={q === query.trim() && !results.isPending && !targetPage.isPending}
      selected={selected}
      query={query}
      setQuery={setQuery}
      emptyText={t('databases.cell.noRows')}
      onClose={onClose}
      render={(page) => (
        <span className="tp-relation-chip tp-relation-option">
          {page.icon ? <PageIcon icon={page.icon} size={14} /> : <FileText size={14} aria-hidden />}
          <span>{page.title || t('common.untitled')}</span>
        </span>
      )}
      onToggle={toggle}
      extra={
        canCreate
          ? {
              label: (
                <>
                  <Plus size={14} />
                  <Text fz="sm">{t('databases.cell.createRow', { title: query.trim() })}</Text>
                </>
              ),
              run: () =>
                void once(`row in ${target}: ${query.trim()}`, async () => {
                  const later = watchPicks(row.id, prop.id)
                  const page = await createRow(
                    client,
                    { id: target, spaceId: targetPage.data!.spaceId },
                    // The name stays in the field until the row is there.
                    { title: query.trim(), takeBack: () => open.current },
                  )
                  if (!page) return
                  setQuery((now) => (now === query ? '' : now))
                  // Another row was chosen meanwhile: that one counts. The new one can be found.
                  if (single && later()) return
                  toggle({ id: page.id, title: page.title, icon: page.icon })
                }),
            }
          : undefined
      }
    />
  )
}

// Files ----------------------------------------------------------------------------------------------------------------

function FilesEditor({ prop, row, refs, databaseId, onChange, onClose }: EditorProps) {
  const { t } = useTranslation()
  const [uploading, setUploading] = useState(0)
  const ids = asList(row.properties[prop.id] as CellValue)
  const upload = async (files: File[]) => {
    setUploading((n) => n + files.length)
    // Also when the editor is closed meanwhile: the files go on, and so does the warning before the tab is closed.
    const arrived = files.map(() => onItsWay(databaseId, 'upload'))
    for (const [index, file] of files.entries()) {
      try {
        const info = await api.uploadFile(row.id, file)
        onChange(
          { add: { [prop.id]: [info.id] } },
          { files: { [info.id]: { id: info.id, name: info.name, mime: info.mime } } },
        )
      } catch (error) {
        notifyRefused(error)
      } finally {
        arrived[index]!()
        setUploading((n) => n - 1)
      }
    }
  }
  return (
    <Stack
      gap={4}
      p="xs"
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose('escape')
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault()
        void upload([...e.dataTransfer.files])
      }}
    >
      {ids.map((id) => {
        const file = refs.files[id]
        return (
          <Group key={id} gap="xs" wrap="nowrap" className="tp-file-row">
            <a
              className="tp-file-chip"
              href={file ? `/api/v1/files/${id}/${encodeURIComponent(file.name)}` : undefined}
              target="_blank"
              rel="noopener noreferrer"
            >
              {file?.name ?? t('databases.cell.hiddenFile')}
            </a>
            <ActionIcon
              size="sm"
              variant="subtle"
              color="gray"
              aria-label={`${t('common.remove')}: ${file?.name ?? t('databases.cell.hiddenFile')}`}
              onClick={() => onChange({ remove: { [prop.id]: [id] } })}
            >
              <X size={14} />
            </ActionIcon>
          </Group>
        )
      })}
      <FileButton onChange={(files) => void upload(files)} multiple>
        {(buttonProps) => (
          <Button
            {...buttonProps}
            autoFocus
            size="xs"
            variant="light"
            leftSection={uploading ? <Loader size={12} /> : <Upload size={14} />}
            data-testid="upload-file"
          >
            {t('databases.cell.upload')}
          </Button>
        )}
      </FileButton>
      <Text fz="xs" c="dimmed">
        {t('databases.cell.dropFiles')}
      </Text>
    </Stack>
  )
}
