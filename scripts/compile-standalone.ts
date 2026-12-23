/**
 * Compiles the standalone build laid out in the working directory into two executables: `docs-server`, Next's server
 * with its pages, and `docs-proxy`, the CSP proxy in front of it. Run it where the site will run: Next loads a page by
 * its path on disk, and an executable knows its modules by the paths they were compiled at. Bun keeps those paths only
 * in an executable whose code uses `__dirname` or `__filename` somewhere, as Next's does.
 *
 * The JavaScript that went into them is then deleted, so none of it runs from disk unnoticed. What stays is what Next
 * reads as text, the traced files nothing compiled imports, and what could not be compiled: meo-canvas picks its
 * platform's addon at run time, which is why the server may load code from disk.
 */
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import path from 'node:path'
import type { BunPlugin } from 'bun'

/** A path as Bun names it, with links and Windows' short names resolved. */
const realPath = realpathSync.native

const app = realPath(process.cwd())
// Bun names files relative to where it runs: through a link, those names would lead nowhere
process.chdir(app)

/** What Next's own code needs changed to run in an executable: each `from` is replaced by `to`, and must be there once. */
const CHANGES = [
  {
    // An ES module here, which in an executable finds itself in a virtual directory
    file: 'server.js',
    from: "const __dirname = fileURLToPath(new URL('.', import.meta.url))",
    to: `const __dirname = ${JSON.stringify(app)}`,
  },
  {
    // Built-in objects are read-only in an executable: this throws before Next's guard against a prerender that reads
    // the clock is in place. Without it only `someDate.constructor` is left unguarded.
    file: 'node_modules/next/dist/server/node-environment-extensions/date.js',
    from: `Object.defineProperty(originalConstructor.prototype, 'constructor', {
        value: newConstructor
    });`,
    to: '',
  },
]

/**
 * The warnings a build is expected to give, by Bun's code and the package they are about; any other fails it. Those of
 * the pages themselves have no package.
 */
const EXPECTED_WARNINGS: Record<string, (string | undefined)[]> = {
  // A regular expression compiled when it is first used
  TS100058: [undefined],
  // Hooks on require() and its cache, which matter to a server that loads its modules from disk
  TS100080: ['next'],
  TS100091: ['next'],
  TS100093: ['next'],
  // Workers of `next build`
  TS100082: ['next'],
  // Paths that would break if the executable were moved: it stays in the folder it was compiled in
  TS100174: ['next'],
  TS100175: ['next'],
}

/** Bun's codes for a module it did not find, which is a warning where the code catches the failure. */
const UNRESOLVED = ['TS100150', 'TS100151']

/** The modules expected to be missing, by the package that asks for them. */
const EXPECTED_MISSING: Record<string, (string | RegExp)[]> = {
  next: [
    // Development
    './dev/next-dev-server',
    './router-utils/setup-dev-bundler',
    '../../lib/upgrade/nudge',
    // `next build`, and webpack in place of Next's own
    'next/dist/compiled/browserslist',
    'webpack/package.json',
    // Features this site doesn't use: `experimental.imgOptSafeMode`, and routes written in Go
    '@next/safe-image-optimization',
    './lib/native-route.external',
  ],
  // The addons of other platforms, and libvips' headers
  sharp: [new RegExp(`^@img/sharp-(?!${process.platform}-${process.arch}/)`)],
  // A checkout's own addon; an installed one is in a package of its own
  'meo-canvas': ['../meo-canvas.node'],
}

/** Prints Bun's warnings about `outfile`, one line for each kind, and throws if there is one nobody expects. */
function checkWarnings(outfile: string, logs: Bun.BuildOutput['logs']) {
  const kinds = new Map<string, { count: number; unexpected: boolean }>()
  for (const { message, position } of logs) {
    const code = message.match(/^\w+(?=: )/)?.[0] ?? ''
    const about = position?.file.match(/.*[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/)?.[1]
    const missing = UNRESOLVED.includes(code) ? message.match(/"([^"]+)"/)?.[1] : undefined
    const expected =
      missing === undefined
        ? (EXPECTED_WARNINGS[code]?.includes(about) ?? false)
        : (EXPECTED_MISSING[about ?? '']?.some(name =>
            typeof name === 'string' ? name === missing : name.test(missing),
          ) ?? false)
    // An unexpected one is shown whole, with its file
    const kind = expected
      ? `${code} in ${about ?? 'the pages'}${missing ? `: no ${missing}` : ''}`
      : `${message}\n    at ${position?.file ?? 'an unknown file'}`
    kinds.set(kind, { count: (kinds.get(kind)?.count ?? 0) + 1, unexpected: !expected })
  }
  for (const [kind, { count, unexpected }] of kinds)
    console.log(`${outfile}: ${unexpected ? 'UNEXPECTED ' : ''}warning, ${count} times: ${kind}`)
  const unexpected = [...kinds].filter(([, kind]) => kind.unexpected).map(([kind]) => kind)
  if (unexpected.length > 0)
    throw new Error(
      `Bun gave warnings about ${outfile} that nobody expects:\n${unexpected.join('\n')}\n` +
        'Check whether the site needs what each is about while it runs. If it does not, as is likely after an update ' +
        'of Next, add it to the lists in scripts/compile-standalone.ts, with the reason.',
    )
}

/** Files Next evaluates from their text, which it reads from disk. */
const READ_AS_TEXT = /-manifest\.js$/

/** How many times each of {@link CHANGES} was made. */
const made = CHANGES.map(() => 0)

const adapted: BunPlugin = {
  name: 'next-in-an-executable',
  setup(build) {
    const files = CHANGES.map(({ file }) => realPath(path.join(app, file)))
    build.onLoad({ filter: /[\\/](server|date)\.js$/ }, ({ path: file }) => {
      const index = files.indexOf(realPath(file))
      if (index === -1) return undefined
      const parts = readFileSync(file, 'utf8').split(CHANGES[index].from)
      made[index] += parts.length - 1
      return { contents: parts.join(CHANGES[index].to), loader: 'js' }
    })
  },
}

/** Compiles `entrypoints` into the executable `outfile`, and returns every file on disk that went into it. */
async function compile(
  outfile: string,
  entrypoints: string[],
  options: Partial<Bun.CompileBuildOptions> = {},
  plugins: BunPlugin[] = [],
) {
  const started = performance.now()
  const result = await Bun.build({
    entrypoints,
    plugins,
    metafile: true,
    compile: { outfile: `./${outfile}`, aot: true, ...options },
  })
  const inputs = Object.keys(result.metafile?.inputs ?? {}).map(input => path.resolve(app, input))
  if (inputs.length === 0) throw new Error(`Bun did not say what it compiled into ${outfile}.`)
  checkWarnings(outfile, result.logs)
  const megabytes = Math.round(Bun.file(result.outputs[0]?.path ?? outfile).size / 1024 / 1024)
  console.log(`${outfile}: ${inputs.length} files, ${megabytes} MB, ${Math.round(performance.now() - started)} ms`)
  return inputs
}

const pages = [...new Bun.Glob('.next/server/**/*.js').scanSync({ dot: true })].map(file => `./${file}`)
if (pages.length === 0) throw new Error(`No standalone build in ${app}.`)
const compiled = await compile('docs-server', ['./server.js', ...pages], { aotAllowCodeFromDisk: true }, [adapted])
for (const [index, { file, from }] of CHANGES.entries())
  if (made[index] !== 1)
    throw new Error(`Found this in ${file} ${made[index]} times, not once; check what Next does there now:\n${from}`)
compiled.push(...(await compile('docs-proxy', ['./csp-hash-proxy.mjs'])))
const deleted = [...new Set(compiled)].filter(file => !READ_AS_TEXT.test(file))
const missing = deleted.filter(file => !existsSync(file))
if (missing.length > 0) throw new Error(`Compiled, but not on disk, so not deleted:\n${missing.join('\n')}`)
for (const file of deleted) rmSync(file)
