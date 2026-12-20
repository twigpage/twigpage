import { type ChildProcess, fork } from 'node:child_process'
import { createServer, connect as netConnect, type Server, type Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import * as Y from 'yjs'
import type { TestApp } from '../../apps/server/test/harness.ts'

/** Shared pieces of the chaos tests: a cuttable TCP proxy, a server in its own process, Yjs helpers. */

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A TCP proxy whose connections can be cut, for a database or a server that is unreachable for a while. */
export async function tcpProxy(host: string, port: number) {
  const sockets = new Set<Socket>()
  let down = false
  const server: Server = createServer((client) => {
    if (down) return client.destroy()
    const upstream = netConnect(port, host)
    sockets.add(client).add(upstream)
    client.pipe(upstream).pipe(client)
    const end = () => {
      client.destroy()
      upstream.destroy()
      sockets.delete(client)
      sockets.delete(upstream)
    }
    client.on('error', end).on('close', end)
    upstream.on('error', end).on('close', end)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as { port: number }).port,
    get down() {
      return down
    },
    cut(value: boolean) {
      down = value
      if (value) for (const socket of sockets) socket.destroy()
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      }),
  }
}

const CHILD = fileURLToPath(new URL('./child-server.ts', import.meta.url))

export interface Child {
  child: ChildProcess
  url: string
  /** Sends a command (`autoVersions`, `rederive`, `memory`, `gc`) and waits for its answer. */
  call<T = unknown>(type: string): Promise<T>
}

/** The application in its own process, so that it can be killed. */
export async function startChild(
  config: object,
  port = 0,
  /** `output`: a file descriptor, or `ignore` where the child is expected to complain. */
  options: { execArgv?: string[]; output?: number | 'ignore' } = {},
): Promise<Child> {
  const output = options.output ?? 'inherit'
  const child = fork(CHILD, [], {
    execArgv: [...(options.execArgv ?? []), '--import', 'tsx'],
    env: { ...process.env, TWIGPAGE_CHILD_CONFIG: JSON.stringify(config), TWIGPAGE_CHILD_PORT: String(port) },
    stdio: ['ignore', output, output, 'ipc'],
  })
  const url = await new Promise<string>((resolve, reject) => {
    child.on('message', (message: { type: string; url?: string }) => {
      if (message.type === 'ready') resolve(message.url!)
    })
    child.on('exit', (code) => reject(new Error(`child exited with ${code}`)))
  })
  let ids = 0
  return {
    child,
    url,
    call<T>(type: string) {
      const id = ++ids
      return new Promise<T>((resolve, reject) => {
        const onMessage = (message: { id?: number; result?: T; error?: string }) => {
          if (message.id !== id) return
          child.off('message', onMessage)
          child.off('exit', onExit)
          if (message.error) reject(new Error(message.error))
          else resolve(message.result as T)
        }
        const onExit = () => {
          child.off('message', onMessage)
          reject(new Error('child exited'))
        }
        child.on('message', onMessage)
        child.once('exit', onExit)
        child.send({ type, id })
      })
    },
  }
}

export async function stopChild(server: Child, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): Promise<void> {
  if (server.child.exitCode !== null || server.child.signalCode !== null) return
  const exited = new Promise((resolve) => server.child.once('exit', resolve))
  server.child.kill(signal)
  await exited
}

/** The same application, reached at another address (a child process or a proxy). */
export const via = (app: TestApp, url: string): TestApp => ({ ...app, url }) as TestApp

/** Text of all text nodes, blocks separated by new lines. */
export function plainText(fragment: Y.XmlFragment): string {
  const parts: string[] = []
  const walk = (node: Y.XmlElement | Y.XmlText | Y.XmlFragment) => {
    if (node instanceof Y.XmlText)
      parts.push(
        node
          .toDelta()
          .map((d: { insert: unknown }) => (typeof d.insert === 'string' ? d.insert : ''))
          .join(''),
      )
    else for (const child of node.toArray()) walk(child as Y.XmlElement)
  }
  walk(fragment)
  return parts.join('\n')
}

export const stateText = (state: Uint8Array): string => {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, state)
  return plainText(doc.getXmlFragment('document'))
}

/** The block containers of a document, by id. */
export function containers(fragment: Y.XmlFragment): Map<string, Y.XmlElement> {
  const found = new Map<string, Y.XmlElement>()
  const walk = (node: Y.XmlElement | Y.XmlFragment) => {
    for (const child of node.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue
      if (child.nodeName === 'blockContainer') found.set(child.getAttribute('id') as string, child)
      walk(child)
    }
  }
  walk(fragment)
  return found
}

/** The text node of a paragraph block. */
export function textOfBlock(container: Y.XmlElement): Y.XmlText | null {
  const content = container.get(0)
  if (!(content instanceof Y.XmlElement)) return null
  const text = content.get(0)
  return text instanceof Y.XmlText ? text : null
}

export const count = (text: string, marker: string) => text.split(marker).length - 1

/** Small seeded random generator (mulberry32), so that a seed replays the same choices. */
export function generator(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!,
    chance: (p: number) => next() < p,
  }
}
