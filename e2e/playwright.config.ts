import { defineConfig, devices } from '@playwright/test';

// Two-phase spec (needs the app container restarted in between): run explicitly by run.sh.
const phase = process.env.E2E_PHASE;

export default defineConfig({
  testDir: './tests',
  outputDir: `./out/results${phase ? `-${phase}` : ''}`,
  // Baselines are produced inside the pinned container only, so no per-OS suffix.
  snapshotPathTemplate: '{testDir}/__screenshots__/{projectName}/{testFilePath}/{arg}{ext}',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // No retries: a flaky e2e test must fail loudly, not pass on the second try.
  retries: 0,
  workers: 2,
  reporter: [['list'], ['html', { open: 'never', outputFolder: `./out/report${phase ? `-${phase}` : ''}` }]],
  expect: {
    toHaveScreenshot: { animations: 'disabled', caret: 'hide', maxDiffPixelRatio: 0.002 },
  },
  use: {
    baseURL: process.env.BASE_URL ?? 'http://web:3001',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'light',
  },
  projects: [
    { name: 'desktop', testIgnore: phase ? /\.mobile\.spec\.ts/ : [/\.mobile\.spec\.ts/, /persistence\.spec/], use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } },
    {
      name: 'mobile',
      testMatch: /.*\.mobile\.spec\.ts/,
      use: { ...devices['Pixel 7'] },
    },
  ],
});
