// Shared helpers for API tests.
const jwt = require('jsonwebtoken');

const ACCESS_SECRET = 'test-access-secret';
const REFRESH_SECRET = 'test-refresh-secret';

/** Sign an access token the way the app does (secrets match tests/support/test-server.js). */
function signAccessToken(payload = { id: 1, email: 'test@example.com' }, options = { expiresIn: '1h' }) {
  return jwt.sign(payload, ACCESS_SECRET, options);
}

async function resetDb(request) {
  const res = await request.post('/__test/reset');
  if (!res.ok()) throw new Error('could not reset mock db');
}

async function dbState(request) {
  return (await request.get('/__test/db')).json();
}

module.exports = { ACCESS_SECRET, REFRESH_SECRET, signAccessToken, resetDb, dbState, jwt };
