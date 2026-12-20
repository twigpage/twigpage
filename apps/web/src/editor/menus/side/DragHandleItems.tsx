import { SideMenuExtension } from '@blocknote/core/extensions'
import {
  BlockColorsItem,
  DragHandleMenu,
  useComponentsContext,
  useDictionary,
  useExtensionState,
  usePortalElement,
} from '@blocknote/react'
import { notifications } from '@mantine/notifications'
import { Copy, CornerUpRight, Link2, MessageSquarePlus, Repeat2, Trash2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { copyText } from '../../../lib/clipboard.ts'
import { absolutePageUrl } from '../../../lib/page-url.ts'
import { useCommentActions } from '../../comments/index.tsx'
import { useEditorEnv } from '../../context.tsx'
import { isItemOf, turnIntoItems } from '../blockTypes.tsx'
import { setMenus } from '../store.ts'
import { targetBlockIds, withoutIds } from './blockOps.ts'

function useHandleBlockId(): string | undefined {
  const { editor } = useEditorEnv()
  return useExtensionState(SideMenuExtension, { editor, selector: (state) => state?.blockId })
}

function useTargets() {
  const { editor } = useEditorEnv()
  const blockId = useHandleBlockId()
  return () =>
    blockId && editor.getBlock(blockId)
      ? targetBlockIds(
          blockId,
          editor.getSelection()?.blocks.map((block) => block.id),
        )
      : []
}

function Item({
  icon,
  onClick,
  children,
  testId,
}: {
  icon: ReactNode
  onClick: () => void
  children: ReactNode
  testId: string
}) {
  const components = useComponentsContext()!
  return (
    <components.Generic.Menu.Item className="bn-menu-item" icon={icon} onClick={onClick}>
      <span data-testid={testId}>{children}</span>
    </components.Generic.Menu.Item>
  )
}

function DuplicateItem() {
  const { editor } = useEditorEnv()
  const { t } = useTranslation()
  const targets = useTargets()
  return (
    <Item
      testId="block-duplicate"
      icon={<Copy size={16} />}
      onClick={() => {
        const ids = targets()
        const blocks = ids.map((id) => editor.getBlock(id)).filter((block) => block !== undefined)
        const last = ids[ids.length - 1]
        if (blocks.length && last) editor.insertBlocks(blocks.map((block) => withoutIds(block)) as never, last, 'after')
      }}
    >
      {t('editor.menus.side.duplicate')}
    </Item>
  )
}

function TurnIntoItem() {
  const { editor } = useEditorEnv()
  const { t } = useTranslation()
  const components = useComponentsContext()!
  const portal = usePortalElement()
  const blockId = useHandleBlockId()
  const block = blockId ? editor.getBlock(blockId) : undefined
  const targets = useTargets()
  // Only text blocks can change their type without losing content.
  if (!block || !Array.isArray(block.content)) return null
  return (
    <components.Generic.Menu.Root position="right" sub portalElement={portal}>
      <components.Generic.Menu.Trigger sub>
        <components.Generic.Menu.Item className="bn-menu-item" subTrigger icon={<Repeat2 size={16} />}>
          <span data-testid="block-turn-into">{t('editor.menus.side.turnInto')}</span>
        </components.Generic.Menu.Item>
      </components.Generic.Menu.Trigger>
      <components.Generic.Menu.Dropdown sub className="bn-menu-dropdown">
        {turnIntoItems(editor, t).map((item) => {
          const Icon = item.icon
          return (
            <components.Generic.Menu.Item
              key={`${item.type}-${JSON.stringify(item.props ?? {})}`}
              className="bn-menu-item"
              icon={<Icon size={16} />}
              checked={isItemOf(item, block as never)}
              onClick={() => {
                editor.transact(() => {
                  for (const id of targets()) editor.updateBlock(id, { type: item.type, props: item.props } as never)
                })
              }}
            >
              <span data-testid={`turn-into-${item.type}${item.props?.['level'] ? `-${item.props['level']}` : ''}`}>
                {item.name}
              </span>
            </components.Generic.Menu.Item>
          )
        })}
      </components.Generic.Menu.Dropdown>
    </components.Generic.Menu.Root>
  )
}

function CopyLinkItem() {
  const { pageId, page } = useEditorEnv()
  const { t } = useTranslation()
  const blockId = useHandleBlockId()
  return (
    <Item
      testId="block-copy-link"
      icon={<Link2 size={16} />}
      onClick={() => {
        if (!blockId) return
        void copyText(absolutePageUrl(pageId, page.title, blockId)).then(
          () => notifications.show({ message: t('editor.menus.side.linkCopied'), autoClose: 2000 }),
          (error: unknown) => {
            console.error('Copying the link failed', error)
            notifications.show({ color: 'red', message: t('editor.menus.side.copyFailed') })
          },
        )
      }}
    >
      {t('editor.menus.side.copyLink')}
    </Item>
  )
}

function MoveItem() {
  const { editor } = useEditorEnv()
  const { t } = useTranslation()
  const targets = useTargets()
  return (
    <Item
      testId="block-move"
      icon={<CornerUpRight size={16} />}
      onClick={() => setMenus(editor, { moveBlockIds: targets() })}
    >
      {t('editor.menus.side.moveToPage')}
    </Item>
  )
}

function CommentItem() {
  const { t } = useTranslation()
  const comments = useCommentActions()
  const blockId = useHandleBlockId()
  if (!comments.available || !blockId) return null
  return (
    <Item
      testId="block-comment"
      icon={<MessageSquarePlus size={16} />}
      onClick={() => comments.startBlockComment(blockId)}
    >
      {t('editor.menus.side.comment')}
    </Item>
  )
}

function DeleteItem({ label }: { label: string }) {
  const { editor } = useEditorEnv()
  const targets = useTargets()
  return (
    <Item testId="block-delete" icon={<Trash2 size={16} />} onClick={() => editor.removeBlocks(targets())}>
      {label}
    </Item>
  )
}

export function TwigpageDragHandleMenu() {
  const dict = useDictionary()
  const components = useComponentsContext()!
  return (
    <DragHandleMenu>
      <TurnIntoItem />
      <BlockColorsItem>{dict.drag_handle.colors_menuitem}</BlockColorsItem>
      <DuplicateItem />
      <CopyLinkItem />
      <MoveItem />
      <CommentItem />
      <components.Generic.Menu.Divider className="bn-menu-divider" />
      <DeleteItem label={dict.drag_handle.delete_menuitem} />
    </DragHandleMenu>
  )
}
