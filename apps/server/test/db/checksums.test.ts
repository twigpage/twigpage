import { describe, expect, it } from 'vitest'
import { currentChecksums, listedChecksums } from '../../src/dev/migration-checksums.ts'

const ADD = 'pnpm --filter @twigpage/server run checksums'

describe('published migrations', () => {
  it('are never changed or removed, and every migration file is listed', async () => {
    const listed = await listedChecksums()
    const current = await currentChecksums()
    const problems = [
      ...Object.keys(listed)
        .filter((name) => !(name in current))
        .map((name) => `${name} was published and is gone. Put it back as it was.`),
      ...Object.keys(listed)
        .filter((name) => name in current && current[name] !== listed[name])
        .map(
          (name) =>
            `${name} was published and has changed. Installations have applied it already and never run it again: ` +
            'put it back as it was and write a new migration with the change.',
        ),
      ...Object.keys(current)
        .filter((name) => !(name in listed))
        .map((name) => `${name} is not listed in migrations/checksums.json. Once it is final, run: ${ADD}`),
    ]
    expect(problems, problems.join('\n')).toEqual([])
  })
})
