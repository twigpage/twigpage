import { spawn } from 'node:child_process'

function start(line: string, ms: number) {
  const child = spawn(line, { shell: true, timeout: ms })
  const done = new Promise<string>((resolve, reject) => {
    const out: Buffer[] = []
    const errors: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => errors.push(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out).toString('utf8'))
      else reject(new Error(`"${line}" ended with ${code}: ${Buffer.concat(errors).toString('utf8').slice(-500)}`))
    })
    child.stdin.on('error', () => {})
  })
  return { child, done }
}

/** Runs a shell command from the settings and gives its output. Throws when it fails. */
export function command(line: string, input?: string, ms = 180_000): Promise<string> {
  const { child, done } = start(line, ms)
  child.stdin.end(input ?? '')
  return done
}

/** Starts the shell now and the command at `go`, so that at the right moment there is nothing left to load. */
export function prepared(line: string) {
  const { child, done } = start(`read -r go && { ${line}\n}`, 600_000)
  // Without `go` the shell ends with an error, which is what `cancel` is for.
  done.catch(() => {})
  return {
    go(): Promise<string> {
      child.stdin.end('go\n')
      return done
    },
    cancel: () => void child.stdin.end(),
  }
}
