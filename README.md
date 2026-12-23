# MeoCord docs

The documentation site for [MeoCord](https://github.com/meocord/meocord). Decorator-based framework for Discord bots on
discord.js, with dependency injection, guards, a CLI and a testing toolkit.

Published at https://meocord.dev

Every published version is documented, prereleases included. Code examples are compiled against the exact release
they describe, and the API reference is generated from the package published to npm.

## Development

Requires [Bun](https://bun.sh) 1.5.

```bash
bun install
bun run start:dev      # next dev behind the CSP hash proxy, on PORT (3000) and UPSTREAM_PORT (3001)
bun run build          # production build
bun run serve          # the production build, run as the image runs it, laid out outside the checkout
```

`bun install` also sets up the pre-commit hook in `.husky/`, which runs what CI's Lint job runs: the formatting of the
staged files as staged, ESLint and `tsc`. Skip it for one commit with `git commit --no-verify`.

| Command                 | Use it to                                                                                                                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run lint`          | Run ESLint                                                                                                                                                                          |
| `bun run format:check`  | Check formatting with Prettier (`bun run format` rewrites)                                                                                                                          |
| `bun run typecheck`     | Typecheck with `tsc`                                                                                                                                                                |
| `bun run test:coverage` | Run the unit tests under Bun's runtime with coverage; thresholds are enforced in CI                                                                                                 |
| `bun run test:e2e`      | Run the Playwright smoke tests against a production build, on a port derived from the checkout's path (`E2E_PORT` overrides it), or against the image `E2E_IMAGE` names, as CI does |
| `bun run budget:js`     | After a build, fail if any prerendered page loads more than 220 KB of gzipped JavaScript, and list its chunks                                                                       |
| `bun run icons`         | Redraw the icons in `public/` and `src/app/favicon.ico`, and commit them                                                                                                            |

### Measuring page speed

`bun run serve` sends uncompressed responses: the CSP hash proxy asks Next for identity bodies so it can hash them, and
compression happens downstream in production. Lighthouse pointed straight at it measures several times the bytes a
reader downloads. Measure through `e2e/performance.spec.ts` instead. It puts a hop in front of the build that stands
for the edge (`e2e/edge-hop.ts`: HTTP/2 over TLS, with brotli), and holds the largest-paint budgets CI enforces, on
Lighthouse's desktop and mobile presets and on mobile with applied throttling. `PERF_SHARD=k/n` measures every n-th
page from the k-th, as CI's performance jobs do:

```bash
bun run build && bun run test:e2e --grep @performance
```

## How it is served

Every page is rendered once and served byte-identical to every reader, so it can be cached at the edge:

- The image runs two executables that [`bun compile`](https://bun.com/docs/compiler/aot) makes at the end of its build:
  `docs-proxy`, the entrypoint, and `docs-server`, Next's standalone server with its pages. `bun run serve` compiles and
  runs the same two. `scripts/compile-standalone.ts` says what stays on disk beside them, and why. It
  also changes two lines of Next's that don't work in an executable, and fails on a compiler warning it doesn't expect.
  One way to read the clock while a page is rendered ahead of time goes unnoticed there: `new someDate.constructor()`.
- `src/proxy.ts` sets the cache and security headers. Its CSP leaves a marker in `script-src`, which
  `scripts/csp-hash-proxy.mjs`, compiled into `docs-proxy`, fills with the hashes of the inline scripts it sends.
- `/docs/latest/…` serves the current line under its own URL; `/docs/next/…` redirects to the line in prerelease.
- Search runs in the browser with [Pagefind](https://pagefind.app). `bun run build` first runs `bun run search:build`,
  which indexes each line's guides, migration guide, changelog and newest API from the committed content, and writes
  a Pagefind bundle at `/_pagefind/<line>.<hash>/` and a symbol and page index for the command palette at
  `/palette/<line>.<hash>.json`. Both are cached as immutable; `.search/manifest.json` names them for the app.
- Open Graph cards are drawn at `/og/<line>/<id>.<hash>.png`, with the content hash in the path, and cached as
  immutable.
- `bun run build` ends with `bun run precompress`, which writes a brotli copy at the highest quality and a gzip copy at
  level 9 beside each script, stylesheet, JSON and WebAssembly file under `.next/static`, `public/_pagefind`,
  `public/palette` and `public/playground` (`<file>.br` and `<file>.gz`, each only where it is smaller), then checks
  that every copy decompresses to its source; `bun run precompress -- --check` only checks. The CSP proxy sends them:
  for `/_next/static/…`, `/_pagefind/…`, `/palette/…` and `/playground/…`, it picks the copy the request's
  `Accept-Encoding` weights highest, `br` on a tie, and answers with that copy's bytes, its `Content-Encoding` and
  `Vary: Accept-Encoding`, keeping Next's `Content-Type` and cache headers; otherwise it streams the source from Next,
  as for any other path. Pages have no copy: the proxy writes each page's hashes into its `<head>` as it serves it.
- `SITE_URL` is the site's public origin, `https://meocord.dev` unless set. Besides absolute URLs, it names the only
  origin that may embed the playground's frame and the one its scripts come from, so a server previewed elsewhere, such
  as on `http://localhost:3000`, sets it to its own origin; the e2e server does. Plain `http` is taken only for this
  machine (`localhost`, `127.0.0.1`, `[::1]`); for any other `http` origin the frame is served under the flat-deny
  policy and runs nothing.
- Until launch, `SITE_INDEXABLE` is off: every response carries `X-Robots-Tag: noindex, nofollow`, robots.txt
  disallows everything and the sitemap is empty. It is read at build time; set `SITE_INDEXABLE=true` to build the
  indexable site. The published image takes it from the repository's `SITE_INDEXABLE` Actions variable.

Pushes to `main` publish a container image to `ghcr.io/meocord/docs`, with an SBOM and a build provenance
attestation.

## License

[MIT](LICENSE). The fonts in `assets/fonts` carry their own licences beside them: Instrument Sans and JetBrains Mono, both under
the SIL Open Font License 1.1.
