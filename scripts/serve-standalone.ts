/**
 * Runs the production build locally the way the image runs it: the standalone server behind the
 * CSP hash proxy, each compiled into an executable, laid out as the Dockerfile lays out /app. The
 * layout is made in a temporary directory outside the checkout, so a file the build's trace leaves
 * out fails here as it fails in the image, rather than resolving from the checkout's own node_modules.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createLayout } from './lib/mirror'

/** The scripts the Dockerfile compiles beside the server: the proxy and the modules it imports. */
const PROXY_FILES = ['csp-hash-proxy.mjs', 'csp-proxy-server.mjs', 'csp-hash.mjs', 'process-tree.mjs']

const root = process.cwd()
const standalone = path.join(root, '.next', 'standalone')
if (!existsSync(path.join(standalone, 'server.js'))) {
  console.error('No standalone build: run `bun run build` first.')
  process.exit(1)
}
const app = mkdtempSync(path.join(tmpdir(), 'meocord-docs-serve-'))
const { mirror, place } = createLayout()
try {
  mirror(standalone, app)
  mirror(path.join(root, '.next', 'static'), path.join(app, '.next', 'static'))
  mirror(path.join(root, 'public'), path.join(app, 'public'))
  for (const file of PROXY_FILES) place(path.join(root, 'scripts', file), path.join(app, file))
} catch (error) {
  // Most often a target that exists: a standalone build holding .next/static or public/, which a fresh one never does
  rmSync(app, { recursive: true, force: true })
  console.error(`Could not lay out the build: ${(error as Error).message}. Run \`bun run build\` again.`)
  process.exit(1)
}

/** Runs a command in the layout, passing on a signal that stops this script, and returns its exit code. */
function run(command: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(command, {
    cwd: app,
    env: { ...process.env, ...env },
    stdio: ['inherit', 'inherit', 'inherit'],
  })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => child.kill(signal))
  return child.exited
}

// Compiling deletes the JavaScript it compiled, which in the layout is only a link to the build's own
const compiled = await run(['bun', path.join(root, 'scripts', 'compile-standalone.ts')])
process.exitCode = compiled || (await run([path.join(app, 'docs-proxy')], { CSP_PROXY_CHILD: './docs-server' }))
rmSync(app, { recursive: true, force: true })
