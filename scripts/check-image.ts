/**
 * Runs a built image and checks what only a container shows: that it reports the commit it was built from, that
 * SIGTERM ends it in time, and that it ends when the Next server inside it dies, so a restart policy brings the site
 * back instead of a proxy answering 502s.
 *
 *   bun scripts/check-image.ts <image> [commit]
 */
import { $ } from 'bun'

/** How long `docker stop` waits before SIGKILL. */
const STOP_TIMEOUT_MS = 10_000
/** The code of a process that ended on SIGTERM, once the server and what it held were closed. */
const TERMINATED = 143
const READY_TIMEOUT_MS = 60_000

const [image, commit] = process.argv.slice(2)
if (!image) {
  console.error('Usage: bun scripts/check-image.ts <image> [commit]')
  process.exit(1)
}

/** Fails the check, with what the container logged. */
async function fail(container: string, message: string): Promise<never> {
  console.error(await $`docker logs ${container} 2>&1`.nothrow().text())
  await $`docker rm -f ${container}`.quiet().nothrow()
  console.error(message)
  process.exit(1)
}

/** Starts the image on a free port and waits until it is healthy. */
async function start() {
  const container = (await $`docker run -d -p 127.0.0.1::3000 ${image}`.text()).trim()
  const address = (await $`docker port ${container} 3000/tcp`.text()).trim()
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    const response = await fetch(`http://${address}/api/health`).catch(() => undefined)
    if (response?.ok) return { container, health: (await response.json()) as { version: string; runtime: string } }
    await Bun.sleep(200)
  }
  return fail(container, `Not healthy within ${READY_TIMEOUT_MS / 1000} s.`)
}

/** The process the entrypoint started: Next's server. */
const serverOf = async (container: string) =>
  (await $`docker exec ${container} cat /proc/1/task/1/children`.text()).trim().split(' ')[0] ?? ''

/** Waits for the container to end, and returns its exit code and how long that took, or undefined past the timeout. */
async function ended(container: string) {
  const started = performance.now()
  const code = await Promise.race([$`docker wait ${container}`.text(), Bun.sleep(STOP_TIMEOUT_MS)])
  return code === undefined ? undefined : { code: Number(code), ms: Math.round(performance.now() - started) }
}

const first = await start()
console.log(`health: ${JSON.stringify(first.health)}`)
if (commit && first.health.version !== commit)
  await fail(first.container, `Health names ${first.health.version}, not the commit ${commit}.`)
const running = await Promise.all(
  ['1', await serverOf(first.container)].map(pid => $`docker exec ${first.container} readlink /proc/${pid}/exe`.text()),
)
console.log(`running: ${running.map(file => file.trim()).join(', ')}`)
await $`docker kill --signal SIGTERM ${first.container}`.quiet()
const stopped = await ended(first.container)
if (!stopped) await fail(first.container, 'SIGTERM did not end the container in time.')
if (stopped!.code !== TERMINATED)
  await fail(first.container, `SIGTERM ended the container with code ${stopped!.code}, not ${TERMINATED}.`)
console.log(`SIGTERM: ended after ${stopped!.ms} ms with code ${stopped!.code}`)
await $`docker rm ${first.container}`.quiet()

const second = await start()
await $`docker exec ${second.container} sh -c ${`kill -KILL ${await serverOf(second.container)}`}`
const died = await ended(second.container)
if (!died || died.code === 0)
  await fail(second.container, 'The container outlived its Next server, or ended as a success.')
console.log(`server killed: ended after ${died!.ms} ms with code ${died!.code}`)
await $`docker rm ${second.container}`.quiet()
