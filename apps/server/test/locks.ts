import pg from 'pg'
import type { TestApp } from './harness.ts'

async function connect(app: TestApp): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: app.config.DATABASE_URL })
  await client.connect()
  return client
}

/** Runs statements in a transaction outside the application, and keeps it open until the returned function is called. */
export async function underWay(app: TestApp, ...statements: [text: string, values?: unknown[]][]) {
  const client = await connect(app)
  await client.query('begin')
  for (const [text, values] of statements) await client.query(text, values)
  return async () => {
    await client.query('commit')
    await client.end()
  }
}

/** Until at least `count` transactions of the application wait for a lock. */
export async function waitForLocks(app: TestApp, count = 1): Promise<void> {
  const client = await connect(app)
  try {
    for (let i = 0; i < 500; i++) {
      const { rows } = await client.query(
        `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
      )
      if (rows[0].n >= count) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('Nobody waits for a lock')
  } finally {
    await client.end()
  }
}
