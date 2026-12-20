import type { FileInfo } from '@twigpage/schema/api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { ApiError } from '../../../api/errors.ts'
import { session } from '../../../api/session.ts'
import { allUnsent } from '../../../lib/unsent.ts'
import { settle, uploadToPage } from '../files/upload.ts'
import { createUploader, finishUpload, uploadStates } from '../files/uploads.ts'
import { checkFile, formatBytes, isPdf } from '../files/validate.ts'
import { resolveFileUrl } from '../index.ts'

const info: FileInfo = {
  id: '0190a0a0-0000-7000-8000-000000000001',
  pageId: '0190a0a0-0000-7000-8000-000000000002',
  name: 'photo.png',
  mime: 'image/png',
  sizeBytes: 3,
  width: 1,
  height: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  url: '/api/v1/files/0190a0a0-0000-7000-8000-000000000001/photo.png',
  ref: 'tp-file:0190a0a0-0000-7000-8000-000000000001',
}
const file = (size: number, name = 'photo.png') => new File([new Uint8Array(size)], name, { type: 'image/png' })

describe('file checks', () => {
  it('rejects empty and too large files before uploading', () => {
    expect(checkFile({ size: 0 }, 100)).toEqual({ code: 'empty' })
    expect(checkFile({ size: 101 }, 100)).toEqual({ code: 'tooLarge', maxBytes: 100 })
    expect(checkFile({ size: 100 }, 100)).toBeNull()
  })

  it('formats sizes and recognises PDFs', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(25 * 1024 * 1024)).toBe('25 MB')
    expect(formatBytes(1536, 'de')).toBe('1,5 KB')
    expect(isPdf('Report.PDF')).toBe(true)
    expect(isPdf('/api/v1/files/x/a.pdf?download=1')).toBe(true)
    expect(isPdf('a.png', 'application/pdf')).toBe(true)
    expect(isPdf('a.png')).toBe(false)
  })

  it('resolves file references to the files API and leaves other addresses alone', async () => {
    await expect(resolveFileUrl(info.ref)).resolves.toBe(`/api/v1/files/${info.id}`)
    await expect(resolveFileUrl('https://example.com/a.png')).resolves.toBe('https://example.com/a.png')
  })
})

describe('upload answers', () => {
  it('reads file information and API errors', () => {
    expect(settle(201, JSON.stringify(info))).toEqual(info)
    const error = settle(415, JSON.stringify({ error: { code: 'unsupported_type', message: 'No.' } }))
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).code).toBe('unsupported_type')
  })

  it('falls back to the status code when a proxy answers with HTML', () => {
    expect((settle(413, '<html>') as ApiError).code).toBe('too_large')
    expect((settle(502, '<html>') as ApiError).code).toBe('internal')
    expect((settle(200, '{}') as ApiError).code).toBe('invalid_response')
  })
})

/** A stand-in for XMLHttpRequest that the test drives by hand. */
class FakeXhr {
  static last: FakeXhr | null = null
  method = ''
  url = ''
  headers: Record<string, string> = {}
  body: FormData | null = null
  status = 0
  responseText = ''
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
    onprogress: null,
  }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  constructor() {
    FakeXhr.last = this
  }
  open(method: string, url: string) {
    this.method = method
    this.url = url
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value
  }
  send(body: FormData) {
    this.body = body
  }
  abort() {
    this.onabort?.()
  }
}

describe('uploading', () => {
  beforeEach(() => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    session.setCsrfToken('token-1')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    session.setCsrfToken(null)
    uploadStates.clear()
  })

  it('posts the file with the CSRF token and reports progress', async () => {
    const progress: number[] = []
    const done = uploadToPage(info.pageId, file(3), { onProgress: (p) => progress.push(p) })
    const xhr = FakeXhr.last!
    expect(xhr.method).toBe('POST')
    expect(xhr.url).toBe(`/api/v1/pages/${info.pageId}/files`)
    expect(xhr.headers['x-csrf-token']).toBe('token-1')
    expect(xhr.body?.get('file')).toMatchObject({ name: 'photo.png' })
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 200 })
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 200, total: 200 })
    xhr.status = 201
    xhr.responseText = JSON.stringify(info)
    xhr.onload?.()
    await expect(done).resolves.toEqual(info)
    expect(progress).toEqual([0.25, 1])
  })

  it('turns network failures into API errors', async () => {
    const done = uploadToPage(info.pageId, file(3))
    FakeXhr.last!.onerror?.()
    await expect(done).rejects.toMatchObject({ code: 'network' })
  })
})

describe('upload state per block', () => {
  afterEach(() => uploadStates.clear())

  it('tracks progress and clears it when done, returning the block properties', async () => {
    let report: ((p: number) => void) | undefined
    let finish: ((value: FileInfo) => void) | undefined
    const upload = vi.fn(
      (_page: string, _file: File, options?: { onProgress?: (p: number) => void }) =>
        new Promise<FileInfo>((resolve) => {
          report = options?.onProgress
          finish = resolve
        }),
    )
    const uploader = createUploader(info.pageId, 1000, { upload })
    const done = uploader(file(3), 'block-1')
    expect(uploadStates.get('block-1')).toMatchObject({ status: 'uploading', progress: 0 })
    report?.(0.5)
    expect(uploadStates.get('block-1')).toMatchObject({ status: 'uploading', progress: 0.5 })
    finish?.(info)
    await expect(done).resolves.toEqual({ props: { url: info.ref, name: 'photo.png' } })
    expect(uploadStates.has('block-1')).toBe(false)
  })

  it('keeps the reason and the file when an upload fails, and never sends a too large file', async () => {
    const upload = vi.fn(() => Promise.reject(new ApiError('unsupported_type', 'No.', 415)))
    const uploader = createUploader(info.pageId, 10, { upload })
    await expect(uploader(file(11), 'big')).rejects.toThrow()
    expect(upload).not.toHaveBeenCalled()
    expect(uploadStates.get('big')).toMatchObject({ status: 'failed', error: { code: 'tooLarge', maxBytes: 10 } })
    await expect(uploader(file(3, 'x.exe'), 'bad')).rejects.toBeInstanceOf(ApiError)
    const failed = uploadStates.get('bad')
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'api', key: 'unsupportedType' } })
    expect(failed?.status === 'failed' && failed.file.name).toBe('x.exe')
  })
})

describe('an upload whose page is left', () => {
  /** A document with a picture block inside of another block, as the editor writes it. */
  function pageWithPicture() {
    const doc = new Y.Doc()
    const fragment = doc.getXmlFragment('page')
    const picture = new Y.XmlElement('image')
    const block = (id: string, ...children: Y.XmlElement[]) => {
      const container = new Y.XmlElement('blockContainer')
      container.setAttribute('id', id)
      container.insert(0, children)
      return container
    }
    const group = (...children: Y.XmlElement[]) => {
      const element = new Y.XmlElement('blockGroup')
      element.insert(0, children)
      return element
    }
    fragment.insert(0, [group(block('outer', new Y.XmlElement('paragraph'), group(block('pic', picture))))])
    return { fragment, picture }
  }
  const props = { url: info.ref, name: info.name }
  // An upload ends a moment after its answer; those of the tests above too.
  beforeEach(() => vi.waitFor(() => expect(allUnsent()).toEqual([])))

  it('puts the file into the document itself, once', () => {
    const { fragment, picture } = pageWithPicture()
    finishUpload(fragment, 'pic', props)
    expect(picture.getAttributes()).toMatchObject(props)
    let changes = 0
    fragment.doc?.on('update', () => changes++)
    finishUpload(fragment, 'pic', { url: 'tp-file:other', name: 'other' })
    finishUpload(fragment, 'deleted meanwhile', props)
    expect(changes).toBe(0)
  })

  it('counts as unsent until the document knows the file', async () => {
    const { fragment, picture } = pageWithPicture()
    const answer = Promise.withResolvers<FileInfo>()
    const uploader = createUploader(info.pageId, 1000, { upload: () => answer.promise, fragment })
    const done = uploader(file(3), 'pic')
    expect(allUnsent()).toMatchObject([{ kind: 'upload', pageId: info.pageId, fate: 'sending' }])
    answer.resolve(info)
    await done
    expect(allUnsent()).toHaveLength(1)
    await vi.waitFor(() => expect(allUnsent()).toEqual([]))
    expect(picture.getAttribute('url')).toBe(info.ref)
  })

  it('tells when it fails', async () => {
    const onFailed = vi.fn()
    const upload = () => Promise.reject(new ApiError('network', 'No answer', 0))
    const uploader = createUploader(info.pageId, 1000, { upload, onFailed })
    await expect(uploader(file(3), 'pic')).rejects.toThrow()
    expect(onFailed).toHaveBeenCalledWith('photo.png')
    expect(allUnsent()).toEqual([])
    uploadStates.clear()
  })
})
