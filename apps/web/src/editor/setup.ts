import type { BlockNoteEditorOptions, ExtensionFactoryInstance } from '@blocknote/core'
import type { UserRef } from '@twigpage/schema/api'
import type { TwigpageSchema } from '@twigpage/schema/editor'
import type { TFunction } from 'i18next'
import type { Doc } from 'yjs'

/** Facts known before the editor is created. Changing any of them creates a new editor. */
export interface EditorSetup {
  pageId: string
  /** The live document, which can outlive the editor while something has to be sent. */
  doc: Doc
  me: UserRef
  language: 'en' | 'de'
  maxUploadBytes: number
  t: TFunction
}

type Options = Partial<
  BlockNoteEditorOptions<
    TwigpageSchema['blockSchema'],
    TwigpageSchema['inlineContentSchema'],
    TwigpageSchema['styleSchema']
  >
>

/**
 * What one area of the editor (blocks, menus, comments, versions) adds to the BlockNote editor when it is created.
 * The page editor merges the parts in a fixed order; a later part may not overwrite an option an earlier one set.
 */
export interface EditorPart {
  name: string
  extensions?(setup: EditorSetup): ExtensionFactoryInstance[]
  options?(setup: EditorSetup): Options
}

export function mergeParts(
  parts: readonly EditorPart[],
  setup: EditorSetup,
): { extensions: ExtensionFactoryInstance[]; options: Options } {
  const extensions: ExtensionFactoryInstance[] = []
  const options: Record<string, unknown> = {}
  for (const part of parts) {
    extensions.push(...(part.extensions?.(setup) ?? []))
    for (const [key, value] of Object.entries(part.options?.(setup) ?? {})) {
      if (key in options) throw new Error(`Editor option ${key} is set by two parts (${part.name})`)
      options[key] = value
    }
  }
  return { extensions, options: options as Options }
}
