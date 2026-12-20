import { Menu } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { useQueryClient } from '@tanstack/react-query'
import { type Role, roleAtLeast, type TreeNode } from '@twigpage/schema/api'
import { Copy, CopyPlus, ExternalLink, FolderInput, Link2, Pencil, Plus, Smile, Table2, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { copyText } from '../lib/clipboard.ts'
import { notifyError } from '../lib/notify.ts'
import { absolutePageUrl, pagePath } from '../lib/page-url.ts'
import { useUi } from '../shell/ui-store.ts'
import { useCreatePage, useDeletePage, useDuplicatePage } from './actions.tsx'

export type PageMenuNode = Pick<TreeNode, 'id' | 'spaceId' | 'parentId' | 'title' | 'kind'> & { role: Role }

/**
 * Items shared by the tree's row menu and the page's "more" menu. `onRename` and `onIcon` are only offered where the
 * caller can show an inline editor for them.
 */
export function PageMenuItems({
  node,
  onRename,
  onIcon,
  withCreate = true,
}: {
  node: PageMenuNode
  onRename?: () => void
  onIcon?: () => void
  withCreate?: boolean
}) {
  const { t } = useTranslation()
  const create = useCreatePage()
  const duplicate = useDuplicatePage()
  const remove = useDeletePage()
  const openMove = useUi((s) => s.openMove)
  const client = useQueryClient()
  const navigate = useNavigate()
  const canEdit = roleAtLeast(node.role, 'edit')
  // Moving and deleting change the parent as well; the server checks that too.
  const icon = { size: 15, strokeWidth: 1.75 }

  return (
    <>
      {withCreate && canEdit && node.kind === 'page' && (
        <Menu.Item
          leftSection={<Plus {...icon} />}
          onClick={() => void create({ spaceId: node.spaceId, parentId: node.id })}
        >
          {t('tree.addChild')}
        </Menu.Item>
      )}
      {withCreate && canEdit && node.kind === 'page' && (
        <Menu.Item
          leftSection={<Table2 {...icon} />}
          onClick={() =>
            // The dialog belongs to the database screens, which load only when needed.
            void import('../databases/dialogs/NewDatabaseDialog.tsx').then((m) =>
              m.openNewDatabase({
                spaceId: node.spaceId,
                parentId: node.id,
                client,
                onCreated: (id) => void navigate(pagePath(id, null)),
              }),
            )
          }
          data-testid="tree-add-database"
        >
          {t('tree.addDatabase')}
        </Menu.Item>
      )}
      {canEdit && onRename && (
        <Menu.Item
          leftSection={<Pencil {...icon} />}
          onClick={onRename}
          rightSection={<kbd className="tp-kbd">F2</kbd>}
        >
          {t('tree.rename')}
        </Menu.Item>
      )}
      {canEdit && onIcon && (
        <Menu.Item leftSection={<Smile {...icon} />} onClick={onIcon}>
          {t('tree.changeIcon')}
        </Menu.Item>
      )}
      {canEdit && (
        <>
          <Menu.Item leftSection={<Copy {...icon} />} onClick={() => void duplicate(node, false)}>
            {t('tree.duplicate')}
          </Menu.Item>
          <Menu.Item leftSection={<CopyPlus {...icon} />} onClick={() => void duplicate(node, true)}>
            {t('tree.duplicateWithChildren')}
          </Menu.Item>
          <Menu.Item leftSection={<FolderInput {...icon} />} onClick={() => openMove(node.id)}>
            {t('tree.moveTo')}
          </Menu.Item>
        </>
      )}
      <Menu.Item
        leftSection={<Link2 {...icon} />}
        onClick={() =>
          copyText(absolutePageUrl(node.id, node.title)).then(
            () => notifications.show({ message: t('tree.linkCopied'), autoClose: 2000 }),
            notifyError,
          )
        }
      >
        {t('tree.copyLink')}
      </Menu.Item>
      <Menu.Item
        leftSection={<ExternalLink {...icon} />}
        onClick={() => window.open(pagePath(node.id, node.title), '_blank', 'noopener')}
      >
        {t('tree.openInNewTab')}
      </Menu.Item>
      {canEdit && (
        <>
          <Menu.Divider />
          <Menu.Item color="red" leftSection={<Trash2 {...icon} />} onClick={() => void remove(node)}>
            {t('tree.delete')}
          </Menu.Item>
        </>
      )}
    </>
  )
}
