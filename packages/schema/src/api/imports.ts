import { z } from 'zod'
import { Id, Timestamp } from './common.ts'

export const ImportRun = z.object({
  id: Id,
  source: z.string(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
  createdAt: Timestamp,
  finishedAt: Timestamp.nullable(),
  step: z.string(),
  counts: z.object({
    pages: z.number().int(),
    databases: z.number().int(),
    rows: z.number().int(),
    blocks: z.number().int(),
    files: z.number().int(),
    relations: z.number().int(),
  }),
  /** What could not be carried over: kind, how often, and up to 20 examples. */
  problems: z.array(
    z.object({
      kind: z.string(),
      count: z.number().int(),
      examples: z.array(z.object({ pageId: Id.nullable(), sourceUrl: z.string().nullable(), text: z.string() })),
    }),
  ),
  error: z.string().nullable(),
})
export type ImportRun = z.infer<typeof ImportRun>
export const StartImport = z.object({
  source: z.string().max(100),
  /** Access token for the source. Kept only for the run, encrypted. */
  token: z.string().min(1).max(1000),
  spaceId: Id,
  parentId: Id.nullable().default(null),
  /** Page or database ids or addresses in the source. Empty: everything the token can read. */
  roots: z.array(z.string().max(1000)).max(1000).default([]),
})
