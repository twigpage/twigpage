/** Outcome of the checks at the end of a run. */

export interface Check {
  name: string
  ok: boolean
  /** One sentence with numbers: what was compared. */
  detail: string
  problems: string[]
}

export class Results {
  readonly checks: Check[] = []

  add(name: string, detail: string, problems: string[]): void {
    const check = { name, ok: problems.length === 0, detail, problems }
    this.checks.push(check)
    console.log(`${check.ok ? '  ok  ' : '  FAIL'} ${name}: ${detail}`)
    for (const problem of problems.slice(0, 8)) console.log(`         ${problem.slice(0, 300)}`)
    if (problems.length > 8) console.log(`         and ${problems.length - 8} more`)
  }

  get ok(): boolean {
    return this.checks.every((check) => check.ok)
  }
}
