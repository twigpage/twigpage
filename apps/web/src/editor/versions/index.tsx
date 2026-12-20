import { createVersioningExtension, type VersioningController } from '@blocknote/core/extensions'
import { createYjsVersionView } from '@blocknote/core/yjs'
import type * as Y from 'yjs'
import type { BrowserEditor } from '../schema.ts'
import type { EditorPart } from '../setup.ts'
import { VersionDiffExtension } from './diffView.ts'
import { createVersionStorage } from './storage.ts'
import './versions.css'

export { VersionsPanel } from './VersionsPanel.tsx'

/**
 * Version history through BlockNote's versioning controller: it freezes the live document, shows versions in the same
 * editor (editing is locked meanwhile) and puts everything back when the history closes. Versions themselves live on
 * the server; our diff extension marks what changed.
 */
export const versionsPart: EditorPart = {
  name: 'versions',
  extensions: (setup) => [
    VersionDiffExtension({ labels: { removed: setup.t('editor.versions.removed') } }),
    createVersioningExtension((editor) => {
      const fragment = collaborationFragment(editor)
      return {
        adapter: createYjsVersionView(editor, fragment),
        storage: createVersionStorage(setup.pageId, () => fragment.doc),
        scrollToFirstChange: true,
      }
    })(),
  ],
}

function collaborationFragment(editor: { getExtension: (key: string) => unknown }): Y.XmlFragment {
  const collaboration = editor.getExtension('collaboration') as { fragment?: Y.XmlFragment } | undefined
  if (!collaboration?.fragment) throw new Error('The version history needs the live editing extension')
  return collaboration.fragment
}

/** The versioning controller of an editor, or null for an editor without history (for example in tests). */
export const versioningOf = (editor: BrowserEditor): VersioningController | null =>
  (editor.getExtension('versioning') as VersioningController | undefined) ?? null
