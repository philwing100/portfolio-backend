// Starts the real Express app on TEST_PORT with the database swapped for tests/support/mock-db.js.
// Used by playwright.config.js (webServer). Never connects to Supabase.
const path = require('path');
const Module = require('module');

const TEST_PORT = Number(process.env.TEST_PORT || 3999);

// Test-only configuration. Set before the app (and dotenv) load; dotenv never overrides these.
process.env.FRONTENDPORT = String(TEST_PORT); // != 3000 → app.js exports the app instead of listening
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-access-secret';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
process.env.googleClientId = 'test-google-client-id';
process.env.googleClientSecret = 'test-google-client-secret';
process.env.DATABASE_URL = 'postgresql://not-used-in-tests';

// Fake Google (OAuth + Calendar API), see tests/support/fake-google/README.md.
const FAKE_GOOGLE_PORT = Number(process.env.FAKE_GOOGLE_PORT || TEST_PORT + 100);
const FAKE_GOOGLE = `http://localhost:${FAKE_GOOGLE_PORT}`;
process.env.GOOGLE_API_BASE = FAKE_GOOGLE;
process.env.GOOGLE_OAUTH_BASE = FAKE_GOOGLE;
process.env.GOOGLE_AUTH_URL = `${FAKE_GOOGLE}/o/oauth2/v2/auth`;
process.env.GOOGLE_TOKEN_KEY = Buffer.alloc(32, 7).toString('base64'); // fixed test key
process.env.FRONTEND_URL = 'http://frontend.test';

// Swap the database module for the in-memory mock.
const realDbPath = require.resolve(path.join(__dirname, '..', '..', 'databaseConnection', 'database.js'));
const mockDb = require('./mock-db');
require.cache[realDbPath] = {
  id: realDbPath, filename: realDbPath, loaded: true, exports: mockDb,
  children: [], paths: Module._nodeModulePaths(path.dirname(realDbPath)),
};

const app = require('../../app');
const express = require('express');
const testRoutes = express.Router();
testRoutes.use(express.json());

// Inspect / reset the mock database.
testRoutes.get('/db', (req, res) => res.json(mockDb.__state));
testRoutes.post('/reset', (req, res) => { mockDb.__reset(); res.json({ ok: true }); });

// Create (or replace) a user row: { user_id, google_id, email }.
testRoutes.post('/users', (req, res) => {
  const { user_id, google_id, email } = req.body;
  mockDb.__state.users = mockDb.__state.users.filter((u) => u.user_id !== user_id);
  mockDb.__state.users.push({ user_id, google_id, email });
  res.json({ ok: true });
});

// Push a session's expiry into the past (simulates not using the app for > 4 days).
testRoutes.post('/expire-session', (req, res) => {
  mockDb.__state.sessions
    .filter((s) => s.session_id === req.body.sid)
    .forEach((s) => { s.refresh_token_expires = new Date(Date.now() - 1000); });
  res.json({ ok: true });
});

// Simulate a completed Google login for a user, using the same code path as the OAuth callback.
testRoutes.post('/login', (req, res) => {
  const user = { user_id: req.body.user_id || 1, email: req.body.email || 'test@example.com' };
  const authRouter = require('../../routes/auth');
  if (typeof authRouter.issueSession !== 'function') {
    return res.status(501).json({ message: 'auth.issueSession not available' });
  }
  req.user = user;
  return authRouter.issueSession(req, res, { redirect: false });
});

// Feature-specific test endpoints: a mock-db-*.js extension may export testRoutes(router, state).
require('fs').readdirSync(__dirname).filter((f) => /^mock-db-.+\.js$/.test(f)).forEach((f) => {
  const ext = require(path.join(__dirname, f));
  if (typeof ext.testRoutes === 'function') ext.testRoutes(testRoutes, mockDb.__state);
});

app.use('/__test', testRoutes);

app.listen(TEST_PORT, () => console.log(`Test API listening on http://localhost:${TEST_PORT}`));

const { createFakeGoogle } = require('./fake-google');
createFakeGoogle({ clientId: process.env.googleClientId, clientSecret: process.env.googleClientSecret })
  .listen(FAKE_GOOGLE_PORT, () => console.log(`Fake Google listening on ${FAKE_GOOGLE}`));
