import { afterAll } from 'vitest'
import { createTestApp, type TestApp, type TestOptions } from '../harness.ts'
import { buildWorld, type Subject, type World } from './cases.ts'

/**
 * One world with the real services for all adapters of a test file: building it takes a while, and the adapters only
 * read or add things that the table does not look at.
 */
export function sharedWorld(options: TestOptions = {}, prepare?: (world: World) => Promise<void>) {
  let app: TestApp | undefined
  let world: Promise<World> | undefined
  afterAll(async () => {
    await app?.close()
  })
  return () =>
    (world ??= (async () => {
      app = await createTestApp(options)
      const built = await buildWorld(app)
      await prepare?.(built)
      return built
    })())
}

/** Headers that authenticate like the subject: its token, or its session with the CSRF token. */
export function authOf(subject: Subject): Record<string, string> {
  return subject.token
    ? { authorization: `Bearer ${subject.token}` }
    : { cookie: subject.user.cookie, 'x-csrf-token': subject.user.csrfToken }
}

/** Status of a request the adapters expect to be allowed or refused; anything else is a bug and fails the test. */
export function allowed(status: number): boolean {
  if (status >= 200 && status < 300) return true
  if ([401, 403, 404].includes(status)) return false
  throw new Error(`Unexpected status ${status}`)
}

/** Remembers one answer per subject, for adapters that read a whole list once and answer every case from it. */
export function perSubject<T>(load: (subject: Subject, world: World) => Promise<T>) {
  const cache = new Map<string, Promise<T>>()
  return (subject: Subject, world: World): Promise<T> => {
    let found = cache.get(subject.who)
    if (!found) {
      found = load(subject, world)
      cache.set(subject.who, found)
    }
    return found
  }
}
