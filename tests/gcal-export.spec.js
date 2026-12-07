// T-010: scheduled tasks -> Google Calendar ("Portfolio tasks" calendar), with edits made in
// Google flowing back. Runs against the fake Google (tests/support/fake-google) + mock DB.
const { test, expect } = require('@playwright/test');
const { resetDb, dbState } = require('./support/helpers');
const { fake, resetFakeGoogle, connectGoogle } = require('./support/google');

const TZ = 'America/New_York';

function ymdIn(tz, ms = Date.now()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
/** UTC offset of TZ on a date, as "+HH:MM" / "-HH:MM" (noon, so DST changes at 2am don't matter). */
function offsetOn(ymd, tz = TZ) {
  const ms = Date.parse(`${ymd}T12:00:00Z`);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const off = (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - ms) / 60000;
  const a = Math.abs(off);
  return `${off >= 0 ? '+' : '-'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

const TODAY = ymdIn(TZ);
const TOMORROW = addDays(TODAY, 1);
const auth = (token) => ({ authorization: token });

const item = (itemId, text, start, end, extra = {}) => ({
  itemId, textString: text, scheduledDate: extra.scheduledDate || null, scheduledTime: start, scheduledStartTime: start,
  scheduledEndTime: end, taskTimeEstimate: 30, complete: false, color: '#e53935', ...extra,
});
const list = (title, items, extra = {}) => ({ title, items, visible: true, color: '#2196f3', ...extra });

let g; // { token, sub, ... } from connectGoogle

async function saveDay(request, date, lists) {
  const res = await request.post('/api/lists', {
    headers: auth(g.token), data: { action: 'createList', data: JSON.stringify({ parent_page: 'dashboard', date, lists }) },
  });
  expect(res.ok()).toBeTruthy();
}
async function storedDay(request, date) {
  const db = await dbState(request);
  const row = db.lists.find((l) => l.parent_page === 'dashboard' && l.list_date === date);
  return row ? row.lists_json : null;
}
const post = async (request, path, data) => {
  const res = await request.post(`/api/google-calendar/export${path}`, { headers: auth(g.token), data });
  return { status: res.status(), body: await res.json() };
};
const enable = (request, data = { timeZone: TZ }) => post(request, '/enable', data);
const sync = (request, data) => post(request, '/sync', { timeZone: TZ, ...data });

async function googleState(request) {
  const s = await fake(request, 'get', '/state');
  const user = s.users[g.sub];
  const calendars = Object.values(user.calendars);
  const exportCals = calendars.filter((c) => c.createdByApp && !c.deleted);
  const live = (c) => (c ? c.events.filter((e) => e.status !== 'cancelled') : []);
  return {
    raw: s, calendars, exportCals, exportCal: exportCals[0], primary: calendars.find((c) => c.primary),
    events: live(exportCals[0]), requests: s.requests,
  };
}
const writesSince = (requests, from) => requests.slice(from).filter((r) => r.method !== 'GET');
const byItem = (events, itemId) => events.find((e) => e.extendedProperties?.private?.portfolioItemId === itemId);
async function exportSettings(request) {
  const res = await request.get('/api/google-calendar/status', { headers: auth(g.token) });
  return (await res.json()).settings.export;
}

test.beforeEach(async ({ request }) => {
  await resetDb(request);
  await resetFakeGoogle(request);
  g = await connectGoogle(request);
});

test('enable creates the Portfolio tasks calendar once and one event per scheduled task, at local times', async ({ request }) => {
  await saveDay(request, TODAY, [
    list('Work', [
      item('a1', 'Standup', '9:00am', '9:30am'),
      item('a2', 'Lunch', '12:15pm', '', { taskTimeEstimate: 45 }),
      item('a3', 'Untimed', '', ''),
      item('a4', '   ', '3:00pm', '4:00pm'),
      item('a5', 'Short', '5:00pm', '5:05pm'),
    ]),
    list('Hidden', [item('b1', 'Hidden list task', '6:00pm', '7:00pm')], { visible: false, color: '#43a047' }),
  ]);
  await saveDay(request, TOMORROW, [list('Work', [item('c1', 'Stored tomorrow, planned later', '8:00am', '9:00am', { scheduledDate: addDays(TODAY, 3) })])]);
  await saveDay(request, addDays(TODAY, 120), [list('Work', [item('d1', 'Far future', '8:00am', '9:00am')])]);
  await saveDay(request, addDays(TODAY, -30), [list('Work', [item('e1', 'Long ago', '8:00am', '9:00am')])]);

  const res = await enable(request);
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ ok: true, created: 5, more: false, export: { enabled: true, calendarName: 'Portfolio tasks', timeZone: TZ } });

  const gs = await googleState(request);
  expect(gs.exportCals).toHaveLength(1);
  expect(gs.exportCal.summary).toBe('Portfolio tasks');
  expect(res.body.export.calendarId).toBe(gs.exportCal.id);
  expect(gs.events.map((e) => e.summary).sort()).toEqual(['Hidden list task', 'Lunch', 'Short', 'Standup', 'Stored tomorrow, planned later']);

  const off = offsetOn(TODAY);
  const standup = byItem(gs.events, 'a1');
  expect(standup.start).toEqual({ dateTime: `${TODAY}T09:00:00${off}`, timeZone: TZ });
  expect(standup.end).toEqual({ dateTime: `${TODAY}T09:30:00${off}`, timeZone: TZ });
  expect(standup.description).toBe('Work\nCreated by Portfolio');
  expect(standup.colorId).toBe('11'); // #e53935 -> Tomato
  expect(byItem(gs.events, 'a2').end.dateTime).toBe(`${TODAY}T13:00:00${off}`); // start + estimate
  expect(byItem(gs.events, 'a5').end.dateTime).toBe(`${TODAY}T17:15:00${off}`); // at least 15 min
  const later = addDays(TODAY, 3);
  expect(byItem(gs.events, 'c1').start.dateTime).toBe(`${later}T08:00:00${offsetOn(later)}`); // its own scheduledDate
  // instant check independent of formatting
  expect(Date.parse(standup.start.dateTime)).toBe(Date.parse(new Date(`${TODAY}T09:00:00${off}`)));

  // every event carries the loop-prevention marker
  for (const e of gs.events) {
    expect(e.extendedProperties.private).toMatchObject({ portfolioApp: '1' });
    expect(e.extendedProperties.private.portfolioItemId).toBeTruthy();
  }
  // nothing written to the person's own calendar
  expect(gs.primary.events).toHaveLength(0);
  expect(gs.requests.filter((r) => r.method !== 'GET' && r.path.includes(encodeURIComponent(gs.primary.id)))).toHaveLength(0);

  const db = await dbState(request);
  expect(db.google_event_links).toHaveLength(5);
  expect((await exportSettings(request))).toMatchObject({ enabled: true, calendarId: gs.exportCal.id, lastError: null });

  // enabling again: same calendar, no writes
  const before = gs.requests.length;
  const again = await enable(request);
  expect(again.body).toMatchObject({ ok: true, created: 0, updated: 0, deleted: 0 });
  const gs2 = await googleState(request);
  expect(gs2.exportCals).toHaveLength(1);
  expect(writesSince(gs2.requests, before)).toHaveLength(0);
});

test('edits patch the event, deleting/unscheduling deletes it, unchanged tasks cause no writes', async ({ request }) => {
  const items = [
    item('t1', 'Write report', '10:00am', '11:00am'),
    item('t2', 'Call Bob', '1:00pm', '1:30pm'),
    item('t3', 'Gym', '6:00pm', '7:00pm'),
    item('t4', 'Read', '8:00pm', '9:00pm'),
    item('t5', 'Groceries', '5:00pm', '5:30pm'),
    item('t6', 'Same', '7:00am', '7:30am'),
  ];
  await saveDay(request, TODAY, [list('Work', items)]);
  await enable(request);
  const { events: initial, requests } = await googleState(request);
  const ids = Object.fromEntries(initial.map((e) => [e.extendedProperties.private.portfolioItemId, e.id]));
  let mark = requests.length;

  // unchanged -> no writes
  let r = await sync(request, { dates: [TODAY] });
  expect(r.body).toMatchObject({ ok: true, created: 0, updated: 0, deleted: 0, changedDates: [] });
  expect(writesSince((await googleState(request)).requests, mark)).toHaveLength(0);

  const edited = [
    { ...items[0], textString: 'Write final report' },                 // text
    { ...items[1], scheduledStartTime: '2:00pm', scheduledTime: '2:00pm', scheduledEndTime: '2:45pm' }, // time
    { ...items[2], complete: true },                                    // completion
    // t4 deleted
    { ...items[4], scheduledStartTime: '', scheduledTime: '', scheduledEndTime: '' }, // unscheduled
    items[5],                                                           // unchanged
  ];
  await saveDay(request, TODAY, [list('Work', edited)]);
  // t1 moved to another date (item stays in today's list object, scheduledDate changes)
  const moved = { ...edited[0], scheduledDate: TOMORROW };
  await saveDay(request, TODAY, [list('Work', [moved, ...edited.slice(1)])]);

  mark = (await googleState(request)).requests.length;
  r = await sync(request, { dates: [TODAY] });
  expect(r.body).toMatchObject({ ok: true, created: 0, updated: 3, deleted: 2 });

  const gs = await googleState(request);
  expect(writesSince(gs.requests, mark).map((w) => w.method).sort()).toEqual(['DELETE', 'DELETE', 'PATCH', 'PATCH', 'PATCH']);
  const ev = (itemId) => gs.events.find((e) => e.id === ids[itemId]);
  expect(ev('t1').summary).toBe('Write final report');
  expect(ev('t1').start.dateTime).toBe(`${TOMORROW}T10:00:00${offsetOn(TOMORROW)}`);
  expect(ev('t2').start.dateTime).toBe(`${TODAY}T14:00:00${offsetOn(TODAY)}`);
  expect(ev('t2').end.dateTime).toBe(`${TODAY}T14:45:00${offsetOn(TODAY)}`);
  expect(ev('t3').summary).toBe('✓ Gym');
  expect(ev('t4')).toBeUndefined();
  expect(ev('t5')).toBeUndefined();
  expect(ev('t6').etag).toBe(initial.find((e) => e.id === ids.t6).etag);
  expect((await dbState(request)).google_event_links.map((l) => l.item_id).sort()).toEqual(['t1', 't2', 't3', 't6']);

  // item moved between day list objects: event patched (one write), no delete + create
  await saveDay(request, TODAY, [list('Work', edited.slice(1).filter((i) => i.itemId !== 't5'))]);
  await saveDay(request, TOMORROW, [list('Work', [{ ...moved, scheduledDate: TOMORROW, scheduledStartTime: '11:00am', scheduledTime: '11:00am', scheduledEndTime: '12:00pm' }])]);
  r = await sync(request, { dates: [TODAY, TOMORROW] });
  expect(r.body).toMatchObject({ created: 0, updated: 1, deleted: 0 });
  const after = await googleState(request);
  expect(after.events.find((e) => e.id === ids.t1).start.dateTime).toBe(`${TOMORROW}T11:00:00${offsetOn(TOMORROW)}`);
  expect((await dbState(request)).google_event_links.find((l) => l.item_id === 't1').list_date).toBe(TOMORROW);
});

test('repeated and concurrent syncs are idempotent (no duplicate events)', async ({ request }) => {
  await saveDay(request, TODAY, [list('Work', [item('x1', 'One', '9:00am', '10:00am')])]);
  await enable(request);
  await saveDay(request, TODAY, [list('Work', [item('x1', 'One', '9:00am', '10:00am'), item('x2', 'Two', '11:00am', '12:00pm'), item('x3', 'Three', '1:00pm', '2:00pm')])]);

  // two tabs syncing the same day at the same time
  const results = await Promise.all([sync(request, { dates: [TODAY] }), sync(request, { dates: [TODAY] })]);
  results.forEach((r) => expect(r.status).toBe(200));
  let gs = await googleState(request);
  expect(gs.events.map((e) => e.summary).sort()).toEqual(['One', 'Three', 'Two']);

  // the second tab's insert hit the deterministic event id (409) and overwrote instead of duplicating
  const writes = gs.requests.filter((q) => q.method !== 'GET');
  expect(writes.filter((q) => q.method === 'POST' && q.path.endsWith('/events')).length).toBeGreaterThanOrEqual(2);
  const db = await dbState(request);
  expect(db.google_event_links.map((l) => l.item_id).sort()).toEqual(['x1', 'x2', 'x3']);

  // repeating (e.g. a retry) changes nothing
  const r = await sync(request, { dates: [TODAY], full: true });
  expect(r.body).toMatchObject({ created: 0, updated: 0, deleted: 0 });
  gs = await googleState(request);
  expect(gs.events).toHaveLength(3);
});

test('items without an itemId are given one, exported and reported in changedDates', async ({ request }) => {
  const { itemId, ...noId } = item('ignored', 'Old task', '9:00am', '9:30am');
  await saveDay(request, TOMORROW, [list('Work', [noId, { textString: '', scheduledStartTime: '' }])]);
  const r = await enable(request);
  expect(r.body.created).toBe(1);
  expect(r.body.changedDates).toEqual([TOMORROW]);
  const stored = await storedDay(request, TOMORROW);
  const newId = stored[0].items[0].itemId;
  expect(newId).toMatch(/^[0-9a-f-]{36}$/);
  expect(stored[0].items[1].itemId).toBeUndefined(); // nothing to export: left alone
  const gs = await googleState(request);
  expect(byItem(gs.events, newId).summary).toBe('Old task');
});

test.describe('pull: changes made in Google flow back to the tasks', () => {
  let ids;
  test.beforeEach(async ({ request }) => {
    await saveDay(request, TODAY, [list('Work', [
      item('p1', 'Move me', '9:00am', '10:00am'),
      item('p2', 'Rename me', '11:00am', '11:30am'),
      item('p3', 'Next day', '1:00pm', '2:00pm'),
      item('p4', 'Delete me', '3:00pm', '4:00pm'),
      item('p5', 'Finish me', '5:00pm', '5:30pm'),
    ])]);
    await enable(request);
    const gs = await googleState(request);
    ids = Object.fromEntries(gs.events.map((e) => [e.extendedProperties.private.portfolioItemId, e.id]));
  });

  test('move, rename, cross-day move, completion and delete are applied to the stored lists', async ({ request }) => {
    const cal = (await googleState(request)).exportCal.id;
    const patch = (eventId, p) => fake(request, 'post', '/events/patch', { sub: g.sub, calendarId: cal, eventId, patch: p });
    const off = offsetOn(TODAY);
    const in2 = addDays(TODAY, 2);
    await patch(ids.p1, { start: { dateTime: `${TODAY}T15:30:00${off}` }, end: { dateTime: `${TODAY}T16:45:00${off}` } });
    await patch(ids.p2, { summary: 'Renamed in Google' });
    await patch(ids.p3, { start: { dateTime: `${in2}T08:00:00${offsetOn(in2)}` }, end: { dateTime: `${in2}T08:30:00${offsetOn(in2)}` } });
    await patch(ids.p5, { summary: '✓ Finish me' });
    await fake(request, 'post', '/events/delete', { sub: g.sub, calendarId: cal, eventId: ids.p4 });
    // a change to an event outside the app's marker set is ignored
    await fake(request, 'post', '/events', { sub: g.sub, calendarId: cal, event: { summary: 'Made in Google', start: { dateTime: `${TODAY}T07:00:00${off}` }, end: { dateTime: `${TODAY}T08:00:00${off}` } } });

    const mark = (await googleState(request)).requests.length;
    const r = await sync(request, { dates: [] }); // the dashboard's periodic pull
    expect(r.status).toBe(200);
    expect(r.body.changedDates).toEqual([TODAY, in2].sort());
    expect(r.body.pulled).toBe(5);
    expect(r.body.conflicts).toBe(0);
    // applying Google's changes doesn't write back to Google
    expect(writesSince((await googleState(request)).requests, mark)).toHaveLength(0);

    const today = await storedDay(request, TODAY);
    const get = (id) => today[0].items.find((i) => i.itemId === id);
    expect(get('p1')).toMatchObject({ scheduledStartTime: '3:30pm', scheduledTime: '3:30pm', scheduledEndTime: '4:45pm', taskTimeEstimate: 75 });
    expect(get('p2')).toMatchObject({ textString: 'Renamed in Google', scheduledStartTime: '11:00am' });
    expect(get('p3')).toBeUndefined(); // moved to the other day's list object
    expect(get('p4')).toMatchObject({ textString: 'Delete me', scheduledStartTime: '', scheduledEndTime: '', scheduledCheckbox: false });
    expect(get('p5')).toMatchObject({ textString: 'Finish me', complete: true });

    const other = await storedDay(request, in2);
    expect(other).toHaveLength(1);
    expect(other[0]).toMatchObject({ title: 'Work', color: '#2196f3', visible: true });
    expect(other[0].items[0]).toMatchObject({ itemId: 'p3', textString: 'Next day', scheduledDate: in2, scheduledStartTime: '8:00am', scheduledEndTime: '8:30am' });

    const links = (await dbState(request)).google_event_links;
    expect(links.map((l) => l.item_id).sort()).toEqual(['p1', 'p2', 'p3', 'p5']);
    expect(links.find((l) => l.item_id === 'p3').list_date).toBe(in2);

    // the next pull / push of those days is a no-op
    const mark2 = (await googleState(request)).requests.length;
    const again = await sync(request, { dates: [TODAY, in2] });
    expect(again.body).toMatchObject({ changedDates: [], created: 0, updated: 0, deleted: 0, pulled: 0 });
    expect(writesSince((await googleState(request)).requests, mark2)).toHaveLength(0);

    // the pull asked only for the app's events changed since the last pull
    const listCalls = (await googleState(request)).requests.filter((q) => q.method === 'GET' && q.path.endsWith('/events'));
    const last = listCalls[listCalls.length - 1].query;
    expect(last).toMatchObject({ showDeleted: 'true', privateExtendedProperty: 'portfolioApp=1' });
    expect(last.updatedMin).toBeTruthy();
  });

  test('moving into an existing day list object adds the task to the list with the same title', async ({ request }) => {
    await saveDay(request, TOMORROW, [list('Home', [item('h1', 'Dishes', '7:00pm', '7:30pm')]), list('Work', [{ textString: '', scheduledStartTime: '' }])]);
    const cal = (await googleState(request)).exportCal.id;
    await fake(request, 'post', '/events/patch', {
      sub: g.sub, calendarId: cal, eventId: ids.p1,
      patch: { start: { dateTime: `${TOMORROW}T09:00:00${offsetOn(TOMORROW)}` }, end: { dateTime: `${TOMORROW}T10:00:00${offsetOn(TOMORROW)}` } },
    });
    const r = await sync(request, { dates: [] });
    expect(r.body.changedDates).toEqual([TODAY, TOMORROW]);
    const tomorrow = await storedDay(request, TOMORROW);
    expect(tomorrow.map((l) => l.title)).toEqual(['Home', 'Work']);
    expect(tomorrow[1].items.map((i) => i.itemId)).toEqual(['p1']); // empty placeholder row replaced
    expect(tomorrow[0].items.map((i) => i.itemId)).toEqual(['h1']);
  });

  test('conflict (changed in the app and in Google since the last sync): the app wins', async ({ request }) => {
    const cal = (await googleState(request)).exportCal.id;
    // app side: p1 renamed and saved, but not yet synced
    const today = await storedDay(request, TODAY);
    today[0].items[0].textString = 'App name';
    await saveDay(request, TODAY, today);
    // Google side: same event moved
    const off = offsetOn(TODAY);
    await fake(request, 'post', '/events/patch', { sub: g.sub, calendarId: cal, eventId: ids.p1, patch: { summary: 'Google name', start: { dateTime: `${TODAY}T18:00:00${off}` }, end: { dateTime: `${TODAY}T19:00:00${off}` } } });
    // p2: moved in the app, deleted in Google
    today[0].items[1].scheduledStartTime = '11:15am';
    today[0].items[1].scheduledTime = '11:15am';
    await saveDay(request, TODAY, today);
    await fake(request, 'post', '/events/delete', { sub: g.sub, calendarId: cal, eventId: ids.p2 });

    const r = await sync(request, { dates: [TODAY] });
    expect(r.body).toMatchObject({ ok: true, conflicts: 2, changedDates: [] });
    const gs = await googleState(request);
    const p1 = gs.events.find((e) => e.id === ids.p1);
    expect(p1.summary).toBe('App name');
    expect(p1.start.dateTime).toBe(`${TODAY}T09:00:00${off}`);
    const p2 = gs.events.find((e) => e.id === ids.p2); // restored
    expect(p2.start.dateTime).toBe(`${TODAY}T11:15:00${off}`);
    const stored = await storedDay(request, TODAY);
    expect(stored[0].items[0]).toMatchObject({ textString: 'App name', scheduledStartTime: '9:00am' });

    // settled: nothing more to do
    const again = await sync(request, { dates: [TODAY] });
    expect(again.body).toMatchObject({ conflicts: 0, created: 0, updated: 0, deleted: 0, pulled: 0 });
  });

  test('deleted or unscheduled in the app but edited in Google: the app wins and the event goes', async ({ request }) => {
    const cal = (await googleState(request)).exportCal.id;
    const today = await storedDay(request, TODAY);
    today[0].items = today[0].items.filter((i) => i.itemId !== 'p1'); // p1 deleted in the app
    const p2 = today[0].items.find((i) => i.itemId === 'p2');
    Object.assign(p2, { scheduledStartTime: '', scheduledTime: '', scheduledEndTime: '' }); // p2 unscheduled
    await saveDay(request, TODAY, today);
    await fake(request, 'post', '/events/patch', { sub: g.sub, calendarId: cal, eventId: ids.p1, patch: { summary: 'Edited in Google' } });
    await fake(request, 'post', '/events/patch', { sub: g.sub, calendarId: cal, eventId: ids.p2, patch: { summary: 'Edited in Google too' } });

    const r = await sync(request, { dates: [TODAY] });
    expect(r.body).toMatchObject({ ok: true, deleted: 2, changedDates: [] });
    const gs = await googleState(request);
    expect(gs.events.map((e) => e.id)).not.toContain(ids.p1);
    expect(gs.events.map((e) => e.id)).not.toContain(ids.p2);
    const stored = await storedDay(request, TODAY);
    expect(stored[0].items.find((i) => i.itemId === 'p2')).toMatchObject({ textString: 'Rename me', scheduledStartTime: '' });
    expect((await dbState(request)).google_event_links.map((l) => l.item_id).sort()).toEqual(['p3', 'p4', 'p5']);
  });

  test('turning an event into an all-day event in Google restores the timed event', async ({ request }) => {
    const cal = (await googleState(request)).exportCal.id;
    await fake(request, 'post', '/events/patch', { sub: g.sub, calendarId: cal, eventId: ids.p1, patch: { start: { date: TODAY }, end: { date: TOMORROW } } });
    const r = await sync(request, { dates: [] });
    expect(r.body).toMatchObject({ updated: 1, changedDates: [] });
    const ev = (await googleState(request)).events.find((e) => e.id === ids.p1);
    expect(ev.start.dateTime).toBe(`${TODAY}T09:00:00${offsetOn(TODAY)}`);
  });
});

test('rate limits: retried in the request, then back-off with the error in settings; saves unaffected', async ({ request }) => {
  await saveDay(request, TODAY, [list('Work', [item('r1', 'One', '9:00am', '10:00am')])]);
  await enable(request);

  // one 429 -> retried transparently
  await saveDay(request, TODAY, [list('Work', [item('r1', 'One', '9:00am', '10:00am'), item('r2', 'Two', '10:00am', '11:00am')])]);
  await fake(request, 'post', '/fail', { method: 'POST', path: '/events', status: 429, reason: 'rateLimitExceeded', times: 1 });
  let r = await sync(request, { dates: [TODAY] });
  expect(r.body).toMatchObject({ ok: true, created: 1 });

  // persistent rate limit -> error recorded, back-off
  await saveDay(request, TODAY, [list('Work', [item('r1', 'One', '9:00am', '10:00am'), item('r2', 'Two', '10:00am', '11:00am'), item('r3', 'Three', '1:00pm', '2:00pm')])]);
  // 3 = the first try + both in-request retries
  await fake(request, 'post', '/fail', { method: 'POST', path: '/events', status: 403, reason: 'rateLimitExceeded', times: 3 });
  r = await sync(request, { dates: [TODAY] });
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ ok: false, error: 'rate_limited' });
  expect(Date.parse(r.body.retryAt)).toBeGreaterThan(Date.now());
  let settings = await exportSettings(request);
  expect(settings.lastError).toMatchObject({ code: 'rate_limited' });
  expect(settings.backoffUntil).toBe(r.body.retryAt);

  // the list itself was saved fine
  expect((await storedDay(request, TODAY))[0].items).toHaveLength(3);

  // while backing off, automatic syncs don't call Google
  const mark = (await googleState(request)).requests.length;
  r = await sync(request, { dates: [TODAY] });
  expect(r.body).toMatchObject({ ok: false, error: 'rate_limited' });
  expect((await googleState(request)).requests.length).toBe(mark);

  // "Sync now" ignores the back-off and clears the error once Google answers again
  r = await sync(request, { full: true });
  expect(r.body).toMatchObject({ ok: true, created: 1 });
  settings = await exportSettings(request);
  expect(settings).toMatchObject({ lastError: null, backoffUntil: null });
  expect((await googleState(request)).events).toHaveLength(3);
});

test('at most 50 Google writes per request; the rest follow on the next call', async ({ request }) => {
  const many = Array.from({ length: 60 }, (_, i) => item(`m${i}`, `Task ${i}`, '9:00am', '9:30am'));
  await saveDay(request, TOMORROW, [list('Work', many)]);
  let r = await enable(request);
  expect(r.body).toMatchObject({ ok: true, created: 50, more: true });
  r = await sync(request, { dates: [TOMORROW] });
  expect(r.body).toMatchObject({ ok: true, created: 10, more: false });
  expect((await googleState(request)).events).toHaveLength(60);
});

test('a linked event that vanished is re-created', async ({ request }) => {
  await saveDay(request, TODAY, [list('Work', [item('v1', 'Vanish', '9:00am', '10:00am')])]);
  await enable(request);
  await saveDay(request, TODAY, [list('Work', [item('v1', 'Vanished', '9:00am', '10:00am')])]);
  await fake(request, 'post', '/fail', { method: 'PATCH', path: '/events/', status: 404, reason: 'notFound', times: 1 });
  const r = await sync(request, { dates: [TODAY] });
  expect(r.body).toMatchObject({ ok: true });
  const gs = await googleState(request);
  expect(gs.events).toHaveLength(1);
  expect(gs.events[0].summary).toBe('Vanished');
});

test('a deleted export calendar is reported and re-created on the next enable', async ({ request }) => {
  await saveDay(request, TODAY, [list('Work', [item('k1', 'Keep', '9:00am', '10:00am')])]);
  await enable(request);
  const first = (await googleState(request)).exportCal.id;
  await fake(request, 'post', '/calendars/delete', { sub: g.sub, calendarId: first });

  const r = await sync(request, { dates: [TODAY] });
  expect(r.status).toBe(409);
  expect(r.body.error).toBe('calendar_deleted');
  const settings = await exportSettings(request);
  expect(settings).toMatchObject({ enabled: false, calendarId: null });
  expect(settings.lastError).toMatchObject({ code: 'calendar_deleted' });
  expect((await dbState(request)).google_event_links).toHaveLength(0);
  expect((await sync(request, { dates: [TODAY] })).body.error).toBe('export_disabled');

  const again = await enable(request);
  expect(again.body).toMatchObject({ ok: true, created: 1 });
  const gs = await googleState(request);
  expect(gs.exportCal.id).not.toBe(first);
  expect(gs.events.map((e) => e.summary)).toEqual(['Keep']);
  expect((await exportSettings(request)).lastError).toBeNull();
});

test('disable keeps the calendar by default; with removeCalendar it is deleted', async ({ request }) => {
  await saveDay(request, TODAY, [list('Work', [item('d1', 'Task', '9:00am', '10:00am')])]);
  await enable(request);
  const calId = (await googleState(request)).exportCal.id;

  let r = await post(request, '/disable', {});
  expect(r.body).toMatchObject({ ok: true, removedCalendar: false, export: { enabled: false, calendarId: calId } });
  const mark = (await googleState(request)).requests.length;
  expect((await sync(request, { dates: [TODAY] })).body.error).toBe('export_disabled');
  expect((await googleState(request)).requests.length).toBe(mark); // no Google calls while off
  expect((await googleState(request)).events).toHaveLength(1);

  // turning it back on re-uses the calendar and its events
  r = await enable(request);
  expect(r.body).toMatchObject({ created: 0, export: { calendarId: calId } });

  r = await post(request, '/disable', { removeCalendar: true });
  expect(r.body).toMatchObject({ ok: true, removedCalendar: true, export: { enabled: false, calendarId: null } });
  const gs = await googleState(request);
  expect(gs.exportCals).toHaveLength(0);
  expect(gs.primary).toBeTruthy(); // the person's own calendar is untouched
  expect((await dbState(request)).google_event_links).toHaveLength(0);
});

test('disconnect deletes the links but leaves the Google calendar and events alone', async ({ request }) => {
  await saveDay(request, TODAY, [list('Work', [item('z1', 'Task', '9:00am', '10:00am')])]);
  await enable(request);
  expect((await dbState(request)).google_event_links).toHaveLength(1);
  const res = await request.post('/api/google-calendar/disconnect', { headers: auth(g.token) });
  expect(res.ok()).toBeTruthy();
  expect((await dbState(request)).google_event_links).toHaveLength(0);
  const gs = await googleState(request);
  expect(gs.exportCals).toHaveLength(1);
  expect(gs.events).toHaveLength(1);
});

test('not connected -> 409 not_connected; disabled -> 409 export_disabled; bad input -> 400', async ({ request }) => {
  await request.post('/api/google-calendar/disconnect', { headers: auth(g.token) });
  for (const path of ['/enable', '/sync', '/disable']) {
    const r = await post(request, path, { timeZone: TZ, dates: [] }); // eslint-disable-line no-await-in-loop
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('not_connected');
  }
  g = await connectGoogle(request);
  expect((await sync(request, { dates: [TODAY] })).body.error).toBe('export_disabled');
  expect((await post(request, '/sync', { dates: ['tomorrow'] })).status).toBe(400);
  expect((await post(request, '/sync', { dates: [], timeZone: 'Mars/Olympus' })).status).toBe(400);
  expect((await post(request, '/enable', { timeZone: 42 })).status).toBe(400);
  expect((await request.post('/api/google-calendar/export/sync', { data: {} })).status()).toBe(401);
});

test('revoked access -> 409 revoked', async ({ request }) => {
  await saveDay(request, TODAY, [list('Work', [item('q1', 'Task', '9:00am', '10:00am')])]);
  await enable(request);
  await fake(request, 'post', '/revoke-refresh-tokens', {});
  const r = await sync(request, { dates: [TODAY] });
  expect(r.status).toBe(409);
  expect(r.body.error).toBe('revoked');
});
