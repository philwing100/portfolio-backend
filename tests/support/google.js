// Helpers for tests that need a connected Google account (fake Google, see fake-google/README.md).
const { signAccessToken } = require('./helpers');

const TEST_PORT = Number(process.env.TEST_PORT || 3999);
const FAKE_GOOGLE = `http://localhost:${Number(process.env.FAKE_GOOGLE_PORT || TEST_PORT + 100)}`;

/** Call a /__fake control: fake(request, 'post', '/events', {...}) */
async function fake(request, method, path, data) {
  const res = await request[method](`${FAKE_GOOGLE}/__fake${path}`, data ? { data } : undefined);
  if (!res.ok()) throw new Error(`fake-google ${method} ${path} -> ${res.status()} ${await res.text()}`);
  return res.json();
}

async function resetFakeGoogle(request) {
  return fake(request, 'post', '/reset');
}

/**
 * Create app user + Google user and run the real connect flow:
 * POST /api/google-calendar/connect -> fake consent page -> /api/auth/google-calendar/callback.
 * Returns { token, sub, email, userId, primaryCalendarId, finalLocation }.
 */
async function connectGoogle(request, { userId = 1, sub = 'g-sub-1', email = 'test@example.com', consent } = {}) {
  await request.post('/__test/users', { data: { user_id: userId, google_id: sub, email } });
  const { primaryCalendarId } = await fake(request, 'post', '/users', { sub, email });
  await fake(request, 'post', '/consent', consent || { sub, email });

  const token = signAccessToken({ id: userId, email });
  const start = await request.post('/api/google-calendar/connect', { headers: { authorization: token } });
  if (!start.ok()) throw new Error(`connect -> ${start.status()}`);
  const { url } = await start.json();

  const consentRes = await request.get(url, { maxRedirects: 0 });
  const callbackUrl = consentRes.headers().location;
  const cb = await request.get(callbackUrl, { maxRedirects: 0 });
  return { token, sub, email, userId, primaryCalendarId, finalLocation: cb.headers().location };
}

module.exports = { FAKE_GOOGLE, fake, resetFakeGoogle, connectGoogle };
