import { defineConfig, devices } from '@playwright/test'

const baseURL = process.env.DEMO_WEB_URL || 'https://invalid.example'
const storageState = process.env.PRIVACY_DEMO_AUTH_STATE || '.auth/privacy-demo-state.json'
const resultsDir = process.env.PRIVACY_DEMO_RESULTS_DIR || 'test-results/privacy-demo'

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  outputDir: `${resultsDir}/playwright-output`,
  reporter: [
    ['list'],
    ['html', { outputFolder: `${resultsDir}/html`, open: 'never' }],
    ['json', { outputFile: `${resultsDir}/playwright.json` }],
    ['junit', { outputFile: `${resultsDir}/junit.xml` }],
  ],
  use: {
    baseURL,
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: 'off',
    screenshot: 'off',
  },
  projects: [
    {
      name: 'auth',
      testMatch: /auth\.setup\.ts/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 }, trace: 'off', video: 'off' },
    },
    {
      name: 'verify',
      testMatch: /privacy-demo\.verify\.spec\.ts/,
      dependencies: ['auth'],
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 }, storageState, trace: 'off', video: 'off' },
    },
    {
      name: 'policies-v1',
      testMatch: /policies-v1\.verify\.spec\.ts/,
      dependencies: ['auth'],
      fullyParallel: false,
      workers: 1,
      // Authenticated traces can embed request headers and must never enter the
      // retained evidence directory. Screenshots remain sufficient for UI
      // failure diagnosis and are covered by the artifact scanner.
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 }, storageState, trace: 'off', screenshot: 'only-on-failure', video: 'off' },
    },
  ],
})
