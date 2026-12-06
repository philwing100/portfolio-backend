// Playwright test harness for the API. Run with: npm test
// Starts tests/support/test-server.js (real app + in-memory database) on port 3999.
const { defineConfig } = require('@playwright/test');

const TEST_PORT = 3999;

module.exports = defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.js',
  fullyParallel: false, // tests share the one in-memory database
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${TEST_PORT}`,
  },
  webServer: {
    command: 'node tests/support/test-server.js',
    url: `http://localhost:${TEST_PORT}/__test/db`,
    reuseExistingServer: false,
    env: { TEST_PORT: String(TEST_PORT) },
    stdout: 'ignore',
    stderr: 'pipe',
    timeout: 30_000,
  },
});
