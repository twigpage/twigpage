import { parseArgs } from 'node:util'

/** Settings of a run. Everything about the installation comes from the environment, see `run.ts`. */

const { values: args } = parseArgs({
  options: {
    duration: { type: 'string', default: '600' },
    seed: { type: 'string' },
    agents: { type: 'string', default: '5' },
    /** How often the app is killed right after "Saved", after everything else. */
    kills: { type: 'string' },
    out: { type: 'string' },
    /** Leave out faults, for example `--without kill,database`. */
    without: { type: 'string', default: '' },
    headed: { type: 'boolean', default: false },
  },
})

const env = (name: string): string | null => process.env[name]?.trim() || null
const url = env('SOAK_URL')
if (!url) throw new Error('Set SOAK_URL to the address of the installation. See the comment at the top of run.ts.')

const duration = /^(\d+(?:\.\d+)?)(s|m)?$/.exec(args.duration)
if (!duration) throw new Error(`Bad duration "${args.duration}": use seconds, or minutes with "m".`)
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)

/** Limits for the 95th percentile, in ms. `SOAK_LIMITS_MS=key=500,edit=2000` changes single ones, for a slow machine. */
const limits = { key: 300, edit: 1000, seen: 1500 }
for (const part of (env('SOAK_LIMITS_MS') ?? '').split(',').filter(Boolean)) {
  const [name, value] = part.split('=').map((text) => text.trim())
  if (!name || !(name in limits) || !(Number(value) > 0))
    throw new Error(`Bad SOAK_LIMITS_MS "${part}": use ${Object.keys(limits).join(', ')} with a number of ms.`)
  limits[name as keyof typeof limits] = Number(value)
}

export const config = {
  limits,
  url: url.replace(/\/+$/, ''),
  durationMs: Number(duration[1]) * (duration[2] === 'm' ? 60_000 : 1000),
  seed: args.seed ? Number(args.seed) : Math.floor(Math.random() * 1_000_000),
  agents: Number(args.agents),
  kills: args.kills ? Number(args.kills) : null,
  out: args.out ?? new URL(`../../test-results/soak-${stamp}`, import.meta.url).pathname,
  without: new Set(args.without.split(',').filter(Boolean)),
  headless: !args.headed,
  chromium: env('CHROMIUM_PATH'),
  signInModule: env('SOAK_SIGN_IN') ?? new URL('./sign-in.ts', import.meta.url).pathname,
  commands: {
    killApp: env('SOAK_KILL_APP'),
    startApp: env('SOAK_START_APP'),
    restartDatabase: env('SOAK_RESTART_DATABASE'),
    restartStorage: env('SOAK_RESTART_STORAGE'),
    appMemory: env('SOAK_APP_MEMORY'),
    appLog: env('SOAK_APP_LOG'),
    sql: env('SOAK_SQL'),
  },
  webhook: { url: env('SOAK_WEBHOOK_URL'), port: Number(env('SOAK_WEBHOOK_PORT') ?? 3190) },
  mailUrl: env('SOAK_MAIL_URL'),
}

/** Short runs leave less time for each step. */
export const short = config.durationMs < 180_000
