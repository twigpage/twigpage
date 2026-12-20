import type { FileInfo } from '@twigpage/schema/api'
import { useSyncExternalStore } from 'react'
import * as Y from 'yjs'
import { ApiError } from '../../../api/errors.ts'
import { setUnsent } from '../../../lib/unsent.ts'
import { uploadToPage } from './upload.ts'
import { checkFile } from './validate.ts'

/**
 * Uploads in progress and failed uploads, by block id. BlockNote only knows that an upload runs; the blocks read
 * progress and errors from here. A failed upload keeps its file, so it can be tried again.
 */
export type UploadState =
  | { status: 'uploading'; progress: number; name: string }
  | { status: 'failed'; error: UploadError; name: string; file: File }

export type UploadError =
  { code: 'tooLarge'; maxBytes: number } | { code: 'empty' } | { code: 'api'; key: UploadErrorKey; message: string }

export type UploadErrorKey = 'tooLarge' | 'unsupportedType' | 'network' | 'forbidden' | 'generic'

const states = new Map<string, UploadState>()
const listeners = new Set<() => void>()
const emit = () => {
  for (const listener of listeners) listener()
}

function set(blockId: string, state: UploadState | null) {
  if (state) states.set(blockId, state)
  else states.delete(blockId)
  emit()
}

export function useUploadState(blockId: string): UploadState | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => states.get(blockId),
  )
}

export const clearUpload = (blockId: string) => set(blockId, null)

const API_KEYS: Partial<Record<ApiError['code'], UploadErrorKey>> = {
  too_large: 'tooLarge',
  unsupported_type: 'unsupportedType',
  network: 'network',
  forbidden: 'forbidden',
}

const errorOf = (error: unknown): UploadError => {
  if (error instanceof ApiError) return { code: 'api', key: API_KEYS[error.code] ?? 'generic', message: error.message }
  return { code: 'api', key: 'generic', message: error instanceof Error ? error.message : String(error) }
}

/** BlockNote writes an object result into the block as given, so the properties go under `props`. */
export type Uploader = (file: File, blockId?: string) => Promise<{ props: { url: string; name: string } }>

/** The content element of a block in the document, at any depth. */
function findBlock(parent: Y.XmlFragment, id: string): Y.XmlElement | null {
  for (const child of parent.toArray()) {
    if (!(child instanceof Y.XmlElement)) continue
    if (child.getAttribute('id') === id)
      return child.get(0) instanceof Y.XmlElement ? (child.get(0) as Y.XmlElement) : null
    const found = findBlock(child, id)
    if (found) return found
  }
  return null
}

/** Writes the result of an upload into the document itself, unless the editor has done it or the block is gone. */
export function finishUpload(fragment: Y.XmlFragment, blockId: string, props: { url: string; name: string }): void {
  const block = findBlock(fragment, blockId)
  if (!block || block.getAttribute('url')) return
  fragment.doc?.transact(() => {
    for (const [key, value] of Object.entries(props)) block.setAttribute(key, value)
  })
}

interface UploaderOptions {
  upload?: typeof uploadToPage
  /** The document that the page is in. It outlives the editor until the upload is done. */
  fragment?: Y.XmlFragment
  /** Called when an upload fails. The block only shows it while its page is open. */
  onFailed?(name: string): void
}

let uploads = 0

/**
 * The `uploadFile` option of the editor: checks, uploads with progress, and returns the block's new properties.
 * BlockNote swallows a rejected upload, so the failure is kept here for the block to show, with the file for a retry.
 * An upload goes on when the page is left; the file then goes into the document without the editor.
 */
export function createUploader(pageId: string, maxBytes: number, options: UploaderOptions = {}): Uploader {
  const { upload = uploadToPage, fragment, onFailed } = options
  return async (file, blockId) => {
    const id = blockId ?? ''
    const fail = (error: UploadError) => {
      if (id) set(id, { status: 'failed', error, name: file.name, file })
    }
    const problem = checkFile(file, maxBytes)
    if (problem) {
      fail(problem)
      throw new Error(`File rejected: ${problem.code}`)
    }
    if (id) set(id, { status: 'uploading', progress: 0, name: file.name })
    uploads += 1
    const unsentKey = `upload:${uploads}`
    setUnsent(unsentKey, { kind: 'upload', pageId, fate: 'sending' })
    try {
      const info: FileInfo = await upload(pageId, file, {
        onProgress: (progress) => {
          if (id) set(id, { status: 'uploading', progress, name: file.name })
        },
      })
      if (id) set(id, null)
      const props = { url: info.ref, name: info.name }
      // After the editor has written the result, if it is still there. Only then the document knows the file.
      setTimeout(() => {
        if (id && fragment) finishUpload(fragment, id, props)
        setUnsent(unsentKey, null)
      })
      return { props }
    } catch (error) {
      fail(errorOf(error))
      onFailed?.(file.name)
      setUnsent(unsentKey, null)
      throw error
    }
  }
}

/** For tests. */
export const uploadStates = states
