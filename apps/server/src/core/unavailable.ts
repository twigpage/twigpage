/** Placeholder for a service that is not built yet. Every call fails with a clear message. */
export const unavailable = <T extends object>(name: string, known: Partial<T> = {}): T =>
  new Proxy(known as T, {
    get(target, key) {
      if (key in target) return target[key as keyof T]
      if (key === 'then') return undefined
      return () => {
        throw new Error(`${name}.${String(key)} is not implemented yet`)
      }
    },
  })
