import { z } from 'zod'
import { Id, Timestamp } from './common.ts'

export const FileInfo = z.object({
  id: Id,
  pageId: Id,
  name: z.string(),
  mime: z.string(),
  sizeBytes: z.number().int(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  createdAt: Timestamp,
  /** Path with sign-in check: `/api/v1/files/<id>/<name>`. */
  url: z.string(),
  /** Value for blocks and properties: `tp-file:<id>`. */
  ref: z.string(),
})
export type FileInfo = z.infer<typeof FileInfo>
