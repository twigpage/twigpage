import { lstat, mkdir, realpath } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { keyFingerprint, localTarget, sftpTarget, type UploadTarget } from '@twigpage/publisher'
import type { PublishTarget } from '@twigpage/schema/api'
import { Client } from 'ssh2'
import { OutboundAllowList, OutboundError, resolveAllowed } from '../core/outbound.ts'

/**
 * Opening upload targets, checking them, and turning their failures into sentences a person can act on.
 */

/** A failure whose message is meant for the people who run the site. `retry`: a later attempt may work. */
export class PublishError extends Error {
  readonly retry: boolean
  constructor(message: string, retry = false) {
    super(message)
    this.name = 'PublishError'
    this.retry = retry
  }
}

/** In the error of a run that should have emptied the site. Such a run is always repeated. */
export const STILL_ONLINE = 'Files are still online although they should not be'

const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
])

/** SFTP status codes (draft-ietf-secsh-filexfer-02 and later). */
const SFTP_PERMISSION_DENIED = 3
const SFTP_FAILURE = 4
const SFTP_NO_CONNECTION = 6
const SFTP_CONNECTION_LOST = 7
const SFTP_NO_SPACE = 14
const SFTP_QUOTA_EXCEEDED = 15

/** Explains any failure of a target. Unknown failures keep their own message. */
export function explain(error: unknown): PublishError {
  if (error instanceof PublishError) return error
  // A refused internal address stays refused; a host that does not resolve may resolve later.
  if (error instanceof OutboundError) return new PublishError(error.message, error.code === 'dns')
  const e = (error ?? {}) as { message?: unknown; code?: unknown; level?: unknown }
  const message = typeof e.message === 'string' ? e.message : String(error)
  const code = e.code
  if (/shows the host key/.test(message))
    return new PublishError(
      `${message} The host key of the server has changed, or another server answers at this address. Nothing was sent. Compare the key with the one the server's operator gives, then enter the new one.`,
    )
  if (e.level === 'client-authentication' || /authentication methods failed/i.test(message))
    return new PublishError(
      "The server refused the sign-in with the site's key. Check the user name and that the site's public key is in the account's authorized_keys.",
    )
  if (code === 'ENOSPC' || code === 'EDQUOT' || code === SFTP_NO_SPACE || code === SFTP_QUOTA_EXCEEDED)
    return new PublishError('The target has no space left.')
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === SFTP_PERMISSION_DENIED)
    return new PublishError(
      `The target does not allow writing here (${message}). Check the folder and its permissions.`,
    )
  if (code === SFTP_FAILURE)
    return new PublishError(
      `The server refused to write (${message}). Often its disk is full, or the folder does not allow writing.`,
    )
  if (
    (typeof code === 'string' && NETWORK_CODES.has(code)) ||
    code === SFTP_NO_CONNECTION ||
    code === SFTP_CONNECTION_LOST ||
    e.level === 'client-timeout' ||
    e.level === 'client-socket' ||
    /timed out|connection was closed|not connected|no response|socket hang up|connection lost/i.test(message)
  )
    return new PublishError(`The target cannot be reached: ${message}.`.replace(/\.\.$/, '.'), true)
  return new PublishError(message)
}

export interface TargetAccess {
  /** `PUBLISH_FOLDER` of the configuration; empty when folder targets are not available. */
  folderRoot: string
  /** `OUTBOUND_ALLOW` of the configuration: SFTP servers in internal networks are refused unless listed there. */
  allow: readonly string[]
  /** Private key of the site, for SFTP. */
  privateKey: () => string
  connectTimeoutMs?: number
  operationTimeoutMs?: number
}

export async function openTarget(target: PublishTarget, access: TargetAccess): Promise<UploadTarget> {
  if (target.kind === 'folder') return folderTarget(access.folderRoot, target.path)
  try {
    return await sftpTarget({
      host: await reachableAddress(target.host, access.allow),
      port: target.port,
      username: target.username,
      privateKey: access.privateKey(),
      hostKeyFingerprint: target.hostKeyFingerprint,
      path: target.path,
      connectTimeoutMs: access.connectTimeoutMs ?? 20_000,
      operationTimeoutMs: access.operationTimeoutMs ?? 60_000,
    })
  } catch (error) {
    throw explain(error)
  }
}

/**
 * The address to connect to, checked like webhooks and imports: a site's target is entered by administrators, but must
 * not turn the server into a way to reach internal services. Connecting to the checked address (and not the name
 * again) keeps a changing DNS answer from slipping through; the host key check does not depend on the name.
 */
export async function reachableAddress(host: string, allow: readonly string[]): Promise<string> {
  return (await resolveAllowed(host, new OutboundAllowList(allow))).address
}

const cleanPath = (target: PublishTarget) => `${target.path.replace(/\/+$/, '').replace(/^\.\//, '')}/`

/** The same folder tree: the publishing folder of this server, or one account on one server. */
export function sameServer(a: PublishTarget, b: PublishTarget): boolean {
  if (a.kind === 'folder' || b.kind === 'folder') return a.kind === b.kind
  return a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port && a.username === b.username
}

/** The same place on the same server. Another host key does not make it another place. */
export const samePlace = (a: PublishTarget, b: PublishTarget): boolean =>
  sameServer(a, b) && cleanPath(a) === cleanPath(b)

/** The same place on the same server, or one folder inside the other, so that two sites would overwrite each other. */
export const overlaps = (a: PublishTarget, b: PublishTarget): boolean =>
  sameServer(a, b) && (cleanPath(a).startsWith(cleanPath(b)) || cleanPath(b).startsWith(cleanPath(a)))

const within = (root: string, path: string) => path === root || path.startsWith(root + sep)

/**
 * A folder below `PUBLISH_FOLDER`. Paths are checked by the publisher already; this also refuses symbolic links that
 * lead out of the folder, in the folders on the way and at the file itself, before anything is created or written.
 */
export async function folderTarget(root: string, path: string): Promise<UploadTarget> {
  if (!root) throw new PublishError('Folder targets are not available: PUBLISH_FOLDER is not set.')
  if (path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..'))
    throw new PublishError(`The folder ${path} is not allowed.`)
  let realRoot: string
  try {
    realRoot = await realpath(root)
  } catch (error) {
    throw new PublishError(`The publishing folder of the server is missing (${(error as Error).message}).`)
  }
  const siteFolder = join(realRoot, path)
  await safeMkdir(realRoot, siteFolder)
  const realSite = await realpath(siteFolder)
  if (!within(realRoot, realSite) || realSite === realRoot)
    throw new PublishError(`The folder ${path} leads outside the publishing folder.`)

  const inner = localTarget(realSite)
  /** Creates the folders of `relative` inside the site folder and refuses links on the way and at the file. */
  const check = async (relative: string) => {
    const full = join(realSite, relative)
    await safeMkdir(realSite, dirname(full))
    try {
      if ((await lstat(full)).isSymbolicLink())
        throw new PublishError(`Refused a symbolic link in the site folder: ${relative}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const guarded = async <T>(paths: string[], run: () => Promise<T>): Promise<T> => {
    try {
      for (const p of paths) await check(p)
      return await run()
    } catch (error) {
      throw explain(error)
    }
  }
  return {
    read: (p) => guarded([p], () => inner.read(p)),
    write: (p, content) => guarded([p], () => inner.write(p, content)),
    rename: (from, to) => guarded([from, to], () => inner.rename(from, to)),
    remove: (p) => guarded([p], () => inner.remove(p)),
    removeEmptyFolder: (p) => guarded([p], () => inner.removeEmptyFolder!(p)),
    close: () => inner.close(),
  }
}

/** `mkdir -p` that first makes sure the nearest existing folder lies inside `root`, so nothing is created elsewhere. */
async function safeMkdir(root: string, folder: string): Promise<void> {
  let existing = folder
  for (;;) {
    try {
      await lstat(existing)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      existing = dirname(existing)
    }
  }
  if (!within(root, await realpath(existing)))
    throw new PublishError(`Refused a folder that leads outside the publishing folder: ${folder}`)
  await mkdir(folder, { recursive: true })
  if (!within(root, await realpath(folder)))
    throw new PublishError(`Refused a folder that leads outside the publishing folder: ${folder}`)
}

/** Key type at the start of an SSH public key blob, e.g. `ssh-ed25519`. */
function keyType(blob: Buffer): string {
  if (blob.length < 4) return 'unknown'
  const length = blob.readUInt32BE(0)
  return blob.subarray(4, 4 + length).toString('latin1') || 'unknown'
}

/**
 * Connects only far enough to see the server's host key, then stops: no sign-in is tried. A person compares the result
 * with the fingerprint the server's operator gives (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`).
 */
export async function readHostKey(
  host: string,
  port: number,
  allow: readonly string[],
  timeoutMs = 15_000,
): Promise<{ fingerprint: string; keyType: string }> {
  let address: string
  try {
    address = await reachableAddress(host, allow)
  } catch (error) {
    throw explain(error)
  }
  return new Promise((resolve, reject) => {
    const client = new Client()
    let done = false
    const finish = (result: { fingerprint: string; keyType: string } | Error) => {
      if (done) return
      done = true
      client.end()
      if (result instanceof Error) reject(explain(result))
      else resolve(result)
    }
    client.on('error', (error) => finish(error))
    client.on('close', () =>
      finish(new PublishError('The server closed the connection before it showed a host key.', true)),
    )
    client.connect({
      host: address,
      port,
      username: 'twigpage-host-key-check',
      readyTimeout: timeoutMs,
      tryKeyboard: false,
      hostVerifier: (key: Buffer) => {
        finish({ fingerprint: keyFingerprint(key), keyType: keyType(key) })
        // Refusing ends the connection before any sign-in.
        return false
      },
    })
  })
}
