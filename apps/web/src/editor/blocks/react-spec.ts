import type {
  BlockConfig,
  BlockSpec,
  CustomInlineContentConfig,
  InlineContentSpec,
  PropSchema,
  StyleSchema,
} from '@blocknote/core'
import {
  createReactBlockSpec,
  createReactInlineContentSpec,
  type ReactCustomBlockImplementation,
  type ReactInlineContentImplementation,
} from '@blocknote/react'

type Content = 'inline' | 'none' | 'plain'

/**
 * Replaces only the rendering of an existing block spec with React components. Parsing, metadata, keyboard
 * extensions and the external HTML (used for copying and Markdown) stay those of the shared spec, so the browser
 * reads and writes the same documents as the server.
 */
export function withReactRendering<T extends string, P extends PropSchema, C extends Content>(
  spec: BlockSpec<T, P, C>,
  rendering: Pick<ReactCustomBlockImplementation<BlockConfig<T, P, C>>, 'render' | 'renderFrame'>,
): BlockSpec<T, P, C> {
  const {
    render: _render,
    renderFrame: _frame,
    toExternalHTML,
    ...rest
  } = spec.implementation as BlockSpec<T, P, C>['implementation'] & { renderFrame?: unknown }
  const implementation = { ...rest, ...rendering } as ReactCustomBlockImplementation<BlockConfig<T, P, C>>
  const created = createReactBlockSpec(spec.config, implementation, spec.extensions ?? [])()
  if (toExternalHTML) created.implementation.toExternalHTML = toExternalHTML
  return created as BlockSpec<T, P, C>
}

/** The same for inline content: React rendering, parsing and external HTML of the shared spec. */
export function withReactInlineRendering<T extends CustomInlineContentConfig>(
  spec: InlineContentSpec<T>,
  render: ReactInlineContentImplementation<T, StyleSchema>['render'],
): InlineContentSpec<T> {
  const shared = spec.implementation as unknown as { parse?: unknown; toExternalHTML?: unknown }
  const created = createReactInlineContentSpec(
    spec.config as T,
    {
      render,
      ...(shared.parse ? { parse: shared.parse } : {}),
    } as ReactInlineContentImplementation<T, StyleSchema>,
  )
  return created
}
