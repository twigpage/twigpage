import { parentPort } from 'node:worker_threads'
import { runTask, type Task, toTaskError } from './tasks.ts'

/**
 * Entry point of a document worker thread. Must stay loadable without a TypeScript compiler (Node strips the types
 * itself) and as its own esbuild entry point (`docs-worker.js` next to the server bundle).
 */
const port = parentPort
if (!port) throw new Error('docs/worker.ts must run in a worker thread')

port.on('message', ({ id, task }: { id: number; task: Task }) => {
  try {
    const result = runTask(task)
    const transfer = result instanceof Uint8Array ? [result.buffer as ArrayBuffer] : []
    port.postMessage({ id, result }, transfer)
  } catch (error) {
    port.postMessage({ id, error: toTaskError(error) })
  }
})
