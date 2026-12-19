// @ts-check
const { defineConfig, devices } = require('@playwright/test');

module.exports = defineConfig({
  testDir: '.',
  timeout: 45_000,
  retries: 1, // one retry absorbs a cold start; a second failure is real
  workers: 2,
  reporter: [
    ['list'],
    ['json', { outputFile: 'results.json' }],
    // On GitHub Actions, failures also become annotations on the check run.
    ...(process.env.GITHUB_ACTIONS ? [['github']] : []),
  ],
  use: {
    ...devices['Desktop Chrome'],
    navigationTimeout: 30_000,
  },
});
