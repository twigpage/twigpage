import { QueryClient } from '@tanstack/react-query'
import type { TwigpageBlock } from '@twigpage/schema/editor'
import { describe, expect, it } from 'vitest'
import { keys } from '../../../api/queries.ts'
import { personKey } from '../../inline/mentions/UserMention.tsx'
import { pageMarkdown } from '../actions/copyMarkdown.ts'

const PAGE = '0b7f2c1e-8d4a-4c3b-9e2f-1a2b3c4d5e6f'
const HIDDEN = '1c8f3d2f-9e5b-4d4c-8f3a-2b3c4d5e6f70'
const USER = '2d9a4e3a-af6c-4e5d-9a4b-3c4d5e6f7081'

const paragraph = (content: unknown[]): TwigpageBlock =>
  ({
    id: 'b1',
    type: 'paragraph',
    props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' },
    content,
    children: [],
  }) as unknown as TwigpageBlock

describe('copy page as Markdown', () => {
  const client = new QueryClient()
  client.setQueryData(keys.page(PAGE), { id: PAGE, title: 'Release plan' })
  client.setQueryData(personKey(USER), { id: USER, name: 'Alex Example' })

  it('writes mentions with the names this browser knows', () => {
    const markdown = pageMarkdown(
      [
        paragraph([
          { type: 'pageMention', props: { pageId: PAGE, blockId: '' }, content: undefined },
          { type: 'text', text: ' by ', styles: {} },
          { type: 'userMention', props: { userId: USER }, content: undefined },
          { type: 'text', text: ' on ', styles: {} },
          { type: 'dateMention', props: { date: '2030-01-31', end: '' }, content: undefined },
        ]),
      ],
      client,
    )
    expect(markdown).toContain(`[Release plan](page:${PAGE})`)
    expect(markdown).toContain(`@[Alex Example](user:${USER})`)
    expect(markdown).toContain(':date[2030-01-31]')
  })

  it('never writes the title of a page the reader cannot see', () => {
    const markdown = pageMarkdown(
      [paragraph([{ type: 'pageMention', props: { pageId: HIDDEN, blockId: '' }, content: undefined }])],
      client,
    )
    expect(markdown).toContain(`page:${HIDDEN}`)
    expect(markdown).not.toContain('Release plan')
  })
})
