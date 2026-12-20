import type { SchemaOverrides } from '@twigpage/schema/editor'
import { dateMentionSpec } from './DateMention.tsx'
import { pageMentionSpec } from './PageMention.tsx'
import { userMentionSpec } from './UserMention.tsx'
import './mentions.css'

/** React rendering of page, user and date mentions. */
export const mentionOverrides: NonNullable<SchemaOverrides['inline']> = {
  pageMention: pageMentionSpec,
  userMention: userMentionSpec,
  dateMention: dateMentionSpec,
}
