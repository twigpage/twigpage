import type { VersionError } from '@blocknote/core/extensions'
import type { Author, VersionKind } from '@twigpage/schema/api'
import type { TFunction } from 'i18next'

export const kindKey = (kind: VersionKind): string => `editor.versions.kind.${kind}`

/** Title of a row: its name if it has one, otherwise what kind of version it is. */
export const versionTitle = (t: TFunction, version: { name: string | null; kind: VersionKind }): string =>
  version.name ?? t(kindKey(version.kind))

export function errorKey(error: VersionError): string {
  switch (error.type) {
    case 'network':
      return 'editor.versions.errors.network'
    case 'forbidden':
      return 'editor.versions.errors.forbidden'
    case 'not-found':
      return 'editor.versions.errors.notFound'
    case 'conflict':
      return 'editor.versions.errors.conflict'
    case 'timeout':
      return 'editor.versions.errors.timeout'
    case 'server':
      return 'editor.versions.errors.server'
  }
}

export interface AuthorLabel {
  name: string
  agent: boolean
}

/** One entry per person (and one per agent token of a person), in the order the server gives them. */
export function authorLabels(t: TFunction, authors: readonly Author[]): AuthorLabel[] {
  const seen = new Set<string>()
  const out: AuthorLabel[] = []
  for (const author of authors) {
    const name = author.user?.name ?? (author.agent ? t('editor.versions.agent') : t('editor.versions.unknownAuthor'))
    const key = `${author.user?.id ?? name}:${author.agent}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ name, agent: author.agent })
  }
  return out
}
