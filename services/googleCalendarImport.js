// T-009: Google -> app sync. Reads events from the user's selected Google calendars into a
// Postgres cache (google_calendar_events / google_calendar_sync_state, migration
// 20261206000001_google_calendar_events.sql) and serves them to the dashboard.
//
// - Google is the source of truth. This module never writes to Google.
// - Sync is incremental with Google's nextSyncToken. A full sync of the window
//   (today - 60 days .. today + 365 days, singleEvents=true) happens on the first sync, after
//   a 410 Gone, and when the last full sync is more than 7 days old (moves the horizon).
// - Freshness: getEvents() syncs first when the last sync is > 5 minutes old (force: always,
//   but at most once per 30 s per user). A sync is time-boxed to ~8 s; after that the cached
//   events are returned with stale: true and the sync finishes in the background.
// - Errors: rate limits (403 rate*/429) and other Google failures back off exponentially per
//   calendar and keep serving the cache; 404 (calendar removed/unshared) drops its cache;
//   revoked access / not connected propagate as the foundation's typed errors.
// - Events created by the app itself (T-010 marker extendedProperties.private.portfolioApp = "1")
//   and cancelled events are never cached.
const pool = require('../databaseConnection/database');
const google = require('./googleClient');

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_BACK_DAYS = 60;
const WINDOW_AHEAD_DAYS = 365;
const WINDOW_STALE_MS = 7 * DAY_MS;
const FRESH_MS = 5 * 60 * 1000;
const MIN_SYNC_INTERVAL_MS = 30 * 1000;
const TIME_BOX_MS = 8000;
const BACKOFF_BASE_MS = 30 * 1000;
const BACKOFF_MAX_MS = 30 * 60 * 1000;
const MAX_PAGES = 100; // safety net against a misbehaving pageToken loop
const MAX_RANGE_DAYS = 100;
const APP_MARKER = 'portfolioApp';

// Google Calendar's event colours (colorId -> colour as shown in the Google Calendar UI).
const EVENT_COLORS = {
  1: '#7986cb', 2: '#33b679', 3: '#8e24aa', 4: '#e67c73', 5: '#f6bf26', 6: '#f4511e',
  7: '#039be5', 8: '#616161', 9: '#3f51b5', 10: '#0b8043', 11: '#d50000',
};

const ENCODE = (id) => encodeURIComponent(id);

// ── helpers ───────────────────────────────────────────────────────────────

function windowBounds(now = Date.now()) {
  const today = new Date(now);
  today.setUTCHours(0, 0, 0, 0);
  return {
    timeMin: new Date(today.getTime() - WINDOW_BACK_DAYS * DAY_MS),
    timeMax: new Date(today.getTime() + (WINDOW_AHEAD_DAYS + 1) * DAY_MS),
  };
}

const ymd = (d) => d.toISOString().slice(0, 10);
const ms = (v) => (v ? new Date(v).getTime() : 0);
const iso = (v) => (v ? new Date(v).toISOString() : null);
const pad = (n) => String(n).padStart(2, '0');
/** DATE column -> 'YYYY-MM-DD' (node-postgres parses DATE into a Date at local midnight). */
const dateOnly = (v) => {
  if (!v) return null;
  if (v instanceof Date) return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
  return String(v).slice(0, 10);
};

function addDaysYmd(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return ymd(d);
}

const isAppCreated = (ev) => ev?.extendedProperties?.private?.[APP_MARKER] === '1';

/** Google event -> cache row, or null when it must not be cached (cancelled, app-created, no start). */
function toRow(ev) {
  if (!ev || !ev.id || ev.status === 'cancelled' || isAppCreated(ev)) return null;
  const start = ev.start || {};
  const end = ev.end || {};
  const allDay = !!start.date && !start.dateTime;
  if (!allDay && !start.dateTime) return null;
  const row = {
    event_id: ev.id,
    summary: ev.summary || '(No title)',
    location: ev.location || null,
    status: ev.status || 'confirmed',
    all_day: allDay,
    start_at: null,
    end_at: null,
    start_date: null,
    end_date: null,
    color: EVENT_COLORS[ev.colorId] || null,
    html_link: ev.htmlLink || null,
    recurring_event_id: ev.recurringEventId || null,
    etag: ev.etag || null,
    google_updated: ev.updated || null,
  };
  if (allDay) {
    row.start_date = start.date;
    row.end_date = end.date && end.date > start.date ? end.date : addDaysYmd(start.date, 1);
  } else {
    row.start_at = iso(start.dateTime);
    const endAt = end.dateTime ? iso(end.dateTime) : row.start_at;
    row.end_at = ms(endAt) >= ms(row.start_at) ? endAt : row.start_at;
  }
  return row;
}

/** Does a cache row overlap the sync window? */
function inWindow(row, { timeMin, timeMax }) {
  if (row.all_day) return row.start_date < ymd(timeMax) && row.end_date > ymd(timeMin);
  const s = ms(row.start_at);
  const e = Math.max(ms(row.end_at), s + 1);
  return s < timeMax.getTime() && e > timeMin.getTime();
}

const isRateLimit = (err) => err instanceof google.GoogleApiError
  && (err.status === 429 || (err.status === 403 && /rate|quota/i.test(err.reason || '')));

function describeError(err) {
  if (isRateLimit(err)) return 'Google is rate limiting requests; showing saved events and retrying later.';
  if (err instanceof google.GoogleApiError) return `Google Calendar error ${err.status}${err.reason ? ` (${err.reason})` : ''}.`;
  return 'Syncing with Google Calendar failed.';
}

// ── database (all through Postgres functions) ─────────────────────────────

const db = {
  async states(userId) {
    const { rows } = await pool.query('SELECT * FROM get_google_calendar_sync_state($1)', [userId]);
    return rows;
  },
  async updateState(userId, calendarId, patch) {
    await pool.query('SELECT update_google_calendar_sync_state($1, $2, $3)', [userId, calendarId, JSON.stringify(patch)]);
  },
  async replaceEvents(userId, calendarId, rows) {
    await pool.query('SELECT replace_google_calendar_events($1, $2, $3)', [userId, calendarId, JSON.stringify(rows)]);
  },
  async upsertEvents(userId, calendarId, rows) {
    if (!rows.length) return;
    await pool.query('SELECT upsert_google_calendar_events($1, $2, $3)', [userId, calendarId, JSON.stringify(rows)]);
  },
  async deleteEvents(userId, calendarId, ids) {
    if (!ids.length) return;
    await pool.query('SELECT delete_google_calendar_events($1, $2, $3)', [userId, calendarId, ids]);
  },
  async fetchEvents(userId, from, to, fromDate, toDate) {
    const { rows } = await pool.query('SELECT * FROM fetch_google_calendar_events($1, $2, $3, $4, $5)', [
      userId, from, to, fromDate, toDate,
    ]);
    return rows;
  },
  async deleteCalendarData(userId, calendarId = null) {
    await pool.query('SELECT delete_google_calendar_data($1, $2)', [userId, calendarId]);
  },
};

// Disconnect (foundation) removes every cached Google event and sync state of the user.
google.onDisconnect((userId) => db.deleteCalendarData(userId, null));

// ── settings ──────────────────────────────────────────────────────────────

/** settings.import with defaults: { enabled: true, calendarIds: ['primary'] } */
function importSettings(account) {
  const s = (account && account.settings && account.settings.import) || {};
  const ids = Array.isArray(s.calendarIds) ? s.calendarIds.filter((id) => typeof id === 'string' && id) : null;
  return { enabled: s.enabled !== false, calendarIds: ids || ['primary'] };
}

/** Is a cached calendar (sync-state row) one of the selected calendars? */
function isSelected(state, settings) {
  return settings.calendarIds.includes(state.calendar_id) || (state.is_primary && settings.calendarIds.includes('primary'));
}

async function requireAccount(userId) {
  const account = await google.getAccount(userId);
  if (!account) throw new google.GoogleNotConnectedError();
  if (account.status === 'revoked') throw new google.GoogleRevokedError();
  return account;
}

// ── Google reads ──────────────────────────────────────────────────────────

async function listCalendars(userId) {
  const items = [];
  let pageToken;
  let pages = 0;
  do {
    // eslint-disable-next-line no-await-in-loop
    const page = await google.googleFetch(userId, '/calendar/v3/users/me/calendarList', { query: { pageToken, maxResults: 250 } });
    items.push(...(page?.items || []));
    pageToken = page?.nextPageToken;
    pages += 1;
  } while (pageToken && pages < MAX_PAGES);
  return items;
}

/** All pages of events.list; returns { items, nextSyncToken }. */
async function listEvents(userId, calendarId, query) {
  const items = [];
  let pageToken;
  let nextSyncToken = null;
  let pages = 0;
  do {
    // eslint-disable-next-line no-await-in-loop
    const page = await google.googleFetch(userId, `/calendar/v3/calendars/${ENCODE(calendarId)}/events`, {
      query: { ...query, pageToken },
    });
    items.push(...(page?.items || []));
    pageToken = page?.nextPageToken;
    nextSyncToken = page?.nextSyncToken || nextSyncToken;
    pages += 1;
  } while (pageToken && pages < MAX_PAGES);
  return { items, nextSyncToken };
}

// ── sync ──────────────────────────────────────────────────────────────────

async function fullSync(userId, calendarId, win) {
  const { items, nextSyncToken } = await listEvents(userId, calendarId, {
    singleEvents: true, maxResults: 2500, timeMin: win.timeMin.toISOString(), timeMax: win.timeMax.toISOString(),
  });
  const rows = items.map(toRow).filter((r) => r && inWindow(r, win));
  await db.replaceEvents(userId, calendarId, rows);
  const now = new Date().toISOString();
  await db.updateState(userId, calendarId, { sync_token: nextSyncToken, last_full_sync_at: now, last_synced_at: now });
  return { mode: 'full', count: rows.length };
}

async function incrementalSync(userId, calendarId, syncToken, win) {
  const { items, nextSyncToken } = await listEvents(userId, calendarId, { singleEvents: true, maxResults: 2500, syncToken });
  const upserts = [];
  const deletes = [];
  items.forEach((ev) => {
    const row = toRow(ev);
    if (row && inWindow(row, win)) upserts.push(row);
    else if (ev && ev.id) deletes.push(ev.id); // cancelled, app-created or moved out of the window
  });
  await db.upsertEvents(userId, calendarId, upserts);
  await db.deleteEvents(userId, calendarId, deletes);
  await db.updateState(userId, calendarId, { sync_token: nextSyncToken || syncToken, last_synced_at: new Date().toISOString() });
  return { mode: 'incremental', count: items.length };
}

async function syncCalendar(userId, calendarId, state) {
  const win = windowBounds();
  const needFull = !state || !state.sync_token || !state.last_full_sync_at
    || Date.now() - ms(state.last_full_sync_at) > WINDOW_STALE_MS;
  if (!needFull) {
    try {
      return await incrementalSync(userId, calendarId, state.sync_token, win);
    } catch (err) {
      if (!(err instanceof google.GoogleApiError && err.status === 410)) throw err;
      // Sync token no longer valid: drop it and re-read the whole window.
      await db.updateState(userId, calendarId, { sync_token: null });
    }
  }
  return fullSync(userId, calendarId, win);
}

/**
 * Sync every selected calendar of a user. Removes cached data of calendars that are no longer
 * selected or no longer in the user's Google calendar list. Errors per calendar are recorded
 * (last_error, back-off) and don't stop the other calendars; revoked access throws.
 */
async function runSync(userId) {
  const account = await requireAccount(userId);
  const settings = importSettings(account);
  const states = await db.states(userId);
  const byId = Object.fromEntries(states.map((s) => [s.calendar_id, s]));
  const now = Date.now();
  const attemptAt = new Date(now).toISOString();

  let calendars;
  try {
    calendars = await listCalendars(userId);
  } catch (err) {
    if (err instanceof google.GoogleRevokedError || err instanceof google.GoogleNotConnectedError) throw err;
    // Can't even list calendars: record the failure on every selected calendar and back off.
    const selected = states.filter((s) => isSelected(s, settings));
    await Promise.all(selected.map((s) => recordFailure(userId, s.calendar_id, s, err, attemptAt)));
    return { ok: false, error: describeError(err) };
  }

  const wanted = calendars.filter((c) => settings.calendarIds.includes(c.id) || (c.primary && settings.calendarIds.includes('primary')));
  const wantedIds = new Set(wanted.map((c) => c.id));

  // Deselected calendars, or calendars removed/unshared in Google: drop their cache.
  await Promise.all(states.filter((s) => !wantedIds.has(s.calendar_id)).map((s) => db.deleteCalendarData(userId, s.calendar_id)));

  const results = [];
  for (const cal of wanted) {
    const state = byId[cal.id];
    if (state && ms(state.backoff_until) > now) { // backing off, even for Sync now
      results.push({ calendarId: cal.id, skipped: 'backoff' });
      continue; // eslint-disable-line no-continue
    }
    // eslint-disable-next-line no-await-in-loop
    await db.updateState(userId, cal.id, {
      last_attempt_at: attemptAt,
      calendar_summary: cal.summaryOverride || cal.summary || cal.id,
      calendar_color: cal.backgroundColor || null,
      is_primary: !!cal.primary,
    });
    try {
      // eslint-disable-next-line no-await-in-loop
      const r = await syncCalendar(userId, cal.id, state);
      // eslint-disable-next-line no-await-in-loop
      await db.updateState(userId, cal.id, { last_error: null, error_count: 0, backoff_until: null });
      results.push({ calendarId: cal.id, ...r });
    } catch (err) {
      if (err instanceof google.GoogleRevokedError || err instanceof google.GoogleNotConnectedError) throw err;
      if (err instanceof google.GoogleApiError && err.status === 404) {
        // eslint-disable-next-line no-await-in-loop
        await db.deleteCalendarData(userId, cal.id); // removed or unshared meanwhile
        results.push({ calendarId: cal.id, removed: true });
        continue; // eslint-disable-line no-continue
      }
      // eslint-disable-next-line no-await-in-loop
      await recordFailure(userId, cal.id, state, err, attemptAt);
      results.push({ calendarId: cal.id, error: describeError(err) });
    }
  }
  return { ok: results.every((r) => !r.error), results };
}

async function recordFailure(userId, calendarId, state, err, attemptAt) {
  console.warn(`Google Calendar import sync failed for user ${userId} / ${calendarId}:`, err.message);
  const count = (Number(state?.error_count) || 0) + 1;
  const base = isRateLimit(err) ? BACKOFF_BASE_MS * 2 : BACKOFF_BASE_MS;
  const delay = Math.min(base * 2 ** (count - 1), BACKOFF_MAX_MS);
  await db.updateState(userId, calendarId, {
    last_attempt_at: attemptAt,
    last_error: describeError(err),
    error_count: count,
    backoff_until: new Date(Date.now() + delay).toISOString(),
  });
}

// One sync per user at a time (per server instance): concurrent requests share it.
const running = new Map();
function startSync(userId) {
  if (running.has(userId)) return running.get(userId);
  const p = runSync(userId).finally(() => running.delete(userId));
  running.set(userId, p);
  return p;
}

/**
 * Decide whether a sync is due. Returns { due, reason }.
 * - never synced / a newly selected calendar has no state -> due
 * - every selected calendar backing off -> not due (unless never synced)
 * - force -> due unless the last attempt was < 30 s ago
 * - otherwise due when the oldest last_synced_at is > 5 minutes old
 */
function syncDue(states, settings, { force }) {
  const selected = states.filter((s) => isSelected(s, settings));
  const explicit = settings.calendarIds.filter((id) => id !== 'primary');
  const hasPrimary = states.some((s) => s.is_primary && isSelected(s, settings));
  const missing = (settings.calendarIds.includes('primary') && !hasPrimary)
    || explicit.some((id) => !states.some((s) => s.calendar_id === id));
  const now = Date.now();
  const lastAttempt = Math.max(0, ...states.map((s) => ms(s.last_attempt_at)));
  const throttled = now - lastAttempt < MIN_SYNC_INTERVAL_MS;

  if (missing) return { due: true, reason: 'selection' };
  if (selected.length && selected.every((s) => ms(s.backoff_until) > now)) return { due: false, reason: 'backoff' };
  if (force) return throttled ? { due: false, reason: 'throttled' } : { due: true, reason: 'force' };
  const oldest = Math.min(...selected.map((s) => ms(s.last_synced_at)));
  return now - oldest > FRESH_MS ? { due: true, reason: 'stale' } : { due: false, reason: 'fresh' };
}

/** Run the sync, but don't wait longer than the time box. Returns { timedOut, result }. */
async function syncWithTimeBox(userId) {
  const p = startSync(userId);
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), TIME_BOX_MS); });
  try {
    return await Promise.race([p.then((result) => ({ timedOut: false, result })), timeout]);
  } finally {
    clearTimeout(timer);
    // A sync that outlives the time box keeps running; its errors are recorded in the state.
    p.catch(() => {});
  }
}

/** Drop the cache of calendars that are no longer selected (no Google call needed). */
async function dropDeselected(userId, states, settings) {
  const gone = states.filter((s) => !isSelected(s, settings));
  await Promise.all(gone.map((s) => db.deleteCalendarData(userId, s.calendar_id)));
  return states.filter((s) => isSelected(s, settings));
}

function summarize(states, settings) {
  const selected = states.filter((s) => isSelected(s, settings));
  const synced = selected.map((s) => ms(s.last_synced_at)).filter(Boolean);
  const errors = selected.map((s) => s.last_error).filter(Boolean);
  const backoffs = selected.map((s) => ms(s.backoff_until)).filter((t) => t > Date.now());
  return {
    syncedAt: synced.length === selected.length && synced.length ? new Date(Math.min(...synced)).toISOString() : null,
    lastError: errors[0] || null,
    backoffUntil: backoffs.length ? new Date(Math.min(...backoffs)).toISOString() : null,
    calendars: selected.map((s) => ({
      id: s.calendar_id,
      summary: s.calendar_summary || s.calendar_id,
      color: s.calendar_color || null,
      primary: !!s.is_primary,
      lastSyncedAt: iso(s.last_synced_at),
      lastError: s.last_error || null,
    })),
  };
}

// ── public API (used by routes/googleCalendarImport.js) ──────────────────

class BadRangeError extends Error {}

function parseRange(from, to) {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(String(from || '')) || !re.test(String(to || ''))) throw new BadRangeError('from and to must be YYYY-MM-DD');
  const f = Date.parse(`${from}T00:00:00Z`);
  const t = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(f) || Number.isNaN(t) || t < f) throw new BadRangeError('to must be on or after from');
  if ((t - f) / DAY_MS > MAX_RANGE_DAYS) throw new BadRangeError(`range is limited to ${MAX_RANGE_DAYS} days`);
  return { from: String(from), to: String(to) };
}

function publicEvent(row, colorByCalendar) {
  return {
    id: `${row.calendar_id}/${row.event_id}`,
    calendarId: row.calendar_id,
    eventId: row.event_id,
    summary: row.summary,
    location: row.location || null,
    status: row.status,
    allDay: !!row.all_day,
    start: row.all_day ? null : iso(row.start_at),
    end: row.all_day ? null : iso(row.end_at),
    startDate: row.all_day ? dateOnly(row.start_date) : null,
    endDate: row.all_day ? dateOnly(row.end_date) : null,
    color: row.color || colorByCalendar[row.calendar_id] || '#039be5',
    htmlLink: row.html_link || null,
    recurringEventId: row.recurring_event_id || null,
  };
}

/**
 * Cached events for local dates from..to (inclusive), synced first when due.
 * The frontend works in the browser's time zone, which the backend doesn't know: the query is
 * widened by a day on each side (covers every UTC offset) and the frontend places events on
 * its local days.
 */
async function getEvents(userId, { from, to, force = false }) {
  const range = parseRange(from, to);
  const account = await requireAccount(userId);
  const settings = importSettings(account);
  if (!settings.enabled) return { enabled: false, events: [], syncedAt: null, stale: false, lastError: null, calendars: [] };

  let states = await dropDeselected(userId, await db.states(userId), settings);
  const due = syncDue(states, settings, { force });
  let stale = false;
  let synced = false;
  let syncError = null;
  if (due.due) {
    const { timedOut, result } = await syncWithTimeBox(userId);
    stale = timedOut;
    synced = !timedOut;
    syncError = result && !result.ok ? result.error || null : null;
    states = await db.states(userId);
  } else if (due.reason === 'backoff') {
    stale = true;
  }

  const qFrom = addDaysYmd(range.from, -1);
  const qTo = addDaysYmd(range.to, 2);
  const rows = await db.fetchEvents(userId, `${qFrom}T00:00:00Z`, `${qTo}T00:00:00Z`, qFrom, qTo);
  const selectedIds = new Set(states.filter((s) => isSelected(s, settings)).map((s) => s.calendar_id));
  const colorByCalendar = Object.fromEntries(states.map((s) => [s.calendar_id, s.calendar_color]));
  const summary = summarize(states, settings);
  if (!summary.lastError && syncError) summary.lastError = syncError;
  if (summary.lastError) stale = true;
  return {
    enabled: true,
    from: range.from,
    to: range.to,
    events: rows.filter((r) => selectedIds.has(r.calendar_id)).map((r) => publicEvent(r, colorByCalendar)),
    stale,
    synced,
    syncReason: due.reason,
    ...summary,
  };
}

/** Sync now (force; still at most once per 30 s per user). */
async function syncNow(userId) {
  const account = await requireAccount(userId);
  const settings = importSettings(account);
  if (!settings.enabled) return { enabled: false, synced: false, throttled: false, stale: false, syncedAt: null, lastError: null, calendars: [] };
  let states = await dropDeselected(userId, await db.states(userId), settings);
  const due = syncDue(states, settings, { force: true });
  let stale = false;
  let syncError = null;
  if (due.due) {
    const { timedOut, result } = await syncWithTimeBox(userId);
    stale = timedOut;
    syncError = result && !result.ok ? result.error || null : null;
    states = await db.states(userId);
  }
  const summary = summarize(states, settings);
  if (!summary.lastError && syncError) summary.lastError = syncError;
  return {
    enabled: true,
    synced: due.due && !stale && !summary.lastError,
    throttled: due.reason === 'throttled',
    backingOff: due.reason === 'backoff',
    stale,
    ...summary,
  };
}

/** Sync status for settings (no Google calls). */
async function getState(userId) {
  const account = await requireAccount(userId);
  const settings = importSettings(account);
  const states = await db.states(userId);
  return { enabled: settings.enabled, calendarIds: settings.calendarIds, ...summarize(states, settings) };
}

module.exports = {
  getEvents,
  syncNow,
  getState,
  BadRangeError,
  // exported for tests / reuse
  toRow,
  windowBounds,
  EVENT_COLORS,
  constants: { WINDOW_BACK_DAYS, WINDOW_AHEAD_DAYS, FRESH_MS, MIN_SYNC_INTERVAL_MS, TIME_BOX_MS },
};
