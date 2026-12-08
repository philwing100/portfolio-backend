// Playwright test harness for the API. Run with: npm test
// Starts tests/support/test-server.js (real app + in-memory database) on port 3999.
const { defineConfig } = require('@playwright/test');

// Override with TEST_PORT (and FAKE_GOOGLE_PORT, default TEST_PORT + 100) to run several
// checkouts' suites side by side.
const TEST_PORT = Number(process.env.TEST_PORT || 3999);
const FAKE_GOOGLE_PORT = Number(process.env.FAKE_GOOGLE_PORT || TEST_PORT + 100);

module.exports = defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.js',
  fullyParallel: false, // tests share the one in-memory database
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${TEST_PORT}`,
  },
  metadata: { fakeGoogle: `http://localhost:${FAKE_GOOGLE_PORT}` },
  webServer: {
    command: 'node tests/support/test-server.js',
    url: `http://localhost:${TEST_PORT}/__test/db`,
    reuseExistingServer: false,
    env: { TEST_PORT: String(TEST_PORT), FAKE_GOOGLE_PORT: String(FAKE_GOOGLE_PORT) },
    stdout: 'ignore',
    stderr: 'pipe',
    timeout: 30_000,
  },
});
