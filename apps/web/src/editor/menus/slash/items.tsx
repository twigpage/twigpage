import { SuggestionMenu } from '@blocknote/core/extensions'
import { de as bnDe, en as bnEn } from '@blocknote/core/locales'
import { type DefaultReactSuggestionItem, getDefaultReactSlashMenuItems } from '@blocknote/react'
import type { TFunction } from 'i18next'
import { AtSign, CalendarDays, FileSymlink } from 'lucide-react'
import { blockSlashItems } from '../../blocks/index.ts'
import { isoDate } from '../../inline/mentions/dates.ts'
import { MENTION_TRIGGER, PAGE_TRIGGER } from '../../inline/mentions/triggers.ts'
import type { BrowserEditor } from '../../schema.ts'

/** Words people search for besides the titles and aliases BlockNote ships in both languages. */
const EXTRA_ALIASES: Record<string, string[]> = {
  heading: ['title', 'titel', 'überschrift', 'heading'],
  heading_2: ['überschrift', 'heading'],
  heading_3: ['überschrift', 'heading'],
  paragraph: ['text', 'plain', 'normal'],
  check_list: ['todo', 'to-do', 'task', 'tasks', 'aufgabe', 'aufgaben', 'erledigt'],
  bullet_list: ['punkte', 'stichpunkte', 'bullets'],
  numbered_list: ['nummern', 'aufzählung', 'ordered'],
  toggle_list: ['toggle', 'collapse', 'details', 'aufklappen', 'ausklappen'],
  code_block: ['snippet', 'quelltext', 'programmcode', 'source', 'script'],
  divider: ['separator', 'trenner', 'linie', 'line', 'trennstrich'],
  table: ['grid', 'raster', 'spalten', 'zeilen'],
  image: ['foto', 'photo', 'grafik', 'picture'],
  quote: ['zitat', 'citation', 'cite'],
  file: ['anhang', 'attachment', 'dokument', 'pdf'],
}

type ItemWithKey = DefaultReactSuggestionItem & { key?: string }

const lower = (values: Iterable<string | undefined>) => [
  ...new Set([...values].filter((v): v is string => !!v).map((v) => v.toLowerCase())),
]

/**
 * Gives BlockNote's own items the titles and aliases of both languages, so a person who thinks "Überschrift" finds
 * the heading in the English interface and the other way round.
 */
export function withBothLanguages<T extends ItemWithKey>(items: readonly T[]): T[] {
  const en = bnEn.slash_menu as Record<string, { title: string; aliases: string[] } | undefined>
  const de = bnDe.slash_menu as Record<string, { title: string; aliases: string[] } | undefined>
  return items.map((item) => {
    const key = item.key
    if (!key) return item
    const aliases = lower([
      ...(item.aliases ?? []),
      en[key]?.title,
      ...(en[key]?.aliases ?? []),
      de[key]?.title,
      ...(de[key]?.aliases ?? []),
      ...(EXTRA_ALIASES[key] ?? []),
    ])
    return { ...item, aliases }
  })
}

/** Lower case, without accents, umlauts also written out (ä = ae), so typing on any keyboard finds the item. */
export function searchForms(text: string): string[] {
  const lowerText = text.toLowerCase()
  const spelled = lowerText.replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
  const plain = lowerText.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ß/g, 'ss')
  return [...new Set([lowerText, spelled, plain])]
}

/** Matches the query against title and aliases; items whose title starts with the query come first. */
export function filterItems<T extends { title: string; aliases?: readonly string[] }>(
  items: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...items]
  const queries = searchForms(q)
  const scored: { item: T; score: number; index: number }[] = []
  items.forEach((item, index) => {
    const titles = searchForms(item.title)
    const aliases = (item.aliases ?? []).flatMap(searchForms)
    let score = -1
    if (titles.some((t) => queries.some((x) => t.startsWith(x)))) score = 3
    else if (aliases.some((a) => queries.some((x) => a.startsWith(x)))) score = 2
    else if ([...titles, ...aliases].some((t) => queries.some((x) => t.includes(x)))) score = 1
    if (score >= 0) scored.push({ item, score, index })
  })
  return scored.sort((a, b) => b.score - a.score || a.index - b.index).map((entry) => entry.item)
}

/** Keeps items of one group together, groups in the order they first appear. The menu shows a label per group. */
export function groupItems<T extends { group?: string }>(items: readonly T[]): T[] {
  const order: string[] = []
  const byGroup = new Map<string, T[]>()
  for (const item of items) {
    const group = item.group ?? ''
    if (!byGroup.has(group)) {
      byGroup.set(group, [])
      order.push(group)
    }
    byGroup.get(group)!.push(item)
  }
  return order.flatMap((group) => byGroup.get(group)!)
}

/** Items that open another menu: links to pages, mentions and dates. */
function inlineItems(editor: BrowserEditor, t: TFunction): DefaultReactSuggestionItem[] {
  const open = (trigger: string) => () =>
    editor.getExtension(SuggestionMenu)?.openSuggestionMenu(trigger, { deleteTriggerCharacter: true })
  const group = t('editor.menus.slash.groupInline')
  return [
    {
      title: t('editor.menus.slash.pageLink'),
      subtext: t('editor.menus.slash.pageLinkHint'),
      aliases: lower(['link', 'page', 'seite', 'verweis', 'verlinken', 'mention', '[[', 'unterseite', 'subpage']),
      group,
      icon: <FileSymlink size={18} />,
      onItemClick: open(PAGE_TRIGGER),
    },
    {
      title: t('editor.menus.slash.mention'),
      subtext: t('editor.menus.slash.mentionHint'),
      aliases: lower(['mention', 'person', 'people', 'user', 'erwähnen', 'erwähnung', 'personen', '@']),
      group,
      icon: <AtSign size={18} />,
      onItemClick: open(MENTION_TRIGGER),
    },
    {
      title: t('editor.menus.slash.date'),
      subtext: t('editor.menus.slash.dateHint'),
      aliases: lower(['date', 'today', 'datum', 'heute', 'tag', 'day', 'deadline', 'termin']),
      group,
      icon: <CalendarDays size={18} />,
      onItemClick: () => {
        // The local calendar day: toISOString would give yesterday's date in the evening west of UTC.
        const date = isoDate(new Date())
        editor.insertInlineContent([{ type: 'dateMention', props: { date, end: '' } }, ' '])
      },
    },
  ]
}

/** All slash menu items in display order: text blocks, our own blocks, media, links and the rest. */
export function slashItems(editor: BrowserEditor, t: TFunction): DefaultReactSuggestionItem[] {
  const defaults = withBothLanguages(getDefaultReactSlashMenuItems(editor) as ItemWithKey[])
  return groupItems([...defaults, ...blockSlashItems(editor, t), ...inlineItems(editor, t)])
}
