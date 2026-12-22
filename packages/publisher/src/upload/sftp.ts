import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import ssh2, { type SFTPWrapper } from 'ssh2'
import { checkRelativePath, type UploadTarget, withTimeout } from './target.ts'

// ssh2 is a CommonJS package: its named exports are only reachable through the default export.
const { Client } = ssh2

export interface SftpOptions {
  host: string
  port?: number
  username: string
  /** Private key in OpenSSH or PEM format. Passwords and keyboard-interactive logins are never tried. */
  privateKey: string
  /** `SHA256:…` as shown by `ssh-keygen -lf`. The connection is refused if the server shows another key. */
  hostKeyFingerprint: string
  /** Site folder on the server, absolute or relative to the login folder. */
  path: string
  /** Time for connecting and logging in. Default 20 s. */
  connectTimeoutMs?: number
  /** Time for each single file operation. Default 60 s. */
  operationTimeoutMs?: number
}

/** `SHA256:` fingerprint of a raw SSH public key blob, in the form `ssh-keygen -lf` prints. */
export const keyFingerprint = (blob: Uint8Array): string =>
  `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`

/** Connects to the server and opens SFTP. Rejects on a wrong host key, a refused key or a timeout. */
export async function sftpTarget(options: SftpOptions): Promise<UploadTarget> {
  const client = new Client()
  const timeout = options.operationTimeoutMs ?? 60_000
  let shownKey: string | null = null
  const ready = new Promise<void>((resolve, reject) => {
    client.once('ready', () => resolve())
    // Kept for the whole connection: ssh2 may report more errors after the first, e.g. while closing.
    client.on('error', reject)
    client.once('close', () => reject(new Error('The SFTP connection was closed.')))
  })
  client.connect({
    host: options.host,
    port: options.port ?? 22,
    username: options.username,
    privateKey: options.privateKey,
    tryKeyboard: false,
    readyTimeout: options.connectTimeoutMs ?? 20_000,
    hostVerifier: (key: Buffer) => {
      shownKey = keyFingerprint(key)
      return shownKey === options.hostKeyFingerprint
    },
  })
  try {
    await withTimeout(ready, (options.connectTimeoutMs ?? 20_000) + 5_000, 'Connecting')
  } catch (error) {
    client.end()
    if (shownKey && shownKey !== options.hostKeyFingerprint)
      throw new Error(`The server shows the host key ${shownKey}, not the configured ${options.hostKeyFingerprint}.`)
    throw error
  }
  // Many small request-reply round trips: waiting to batch packets would add a delay to each of them.
  client.setNoDelay(true)
  let sftp: SFTPWrapper
  try {
    sftp = await withTimeout(
      new Promise<SFTPWrapper>((resolve, reject) => client.sftp((error, s) => (error ? reject(error) : resolve(s)))),
      timeout,
      'Opening SFTP',
    )
  } catch (error) {
    client.end()
    throw error
  }

  const full = (path: string) => posix.join(options.path, checkRelativePath(path))
  const call = <T>(what: string, run: (done: (error: Error | null | undefined, value?: T) => void) => void) =>
    withTimeout(
      new Promise<T>((resolve, reject) => run((error, value) => (error ? reject(error) : resolve(value as T)))),
      timeout,
      what,
    )
  const isMissing = (error: unknown) => (error as { code?: number })?.code === 2

  // Folders known to exist, so each one is created at most once per run.
  const folders = new Set<string>()
  async function ensureFolder(folder: string): Promise<void> {
    if (folder === '.' || folder === '/' || folder === '' || folders.has(folder)) return
    await ensureFolder(posix.dirname(folder))
    try {
      await call<void>(`Creating ${folder}`, (done) => sftp.mkdir(folder, (error) => done(error)))
    } catch (error) {
      // Already there (servers report this differently); anything else shows up on the following write.
      const stats = await call<{ isDirectory(): boolean }>(`Checking ${folder}`, (done) =>
        sftp.stat(folder, done),
      ).catch(() => null)
      if (!stats?.isDirectory()) throw error
    }
    folders.add(folder)
  }

  let posixRename = true
  return {
    async read(path) {
      try {
        const buffer = await call<Buffer>(`Reading ${path}`, (done) => sftp.readFile(full(path), done))
        return new Uint8Array(buffer)
      } catch (error) {
        if (isMissing(error)) return null
        throw error
      }
    },
    async write(path, content) {
      const target = full(path)
      await ensureFolder(posix.dirname(target))
      await call<void>(`Writing ${path}`, (done) =>
        sftp.writeFile(target, Buffer.from(content), (error) => done(error)),
      )
    },
    async rename(from, to) {
      const source = full(from)
      const target = full(to)
      await ensureFolder(posix.dirname(target))
      if (posixRename) {
        try {
          await call<void>(`Renaming ${to}`, (done) => sftp.ext_openssh_rename(source, target, (error) => done(error)))
          return
        } catch (error) {
          // Servers without the OpenSSH extension: fall back to the plain SFTP rename below.
          // ssh2 throws when the server did not offer it; a server may also answer OP_UNSUPPORTED (8).
          const unsupported =
            (error as { code?: number })?.code === 8 ||
            /does not support|unsupported/i.test(String((error as Error)?.message))
          if (!unsupported) throw error
          posixRename = false
        }
      }
      // Plain SFTP rename does not replace an existing file: remove it first. Visitors may see a missing file for
      // that moment, which is why the extension is preferred.
      await call<void>(`Removing ${to}`, (done) => sftp.unlink(target, (error) => done(error))).catch((error) => {
        if (!isMissing(error)) throw error
      })
      await call<void>(`Renaming ${to}`, (done) => sftp.rename(source, target, (error) => done(error)))
    },
    async remove(path) {
      await call<void>(`Removing ${path}`, (done) => sftp.unlink(full(path), (error) => done(error))).catch((error) => {
        if (!isMissing(error)) throw error
      })
    },
    async removeEmptyFolder(path) {
      const folder = full(path)
      try {
        await call<void>(`Removing the folder ${path}`, (done) => sftp.rmdir(folder, (error) => done(error)))
        // Gone: a later write into it has to create it again.
        for (const known of folders) if (known === folder || known.startsWith(`${folder}/`)) folders.delete(known)
      } catch (error) {
        // The server's answer (not empty, missing, not allowed) leaves the folder there. A connection that is gone
        // or does not answer has no such status and stops the run like every other step.
        if (typeof (error as { code?: unknown })?.code !== 'number') throw error
      }
    },
    async close() {
      sftp.end()
      client.end()
    },
  }
}
