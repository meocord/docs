import { defineConfig, devices } from '@playwright/test'
import { e2ePort } from './e2e/port'

const PORT = e2ePort()

/** The image the suite runs against, as CI does; without one, it runs against `bun run serve`. */
const IMAGE = process.env.E2E_IMAGE

/** The specs of the playground's frame, which every engine runs. */
const FRAME_SPECS = ['playground-frame.spec.ts', 'playground-start.spec.ts']
/** Keyboard access that differs by engine: WebKit doesn't focus a scroll container by itself, as Chromium does. */
const KEYBOARD_SPECS = ['table-keyboard.spec.ts']

export default defineConfig({
  testDir: 'e2e',
  // Vitest owns the unit specs beside the smoke tests.
  testIgnore: '**/port.spec.ts',
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // In CI, every test's outcome is also written as JSON, uploaded from every run, which check-e2e-ran.ts reads
  reporter: process.env.CI
    ? [['github'], ['html', { open: 'never' }], ['json', { outputFile: 'e2e-results/results.json' }]]
    : 'list',
  use: { baseURL: `http://localhost:${PORT}`, trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    // The panes again as a browser without the Navigation API sees them, such as an older Safari or Firefox.
    { name: 'no-navigation-api', use: { ...devices['Desktop Chrome'] }, testMatch: 'panes.spec.ts' },
    // The playground's isolation rests on each engine's sandbox and policy, so its frame runs in all three, as does
    // a frame that can't start.
    { name: 'firefox', use: { ...devices['Desktop Firefox'] }, testMatch: FRAME_SPECS },
    { name: 'webkit', use: { ...devices['Desktop Safari'] }, testMatch: [...FRAME_SPECS, ...KEYBOARD_SPECS] },
  ],
  // The production build behind the CSP proxy, on its own port, stopped when the run ends.
  webServer: {
    command: IMAGE ? `docker run --rm -p ${PORT}:3000 -e SITE_URL ${IMAGE}` : 'bun run serve',
    url: `http://localhost:${PORT}/api/health`,
    // The site's origin is this server's, which the playground frame's policy names
    env: { PORT: String(PORT), UPSTREAM_PORT: String(PORT + 1), SITE_URL: `http://localhost:${PORT}` },
    reuseExistingServer: false,
    timeout: 60_000,
    // Stopped by SIGTERM rather than the default SIGKILL, so `bun run serve` removes its layout outside the checkout
    gracefulShutdown: { signal: 'SIGTERM', timeout: 15_000 },
  },
})
