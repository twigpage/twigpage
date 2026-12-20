import { ErrorBody, type ErrorCode, FileInfo } from '@twigpage/schema/api'
import { API_BASE, withCurrentToken } from '../../../api/client.ts'
import { ApiError } from '../../../api/errors.ts'
import { session } from '../../../api/session.ts'

export interface UploadOptions {
  onProgress?: (fraction: number) => void
  signal?: AbortSignal
}

/**
 * Sends a file to `POST /pages/:id/files`. Uses XMLHttpRequest because fetch cannot report upload progress. Errors
 * become `ApiError`s like those of the API client, so screens can show the same messages.
 */
export function uploadToPage(pageId: string, file: File, options: UploadOptions = {}): Promise<FileInfo> {
  return withCurrentToken(() => sendFile(pageId, file, options))
}

function sendFile(pageId: string, file: File, options: UploadOptions): Promise<FileInfo> {
  return new Promise<FileInfo | ApiError>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${API_BASE}/pages/${encodeURIComponent(pageId)}/files`)
    xhr.setRequestHeader('accept', 'application/json')
    if (session.csrfToken) xhr.setRequestHeader('x-csrf-token', session.csrfToken)
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) options.onProgress?.(Math.min(1, event.loaded / event.total))
    }
    xhr.onload = () => resolve(settle(xhr.status, xhr.responseText))
    xhr.onerror = () => reject(new ApiError('network', 'The server could not be reached.', 0))
    xhr.onabort = () => reject(new DOMException('The upload was cancelled.', 'AbortError'))
    options.signal?.addEventListener('abort', () => xhr.abort(), { once: true })
    const form = new FormData()
    form.set('file', file, file.name)
    xhr.send(form)
  }).then((value) => {
    if (value instanceof ApiError) throw value
    return value
  })
}

/** Turns the answer into file information or an error. Exported for tests. */
export function settle(status: number, text: string): FileInfo | ApiError {
  let parsed: unknown = null
  try {
    parsed = JSON.parse(text)
  } catch {
    // Proxies answer errors with HTML; the status code is enough then.
  }
  if (status >= 200 && status < 300) {
    const info = FileInfo.safeParse(parsed)
    if (info.success) return info.data
    return new ApiError('invalid_response', 'The server sent an unexpected answer.', status)
  }
  const error = ErrorBody.safeParse(parsed)
  const body = error.success ? error.data.error : null
  const code: ErrorCode = body?.code ?? fallbackCode(status)
  if (code === 'unauthenticated') session.expired()
  return new ApiError(code, body?.message ?? `Upload failed (${status}).`, status, body?.details)
}

function fallbackCode(status: number): ErrorCode {
  if (status === 401) return 'unauthenticated'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 413) return 'too_large'
  if (status === 429) return 'rate_limited'
  if (status >= 400 && status < 500) return 'bad_request'
  return 'internal'
}
