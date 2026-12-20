import type { Readable } from 'node:stream'
import { z } from 'zod'
import { ToolError } from '../api.ts'
import { anyId, pageId, type Tool, tool } from '../define.ts'

/** Larger files go through the HTTP API, where they are streamed instead of travelling as base64 in a message. */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024
const MAX_TEXT_BYTES = 100 * 1024
const MAX_IMAGE_BYTES = 1024 * 1024
const TEXT = /^(text\/|application\/(json|xml|yaml|x-yaml|javascript|csv)\b)|\+(json|xml)\b/
const IMAGE = /^image\/(png|jpeg|gif|webp)$/

async function read(stream: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    size += (chunk as Buffer).length
    if (size > limit) {
      stream.destroy()
      break
    }
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

export const getFile = tool({
  name: 'get_file',
  title: 'Read a file',
  description:
    'Shows a file attached to a page: name, type, size and address. Small text files (up to 100 KB) come with their text, small images (up to 1 MB) as an image. Larger files can be downloaded from the address with the same token.',
  readOnly: true,
  input: z.strictObject({ fileId: anyId('The file').describe('File id, or tp-file:<id> as it appears in Markdown.') }),
  async run(session, input) {
    const { info, stream } = await session.ctx.files.open(session.actor, input.fileId)
    const address = `${session.ctx.config.PUBLIC_URL}${info.url}`
    const head = `${info.name} (${info.mime}, ${info.sizeBytes} bytes) on page ${info.pageId}\nAddress: ${address}\nMarkdown reference: ${info.ref}`
    if (TEXT.test(info.mime) && info.sizeBytes <= MAX_TEXT_BYTES) {
      const text = (await read(await stream(), MAX_TEXT_BYTES)).toString('utf8')
      return `${head}\n\nContent:\n${text}`
    }
    if (IMAGE.test(info.mime) && info.sizeBytes <= MAX_IMAGE_BYTES) {
      const data = (await read(await stream(), MAX_IMAGE_BYTES)).toString('base64')
      return [
        { type: 'text', text: head },
        { type: 'image', data, mimeType: info.mime },
      ]
    }
    return `${head}\n\nThe content is not included (type or size). Download it with GET ${address} and the header "Authorization: Bearer <token>".`
  },
})

export const uploadFile = tool({
  name: 'upload_file',
  title: 'Upload a file to a page',
  description: `Stores a file (base64, up to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB) on a page and returns its reference for Markdown, for example ![Caption](tp-file:<id>) for images or ::file{src="tp-file:<id>" name="report.pdf"} for other files; add that to the page with edit_page. Larger files: POST /api/v1/pages/<pageId>/files as multipart/form-data with the same token.`,
  readOnly: false,
  input: z.strictObject({
    pageId: pageId('The page the file belongs to. You need edit rights there.'),
    name: z.string().trim().min(1).max(255).describe('File name with extension, for example diagram.png.'),
    contentBase64: z
      .string()
      .min(1)
      .max(Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 4),
    mime: z.string().max(200).optional().describe('Media type. The server checks the content itself.'),
  }),
  async run(session, input) {
    const body = Buffer.from(input.contentBase64, 'base64')
    if (body.length === 0) throw new ToolError('invalid_input', 'The content is empty or not valid base64.')
    if (body.length > MAX_UPLOAD_BYTES)
      throw new ToolError(
        'invalid_input',
        `The file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB. Upload it with POST /api/v1/pages/${input.pageId}/files (multipart/form-data) and your token.`,
      )
    const info = await session.ctx.files.store(session.actor, {
      pageId: input.pageId,
      name: input.name,
      mime: input.mime ?? 'application/octet-stream',
      body,
    })
    const markdown = info.mime.startsWith('image/')
      ? `![${info.name}](${info.ref})`
      : `::file{src="${info.ref}" name="${info.name}"}`
    return `Stored ${info.name} (${info.mime}, ${info.sizeBytes} bytes) as ${info.ref}.\nAdd it to the page with edit_page, for example: ${markdown}`
  },
})

export const FILE_TOOLS: Tool[] = [getFile, uploadFile]
