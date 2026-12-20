import { Button, Collapse, Group, Skeleton, Tooltip, UnstyledButton, VisuallyHidden } from '@mantine/core'
import { useLocalStorage } from '@mantine/hooks'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type Database, type Page, type Property, type RowResult, roleAtLeast } from '@twigpage/schema/api'
import { ChevronDown, ChevronRight, History, Lock, Pencil, Plus } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { onLiveEvent, outdate } from '../../api/live-events.ts'
import { useCurrentUser } from '../../app/current-user.ts'
import { IconAction } from '../../lib/IconAction.tsx'
import { pagePath } from '../../lib/page-url.ts'
import { CellView } from '../cells/CellView.tsx'
import { EditorPopover, hasEditor, ValueEditor } from '../cells/editors.tsx'
import { DatabaseContext, type DatabaseEnv } from '../context.tsx'
import { changeRow, dbKeys, rowQuery, useDatabase } from '../data.ts'
import { isEmpty, type Refs } from '../model/values.ts'
import { PropertyIcon } from '../properties/icons.tsx'
import { PropertyDialog, type PropertyDialogTarget } from '../properties/PropertyDialog.tsx'
import { UnsavedSign } from '../UnsavedSign.tsx'
import { ChangeLog } from './ChangeLog.tsx'

/** The row's values, loaded with the pages, people and files they name. Follows changes by others. */
export function useRow(pageId: string) {
  const client = useQueryClient()
  useEffect(
    () =>
      onLiveEvent((event) => {
        if ((event.type === 'properties.changed' || event.type === 'page.updated') && event.pageId === pageId) {
          outdate(client, { queryKey: dbKeys.row(pageId) })
          outdate(client, { queryKey: dbKeys.log(pageId) })
        }
      }),
    [client, pageId],
  )
  return useQuery(rowQuery(pageId))
}

/**
 * All properties of a row, editable, above the page body; with the log of changes below them. Used on the row's own
 * page and in the side panel.
 */
export function RowProperties({ page }: { page: Page }) {
  const database = useDatabase(page.databaseId ?? '')
  const row = useRow(page.id)
  const me = useCurrentUser()
  const navigate = useNavigate()
  if (!page.databaseId) return null
  if (!database.data || !row.data)
    return (
      <div className="tp-row-panel" aria-busy="true">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} h={14} w={`${50 + i * 12}%`} radius="xl" my={10} />
        ))}
      </div>
    )
  const env: DatabaseEnv = {
    database: database.data,
    spaceId: page.spaceId,
    canEdit: roleAtLeast(page.role, 'edit') && !page.deletedAt,
    me: me.user.id,
    compact: true,
    openRow: (id) => navigate(pagePath(id, null)),
  }
  return (
    <DatabaseContext value={env}>
      <PropertyList database={database.data} result={row.data} canEdit={env.canEdit} />
    </DatabaseContext>
  )
}

function PropertyList({ database, result, canEdit }: { database: Database; result: RowResult; canEdit: boolean }) {
  const { t } = useTranslation()
  const [showEmpty, setShowEmpty] = useLocalStorage({
    key: 'twigpage.row-show-empty',
    defaultValue: true,
    getInitialValueInEffect: false,
  })
  const [logOpen, setLogOpen] = useState(false)
  const [dialog, setDialog] = useState<PropertyDialogTarget | null>(null)
  const refs: Refs = { pages: result.pages, users: result.users, files: result.files }
  const props = database.properties
  const empty = useMemo(
    () => props.filter((p) => isEmpty(result.row.properties[p.id]) && p.type !== 'checkbox'),
    [props, result.row.properties],
  )
  const shown = showEmpty ? props : props.filter((p) => !empty.includes(p))
  return (
    <section className="tp-row-panel" aria-label={t('databases.row.properties')} data-testid="row-properties">
      <UnsavedSign databaseId={database.id} />
      <div className="tp-row-props">
        {shown.map((prop) => (
          <PropertyRow
            key={prop.id}
            prop={prop}
            result={result}
            refs={refs}
            canEdit={canEdit}
            databaseId={database.id}
          />
        ))}
      </div>
      <Group gap={4} mt={4}>
        {empty.length > 0 && (
          <Button size="compact-xs" variant="subtle" color="gray" onClick={() => setShowEmpty(!showEmpty)}>
            {showEmpty
              ? t('databases.row.hideEmpty', { count: empty.length })
              : t('databases.row.showEmpty', { count: empty.length })}
          </Button>
        )}
        {canEdit && (
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            leftSection={<Plus size={13} />}
            onClick={() => setDialog({ mode: 'create' })}
            data-testid="row-add-property"
          >
            {t('databases.property.new')}
          </Button>
        )}
        <Button
          size="compact-xs"
          variant="subtle"
          color="gray"
          leftSection={<History size={13} />}
          rightSection={logOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          onClick={() => setLogOpen(!logOpen)}
          data-testid="row-log-toggle"
        >
          {t('databases.row.changes')}
        </Button>
      </Group>
      <Collapse expanded={logOpen}>{logOpen && <ChangeLog pageId={result.row.id} database={database} />}</Collapse>
      <PropertyDialog target={dialog} onClose={() => setDialog(null)} />
    </section>
  )
}

function PropertyRow({
  prop,
  result,
  refs,
  canEdit,
  databaseId,
}: {
  prop: Property
  result: RowResult
  refs: Refs
  canEdit: boolean
  databaseId: string
}) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const [editing, setEditing] = useState(false)
  const value = result.row.properties[prop.id]
  const editable = canEdit && (hasEditor(prop) || prop.type === 'checkbox')
  const open = () => {
    if (!editable) return
    if (prop.type === 'checkbox')
      void changeRow(client, databaseId, result.row.id, { set: { [prop.id]: value !== true } })
    else setEditing(true)
  }
  // A value with links cannot be a button as well: the links open, the space beside them and the pencil edit.
  const links = !isEmpty(value) && ['url', 'email', 'files'].includes(prop.type)
  const content = (
    <>
      {isEmpty(value) && prop.type !== 'checkbox' ? (
        <span className="tp-cell-placeholder">{editable ? t('databases.row.empty') : '—'}</span>
      ) : (
        <CellView prop={prop} value={value} refs={refs} />
      )}
      {editable && links && (
        <IconAction className="tp-row-prop-edit" icon={Pencil} label={t('common.edit')} of={prop.name} onClick={open} />
      )}
      {editing && (
        <EditorPopover
          label={prop.name}
          onClose={() => setEditing(false)}
          width={['text', 'number', 'url', 'email', 'phone'].includes(prop.type) ? 'target' : 300}
          cover={['text', 'number', 'url', 'email', 'phone'].includes(prop.type)}
          anchorHeight={32}
        >
          <ValueEditor
            prop={prop}
            row={result.row}
            refs={refs}
            databaseId={databaseId}
            onChange={(c, r) => void changeRow(client, databaseId, result.row.id, c, r)}
            onClose={() => setEditing(false)}
          />
        </EditorPopover>
      )}
    </>
  )
  return (
    <div className="tp-row-prop" data-testid="row-property" data-property={prop.name}>
      <Tooltip label={prop.description} disabled={!prop.description} openDelay={400} multiline maw={320}>
        <div className="tp-row-prop-name">
          <PropertyIcon type={prop.type} />
          <span>{prop.name}</span>
          {prop.internal && <Lock size={11} className="tp-internal" aria-label={t('databases.property.internal')} />}
        </div>
      </Tooltip>
      {editable && !links ? (
        <UnstyledButton className="tp-row-prop-value" data-type={prop.type} onClick={open}>
          {/* Read as "Status: In progress", not only as the value. */}
          <VisuallyHidden>{prop.name}: </VisuallyHidden>
          {content}
        </UnstyledButton>
      ) : (
        // biome-ignore lint/a11y/noStaticElementInteractions: a larger target for the pointer; the pencil is the control
        // biome-ignore lint/a11y/useKeyWithClickEvents: as above
        <div className="tp-row-prop-value" data-editable={editable || undefined} data-type={prop.type} onClick={open}>
          {content}
        </div>
      )}
    </div>
  )
}
