import { BlockNoteEditor } from '@blocknote/core'
import { BlockNoteView } from '@blocknote/mantine'
import { MantineProvider } from '@mantine/core'
import { render } from '@testing-library/react'
import { StrictMode } from 'react'
import { beforeAll, expect, it } from 'vitest'
import { EditableState } from './PageEditor.tsx'
import type { BrowserEditor } from './schema.ts'

beforeAll(() => {
  window.matchMedia ??= (() => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia
})

const editor = BlockNoteEditor.create()

// Strict mode mounts what appears later a second time, without running the effects of the parent again.
const page = (synced: boolean, editable: boolean) => (
  <StrictMode>
    <MantineProvider>
      {synced && (
        <BlockNoteView editor={editor}>
          <EditableState editor={editor as unknown as BrowserEditor} editable={editable} />
        </BlockNoteView>
      )}
    </MantineProvider>
  </StrictMode>
)

it('keeps the page read-only for readers after every mount of the view', () => {
  const { rerender } = render(page(false, false))
  for (const [synced, editable] of [
    [true, false],
    [true, true],
    [true, false],
    [false, false],
    [true, false],
  ] as const) {
    rerender(page(synced, editable))
    if (!synced) continue
    expect(editor.isEditable).toBe(editable)
    expect(document.querySelector('.bn-editor')?.getAttribute('contenteditable')).toBe(String(editable))
  }
})
