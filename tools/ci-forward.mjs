// Forwards the ports the tests expect on one host (see apps/server/test/harness.ts) to the CI service containers,
// which are reachable only under their own host names. Usage: node tools/ci-forward.mjs 5440=postgres:5432 ...
// Stays in the background until the job ends.
import { connect, createServer } from 'node:net'

for (const spec of process.argv.slice(2)) {
  const [port, target] = spec.split('=')
  const [host, targetPort] = target.split(':')
  createServer((client) => {
    const upstream = connect({ host, port: Number(targetPort) })
    client.pipe(upstream).pipe(client)
    const close = () => {
      client.destroy()
      upstream.destroy()
    }
    client.on('error', close)
    upstream.on('error', close)
    client.on('close', close)
    upstream.on('close', close)
  }).listen(Number(port), '127.0.0.1')
}
