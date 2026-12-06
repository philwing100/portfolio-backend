// Shared foundation for T-009 / T-010: connecting Google Calendar, token storage and refresh.
const { test, expect } = require('@playwright/test');
const { resetDb, dbState, signAccessToken } = require('./support/helpers');
const { fake, resetFakeGoogle, connectGoogle } = require('./support/google');

test.beforeEach(async ({ request }) => {
  await resetDb(request);
  await resetFakeGoogle(request);
});

const auth = (token) => ({ headers: { authorization: token } });

test('connect flow asks for offline calendar access and stores encrypted tokens', async ({ request }) => {
  const { token, finalLocation } = await connectGoogle(request);
  expect(finalLocation).toBe('http://frontend.test/settings?google=connected');

  const { lastAuthRequest } = await fake(request, 'get', '/state');
  expect(lastAuthRequest).toMatchObject({
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true',
    login_hint: 'test@example.com', response_type: 'code',
  });
  expect(lastAuthRequest.redirect_uri).toMatch(/\/api\/auth\/google-calendar\/callback$/);
  for (const scope of ['calendar.calendarlist.readonly', 'calendar.events.readonly', 'calendar.app.created']) {
    expect(lastAuthRequest.scope).toContain(`https://www.googleapis.com/auth/${scope}`);
  }

  const db = await dbState(request);
  expect(db.google_accounts).toHaveLength(1);
  const row = db.google_accounts[0];
  expect(row).toMatchObject({ user_id: 1, google_sub: 'g-sub-1', email: 'test@example.com', status: 'connected' });
  const g = await fake(request, 'get', '/state');
  const plainRefresh = g.refreshTokens[0].token;
  expect(row.refresh_token_enc).toMatch(/^v1:/);
  expect(JSON.stringify(db)).not.toContain(plainRefresh);
  expect(JSON.stringify(db)).not.toContain('ya29.');

  const status = await (await request.get('/api/google-calendar/status', auth(token))).json();
  expect(status).toMatchObject({ connected: true, status: 'connected', email: 'test@example.com', settings: {} });
  expect(status).not.toHaveProperty('refresh_token_enc');
  expect(JSON.stringify(status)).not.toContain('v1:');
});

test('status for a user who has not connected', async ({ request }) => {
  const res = await request.get('/api/google-calendar/status', auth(signAccessToken()));
  expect(await res.json()).toMatchObject({ connected: false, status: null });
});

test('google-calendar endpoints require login; the callback does not', async ({ request }) => {
  expect((await request.get('/api/google-calendar/status')).status()).toBe(401);
  expect((await request.post('/api/google-calendar/connect')).status()).toBe(401);
  const cb = await request.get('/api/auth/google-calendar/callback?error=access_denied&state=x', { maxRedirects: 0 });
  expect(cb.status()).toBe(302);
});

test('a different Google account than the login account is rejected and its token revoked', async ({ request }) => {
  await fake(request, 'post', '/users', { sub: 'g-other', email: 'other@example.com' });
  const { finalLocation } = await connectGoogle(request, { consent: { sub: 'g-other', email: 'other@example.com' } });
  expect(finalLocation).toBe('http://frontend.test/settings?google=error&reason=wrong_account');
  expect((await dbState(request)).google_accounts).toHaveLength(0);
  const g = await fake(request, 'get', '/state');
  expect(g.refreshTokens.every((t) => t.revoked)).toBe(true);
});

test('denied consent, missing scopes and a forged state are reported back to settings', async ({ request }) => {
  let r = await connectGoogle(request, { consent: { deny: true } });
  expect(r.finalLocation).toContain('google=error&reason=denied');

  r = await connectGoogle(request, { consent: { sub: 'g-sub-1', email: 'test@example.com', scopes: ['openid', 'email'] } });
  expect(r.finalLocation).toContain('reason=missing_scopes');

  const forged = await request.get('/api/auth/google-calendar/callback?code=abc&state=not-a-jwt', { maxRedirects: 0 });
  expect(forged.headers().location).toContain('reason=bad_state');
  expect((await dbState(request)).google_accounts).toHaveLength(0);
});

test('calendar list goes through the stored tokens and refreshes an expired access token', async ({ request }) => {
  const { token, sub } = await connectGoogle(request);
  await fake(request, 'post', '/calendars', { sub, summary: 'Work', backgroundColor: '#ff0000' });

  let res = await request.get('/api/google-calendar/calendars', auth(token));
  expect(res.status()).toBe(200);
  let { calendars } = await res.json();
  expect(calendars.map((c) => c.summary)).toEqual(['test@example.com', 'Work']);
  expect(calendars[0]).toMatchObject({ primary: true, accessRole: 'owner' });

  const before = (await dbState(request)).google_accounts[0].access_token_enc;
  await fake(request, 'post', '/expire-access-tokens');
  res = await request.get('/api/google-calendar/calendars', auth(token));
  expect(res.status()).toBe(200);
  ({ calendars } = await res.json());
  expect(calendars).toHaveLength(2);
  expect((await dbState(request)).google_accounts[0].access_token_enc).not.toBe(before);
});

test('an access token that is about to expire is refreshed before use', async ({ request }) => {
  await fake(request, 'post', '/access-ttl', { seconds: 30 }); // < 60 s margin
  const { token } = await connectGoogle(request);
  await fake(request, 'post', '/access-ttl', { seconds: 3600 });
  const tokensBefore = (await fake(request, 'get', '/state')).accessTokens.length;
  await request.get('/api/google-calendar/calendars', auth(token));
  const g = await fake(request, 'get', '/state');
  expect(g.accessTokens.length).toBe(tokensBefore + 1);
  expect(g.requests.filter((r) => r.path.includes('calendarList'))).toHaveLength(1); // no failed first try
});

test('revoked access (invalid_grant) marks the account revoked', async ({ request }) => {
  const { token } = await connectGoogle(request);
  await fake(request, 'post', '/revoke-refresh-tokens', {});
  const res = await request.get('/api/google-calendar/calendars', auth(token));
  expect(res.status()).toBe(409);
  expect(await res.json()).toMatchObject({ error: 'revoked' });
  const status = await (await request.get('/api/google-calendar/status', auth(token))).json();
  expect(status).toMatchObject({ connected: false, status: 'revoked' });
});

test('Google API errors are reported as 502 without leaking tokens', async ({ request }) => {
  const { token } = await connectGoogle(request);
  await fake(request, 'post', '/fail', { path: 'calendarList', status: 403, reason: 'rateLimitExceeded' });
  const res = await request.get('/api/google-calendar/calendars', auth(token));
  expect(res.status()).toBe(502);
  expect(await res.json()).toEqual({ error: 'google_error', status: 403, reason: 'rateLimitExceeded' });
});

test('settings are merged per section', async ({ request }) => {
  const { token } = await connectGoogle(request);
  let res = await request.post('/api/google-calendar/settings', { ...auth(token), data: { section: 'import', value: { enabled: true, calendarIds: ['a'] } } });
  expect((await res.json()).settings).toEqual({ import: { enabled: true, calendarIds: ['a'] } });
  res = await request.post('/api/google-calendar/settings', { ...auth(token), data: { section: 'import', value: { calendarIds: ['b'] } } });
  res = await request.post('/api/google-calendar/settings', { ...auth(token), data: { section: 'export', value: { enabled: false } } });
  expect((await res.json()).settings).toEqual({ import: { enabled: true, calendarIds: ['b'] }, export: { enabled: false } });

  expect((await request.post('/api/google-calendar/settings', { ...auth(token), data: { section: 'tokens', value: {} } })).status()).toBe(400);
});

test('settings without a connection -> 409 not_connected', async ({ request }) => {
  const res = await request.post('/api/google-calendar/settings', { ...auth(signAccessToken()), data: { section: 'import', value: { enabled: true } } });
  expect(res.status()).toBe(409);
});

test('disconnect revokes the token at Google and deletes the account row', async ({ request }) => {
  const { token } = await connectGoogle(request);
  const res = await request.post('/api/google-calendar/disconnect', auth(token));
  expect(await res.json()).toEqual({ connected: false });
  expect((await dbState(request)).google_accounts).toHaveLength(0);
  const g = await fake(request, 'get', '/state');
  expect(g.refreshTokens.every((t) => t.revoked)).toBe(true);
});

test('reconnecting keeps settings', async ({ request }) => {
  const { token } = await connectGoogle(request);
  await request.post('/api/google-calendar/settings', { ...auth(token), data: { section: 'export', value: { enabled: true } } });
  await connectGoogle(request);
  const status = await (await request.get('/api/google-calendar/status', auth(token))).json();
  expect(status.settings).toEqual({ export: { enabled: true } });
});

test('fake Google: events.list supports sync tokens, pagination and 410', async ({ request }) => {
  // Guards the fake itself, which T-009/T-010 tests rely on. Uses a token from the fake directly.
  const { sub } = await connectGoogle(request);
  const g0 = await fake(request, 'get', '/state');
  const bearer = { headers: { authorization: `Bearer ${g0.accessTokens[0]}` } };
  const FAKE = require('./support/google').FAKE_GOOGLE;
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    ids[i] = (await fake(request, 'post', '/events', { sub, event: { summary: `E${i}`, start: { dateTime: '2026-12-10T09:00:00Z' }, end: { dateTime: '2026-12-10T10:00:00Z' } } })).id;
  }
  await fake(request, 'post', '/page-size', { size: 2 });
  const list = (q) => request.get(`${FAKE}/calendar/v3/calendars/primary/events?${new URLSearchParams(q)}`, bearer);
  let page = await (await list({})).json();
  expect(page.items).toHaveLength(2);
  expect(page.nextPageToken).toBeTruthy();
  page = await (await list({ pageToken: page.nextPageToken })).json();
  expect(page.items.map((e) => e.summary)).toEqual(['E2']);
  const syncToken = page.nextSyncToken;
  expect(syncToken).toBeTruthy();

  await fake(request, 'post', '/events/patch', { sub, eventId: ids[0], patch: { summary: 'E0 moved' } });
  const deleted = await fake(request, 'post', '/events/delete', { sub, eventId: ids[1] });
  expect(deleted.status).toBe('cancelled');
  page = await (await list({ syncToken })).json();
  expect(page.items.map((e) => [e.summary, e.status])).toEqual([['E0 moved', 'confirmed'], ['E1', 'cancelled']]);

  expect((await list({ syncToken, timeMin: '2026-01-01T00:00:00Z' })).status()).toBe(400);
  await fake(request, 'post', '/invalidate-sync-tokens');
  expect((await list({ syncToken: page.nextSyncToken })).status()).toBe(410);
});
