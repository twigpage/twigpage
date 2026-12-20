import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  NoSuchKey,
  S3Client,
} from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import type { Config } from '../config.ts'
import { chunks } from '../core/lists.ts'

export interface StoredObject {
  key: string
  /** When it was written. For a file that was uploaded in parts this can be the start of the upload. */
  modified: Date
}

/** Where file contents live. Knows nothing about pages or permissions. */
export interface ObjectStorage {
  prepare(): Promise<void>
  put(key: string, body: Readable | Buffer, options: { mime: string }): Promise<void>
  /** Throws if the object does not exist. `range` as in the HTTP header, for video. */
  get(key: string, range?: { start: number; end?: number }): Promise<Readable>
  delete(keys: readonly string[]): Promise<void>
  /**
   * All objects whose key starts with `prefix`, in portions of at most `size` (and at most 1,000). Uploads that have not
   * finished are not among them.
   */
  list(prefix: string, size?: number): AsyncIterable<StoredObject[]>
}

export class S3Storage implements ObjectStorage {
  readonly #client: S3Client
  readonly #bucket: string
  constructor(config: Config) {
    this.#bucket = config.S3_BUCKET
    this.#client = new S3Client({
      endpoint: config.S3_ENDPOINT,
      region: config.S3_REGION,
      forcePathStyle: config.S3_FORCE_PATH_STYLE,
      credentials: { accessKeyId: config.S3_ACCESS_KEY, secretAccessKey: config.S3_SECRET_KEY },
    })
  }

  async prepare(): Promise<void> {
    try {
      await this.#client.send(new HeadBucketCommand({ Bucket: this.#bucket }))
    } catch {
      await this.#client.send(new CreateBucketCommand({ Bucket: this.#bucket }))
    }
  }

  async put(key: string, body: Readable | Buffer, { mime }: { mime: string }): Promise<void> {
    await new Upload({
      client: this.#client,
      params: { Bucket: this.#bucket, Key: key, Body: body, ContentType: mime },
    }).done()
  }

  async get(key: string, range?: { start: number; end?: number }): Promise<Readable> {
    try {
      const result = await this.#client.send(
        new GetObjectCommand({
          Bucket: this.#bucket,
          Key: key,
          ...(range ? { Range: `bytes=${range.start}-${range.end ?? ''}` } : {}),
        }),
      )
      return result.Body as Readable
    } catch (error) {
      if (error instanceof NoSuchKey) throw new Error(`File is missing in storage: ${key}`, { cause: error })
      throw error
    }
  }

  async delete(keys: readonly string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 1000) {
      const Objects = keys.slice(i, i + 1000).map((Key) => ({ Key }))
      const result = await this.#client.send(
        new DeleteObjectsCommand({ Bucket: this.#bucket, Delete: { Objects, Quiet: true } }),
      )
      if (result.Errors?.length)
        throw new Error(`Could not delete ${result.Errors.length} files: ${result.Errors[0]?.Message}`)
    }
  }

  async *list(prefix: string, size = 1000): AsyncGenerator<StoredObject[]> {
    let token: string | undefined
    do {
      const page = await this.#client.send(
        new ListObjectsV2Command({ Bucket: this.#bucket, Prefix: prefix, MaxKeys: size, ContinuationToken: token }),
      )
      yield (page.Contents ?? []).flatMap(({ Key, LastModified }) =>
        Key && LastModified ? [{ key: Key, modified: LastModified }] : [],
      )
      token = page.IsTruncated ? page.NextContinuationToken : undefined
    } while (token)
  }
}

/** For tests that are not about storage. */
export class MemoryStorage implements ObjectStorage {
  readonly objects = new Map<string, Buffer>()
  readonly modified = new Map<string, Date>()
  async prepare(): Promise<void> {}
  async put(key: string, body: Readable | Buffer): Promise<void> {
    this.objects.set(key, Buffer.isBuffer(body) ? body : await buffer(body))
    this.modified.set(key, new Date())
  }
  async get(key: string, range?: { start: number; end?: number }): Promise<Readable> {
    const data = this.objects.get(key)
    if (!data) throw new Error(`File is missing in storage: ${key}`)
    return Readable.from([
      range ? data.subarray(range.start, range.end === undefined ? undefined : range.end + 1) : data,
    ])
  }
  async delete(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      this.objects.delete(key)
      this.modified.delete(key)
    }
  }
  async *list(prefix: string, size = 1000): AsyncGenerator<StoredObject[]> {
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix))
    for (const part of chunks(keys, size))
      yield part.map((key) => ({ key, modified: this.modified.get(key) ?? new Date() }))
  }
}
