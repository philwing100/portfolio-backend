// T-009: Google -> app sync (routes/googleCalendarImport.js, services/googleCalendarImport.js)
// against the fake Google (tests/support/fake-google) and the in-memory DB.
const { test, expect } = require('@playwright/test');
const { resetDb, dbState, signAccessToken } = require('./support/helpers');
const { fake, resetFakeGoogle, connectGoogle } = require('./support/google');

const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;

/** UTC date string `offset` days from today. */
const dayStr = (offset = 0) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
/** ISO instant on day `offset` (UTC) at hh:mm. */
const at = (offset, hh, mm = 0) => `${dayStr(offset)}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00.000Z`;
const timed = (summary, offset, hh, hours = 1, extra = {}) => ({
  summary, start: { dateTime: at(offset, hh) }, end: { dateTime: at(offset, hh + hours) }, ...extra,
});
const allDay = (summary, offset, days = 1, extra = {}) => ({
  summary, start: { date: dayStr(offset) }, end: { date: dayStr(offset + days) }, ...extra,
});

const auth = (token) => ({ headers: { authorization: token } });

let ctx; // { token, sub, userId, primaryCalendarId }

async function seed(request, event, calendarId) {
  return fake(request, 'post', '/events', { sub: ctx.sub, calendarId, event });
}

async function getEvents(request, { from = dayStr(-7), to = dayStr(30), force = false, token = ctx.token } = {}) {
  const q = new URLSearchParams({ from, to });
  if (force) q.set('force', '1');
  const res = await request.get(`/api/google-calendar/import/events?${q}`, auth(token));
  return { status: res.status(), body: await res.json() };
}

const summaries = (body) => body.events.map((e) => e.summary).sort();

/** Pretend `ms` passed since the last sync (shifts the stored sync timestamps back). */
const travel = (request, ms) => request.post('/__test/gcal-import/time-travel', { data: { userId: ctx.userId, ms } });

/** events.list calls the app made to the fake Google since the last clear. */
async function eventListCalls(request) {
  return (await fake(request, 'get', '/requests')).filter((r) => /\/calendars\/.+\/events$/.test(r.path));
}
async function requestCount(request) {
  // /__fake/requests has no reset: remember how many there were, then look at the ones after.
  const all = await fake(request, 'get', '/requests');
  return all.length;
}
async function newEventListCalls(request, since) {
  return (await fake(request, 'get', '/requests')).slice(since).filter((r) => /\/calendars\/.+\/events$/.test(r.path));
}

test.beforeEach(async ({ request }) => {
  await resetDb(request);
  await resetFakeGoogle(request);
  ctx = await connectGoogle(request);
});

test('first sync reads the whole window once, with singleEvents, and returns the events', async ({ request }) => {
  await seed(request, timed('Dentist', 1, 9, 1, { location: 'Main St 1', colorId: '11' }));
  await seed(request, allDay('Holiday', 2, 3));
  await seed(request, { summary: 'Offset tz', start: { dateTime: `${dayStr(3)}T09:00:00-05:00` }, end: { dateTime: `${dayStr(3)}T10:30:00-05:00` } });

  const { status, body } = await getEvents(request);
  expect(status).toBe(200);
  expect(body).toMatchObject({ enabled: true, stale: false, lastError: null });
  expect(body.syncedAt).toBeTruthy();
  expect(summaries(body)).toEqual(['Dentist', 'Holiday', 'Offset tz']);

  const dentist = body.events.find((e) => e.summary === 'Dentist');
  expect(dentist).toMatchObject({
    allDay: false, start: at(1, 9), end: at(1, 10), location: 'Main St 1', color: '#d50000',
    calendarId: ctx.primaryCalendarId, startDate: null,
  });
  expect(dentist.htmlLink).toMatch(/^https:\/\/calendar\.google\.com\//);
  expect(body.events.find((e) => e.summary === 'Holiday')).toMatchObject({
    allDay: true, start: null, startDate: dayStr(2), endDate: dayStr(5), color: '#9fc6e7', // calendar colour
  });
  // stored and returned as UTC instants
  expect(body.events.find((e) => e.summary === 'Offset tz')).toMatchObject({
    start: `${dayStr(3)}T14:00:00.000Z`, end: `${dayStr(3)}T15:30:00.000Z`,
  });

  const calls = await eventListCalls(request);
  expect(calls).toHaveLength(1);
  const q = calls[0].query;
  expect(q).toMatchObject({ singleEvents: 'true' });
  expect(q.syncToken).toBeUndefined();
  expect(q.timeMin.slice(0, 10)).toBe(dayStr(-60));
  expect(q.timeMax.slice(0, 10)).toBe(dayStr(366));

  const db = await dbState(request);
  expect(db.google_calendar_events).toHaveLength(3);
  expect(db.google_calendar_sync_state).toEqual([
    expect.objectContaining({ calendar_id: ctx.primaryCalendarId, sync_token: expect.stringMatching(/^sync-/), is_primary: true, error_count: 0 }),
  ]);
});

test('the app never writes to Google', async ({ request }) => {
  await seed(request, timed('A', 1, 9));
  await getEvents(request);
  await request.post('/api/google-calendar/import/sync', auth(ctx.token));
  await travel(request, 10 * MIN);
  await getEvents(request, { force: true });
  const requests = await fake(request, 'get', '/requests');
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.every((r) => r.method === 'GET')).toBe(true);
});

test('changes in Google (create, move, rename, delete) arrive by incremental sync', async ({ request }) => {
  const keep = await seed(request, timed('Keep', 1, 8));
  const move = await seed(request, timed('Move me', 1, 9));
  const del = await seed(request, timed('Delete me', 1, 11));
  await getEvents(request);

  await seed(request, timed('Created later', 2, 14));
  await fake(request, 'post', '/events/patch', { sub: ctx.sub, eventId: move.id, patch: { summary: 'Moved', start: { dateTime: at(4, 15) }, end: { dateTime: at(4, 16) } } });
  await fake(request, 'post', '/events/delete', { sub: ctx.sub, eventId: del.id });

  const since = await requestCount(request);
  await travel(request, 6 * MIN); // older than the 5-minute freshness
  const { body } = await getEvents(request);
  expect(summaries(body)).toEqual(['Created later', 'Keep', 'Moved']);
  expect(body.events.find((e) => e.summary === 'Moved')).toMatchObject({ start: at(4, 15), end: at(4, 16), eventId: move.id });
  expect(body.events.find((e) => e.summary === 'Keep').eventId).toBe(keep.id);

  const calls = await newEventListCalls(request, since);
  expect(calls).toHaveLength(1);
  expect(calls[0].query.syncToken).toMatch(/^sync-/);
  expect(calls[0].query.timeMin).toBeUndefined();
  const db = await dbState(request);
  expect(db.google_calendar_events.map((e) => e.summary).sort()).toEqual(['Created later', 'Keep', 'Moved']);
});

test('a stale sync token (410) triggers a full resync without user action', async ({ request }) => {
  await seed(request, timed('Old', 1, 9));
  const gone = await seed(request, timed('Gone', 1, 10));
  await getEvents(request);

  await fake(request, 'post', '/events/delete', { sub: ctx.sub, eventId: gone.id });
  await seed(request, timed('New', 2, 9));
  await fake(request, 'post', '/invalidate-sync-tokens');
  const since = await requestCount(request);
  await travel(request, 6 * MIN);

  const { status, body } = await getEvents(request);
  expect(status).toBe(200);
  expect(body.lastError).toBeNull();
  expect(summaries(body)).toEqual(['New', 'Old']);
  const calls = await newEventListCalls(request, since);
  expect(calls.map((c) => (c.query.syncToken ? 'incremental' : 'full'))).toEqual(['incremental', 'full']);

  // the new token works again
  await seed(request, timed('After resync', 3, 9));
  await travel(request, 6 * MIN);
  expect(summaries((await getEvents(request)).body)).toEqual(['After resync', 'New', 'Old']);
});

test('pages through full and incremental results', async ({ request }) => {
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await seed(request, timed(`E${i}`, 1 + i, 9));
  }
  await fake(request, 'post', '/page-size', { size: 2 });
  let since = await requestCount(request);
  let { body } = await getEvents(request);
  expect(summaries(body)).toEqual(['E0', 'E1', 'E2', 'E3', 'E4']);
  let calls = await newEventListCalls(request, since);
  expect(calls).toHaveLength(3);
  expect(calls[1].query.pageToken).toBeTruthy();

  for (let i = 5; i < 8; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await seed(request, timed(`E${i}`, 1 + i, 9));
  }
  since = await requestCount(request);
  await travel(request, 6 * MIN);
  ({ body } = await getEvents(request));
  expect(summaries(body)).toHaveLength(8);
  calls = await newEventListCalls(request, since);
  expect(calls).toHaveLength(2);
  expect(calls[0].query.syncToken).toBeTruthy();
  expect(calls[1].query.pageToken).toBeTruthy();
});

test('only the window (60 days back .. 365 ahead) is cached; responses are limited to the range', async ({ request }) => {
  await seed(request, timed('Too old', -62, 9));
  await seed(request, timed('Old but in', -58, 9));
  await seed(request, timed('Far but in', 360, 9));
  await seed(request, timed('Too far', 370, 9));
  await seed(request, timed('Next week', 8, 9));
  const moving = await seed(request, timed('Moves out', 3, 9));

  let { body } = await getEvents(request, { from: dayStr(-1), to: dayStr(5) });
  expect(summaries(body)).toEqual(['Moves out']);
  ({ body } = await getEvents(request, { from: dayStr(-59), to: dayStr(-57) }));
  expect(summaries(body)).toEqual(['Old but in']);
  let db = await dbState(request);
  expect(db.google_calendar_events.map((e) => e.summary).sort()).toEqual(['Far but in', 'Moves out', 'Next week', 'Old but in']);

  // an event moved beyond the horizon leaves the cache
  await fake(request, 'post', '/events/patch', { sub: ctx.sub, eventId: moving.id, patch: { start: { dateTime: at(400, 9) }, end: { dateTime: at(400, 10) } } });
  await travel(request, 6 * MIN);
  ({ body } = await getEvents(request, { from: dayStr(-1), to: dayStr(5) }));
  expect(body.events).toEqual([]);
  db = await dbState(request);
  expect(db.google_calendar_events.map((e) => e.summary)).not.toContain('Moves out');
});

test('the window moves forward: a full resync once the last one is over 7 days old', async ({ request }) => {
  await getEvents(request);
  let since = await requestCount(request);
  await travel(request, 6 * DAY);
  await getEvents(request);
  expect((await newEventListCalls(request, since))[0].query.syncToken).toBeTruthy();

  since = await requestCount(request);
  await travel(request, 2 * DAY); // 8 days since the full sync
  await getEvents(request);
  const calls = await newEventListCalls(request, since);
  expect(calls).toHaveLength(1);
  expect(calls[0].query.syncToken).toBeUndefined();
  expect(calls[0].query.timeMin.slice(0, 10)).toBe(dayStr(-60));
});

test('recurring events: every occurrence is shown, cancelled occurrences are hidden', async ({ request }) => {
  const series = 'weekly1';
  const occ = [];
  for (let i = 0; i < 4; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    occ[i] = await seed(request, timed('Weekly sync', 1 + 7 * i, 10, 1, { id: `${series}_${i}`, recurringEventId: series }));
  }
  await seed(request, timed('Weekly sync', 29, 10, 1, { id: `${series}_x`, recurringEventId: series, status: 'cancelled' }));

  let { body } = await getEvents(request, { from: dayStr(0), to: dayStr(35) });
  expect(body.events).toHaveLength(4);
  expect(body.events.every((e) => e.recurringEventId === series)).toBe(true);

  // the person cancels one occurrence in Google
  await fake(request, 'post', '/events/delete', { sub: ctx.sub, eventId: occ[2].id });
  await travel(request, 6 * MIN);
  ({ body } = await getEvents(request, { from: dayStr(0), to: dayStr(35) }));
  expect(body.events.map((e) => e.eventId).sort()).toEqual([occ[0].id, occ[1].id, occ[3].id].sort());
});

test('events created by the app (T-010 marker) are not shown', async ({ request }) => {
  const marker = { extendedProperties: { private: { portfolioApp: '1', portfolioItemId: 'item-1' } } };
  await seed(request, timed('My task (from app)', 1, 9, 1, marker));
  const plain = await seed(request, timed('Real meeting', 1, 11));

  let { body } = await getEvents(request);
  expect(summaries(body)).toEqual(['Real meeting']);

  // an event that gets the marker later disappears too
  await fake(request, 'post', '/events/patch', { sub: ctx.sub, eventId: plain.id, patch: marker });
  await travel(request, 6 * MIN);
  ({ body } = await getEvents(request));
  expect(body.events).toEqual([]);
  expect((await dbState(request)).google_calendar_events).toHaveLength(0);
});

test('calendar selection: default primary; adding and removing calendars; deselected data is deleted', async ({ request }) => {
  const work = await fake(request, 'post', '/calendars', { sub: ctx.sub, summary: 'Work', backgroundColor: '#ff7043' });
  await seed(request, timed('Primary event', 1, 9));
  await seed(request, timed('Work event', 1, 13), work.id);

  let { body } = await getEvents(request);
  expect(summaries(body)).toEqual(['Primary event']);

  const setCalendars = (calendarIds) => request.post('/api/google-calendar/settings', {
    ...auth(ctx.token), data: { section: 'import', value: { calendarIds } },
  });
  await setCalendars([ctx.primaryCalendarId, work.id]);
  ({ body } = await getEvents(request)); // a newly selected calendar syncs right away
  expect(summaries(body)).toEqual(['Primary event', 'Work event']);
  expect(body.events.find((e) => e.summary === 'Work event')).toMatchObject({ calendarId: work.id, color: '#ff7043' });
  expect(body.calendars.map((c) => c.summary).sort()).toEqual(['Work', ctx.primaryCalendarId].sort());

  await setCalendars([work.id]);
  ({ body } = await getEvents(request));
  expect(summaries(body)).toEqual(['Work event']);
  const sync = await (await request.post('/api/google-calendar/import/sync', auth(ctx.token))).json();
  expect(sync.calendars.map((c) => c.id)).toEqual([work.id]);
  let db = await dbState(request);
  expect(db.google_calendar_events.map((e) => e.calendar_id)).toEqual([work.id]);
  expect(db.google_calendar_sync_state.map((s) => s.calendar_id)).toEqual([work.id]);

  // the calendar is deleted / unshared in Google: its cache goes too
  await fake(request, 'post', '/calendars/delete', { sub: ctx.sub, calendarId: work.id });
  await travel(request, 6 * MIN);
  ({ body } = await getEvents(request));
  expect(body.events).toEqual([]);
  db = await dbState(request);
  expect(db.google_calendar_events).toHaveLength(0);
  expect(db.google_calendar_sync_state).toHaveLength(0);
});

test('5-minute freshness: repeated requests use the cache; force=1 syncs but at most every 30 s', async ({ request }) => {
  await seed(request, timed('A', 1, 9));
  await getEvents(request);
  await seed(request, timed('B', 1, 10));

  let since = await requestCount(request);
  let { body } = await getEvents(request);
  expect(summaries(body)).toEqual(['A']); // cache, no Google call
  expect(body.synced).toBe(false);
  await travel(request, 4 * MIN);
  ({ body } = await getEvents(request));
  expect(summaries(body)).toEqual(['A']);
  expect(await newEventListCalls(request, since)).toHaveLength(0);

  // force right after a sync attempt: throttled
  await travel(request, -4 * MIN + 10 * 1000); // last attempt 10 s ago
  ({ body } = await getEvents(request, { force: true }));
  expect(body.syncReason).toBe('throttled');
  expect(await newEventListCalls(request, since)).toHaveLength(0);
  let sync = await (await request.post('/api/google-calendar/import/sync', auth(ctx.token))).json();
  expect(sync).toMatchObject({ synced: false, throttled: true });

  await travel(request, 25 * 1000); // 35 s since the last attempt
  ({ body } = await getEvents(request, { force: true }));
  expect(summaries(body)).toEqual(['A', 'B']);
  expect(body.synced).toBe(true);
  expect(await newEventListCalls(request, since)).toHaveLength(1);

  await seed(request, timed('C', 1, 11));
  await travel(request, 31 * 1000);
  since = await requestCount(request);
  sync = await (await request.post('/api/google-calendar/import/sync', auth(ctx.token))).json();
  expect(sync).toMatchObject({ synced: true, throttled: false, lastError: null });
  expect(sync.syncedAt).toBeTruthy();
  expect(await newEventListCalls(request, since)).toHaveLength(1);
  expect(summaries((await getEvents(request)).body)).toEqual(['A', 'B', 'C']);
});

test('rate limiting backs off exponentially and keeps serving the cache', async ({ request }) => {
  await seed(request, timed('Cached', 1, 9));
  await getEvents(request);
  await seed(request, timed('Not yet', 1, 10));

  await fake(request, 'post', '/fail', { path: '/events', status: 403, reason: 'rateLimitExceeded', times: 1 });
  await travel(request, 6 * MIN);
  let { status, body } = await getEvents(request);
  expect(status).toBe(200);
  expect(summaries(body)).toEqual(['Cached']);
  expect(body.stale).toBe(true);
  expect(body.lastError).toMatch(/rate limit/i);
  expect(body.backoffUntil).toBeTruthy();
  let st = (await dbState(request)).google_calendar_sync_state[0];
  expect(st.error_count).toBe(1);
  const firstDelay = new Date(st.backoff_until).getTime() - Date.now();
  expect(firstDelay).toBeGreaterThan(30 * 1000);

  // while backing off, not even Sync now calls Google
  const since = await requestCount(request);
  ({ body } = await getEvents(request, { force: true }));
  expect(summaries(body)).toEqual(['Cached']);
  expect(body.stale).toBe(true);
  const sync = await (await request.post('/api/google-calendar/import/sync', auth(ctx.token))).json();
  expect(sync).toMatchObject({ synced: false, backingOff: true });
  expect(await newEventListCalls(request, since)).toHaveLength(0);

  // 429 next time: the back-off doubles
  await fake(request, 'post', '/fail', { path: '/events', status: 429, reason: 'rateLimitExceeded', times: 1 });
  await travel(request, firstDelay + 1000);
  ({ body } = await getEvents(request));
  expect(body.stale).toBe(true);
  st = (await dbState(request)).google_calendar_sync_state[0];
  expect(st.error_count).toBe(2);
  const secondDelay = new Date(st.backoff_until).getTime() - Date.now();
  expect(secondDelay).toBeGreaterThan(firstDelay * 1.5);

  // recovered
  await travel(request, secondDelay + 1000);
  ({ body } = await getEvents(request));
  expect(summaries(body)).toEqual(['Cached', 'Not yet']);
  expect(body).toMatchObject({ stale: false, lastError: null, backoffUntil: null });
  expect((await dbState(request)).google_calendar_sync_state[0].error_count).toBe(0);
});

test('a slow Google is time-boxed: cached events come back with stale: true', async ({ request }) => {
  test.slow();
  await seed(request, timed('Cached', 1, 9));
  await getEvents(request);
  await seed(request, timed('Slow new', 1, 10));
  await fake(request, 'post', '/latency', { ms: 10_000, path: '/events' });
  await travel(request, 6 * MIN);

  const started = Date.now();
  const { status, body } = await getEvents(request);
  const took = Date.now() - started;
  expect(status).toBe(200);
  expect(took).toBeLessThan(9_500);
  expect(took).toBeGreaterThan(7_000);
  expect(body.stale).toBe(true);
  expect(summaries(body)).toEqual(['Cached']);

  // the sync finishes in the background
  await fake(request, 'post', '/latency', { ms: 0 });
  await expect.poll(async () => summaries((await getEvents(request)).body), { timeout: 10_000 }).toEqual(['Cached', 'Slow new']);
});

test('revoked access -> 409 revoked; the account shows as revoked', async ({ request }) => {
  await getEvents(request);
  await fake(request, 'post', '/revoke-refresh-tokens', {});
  await fake(request, 'post', '/expire-access-tokens');
  await travel(request, 6 * MIN);
  const { status, body } = await getEvents(request);
  expect(status).toBe(409);
  expect(body.error).toBe('revoked');
  const st = await (await request.get('/api/google-calendar/status', auth(ctx.token))).json();
  expect(st).toMatchObject({ connected: false, status: 'revoked' });
  // later requests fail fast without calling Google
  const since = await requestCount(request);
  expect((await getEvents(request)).status).toBe(409);
  expect((await request.post('/api/google-calendar/import/sync', auth(ctx.token))).status()).toBe(409);
  expect(await newEventListCalls(request, since)).toHaveLength(0);
});

test('disconnect removes every cached Google event and sync state', async ({ request }) => {
  await seed(request, timed('A', 1, 9));
  await getEvents(request);
  let db = await dbState(request);
  expect(db.google_calendar_events).toHaveLength(1);

  await request.post('/api/google-calendar/disconnect', auth(ctx.token));
  db = await dbState(request);
  expect(db.google_calendar_events).toHaveLength(0);
  expect(db.google_calendar_sync_state).toHaveLength(0);
  expect((await getEvents(request)).status).toBe(409);
});

test('not connected -> 409 not_connected and no Google calls; other users\' data is separate', async ({ request }) => {
  await seed(request, timed('Mine', 1, 9));
  await getEvents(request);

  const other = signAccessToken({ id: 2, email: 'other@example.com' });
  const since = await requestCount(request);
  const res = await getEvents(request, { token: other });
  expect(res.status).toBe(409);
  expect(res.body.error).toBe('not_connected');
  expect((await request.post('/api/google-calendar/import/sync', auth(other))).status()).toBe(409);
  expect((await request.get('/api/google-calendar/import/state', auth(other))).status()).toBe(409);
  expect((await fake(request, 'get', '/requests')).slice(since)).toHaveLength(0);

  expect((await request.get('/api/google-calendar/import/events?from=2026-01-01&to=2026-01-02')).status()).toBe(401);
});

test('import turned off: no sync and no events', async ({ request }) => {
  await seed(request, timed('A', 1, 9));
  await request.post('/api/google-calendar/settings', { ...auth(ctx.token), data: { section: 'import', value: { enabled: false } } });
  const since = await requestCount(request);
  const { status, body } = await getEvents(request);
  expect(status).toBe(200);
  expect(body).toMatchObject({ enabled: false, events: [] });
  expect(await newEventListCalls(request, since)).toHaveLength(0);
});

test('state endpoint reports last sync and errors without calling Google', async ({ request }) => {
  let st = await (await request.get('/api/google-calendar/import/state', auth(ctx.token))).json();
  expect(st).toMatchObject({ enabled: true, calendarIds: ['primary'], syncedAt: null, lastError: null, calendars: [] });
  await getEvents(request);
  const since = await requestCount(request);
  st = await (await request.get('/api/google-calendar/import/state', auth(ctx.token))).json();
  expect(st.syncedAt).toBeTruthy();
  expect(st.calendars).toEqual([expect.objectContaining({ id: ctx.primaryCalendarId, primary: true, lastError: null })]);
  expect((await fake(request, 'get', '/requests')).slice(since)).toHaveLength(0);
});

test('bad ranges are rejected', async ({ request }) => {
  expect((await getEvents(request, { from: 'yesterday', to: dayStr(1) })).status).toBe(400);
  expect((await getEvents(request, { from: dayStr(5), to: dayStr(1) })).status).toBe(400);
  expect((await getEvents(request, { from: dayStr(0), to: dayStr(200) })).status).toBe(400);
});
