import { Menu } from '@mantine/core'
import type { Property } from '@twigpage/schema/api'
import {
  ArrowDown,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUp,
  EyeOff,
  Layers,
  ListFilter,
  Settings2,
  Trash2,
  WrapText,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { modalsConfirm } from '../../lib/confirm.tsx'
import { usePropertyActions, useViewActions } from '../actions.ts'
import { useDb, useView } from '../context.tsx'
import { useDrafts } from '../data.ts'
import { asChips, defaultCondition, fromChips } from '../model/filters.ts'
import { useScreen } from '../screen.ts'
import { groupable } from '../toolbar/Toolbar.tsx'

/** The menu of a column header: sort, filter, group, hide, wrap, insert, edit and delete. */
export function PropertyMenu({ field, prop, children }: { field: string; prop: Property | null; children: ReactNode }) {
  const { t } = useTranslation()
  const { database, canEdit } = useDb()
  const { view, columns, draft } = useView()
  const { patchView } = useViewActions(database.id)
  const actions = usePropertyActions(database.id)
  const setDraft = useDrafts((s) => s.set)
  const screen = useScreen()
  const column = view.config.columns.find((c) => c.field === field)
  const icon = { size: 15, strokeWidth: 1.75 }

  const sort = (direction: 'asc' | 'desc') => setDraft(view.id, { sorts: [{ field, direction }] })
  const filter = () => {
    const current = draft?.filter !== undefined ? draft.filter : view.config.filter
    const chips = asChips(current) ?? []
    setDraft(view.id, { filter: fromChips([...chips, defaultCondition(field, prop)]) })
    screen.setOpenChip(chips.length)
    screen.setFiltersShown(true)
  }
  return (
    <Menu position="bottom-start" withinPortal zIndex={410} width={250}>
      <Menu.Target>{children}</Menu.Target>
      <Menu.Dropdown data-testid="property-menu">
        {prop && canEdit && (
          <>
            <Menu.Item
              leftSection={<Settings2 {...icon} />}
              onClick={() => screen.editProperty({ mode: 'edit', prop })}
              data-testid="property-edit"
            >
              {t('databases.property.edit')}
            </Menu.Item>
            <Menu.Divider />
          </>
        )}
        {prop?.type !== 'files' && (
          <>
            <Menu.Item leftSection={<ArrowUp {...icon} />} onClick={() => sort('asc')} data-testid="sort-asc">
              {t('databases.sort.ascending')}
            </Menu.Item>
            <Menu.Item leftSection={<ArrowDown {...icon} />} onClick={() => sort('desc')} data-testid="sort-desc">
              {t('databases.sort.descending')}
            </Menu.Item>
          </>
        )}
        <Menu.Item leftSection={<ListFilter {...icon} />} onClick={filter} data-testid="filter-by">
          {t('databases.filter.byThis')}
        </Menu.Item>
        {canEdit && groupable(prop) && (
          <Menu.Item
            leftSection={<Layers {...icon} />}
            onClick={() =>
              void patchView(view.id, {
                config: {
                  groupBy: field,
                  groupMode: prop?.type === 'date' ? 'week' : 'value',
                  hiddenGroups: [],
                  groupOrder: [],
                },
              })
            }
          >
            {t('databases.group.byThis')}
          </Menu.Item>
        )}
        {canEdit && (
          <>
            <Menu.Divider />
            <Menu.Item
              leftSection={<WrapText {...icon} />}
              onClick={() => void patchView(view.id, { columns: [{ field, wrap: !column?.wrap }] })}
              rightSection={column?.wrap ? '✓' : null}
            >
              {t('databases.property.wrap')}
            </Menu.Item>
            {prop && (
              <Menu.Item
                leftSection={<EyeOff {...icon} />}
                onClick={() => void patchView(view.id, { columns: [{ field, shown: false }] })}
                data-testid="property-hide"
              >
                {t('databases.property.hideInView')}
              </Menu.Item>
            )}
            <Menu.Item
              leftSection={<ArrowLeftToLine {...icon} />}
              onClick={() => {
                const index = columns.findIndex((c) => c.id === field)
                screen.editProperty({ mode: 'create', view, after: columns[index - 1]?.id ?? 'title' })
              }}
              disabled={field === 'title'}
            >
              {t('databases.property.insertLeft')}
            </Menu.Item>
            <Menu.Item
              leftSection={<ArrowRightToLine {...icon} />}
              onClick={() => screen.editProperty({ mode: 'create', view, after: field })}
            >
              {t('databases.property.insertRight')}
            </Menu.Item>
            {prop && (
              <>
                <Menu.Divider />
                <Menu.Item
                  color="red"
                  leftSection={<Trash2 {...icon} />}
                  data-testid="property-delete"
                  onClick={() =>
                    modalsConfirm({
                      title: t('databases.property.deleteTitle'),
                      message: t('databases.property.deleteMessage', { name: prop.name }),
                      confirmLabel: t('common.delete'),
                      danger: true,
                      onConfirm: () => void actions.remove(prop.id),
                    })
                  }
                >
                  {t('databases.property.delete')}
                </Menu.Item>
              </>
            )}
          </>
        )}
      </Menu.Dropdown>
    </Menu>
  )
}
