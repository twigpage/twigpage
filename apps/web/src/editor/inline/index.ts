import type { SchemaOverrides } from '@twigpage/schema/editor'
import { inlineBlockOverrides } from '../blocks/index.ts'
import { mentionOverrides } from './mentions/index.ts'

/** React rendering of our own inline types: inline math comes with the blocks, mentions with the menus. */
export const inlineOverrides: NonNullable<SchemaOverrides['inline']> = { ...inlineBlockOverrides, ...mentionOverrides }
