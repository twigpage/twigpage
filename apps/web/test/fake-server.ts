import type { Database, Row } from '@twigpage/schema/api'

/** Ids and values for tests of databases. */
export const DB = '00000000-0000-7000-8000-000000000001'
export const SPACE = '00000000-0000-7000-8000-000000000002'
export const ROW = '00000000-0000-7000-8000-000000000003'
export const VIEW = '00000000-0000-7000-8000-000000000004'
export const ME = '00000000-0000-7000-8000-000000000006'
export const at = (s: number) => new Date(Date.UTC(2030, 0, 1, 0, 0, s)).toISOString()
export const row = (properties: Row['properties'], updated = 0, title = 'Row'): Row => ({
  id: ROW,
  title,
  icon: null,
  cover: null,
  properties,
  createdAt: at(0),
  updatedAt: at(updated),
})
export const prop = (id: string, type: string, config: object = {}) =>
  ({ id, name: id, description: null, internal: false, type, config }) as Database['properties'][number]
export const database = (properties: Database['properties']): Database => ({
  id: DB,
  title: 'Db',
  icon: null,
  properties,
  views: [],
  defaultTemplateId: null,
  templates: [],
})

export interface Call {
  method: string
  /** Below `/api/v1`. */
  path: string
  /** What was sent; `bodyOf` reads it. */
  body: unknown
  csrf: string | null
  /** `Idempotency-Key` */
  key: string | null
  answer(status: number, body?: unknown): void
  /** The server is not reached, or its answer is lost. */
  fail(): void
}

/** The body of a request, as the test expects it to be. */
export const bodyOf = <T>(call: Call): T => call.body as T

/** Every request since `fakeServer()`. */
export const calls: Call[] = []
type Auto = (call: Call) => [number, unknown] | 'fail' | undefined
let auto: Auto = () => undefined
/** Answers at once if it returns something; otherwise the test answers. */
export const setAuto = (next: Auto) => {
  auto = next
}

/** Replaces `fetch`. */
export function fakeServer() {
  calls.length = 0
  auto = () => undefined
  globalThis.fetch = ((url: string, init: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const headers = init.headers as Record<string, string>
      const call: Call = {
        method: init.method ?? 'GET',
        path: String(url).replace('/api/v1', ''),
        body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
        csrf: headers['x-csrf-token'] ?? null,
        key: headers['idempotency-key'] ?? null,
        answer: (status, data) =>
          resolve({
            ok: status < 400,
            status,
            statusText: '',
            json: async () => structuredClone(data ?? {}),
          } as Response),
        fail: () => reject(new TypeError('Failed to fetch')),
      }
      calls.push(call)
      const now = auto(call)
      if (now === 'fail') call.fail()
      else if (now) call.answer(...now)
    })) as typeof fetch
}

/** Whether the browser would ask before the tab is closed. */
export const beforeUnloadAsks = () => {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}
