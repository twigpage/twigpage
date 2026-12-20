// Waits until all given host:port pairs accept connections, or fails after two minutes.
import { connect } from 'node:net'

const deadline = Date.now() + 120_000
for (const target of process.argv.slice(2)) {
  const [host, port] = target.split(':')
  for (;;) {
    const ok = await new Promise((resolve) => {
      const socket = connect({ host, port: Number(port) }, () => {
        socket.destroy()
        resolve(true)
      })
      socket.on('error', () => {
        socket.destroy()
        resolve(false)
      })
    })
    if (ok) break
    if (Date.now() > deadline) {
      console.error(`Not reachable: ${target}`)
      process.exit(1)
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}
