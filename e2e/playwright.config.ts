import { defineConfig, devices } from '@playwright/test';

// The tests share one cluster and one k8s-strip config, so they run one by one.
export default defineConfig({
  testDir: 'tests',
  workers: 1,
  timeout: 300_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: { ignoreHTTPSErrors: true, screenshot: 'only-on-failure' },
  projects: [
    { name: 'cluster', testMatch: 'cluster.spec.ts' },
    { name: 'desktop', testMatch: ['ui.spec.ts', 'screens.spec.ts'], use: { ...devices['Desktop Chrome'] } },
    { name: 'phone', testMatch: ['phone.spec.ts', 'screens.spec.ts'], use: { ...devices['Pixel 7'] } },
    // Removes k8s-strip and installs it again, so it runs last.
    { name: 'install', testMatch: 'install.spec.ts', dependencies: ['cluster', 'desktop', 'phone'] },
  ],
});
