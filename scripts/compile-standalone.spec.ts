import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const SCRIPT = path.join(import.meta.dirname, 'compile-standalone.ts')
/** Compiling two executables takes a few seconds, more on a busy machine. */
const TIMEOUT_MS = 120_000

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Next's own line, as its standalone server.js has it. */
const DIRNAME = "const __dirname = fileURLToPath(new URL('.', import.meta.url))"

/** Next's guard against a prerender that reads the clock, where a standalone build has it. */
const DATE_GUARD = 'node_modules/next/dist/server/node-environment-extensions/date.js'

/**
 * A standalone build in miniature: a server that loads a page by its path through a module that uses `__dirname`, as
 * Next's do, a manifest read as text, the installed Next's own clock guard, and the proxy.
 */
function standalone(dirname = DIRNAME, more: Record<string, string> = {}) {
  const app = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'compile-standalone-')))
  dirs.push(app)
  const files = {
    'package.json': '{"type":"module"}',
    'server.js': `import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import './node_modules/next/dist/server/node-environment-extensions/date.js'
${dirname}
const { load } = createRequire(import.meta.url)('./load.cjs')
const page = load(path.join(__dirname, '.next/server/app/page.js'))
const now = [Date.now(), new Date().getTime()]
console.log(JSON.stringify({ dir: __dirname, clock: globalThis.clock, now: now.every(Number.isFinite), page: page.text, manifest: readFileSync(path.join(__dirname, '.next/server/app/page_client-reference-manifest.js'), 'utf8') }))
`,
    'load.cjs': 'exports.load = file => require(file)\nexports.dir = __dirname',
    '.next/package.json': '{"type":"commonjs"}',
    '.next/server/app/page.js': "exports.text = 'the page'",
    '.next/server/app/page_client-reference-manifest.js': 'globalThis.manifest = 1',
    'node_modules/next/package.json': '{}',
    [path.join(path.dirname(DATE_GUARD), 'io-utils.js')]:
      'globalThis.clock = []\nexports.io = expression => void globalThis.clock.push(expression)',
    'csp-hash-proxy.mjs': "import { name } from './csp-hash.mjs'\nconsole.log(name)",
    'csp-hash.mjs': "export const name = 'the proxy'",
    'untouched.js': 'nothing imports this',
    ...more,
  }
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(app, file)), { recursive: true })
    writeFileSync(path.join(app, file), text)
  }
  copyFileSync(path.join(import.meta.dirname, '..', DATE_GUARD), path.join(app, DATE_GUARD))
  return app
}

const compile = (app: string) => spawnSync(process.execPath, [SCRIPT], { cwd: app, encoding: 'utf8' })
const run = (app: string, name: string) => spawnSync(path.join(app, name), { cwd: tmpdir(), encoding: 'utf8' })

describe('compile-standalone', () => {
  it(
    'makes executables that find their directory and pages, and guard the clock, with the compiled JavaScript gone',
    () => {
      const app = standalone()
      const result = compile(app)
      expect(result.status, result.stderr).toBe(0)

      for (const file of ['server.js', '.next/server/app/page.js', 'csp-hash-proxy.mjs', 'csp-hash.mjs'])
        expect(existsSync(path.join(app, file)), file).toBe(false)
      expect(readFileSync(path.join(app, 'untouched.js'), 'utf8')).toBe('nothing imports this')

      const server = run(app, 'docs-server')
      expect(server.status, server.stderr).toBe(0)
      expect(server.stderr).toBe('')
      expect(JSON.parse(server.stdout)).toEqual({
        dir: app,
        clock: ['`Date.now()`', '`new Date()`'],
        now: true,
        page: 'the page',
        manifest: 'globalThis.manifest = 1',
      })
      expect(run(app, 'docs-proxy').stdout.trim()).toBe('the proxy')
    },
    TIMEOUT_MS,
  )

  it(
    'finds the pages of a build reached through a link',
    () => {
      const app = standalone()
      const parent = mkdtempSync(path.join(tmpdir(), 'compile-standalone-'))
      dirs.push(parent)
      const link = path.join(parent, 'app')
      // A junction, which Windows lets anyone make; other systems ignore the type
      symlinkSync(app, link, 'junction')
      const result = compile(link)
      expect(result.status, result.stderr).toBe(0)

      expect(existsSync(path.join(app, '.next/server/app/page.js'))).toBe(false)
      const server = run(app, 'docs-server')
      expect(server.status, server.stderr).toBe(0)
      expect(JSON.parse(server.stdout)).toMatchObject({ dir: app, page: 'the page' })
    },
    TIMEOUT_MS,
  )

  it.each([
    [0, 'finds its directory another way', 'const __dirname = import.meta.dirname'],
    [2, 'names its directory twice', `${DIRNAME}\n{\n${DIRNAME}\n}`],
  ])(
    'fails, deleting nothing, on %i of the line it changes, when server.js %s',
    (times, _, dirname) => {
      const app = standalone(dirname)
      const result = compile(app)
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain(`Found this in server.js ${times} times, not once`)
      expect(existsSync(path.join(app, '.next/server/app/page.js'))).toBe(true)
    },
    TIMEOUT_MS,
  )

  /** Code that goes on without the module `name`, which Bun warns about. */
  const without = (name: string) => `try { require('${name}') } catch {}\n`

  it(
    'prints a warning it expects, and goes on',
    () => {
      const helper = 'node_modules/next/dist/server/render.js'
      const app = standalone(DIRNAME, {
        [helper]: without('./dev/next-dev-server'),
        'load.cjs': `require('./${helper}')\nexports.load = file => require(file)\nexports.dir = __dirname`,
      })
      const result = compile(app)
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toMatch(/docs-server: warning, 1 times: TS\d+ in next: no \.\/dev\/next-dev-server/)
    },
    TIMEOUT_MS,
  )

  it.each([
    ['a page', '.next/server/app/page.js', 'webpack/package.json'],
    ['Next', 'node_modules/next/dist/server/render.js', 'some-package'],
    [
      "sharp, for this platform's addon,",
      'node_modules/sharp/sharp.js',
      `@img/sharp-${process.platform}-${process.arch}/sharp.node`,
    ],
  ])(
    'fails, deleting nothing, when %s asks for a module that is missing',
    (_, file, name) => {
      const app = standalone(DIRNAME, {
        [file]: without(name),
        'load.cjs': `require('./${file}')\nexports.load = file => require(file)\nexports.dir = __dirname`,
      })
      const result = compile(app)
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('that nobody expects')
      expect(result.stderr).toContain('add it to the lists in scripts/compile-standalone.ts')
      expect(result.stderr).toContain(name)
      expect(existsSync(path.join(app, '.next/server/app/page.js'))).toBe(true)
    },
    TIMEOUT_MS,
  )

  it('fails where there is no build', () => {
    const app = mkdtempSync(path.join(tmpdir(), 'compile-standalone-'))
    dirs.push(app)
    const result = compile(app)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('No standalone build')
  })
})
