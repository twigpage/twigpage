import { type DefaultReactSuggestionItem, SuggestionMenuController } from '@blocknote/react'
import { notifications } from '@mantine/notifications'
import { roleAtLeast } from '@twigpage/schema/api'
import type { TFunction } from 'i18next'
import { CalendarDays, FilePlus2 } from 'lucide-react'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { errorKey } from '../../../api/errors.ts'
import { PageIcon } from '../../../lib/PageIcon.tsx'
import { type EditorEnv, useEditorEnv } from '../../context.tsx'
import type { BrowserEditor } from '../../schema.ts'
import { mentionApi } from './api.ts'
import { formatMentionDate, suggestDates } from './dates.ts'
import { MENTION_TRIGGER, PAGE_TRIGGER } from './triggers.ts'

const insertPage = (editor: BrowserEditor, pageId: string) =>
  editor.insertInlineContent([{ type: 'pageMention', props: { pageId, blockId: '' } }, ' '])

async function pageItems(env: EditorEnv, query: string, t: TFunction): Promise<DefaultReactSuggestionItem[]> {
  const q = query.trim()
  if (!q) return []
  const group = t('editor.mentions.groupPages')
  const result = await mentionApi.searchPages(q)
  return result.hits.map((hit) => ({
    title: hit.page.title || t('common.untitled'),
    subtext: hit.breadcrumbs.map((crumb) => crumb.title || t('common.untitled')).join(' / ') || undefined,
    group,
    icon: <PageIcon icon={hit.page.icon} kind={hit.page.kind} size={18} />,
    onItemClick: () => insertPage(env.editor, hit.page.id),
  }))
}

/** A new sub-page with the typed title, linked right away. New sub-pages need the right to edit the open page. */
function createItems(env: EditorEnv, query: string, t: TFunction): DefaultReactSuggestionItem[] {
  const q = query.trim()
  if (!q || !roleAtLeast(env.role, 'edit')) return []
  return [
    {
      title: t('editor.mentions.createPage', { title: q }),
      subtext: t('editor.mentions.createPageHint'),
      group: t('editor.mentions.groupCreate'),
      icon: <FilePlus2 size={18} />,
      onItemClick: () => {
        mentionApi
          .createPage({ spaceId: env.page.spaceId, parentId: env.pageId, title: q })
          .then((page) => insertPage(env.editor, page.id))
          .catch((error: unknown) =>
            notifications.show({ color: 'red', title: t('editor.mentions.createFailed'), message: t(errorKey(error)) }),
          )
      },
    },
  ]
}

async function personItems(env: EditorEnv, query: string, t: TFunction): Promise<DefaultReactSuggestionItem[]> {
  const people = await mentionApi.findPeople(query.trim())
  return people.slice(0, 6).map((person) => ({
    title: person.name,
    group: t('editor.mentions.groupPeople'),
    icon: <span className="tp-mention-avatar">{person.name.charAt(0).toUpperCase()}</span>,
    onItemClick: () => env.editor.insertInlineContent([{ type: 'userMention', props: { userId: person.id } }, ' ']),
  }))
}

function dateItems(env: EditorEnv, query: string, t: TFunction, locale: string): DefaultReactSuggestionItem[] {
  return suggestDates(query).map((date) => ({
    title: formatMentionDate(date, locale),
    group: t('editor.mentions.groupDates'),
    icon: <CalendarDays size={18} />,
    onItemClick: () => env.editor.insertInlineContent([{ type: 'dateMention', props: { date, end: '' } }, ' ']),
  }))
}

/** Failure of one source (for example people search) must not hide the results of the others. */
const settled = async (sources: Promise<DefaultReactSuggestionItem[]>[]) =>
  (await Promise.allSettled(sources)).flatMap((result) => {
    if (result.status === 'fulfilled') return result.value
    console.error('Mention search failed', result.reason)
    return []
  })

/** `@` offers people, dates and pages; `[[` only pages. Creating a page comes last, so Enter picks a real match. */
export function MentionMenus() {
  const env = useEditorEnv()
  const { t, i18n } = useTranslation()
  const mentionItems = useCallback(
    async (query: string) =>
      settled([
        personItems(env, query, t),
        Promise.resolve(dateItems(env, query, t, i18n.language)),
        pageItems(env, query, t),
        Promise.resolve(createItems(env, query, t)),
      ]),
    [env, t, i18n.language],
  )
  const linkItems = useCallback(
    async (query: string) => settled([pageItems(env, query, t), Promise.resolve(createItems(env, query, t))]),
    [env, t],
  )
  return (
    <>
      <SuggestionMenuController triggerCharacter={MENTION_TRIGGER} getItems={mentionItems} />
      <SuggestionMenuController triggerCharacter={PAGE_TRIGGER} getItems={linkItems} />
    </>
  )
}
