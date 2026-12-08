// In-memory state of the fake Google (OAuth + Calendar API). Shared by every fake-google/*.js file.
//
// Calendars and events are per Google user (`sub`). Every change to an event bumps a global
// change counter (`seq`); sync tokens are "sync-<calendarId>-<seq>", so an incremental
// events.list returns the events whose _seq is greater. Deleted events stay as
// status:'cancelled' tombstones, like Google.
//
// The fake only stores single event instances (recurring series are seeded as instances with
// a shared recurringEventId); `singleEvents` is accepted and ignored.

const SCOPE = {
  calendarList: 'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  eventsRead: 'https://www.googleapis.com/auth/calendar.events.readonly',
  appCreated: 'https://www.googleapis.com/auth/calendar.app.created',
};

const state = {};

function reset() {
  Object.assign(state, {
    seq: 0,
    counter: 0,
    users: {},           // sub -> { sub, email, calendars: { id -> calendar } }
    codes: {},           // code -> { sub, email, scope, redirectUri, clientId }
    accessTokens: {},    // token -> { sub, scope, expiresAt, refreshToken }
    refreshTokens: {},   // token -> { sub, scope, revoked }
    consent: null,       // next consent decision { sub, email, scopes?, deny? }
    lastAuthRequest: null,
    accessTtlSeconds: 3600,
    minSyncSeq: 0,       // sync tokens below this -> 410 Gone
    pageSize: null,      // overrides maxResults when set
    failures: [],        // [{ method, path, status, reason, times }]
    latency: { ms: 0, path: '' }, // delay Calendar API requests whose path contains `path`
    requests: [],        // [{ method, path, query }]
  });
}
reset();

const nextId = (prefix) => `${prefix}${++state.counter}`;
const now = () => new Date().toISOString();

function ensureUser(sub, email) {
  if (!state.users[sub]) {
    const primaryId = email || `${sub}@example.com`;
    state.users[sub] = { sub, email: primaryId, calendars: {} };
    state.users[sub].calendars[primaryId] = {
      id: primaryId, summary: primaryId, primary: true, accessRole: 'owner',
      backgroundColor: '#9fc6e7', timeZone: 'UTC', createdByApp: false, deleted: false, events: {},
    };
  }
  return state.users[sub];
}

function findUserByEmail(email) {
  return Object.values(state.users).find((u) => u.email === email) || null;
}

function getCalendar(sub, calendarId) {
  const user = state.users[sub];
  if (!user) return null;
  const id = calendarId === 'primary'
    ? Object.values(user.calendars).find((c) => c.primary)?.id
    : decodeURIComponent(calendarId);
  const cal = user.calendars[id];
  return cal && !cal.deleted ? cal : null;
}

function createCalendar(sub, { id, summary, primary = false, accessRole = 'owner', backgroundColor = '#7bd148', timeZone = 'UTC', createdByApp = false } = {}) {
  const user = ensureUser(sub);
  const calId = id || `${nextId('cal')}@group.calendar.google.com`;
  user.calendars[calId] = {
    id: calId, summary: summary || calId, primary, accessRole, backgroundColor, timeZone,
    createdByApp, deleted: false, events: {},
  };
  return user.calendars[calId];
}

function deleteCalendar(sub, calendarId) {
  const cal = getCalendar(sub, calendarId);
  if (cal) cal.deleted = true;
  return !!cal;
}

function bump(event) {
  event._seq = ++state.seq;
  event.updated = now();
  event.etag = `"${state.seq}"`;
  return event;
}

function insertEvent(sub, calendarId, data) {
  const cal = getCalendar(sub, calendarId);
  if (!cal) return null;
  const id = data.id || nextId('evt');
  const event = {
    kind: 'calendar#event',
    status: 'confirmed',
    summary: '',
    sequence: 0,
    ...JSON.parse(JSON.stringify(data)),
    id,
    created: now(),
    htmlLink: `https://calendar.google.com/calendar/event?eid=${encodeURIComponent(id)}`,
    iCalUID: `${id}@google.com`,
  };
  cal.events[id] = bump(event);
  return event;
}

/** Shallow merge, but extendedProperties.private/shared merge one level deeper (like Google). */
function patchEvent(sub, calendarId, eventId, patch) {
  const cal = getCalendar(sub, calendarId);
  const event = cal && cal.events[eventId];
  if (!event) return null;
  const p = JSON.parse(JSON.stringify(patch || {}));
  if (p.extendedProperties) {
    event.extendedProperties = {
      private: { ...(event.extendedProperties?.private || {}), ...(p.extendedProperties.private || {}) },
      shared: { ...(event.extendedProperties?.shared || {}), ...(p.extendedProperties.shared || {}) },
    };
    delete p.extendedProperties;
  }
  Object.assign(event, p, { id: event.id });
  event.sequence = (event.sequence || 0) + 1;
  return bump(event);
}

function deleteEvent(sub, calendarId, eventId) {
  const cal = getCalendar(sub, calendarId);
  const event = cal && cal.events[eventId];
  if (!event || event.status === 'cancelled') return null;
  event.status = 'cancelled';
  return bump(event);
}

/** Event as Google returns it (internal fields removed). */
function publicEvent(event) {
  const { _seq, ...rest } = event;
  return rest;
}

function startMs(event) {
  const s = event.start || {};
  return s.dateTime ? Date.parse(s.dateTime) : s.date ? Date.parse(`${s.date}T00:00:00Z`) : 0;
}
function endMs(event) {
  const e = event.end || {};
  return e.dateTime ? Date.parse(e.dateTime) : e.date ? Date.parse(`${e.date}T00:00:00Z`) : startMs(event);
}

/** Does a token carry a scope? */
const hasScope = (token, scope) => String(token?.scope || '').split(/\s+/).includes(scope);

module.exports = {
  SCOPE, state, reset, nextId, ensureUser, findUserByEmail, getCalendar, createCalendar, deleteCalendar,
  insertEvent, patchEvent, deleteEvent, publicEvent, startMs, endMs, hasScope,
};
