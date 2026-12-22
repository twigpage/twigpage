import '@blocknote/mantine/blocknoteStyles.css'
import './editor.css'
import './print/print.css'
import { BlockNoteEditor } from '@blocknote/core'
import { de as bnDe, en as bnEn } from '@blocknote/core/locales'
import { withCollaboration } from '@blocknote/core/yjs'
import { BlockNoteView } from '@blocknote/mantine'
import { useComputedColorScheme } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import { type Page, type Role, roleAtLeast } from '@twigpage/schema/api'
import { DOC_FRAGMENT, EDITOR_SCHEMA_OPTIONS } from '@twigpage/schema/editor'
import { useLayoutEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { queries } from '../api/queries.ts'
import { useShowsPage } from '../lib/unsent.ts'
import { SidePanelPortal } from '../shell/side-panel-slot.tsx'
import { blocksPart } from './blocks/index.ts'
import { ConnectionNotice } from './chrome/ConnectionNotice.tsx'
import { EditorHeader } from './chrome/EditorHeader.tsx'
import { EditorSkeleton } from './chrome/EditorSkeleton.tsx'
import { useBlockLinks } from './chrome/useBlockLinks.ts'
import { caretNames } from './collab/caretNames.ts'
import type { PageConnection } from './collab/connection.ts'
import { colorOf } from './collab/presence.ts'
import { canType, isFinal } from './collab/status.ts'
import { useConnectionValue, usePageConnection } from './collab/useConnection.ts'
import { CommentsPanel, CommentsUi, commentsPart } from './comments/index.tsx'
import { type EditorEnv, EditorEnvContext, type EditorPanel } from './context.tsx'
import { documentMarkdown } from './documentMarkdown.ts'
import { MenusUi, menusPart } from './menus/index.tsx'
import { fastSyncExtension } from './performance/fastSync.ts'
import { Islands } from './performance/islands.tsx'
import { listRolesExtension } from './performance/listRoles.ts'
import { longPageExtension } from './performance/longPage.ts'
import { changesOfOthers } from './performance/otherPeople.ts'
import { quietRootExtension } from './performance/quietRoot.ts'
import { prepareViewport } from './performance/viewport.ts'
import { type BrowserEditor, browserSchema, commentMarkExtension } from './schema.ts'
import { type EditorSetup, mergeParts } from './setup.ts'
import { VersionsPanel, versionsPart } from './versions/index.tsx'

/** BlockNote's German texts address the reader formally in two places; the app uses "du" everywhere. */
const germanDictionary = {
  ...bnDe,
  slash_menu: { ...bnDe.slash_menu, paragraph: { ...bnDe.slash_menu.paragraph, subtext: 'Normaler Text' } },
  comments: { ...bnDe.comments, discard_pending_comment: 'Diesen Kommentar wirklich verwerfen?' },
}

const PARTS = [blocksPart, menusPart, commentsPart, versionsPart]

/**
 * The editor of one page: live connection, BlockNote with our blocks, menus, comments and versions. Keyed by the page
 * id, so switching pages tears down connection and editor completely.
 */
export function PageEditor({ page }: { page: Page }) {
  return <PageEditorForPage key={page.id} page={page} />
}

function PageEditorForPage({ page }: { page: Page }) {
  const me = useQuery(queries.me()).data
  const instance = useQuery(queries.instance()).data
  const connection = usePageConnection(page.id, documentMarkdown)
  useShowsPage(page.id, page.title)
  if (!me || !instance || !connection) return <EditorSkeleton />
  return <EditorSurface page={page} connection={connection} me={me.user} maxUploadBytes={instance.maxUploadBytes} />
}

interface SurfaceProps {
  page: Page
  connection: PageConnection
  me: EditorSetup['me']
  maxUploadBytes: number
}

function EditorSurface({ page, connection, me, maxUploadBytes }: SurfaceProps) {
  const { t, i18n } = useTranslation()
  const language = i18n.language === 'de' ? 'de' : 'en'
  const colorScheme = useComputedColorScheme('light')
  const [panel, setPanel] = useState<EditorPanel | null>(null)

  const editor = useMemo(
    () => createPageEditor(connection, { pageId: page.id, doc: connection.doc, me, language, maxUploadBytes, t }),
    [connection, page.id, me, language, maxUploadBytes, t],
  )

  const role: Role = page.role
  const phase = useConnectionValue(connection, (state) => state.phase)
  const everSynced = useConnectionValue(connection, (state) => state.everSynced)
  const editable = useConnectionValue(connection, (state) => canType(state, role))
  const canComment =
    roleAtLeast(role, 'comment') && !['accessWithdrawn', 'deleted', 'outdated', 'restored'].includes(phase)

  useLayoutEffect(prepareViewport, [])
  useBlockLinks(editor, everSynced)

  const env: EditorEnv = useMemo(
    () => ({
      page,
      pageId: page.id,
      me,
      role,
      canEdit: editable,
      canComment,
      maxUploadBytes,
      editor,
      panel,
      openPanel: setPanel,
    }),
    [page, me, role, editable, canComment, maxUploadBytes, editor, panel],
  )

  return (
    <EditorEnvContext.Provider value={env}>
      <div className="tp-editor-layout" data-panel={panel ?? undefined}>
        <div className="tp-editor-main">
          <EditorHeader connection={connection} />
          <ConnectionNotice connection={connection} />
          {everSynced ? (
            <BlockNoteView
              editor={editor}
              theme={colorScheme}
              className="tp-editor"
              data-testid="page-editor"
              data-phase={phase}
              data-synced="true"
              slashMenu={false}
              formattingToolbar={false}
              sideMenu={false}
              linkToolbar={false}
              filePanel={false}
              comments={false}
            >
              <EditableState editor={editor} editable={editable} />
              <Islands editor={editor} />
              <MenusUi />
              <CommentsUi />
            </BlockNoteView>
          ) : isFinal(phase) ? null : (
            // Nothing can be typed before the document is there, and the page is built only once.
            <EditorSkeleton />
          )}
        </div>
        {/* On a page the panels go to the edge of the window; without such a place they stand beside the text. */}
        <SidePanelPortal>
          {everSynced && panel === 'comments' && <CommentsPanel />}
          {everSynced && panel === 'versions' && <VersionsPanel />}
        </SidePanelPortal>
      </div>
    </EditorEnvContext.Provider>
  )
}

/**
 * Makes the editor editable or read-only. Not through the `editable` property of the view: a new value of that property
 * builds the whole page a second time. Must be a child of the view: each mount of the view sets the editor to editable,
 * and only effects inside the view run again after every mount, before the first paint.
 */
export function EditableState({ editor, editable }: { editor: BrowserEditor; editable: boolean }) {
  useLayoutEffect(() => {
    editor.isEditable = editable
  }, [editor, editable])
  return null
}

function createPageEditor(connection: PageConnection, setup: EditorSetup): BrowserEditor {
  const { extensions, options } = mergeParts(PARTS, setup)
  const { awareness } = connection.provider
  const names = awareness ? caretNames(awareness, connection.doc) : null
  const dictionary = setup.language === 'de' ? germanDictionary : bnEn
  return BlockNoteEditor.create(
    withCollaboration({
      ...options,
      ...EDITOR_SCHEMA_OPTIONS,
      schema: browserSchema,
      dictionary,
      domAttributes: { editor: { 'aria-label': setup.t('editor.aria.document'), 'data-testid': 'editor-content' } },
      extensions: [
        commentMarkExtension,
        fastSyncExtension,
        quietRootExtension,
        longPageExtension,
        listRolesExtension(),
        ...(names ? [names.extension] : []),
        ...extensions,
      ],
      // Replaced by `listRolesExtension`.
      disableExtensions: ['listAccessibility'],
      collaboration: {
        fragment: connection.doc.getXmlFragment(DOC_FRAGMENT),
        provider: { awareness: awareness ? changesOfOthers(awareness) : undefined },
        user: {
          id: setup.me.id,
          name: setup.me.name,
          color: colorOf(setup.me.id),
          avatarUrl: setup.me.avatarUrl ?? '',
        },
        showCursorLabels: 'activity',
        ...(names ? { renderCursor: names.renderCursor } : {}),
      },
    }),
  )
}
