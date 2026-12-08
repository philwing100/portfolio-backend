// T-004: 4-day sliding sessions with silent refresh.
const base = require('@playwright/test');
const { expect } = base;
const { signAccessToken, resetDb, dbState, jwt, ACCESS_SECRET } = require('./support/helpers');

const FOUR_DAYS = 4 * 24 * 60 * 60;

// `api` sends every call from a brand-new request context, so no cookie is ever
// remembered between calls: each test passes cookies/tokens explicitly.
const test = base.test.extend({
  api: async ({ playwright, baseURL }, use) => {
    const contexts = [];
    const send = async (method, url, options = {}) => {
      const ctx = await playwright.request.newContext({ baseURL });
      contexts.push(ctx);
      return ctx.fetch(url, { method, ...options });
    };
    await use({
      post: (url, options) => send('POST', url, options),
      get: (url, options) => send('GET', url, options),
    });
    await Promise.all(contexts.map((c) => c.dispose()));
  },
});

/** Log in through the same code path as the Google callback; returns { token, cookie }. */
async function login(request, user = { user_id: 1, email: 'test@example.com' }) {
  const res = await request.post('/__test/login', { data: user });
  expect(res.ok()).toBeTruthy();
  const { token } = await res.json();
  const setCookie = res.headers()['set-cookie'] || '';
  const cookie = (setCookie.match(/refreshToken=[^;]+/) || [])[0];
  return { token, cookie };
}

test.beforeEach(async ({ request }) => { await resetDb(request); });

test('login issues a 4-day access token carrying a session id', async ({ api: request }) => {
  const { token, cookie } = await login(request);
  const decoded = jwt.verify(token, ACCESS_SECRET);
  expect(decoded.exp - decoded.iat).toBe(FOUR_DAYS);
  expect(decoded.sid).toBeTruthy();
  expect(cookie).toBeTruthy();

  const { sessions } = await dbState(request);
  expect(sessions).toHaveLength(1);
  expect(sessions[0].session_id).toBe(decoded.sid);
  const sessionMs = new Date(sessions[0].refresh_token_expires).getTime() - Date.now();
  expect(sessionMs).toBeGreaterThan((FOUR_DAYS - 60) * 1000);
  expect(sessionMs).toBeLessThanOrEqual(FOUR_DAYS * 1000);
});

test('expired or invalid tokens get 401 (not 403) on protected routes and check-auth', async ({ api: request }) => {
  const expired = signAccessToken({ id: 1, email: 'x@y.z' }, { expiresIn: -10 });
  for (const authorization of [expired, 'garbage']) {
    const lists = await request.post('/api/lists', { headers: { authorization }, data: { action: 'getList', params: {} } });
    expect(lists.status()).toBe(401);
    const check = await request.get('/api/auth/check-auth', { headers: { authorization } });
    expect(check.status()).toBe(401);
  }
});

test('"Bearer <token>" is accepted as well as the raw token', async ({ api: request }) => {
  const token = signAccessToken({ id: 3, email: 'b@c.d' });
  const res = await request.get('/api/auth/check-auth', { headers: { authorization: `Bearer ${token}` } });
  expect(res.status()).toBe(200);
  expect((await res.json()).user.id).toBe(3);
});

test('refresh with the refresh cookie gives a fresh 4-day token and rotates the session', async ({ api: request }) => {
  const { cookie } = await login(request);
  const before = (await dbState(request)).sessions[0].refresh_token_hash;

  const res = await request.post('/api/auth/refresh', { headers: { cookie } });
  expect(res.status()).toBe(200);
  const { token } = await res.json();
  const decoded = jwt.verify(token, ACCESS_SECRET);
  expect(decoded.exp - decoded.iat).toBe(FOUR_DAYS);

  const after = (await dbState(request)).sessions[0].refresh_token_hash;
  expect(after).not.toBe(before);
  // The old refresh cookie can't be reused after rotation.
  const reuse = await request.post('/api/auth/refresh', { headers: { cookie } });
  expect(reuse.status()).toBe(401);
});

test('refresh works without the cookie using the still-valid access token (cross-site cookie blocked)', async ({ api: request }) => {
  const { token } = await login(request);
  const res = await request.post('/api/auth/refresh', { headers: { authorization: token } });
  expect(res.status()).toBe(200);
  const next = (await res.json()).token;
  expect(jwt.verify(next, ACCESS_SECRET).sid).toBe(jwt.verify(token, ACCESS_SECRET).sid);

  // and the new token can refresh again (daily refresh keeps the session alive)
  const again = await request.post('/api/auth/refresh', { headers: { authorization: next } });
  expect(again.status()).toBe(200);
});

test('refresh fails with 401 without any credentials or with an expired access token', async ({ api: request }) => {
  expect((await request.post('/api/auth/refresh')).status()).toBe(401);
  const { token } = await login(request);
  const { sid, id, email } = jwt.verify(token, ACCESS_SECRET);
  const expired = signAccessToken({ id, email, sid }, { expiresIn: -10 });
  expect((await request.post('/api/auth/refresh', { headers: { authorization: expired } })).status()).toBe(401);
});

test('an expired session (unused for more than 4 days) cannot be refreshed', async ({ api: request }) => {
  const { token, cookie } = await login(request);
  // Age the session past its 4-day expiry directly in the mock DB.
  const { sid } = jwt.verify(token, ACCESS_SECRET);
  await request.post('/__test/expire-session', { data: { sid } });
  expect((await request.post('/api/auth/refresh', { headers: { cookie } })).status()).toBe(401);
  expect((await request.post('/api/auth/refresh', { headers: { authorization: token } })).status()).toBe(401);
});

test('after logout neither the cookie nor the access token can refresh', async ({ api: request }) => {
  const { token, cookie } = await login(request);
  const out = await request.post('/api/auth/logout', { headers: { authorization: token } });
  expect(out.status()).toBe(200);
  expect((await request.post('/api/auth/refresh', { headers: { cookie } })).status()).toBe(401);
  expect((await request.post('/api/auth/refresh', { headers: { authorization: token } })).status()).toBe(401);
});
