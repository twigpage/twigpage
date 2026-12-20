import { notifications } from '@mantine/notifications'
import { type QueryClient, useQueryClient } from '@tanstack/react-query'
import type { Page, TreeNode, UpdatePage } from '@twigpage/schema/api'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { api } from '../api/client.ts'
import { afterOwnChanges, ownChange } from '../api/own-changes.ts'
import { keys } from '../api/queries.ts'
import { stillHere } from '../lib/attention.ts'
import { newId } from '../lib/ids.ts'
import { notifyError } from '../lib/notify.ts'
import { notifyAction, notifyCreated } from '../lib/notify-action.tsx'
import { once } from '../lib/once.ts'
import { pagePath } from '../lib/page-url.ts'
import { updateRecent } from '../lib/recent.ts'
import { currentPageId } from '../shell/useCurrentPageId.ts'
import { type DropTarget, placeInList } from './flatten.ts'
import { useTreeState } from './tree-state.ts'

type Snapshot = [readonly unknown[], unknown][]

/** Saves the current data of some queries, so a failed optimistic change can be undone exactly. */
function snapshot(client: QueryClient, ...prefixes: (readonly unknown[])[]): Snapshot {
  return prefixes.flatMap((queryKey) => client.getQueriesData({ queryKey }))
}
function rollback(client: QueryClient, saved: Snapshot) {
  for (const [queryKey, data] of saved) {
    client.setQueryData(queryKey, data)
    // Others may have changed something in the meantime, which the saved data does not know.
    void client.invalidateQueries({ queryKey, exact: true })
  }
}

/** Finds a page in the loaded tree. */
export function findNode(client: QueryClient, id: string): TreeNode | undefined {
  for (const [, list] of client.getQueriesData<TreeNode[]>({ queryKey: keys.tree() })) {
    const node = list?.find((n) => n.id === id)
    if (node) return node
  }
  return client.getQueryData<TreeNode[]>(keys.favorites())?.find((n) => n.id === id)
}

/** Parent of a page according to the loaded tree, for loop checks before a move. */
export const parentInTree = (client: QueryClient, id: string): string | null | undefined =>
  findNode(client, id)?.parentId

function updateNodeEverywhere(client: QueryClient, id: string, change: (node: TreeNode) => TreeNode) {
  const apply = (list: TreeNode[] | undefined) => list?.map((n) => (n.id === id ? change(n) : n))
  client.setQueriesData<TreeNode[]>({ queryKey: keys.tree() }, apply)
  client.setQueryData<TreeNode[]>(keys.favorites(), apply)
}

/** Loads a level again, after the last of several changes in a row: earlier answers would not know of the later ones. */
const reload = (client: QueryClient, queryKey: readonly unknown[]) =>
  afterOwnChanges(() => void client.invalidateQueries({ queryKey }))

function removeFromLists(client: QueryClient, id: string) {
  client.setQueriesData<TreeNode[]>({ queryKey: keys.tree() }, (list) => list?.filter((n) => n.id !== id))
}

function markHasChildren(client: QueryClient, parentId: string | null) {
  if (parentId) updateNodeEverywhere(client, parentId, (n) => ({ ...n, hasChildren: true }))
}

/** After removing a page from a level, the parent may have become a leaf. */
function refreshHasChildren(client: QueryClient, spaceId: string, parentId: string | null) {
  if (!parentId) return
  const list = client.getQueryData<TreeNode[]>(keys.children(spaceId, parentId))
  if (list && list.length === 0) updateNodeEverywhere(client, parentId, (n) => ({ ...n, hasChildren: false }))
}

export function toTreeNode(page: Page): TreeNode {
  return {
    id: page.id,
    spaceId: page.spaceId,
    parentId: page.parentId,
    kind: page.kind,
    title: page.title,
    icon: page.icon,
    hasChildren: false,
    role: page.role,
    restricted: page.restricted,
  }
}

export function useCreatePage() {
  const client = useQueryClient()
  const navigate = useNavigate()
  const { t } = useTranslation()
  const expand = useTreeState((s) => s.setExpanded)
  const create = async (input: { spaceId: string; parentId: string | null; after?: string | null }) => {
    const here = stillHere()
    const id = newId()
    const parent = input.parentId ? findNode(client, input.parentId) : undefined
    const node: TreeNode = {
      id,
      spaceId: input.spaceId,
      parentId: input.parentId,
      kind: 'page',
      title: '',
      icon: null,
      hasChildren: false,
      role: parent?.role ?? 'full',
      restricted: false,
    }
    const key = keys.children(input.spaceId, input.parentId)
    const saved = snapshot(client, keys.tree())
    await client.cancelQueries({ queryKey: key })
    client.setQueryData<TreeNode[]>(key, (list) => (list ? placeInList(list, node, { after: input.after }) : list))
    markHasChildren(client, input.parentId)
    if (input.parentId) expand(input.parentId, true)
    try {
      const page = await ownChange(() =>
        api.createPage({
          id,
          spaceId: input.spaceId,
          parentId: input.parentId,
          ...(input.after !== undefined ? { after: input.after } : {}),
        }),
      )
      client.setQueryData(keys.page(id), page)
      const open = () => void navigate(pagePath(id, page.title), { state: { focusTitle: true } })
      // Who has gone on to something else by now is not taken away from it.
      if (here()) open()
      else notifyCreated(t('tree.created'), open)
      return page
    } catch (error) {
      rollback(client, saved)
      notifyError(error)
      return null
    } finally {
      reload(client, key)
    }
  }
  return (input: Parameters<typeof create>[0]) =>
    once(`page in ${input.parentId ?? input.spaceId}`, () => create(input))
}

export function useMovePage() {
  const client = useQueryClient()
  const { t } = useTranslation()
  const expand = useTreeState((s) => s.setExpanded)
  return async (node: TreeNode, target: DropTarget) => {
    const from = keys.children(node.spaceId, node.parentId)
    const to = keys.children(target.spaceId, target.parentId)
    const saved = snapshot(client, keys.tree(), keys.pages())
    await Promise.all([client.cancelQueries({ queryKey: from }), client.cancelQueries({ queryKey: to })])
    const moved: TreeNode = { ...node, spaceId: target.spaceId, parentId: target.parentId }
    removeFromLists(client, node.id)
    refreshHasChildren(client, node.spaceId, node.parentId)
    client.setQueryData<TreeNode[]>(to, (list) => (list ? placeInList(list, moved, target) : list))
    markHasChildren(client, target.parentId)
    if (target.parentId) expand(target.parentId, true)
    try {
      await ownChange(() =>
        api.movePage(node.id, {
          spaceId: target.spaceId,
          parentId: target.parentId,
          ...(target.after !== undefined ? { after: target.after } : {}),
          ...(target.before !== undefined ? { before: target.before } : {}),
        }),
      )
      // One message for a series of moves instead of a stack of identical ones.
      notifications.hide('page-moved')
      notifications.show({ id: 'page-moved', message: t('tree.moved'), autoClose: 2000 })
    } catch (error) {
      rollback(client, saved)
      notifyError(error)
    } finally {
      reload(client, from)
      reload(client, to)
      void client.invalidateQueries({ queryKey: keys.page(node.id) })
    }
  }
}

/** Changes title, icon, cover or layout of a page, in the open page and in the tree at once. */
export function useUpdatePage() {
  const client = useQueryClient()
  /**
   * `keepOn`: errors after which the change goes on showing, because the caller sends it again. `key`: the same for
   * every attempt of the change.
   */
  return async (
    pageId: string,
    change: UpdatePage,
    options: { keepOn?(error: unknown): boolean; key?: string } = {},
  ) => {
    const saved = snapshot(client, keys.tree(), keys.favorites(), keys.recent(), keys.page(pageId))
    await client.cancelQueries({ queryKey: keys.page(pageId), exact: true })
    client.setQueryData<Page>(keys.page(pageId), (page) => (page ? { ...page, ...change } : page))
    if (change.title !== undefined || change.icon !== undefined) {
      updateNodeEverywhere(client, pageId, (n) => ({
        ...n,
        ...(change.title !== undefined ? { title: change.title } : {}),
        ...(change.icon !== undefined ? { icon: change.icon } : {}),
      }))
      updateRecent(client, (list) =>
        list.map((p) =>
          p.id === pageId
            ? {
                ...p,
                ...(change.title !== undefined ? { title: change.title } : {}),
                ...(change.icon !== undefined ? { icon: change.icon } : {}),
              }
            : p,
        ),
      )
    }
    try {
      const page = await ownChange(() => api.updatePage(pageId, change, options.key))
      // Another change does not know a title that is being typed at the moment.
      client.setQueryData<Page>(keys.page(pageId), (current) =>
        current && change.title === undefined ? { ...page, title: current.title } : page,
      )
      return page
    } catch (error) {
      if (!options.keepOn?.(error)) rollback(client, saved)
      throw error
    }
  }
}

export function useDeletePage() {
  const client = useQueryClient()
  const navigate = useNavigate()
  const { t } = useTranslation()
  const restore = useRestorePage()
  type Node = Pick<TreeNode, 'id' | 'spaceId' | 'parentId' | 'title'>
  const remove = async (node: Node) => {
    const level = keys.children(node.spaceId, node.parentId)
    const saved = snapshot(client, keys.tree(), keys.favorites())
    await client.cancelQueries({ queryKey: level })
    removeFromLists(client, node.id)
    client.setQueryData<TreeNode[]>(keys.favorites(), (list) => list?.filter((n) => n.id !== node.id))
    refreshHasChildren(client, node.spaceId, node.parentId)
    try {
      await ownChange(() => api.deletePage(node.id))
      updateRecent(client, (list) => list.filter((p) => p.id !== node.id))
      // The page on the screen now; the person may have gone to another one since.
      const current = currentPageId()
      if (current && (current === node.id || isBelow(client, current, node.id)))
        navigate(node.parentId ? pagePath(node.parentId, null) : `/s/${node.spaceId}`, { replace: true })
      const title = node.title || t('common.untitled')
      notifyAction({
        message: t('tree.deleted', { title }),
        label: t('common.undo'),
        run: () => void restore(node.id, title),
      })
    } catch (error) {
      rollback(client, saved)
      notifyError(error)
    } finally {
      reload(client, level)
      void client.invalidateQueries({ queryKey: keys.trash() })
    }
  }
  return (node: Node) => once(`delete ${node.id}`, () => remove(node))
}

function isBelow(client: QueryClient, pageId: string, ancestorId: string): boolean {
  const page = client.getQueryData<Page>(keys.page(pageId))
  return Boolean(page?.breadcrumbs.some((b) => b.id === ancestorId))
}

export function useRestorePage() {
  const client = useQueryClient()
  const { t } = useTranslation()
  const restore = async (id: string, title: string) => {
    try {
      const page = await api.restorePage(id)
      client.setQueryData(keys.page(id), page)
      notifications.show({ message: t('tree.restored', { title: title || t('common.untitled') }), autoClose: 2500 })
      void client.invalidateQueries({ queryKey: keys.children(page.spaceId, page.parentId) })
      void client.invalidateQueries({ queryKey: keys.trash() })
      return page
    } catch (error) {
      notifyError(error)
      return null
    }
  }
  return (id: string, title: string) => once(`restore ${id}`, () => restore(id, title))
}

export function useDuplicatePage() {
  const client = useQueryClient()
  const navigate = useNavigate()
  const { t } = useTranslation()
  type Node = Pick<TreeNode, 'id' | 'spaceId' | 'parentId'>
  const duplicate = async (node: Node, withChildren: boolean) => {
    const here = stillHere()
    try {
      const page = await api.duplicatePage(node.id, withChildren)
      client.setQueryData(keys.page(page.id), page)
      const key = keys.children(page.spaceId, page.parentId)
      client.setQueryData<TreeNode[]>(key, (list) =>
        list ? placeInList(list, { ...toTreeNode(page), hasChildren: withChildren }, { after: node.id }) : list,
      )
      void client.invalidateQueries({ queryKey: key })
      const open = () => void navigate(pagePath(page.id, page.title))
      if (here()) {
        notifications.show({ message: t('tree.duplicated'), autoClose: 2000 })
        open()
      } else notifyCreated(t('tree.duplicated'), open)
    } catch (error) {
      notifyError(error)
    }
  }
  return (node: Node, withChildren: boolean) => once(`duplicate ${node.id}`, () => duplicate(node, withChildren))
}

export function useSetFavorite() {
  const client = useQueryClient()
  return async (page: Pick<Page, 'id'>, on: boolean) => {
    const saved = snapshot(client, keys.page(page.id), keys.favorites())
    client.setQueryData<Page>(keys.page(page.id), (p) => (p ? { ...p, favorite: on } : p))
    const node = findNode(client, page.id)
    client.setQueryData<TreeNode[]>(keys.favorites(), (list) => {
      if (!list) return list
      const rest = list.filter((n) => n.id !== page.id)
      return on && node ? [...rest, node] : rest
    })
    try {
      await api.setFavorite(page.id, on)
    } catch (error) {
      rollback(client, saved)
      notifyError(error)
    } finally {
      void client.invalidateQueries({ queryKey: keys.favorites() })
    }
  }
}
