// Fake Google (OAuth + Calendar API) for API tests. Started by tests/support/test-server.js on
// FAKE_GOOGLE_PORT; the app reaches it through GOOGLE_API_BASE / GOOGLE_OAUTH_BASE / GOOGLE_AUTH_URL.
// See README.md in this folder.
const fs = require('fs');
const path = require('path');
const express = require('express');
const store = require('./store');

function createFakeGoogle({ clientId, clientSecret }) {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  // Test controls first, then every other file in this folder registers its endpoints
  // (oauth.js, calendar-read.js, and any extension such as calendar-write.js).
  require('./controls')(app, { clientId, clientSecret });
  const skip = new Set(['index.js', 'store.js', 'controls.js']);
  const files = fs.readdirSync(__dirname).filter((f) => f.endsWith('.js') && !skip.has(f)).sort((a, b) => {
    const order = (f) => (f === 'oauth.js' ? 0 : f === 'calendar-read.js' ? 1 : 2); // read side installs auth middleware
    return order(a) - order(b) || a.localeCompare(b);
  });
  files.forEach((f) => require(path.join(__dirname, f))(app, { clientId, clientSecret }));

  app.use((req, res) => res.status(404).json({ error: { code: 404, message: `fake-google: no route ${req.method} ${req.path}` } }));
  return app;
}

module.exports = { createFakeGoogle, store };
