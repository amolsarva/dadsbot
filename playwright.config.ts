import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: /.*\.spec\.ts/,
  webServer: {
    command: 'npm run dev',
    port: 3000,
    timeout: 120000,
    reuseExistingServer: !process.env.CI,
    // The family door is on for every page; the specs sign in with this word.
    env: { ACCESS_KEYWORD: process.env.ACCESS_KEYWORD || 'e2e-family' },
  },
  use: {
    headless: true,
    // Lets the suite use a preinstalled Chromium when the bundled one is absent.
    ...(process.env.PLAYWRIGHT_CHROMIUM_PATH
      ? { launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } }
      : {}),
  },
})
