import { timingSafeEqual } from 'node:crypto'
import { posix } from 'node:path'
import ssh2, { type Connection, type SFTPWrapper } from 'ssh2'
import { keyFingerprint } from '../src/upload/sftp.ts'

const { Server, utils } = ssh2
const { OPEN_MODE, STATUS_CODE } = utils.sftp

export interface MemorySftpServer {
  port: number
  hostFingerprint: string
  files: Map<string, Buffer>
  folders: Set<string>
  /** Requests seen, e.g. `RENAME /srv/a`, `POSIX_RENAME /srv/a`. */
  log: string[]
  /** Allows another key from now on, as when somebody puts it into `authorized_keys`. */
  authorize(publicKey: string): void
  close(): Promise<void>
}

interface Options {
  /** Public key (authorized_keys line) allowed to log in. */
  authorizedKey: string
  /** Advertise and handle `posix-rename@openssh.com`, like OpenSSH does. */
  posixRename: boolean
  root?: string
}

/** Version packet of a server that offers the posix-rename extension. */
function versionWithPosixRename(): Buffer {
  const name = Buffer.from('posix-rename@openssh.com')
  const value = Buffer.from('1')
  const body = Buffer.alloc(1 + 4 + 4 + name.length + 4 + value.length)
  let p = 0
  body[p++] = 2 // SSH_FXP_VERSION
  body.writeUInt32BE(3, p)
  p += 4
  body.writeUInt32BE(name.length, p)
  p += 4
  name.copy(body, p)
  p += name.length
  body.writeUInt32BE(value.length, p)
  p += 4
  value.copy(body, p)
  const packet = Buffer.alloc(4 + body.length)
  packet.writeUInt32BE(body.length, 0)
  body.copy(packet, 4)
  return packet
}

const PLAIN_VERSION = Buffer.from([0, 0, 0, 5, 2, 0, 0, 0, 3])

/**
 * Patches one SFTP session so its version packet lists posix-rename. ssh2's server always sends a version packet
 * without extensions; this reaches into its internals, which is acceptable for a test double only.
 */
function advertisePosixRename(sftp: SFTPWrapper): void {
  const internals = sftp as unknown as { _protocol: { channelData(id: number, data: Buffer): void } }
  const protocol = internals._protocol
  const original = protocol.channelData.bind(protocol)
  protocol.channelData = (id, data) => original(id, data.equals(PLAIN_VERSION) ? versionWithPosixRename() : data)
}

/** An SFTP server in this process with files in memory. Only public-key logins with the one key are accepted. */
export async function startSftpServer(options: Options): Promise<MemorySftpServer> {
  const root = options.root ?? '/srv'
  const hostKey = utils.generateKeyPairSync('ed25519')
  const hostParsed = utils.parseKey(hostKey.private)
  if (hostParsed instanceof Error || Array.isArray(hostParsed)) throw new Error('host key')
  const parse = (publicKey: string) => {
    const key = utils.parseKey(publicKey)
    if (key instanceof Error || Array.isArray(key)) throw new Error('authorized key')
    return key
  }
  let allowed = parse(options.authorizedKey)
  const files = new Map<string, Buffer>()
  const folders = new Set<string>(['/', root])
  const log: string[] = []
  const connections = new Set<Connection>()

  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    connections.add(client)
    client.on('close', () => connections.delete(client))
    client.on('error', () => {})
    client.on('authentication', (ctx) => {
      if (ctx.method !== 'publickey') return ctx.reject(['publickey'])
      const same =
        ctx.key.algo === allowed.type && timingSafeEqual(Buffer.from(ctx.key.data), Buffer.from(allowed.getPublicSSH()))
      if (!same) return ctx.reject(['publickey'])
      if (ctx.signature && ctx.blob && allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true)
        return ctx.reject()
      ctx.accept()
    })
    client.on('ready', () => {
      // ssh2 has this method on server connections too; its type definitions only list it for the client.
      ;(client as unknown as { setNoDelay(on: boolean): void }).setNoDelay(true)
      client.on('session', (accept) => {
        const session = accept()
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp()
          if (options.posixRename) advertisePosixRename(sftp)
          serve(sftp)
        })
      })
    })
  })

  function serve(sftp: SFTPWrapper): void {
    const handles = new Map<number, { path: string; write: boolean }>()
    let nextHandle = 1
    const handleBuffer = (n: number) => {
      const b = Buffer.alloc(4)
      b.writeUInt32BE(n)
      return b
    }
    const handleOf = (b: Buffer) => (b.length === 4 ? handles.get(b.readUInt32BE()) : undefined)
    const exists = (path: string) => files.has(path) || folders.has(path)

    sftp.on('OPEN', (id, filename, flags) => {
      const path = posix.normalize(filename)
      const write = (flags & OPEN_MODE.WRITE) !== 0
      if (write) {
        if (!folders.has(posix.dirname(path))) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
        if (flags & OPEN_MODE.TRUNC || !files.has(path)) files.set(path, Buffer.alloc(0))
      } else if (!files.has(path)) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
      const n = nextHandle++
      handles.set(n, { path, write })
      sftp.handle(id, handleBuffer(n))
    })
    sftp.on('WRITE', (id, handle, offset, data) => {
      const open = handleOf(handle)
      if (!open?.write) return sftp.status(id, STATUS_CODE.FAILURE)
      const current = files.get(open.path) ?? Buffer.alloc(0)
      const next = Buffer.alloc(Math.max(current.length, offset + data.length))
      current.copy(next)
      data.copy(next, offset)
      files.set(open.path, next)
      sftp.status(id, STATUS_CODE.OK)
    })
    sftp.on('READ', (id, handle, offset, length) => {
      const open = handleOf(handle)
      const content = open && files.get(open.path)
      if (!content) return sftp.status(id, STATUS_CODE.FAILURE)
      if (offset >= content.length) return sftp.status(id, STATUS_CODE.EOF)
      sftp.data(id, content.subarray(offset, offset + length))
    })
    sftp.on('FSTAT', (id, handle) => {
      const open = handleOf(handle)
      const content = open && files.get(open.path)
      if (!content) return sftp.status(id, STATUS_CODE.FAILURE)
      sftp.attrs(id, { mode: 0o100644, size: content.length, uid: 0, gid: 0, atime: 0, mtime: 0 })
    })
    sftp.on('CLOSE', (id, handle) => {
      const open = handleOf(handle)
      if (!open) return sftp.status(id, STATUS_CODE.FAILURE)
      handles.delete(handle.readUInt32BE())
      sftp.status(id, STATUS_CODE.OK)
    })
    const stat = (id: number, path: string) => {
      const normal = posix.normalize(path)
      if (folders.has(normal)) return sftp.attrs(id, { mode: 0o040755, size: 0, uid: 0, gid: 0, atime: 0, mtime: 0 })
      const content = files.get(normal)
      if (!content) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
      sftp.attrs(id, { mode: 0o100644, size: content.length, uid: 0, gid: 0, atime: 0, mtime: 0 })
    }
    sftp.on('STAT', stat)
    sftp.on('LSTAT', stat)
    sftp.on('MKDIR', (id, path) => {
      const normal = posix.normalize(path)
      log.push(`MKDIR ${normal}`)
      if (exists(normal) || !folders.has(posix.dirname(normal))) return sftp.status(id, STATUS_CODE.FAILURE)
      folders.add(normal)
      sftp.status(id, STATUS_CODE.OK)
    })
    sftp.on('RMDIR', (id, path) => {
      const normal = posix.normalize(path)
      log.push(`RMDIR ${normal}`)
      if (!folders.has(normal)) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
      // Like a real server: a folder that holds something is not removed.
      if ([...files.keys(), ...folders].some((name) => name.startsWith(`${normal}/`)))
        return sftp.status(id, STATUS_CODE.FAILURE)
      folders.delete(normal)
      sftp.status(id, STATUS_CODE.OK)
    })
    sftp.on('REMOVE', (id, path) => {
      const normal = posix.normalize(path)
      log.push(`REMOVE ${normal}`)
      if (!files.delete(normal)) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
      sftp.status(id, STATUS_CODE.OK)
    })
    const move = (from: string, to: string) => {
      files.set(to, files.get(from)!)
      files.delete(from)
    }
    sftp.on('RENAME', (id, from, to) => {
      const source = posix.normalize(from)
      const target = posix.normalize(to)
      log.push(`RENAME ${target}`)
      // Plain SFTP (version 3) refuses to replace an existing file.
      if (!files.has(source) || exists(target)) return sftp.status(id, STATUS_CODE.FAILURE)
      move(source, target)
      sftp.status(id, STATUS_CODE.OK)
    })
    sftp.on('EXTENDED', (id, name, data) => {
      if (name !== 'posix-rename@openssh.com' || !options.posixRename || !data)
        return sftp.status(id, STATUS_CODE.OP_UNSUPPORTED)
      const fromLength = data.readUInt32BE(0)
      const source = posix.normalize(data.subarray(4, 4 + fromLength).toString())
      const toLength = data.readUInt32BE(4 + fromLength)
      const target = posix.normalize(data.subarray(8 + fromLength, 8 + fromLength + toLength).toString())
      log.push(`POSIX_RENAME ${target}`)
      if (!files.has(source)) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
      move(source, target)
      sftp.status(id, STATUS_CODE.OK)
    })
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return {
    port: address.port,
    hostFingerprint: keyFingerprint(hostParsed.getPublicSSH()),
    files,
    folders,
    log,
    authorize(publicKey) {
      allowed = parse(publicKey)
    },
    async close() {
      for (const connection of connections) connection.end()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
