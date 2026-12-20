export * from './common/blocks.ts'
export * from './common/credentials.ts'
export * from './common/links.ts'
export * from './common/memory-target.ts'
export * from './common/problems.ts'
export * from './common/source.ts'
export * from './common/target.ts'
export * from './common/text.ts'

import type { SourceImporter } from './common/source.ts'

const NAME = /^[a-z][a-z0-9-]{0,40}$/
const NOT_SOURCES = new Set(['common', 'shared', 'core'])

/**
 * The importer of a source product, by the name of its folder. Loaded by name so that nothing outside the product's own
 * folder has to name it; the bundler includes every `./<name>/index.ts`.
 */
export async function loadImporter(source: string): Promise<SourceImporter | null> {
  if (!NAME.test(source) || NOT_SOURCES.has(source)) return null
  try {
    const module = (await import(`./${source}/index.ts`)) as { importer?: SourceImporter }
    return module.importer ?? null
  } catch (error) {
    if (missingModule(error)) return null
    throw error
  }
}

/** How Node, the esbuild bundle and the test runner report a module that does not exist. Other failures are real. */
function missingModule(error: unknown): boolean {
  if ((error as { code?: string }).code === 'ERR_MODULE_NOT_FOUND') return true
  const message = error instanceof Error ? error.message : ''
  return /^(Module not found in bundle|Unknown variable dynamic import): /.test(message)
}
