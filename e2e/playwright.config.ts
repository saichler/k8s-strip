import { defineConfig, devices } from '@playwright/test';
import { devDependencies } from './package.json';

// WebKit, Safari's engine, runs natively only on some systems, so it always runs
// in Playwright's own container, which has to have the same version.
const PLAYWRIGHT = devDependencies['@playwright/test'];
const WEBKIT_PORT = 39031;
const webkit = { connectOptions: { wsEndpoint: `ws://localhost:${WEBKIT_PORT}/` } };

// The tests share one cluster and one k8s-strip config, so they run one by one.
export default defineConfig({
  testDir: 'tests',
  workers: 1,
  timeout: 300_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: { ignoreHTTPSErrors: true, screenshot: 'only-on-failure' },
  webServer: {
    command: `docker run --rm --init --network host -v "${__dirname}:/e2e:ro" -w /e2e mcr.microsoft.com/playwright:v${PLAYWRIGHT}-noble node node_modules/@playwright/test/cli.js run-server --port ${WEBKIT_PORT}`,
    port: WEBKIT_PORT,
    timeout: 300_000,
    reuseExistingServer: true,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
  },
  projects: [
    { name: 'cluster', testMatch: ['cluster.spec.ts', 'admission.spec.ts', 'config.spec.ts', 'failures.spec.ts', 'api.spec.ts', 'scale.spec.ts'] },
    { name: 'desktop', testMatch: ['ui.spec.ts', 'screens.spec.ts'], use: { ...devices['Desktop Chrome'] } },
    { name: 'phone', testMatch: ['phone.spec.ts', 'screens.spec.ts'], use: { ...devices['Pixel 7'] } },
    { name: 'firefox', testMatch: ['ui.spec.ts', 'screens.spec.ts'], use: { ...devices['Desktop Firefox'] } },
    { name: 'safari', testMatch: ['ui.spec.ts', 'screens.spec.ts'], use: { ...devices['Desktop Safari'], ...webkit } },
    { name: 'iphone', testMatch: ['phone.spec.ts', 'screens.spec.ts'], use: { ...devices['iPhone 15'], ...webkit } },
    // Removes k8s-strip and installs it again, so it runs last.
    { name: 'install', testMatch: 'install.spec.ts', dependencies: ['cluster', 'desktop', 'phone', 'firefox', 'safari', 'iphone'] },
  ],
});
