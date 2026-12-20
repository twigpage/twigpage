import { createReactInlineContentSpec } from '@blocknote/react'
import { useQuery } from '@tanstack/react-query'
import { userMentionConfig } from '@twigpage/schema/editor'
import { useTranslation } from 'react-i18next'
import { loadPerson } from './api.ts'

export const personKey = (userId: string) => ['editor', 'person', userId] as const

export function UserMentionChip({ userId }: { userId: string }) {
  const { t } = useTranslation()
  const person = useQuery({ queryKey: personKey(userId), queryFn: () => loadPerson(userId), staleTime: 10 * 60_000 })
  const name = person.data?.name ?? (person.isPending ? '…' : t('editor.mentions.unknownPerson'))
  return (
    <span className="tp-mention tp-user-mention" data-testid="user-mention" data-user-id={userId}>
      @{name}
    </span>
  )
}

export const userMentionSpec = createReactInlineContentSpec(userMentionConfig, {
  render: ({ inlineContent }) => <UserMentionChip userId={inlineContent.props.userId} />,
  toExternalHTML: ({ inlineContent }) => (
    <span data-tp-inline="userMention" data-prop-user-id={inlineContent.props.userId}>
      @
    </span>
  ),
  parse: (el) =>
    el.dataset['tpInline'] === 'userMention' ? { userId: el.getAttribute('data-prop-user-id') ?? '' } : undefined,
})
