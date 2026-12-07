// T-010: app -> Google Calendar export (scheduled dashboard tasks as events in a dedicated
// "Portfolio tasks" calendar), with edits made to those events in Google flowing back.
//
// Source of truth is the app. The stored day list objects (`lists` table, parent_page
// 'dashboard') are diffed against google_event_links (pushed_hash = hash of the event fields
// last pushed): create / patch / delete events. Before every push the export calendar is
// pulled (updatedMin = lastPullAt, showDeleted, portfolioApp marker) and Google-side changes
// are applied to the stored lists (time/text/date change, delete -> unschedule). On a
// conflict (changed on both sides since the last sync) the app wins.
//
// Settings live in google_accounts.settings.export:
//   { enabled, calendarId, calendarName, timeZone, lastPullAt, lastSyncAt,
//     lastError: { code, message, at } | null, backoffUntil, failures }
const crypto = require('crypto');
const pool = require('../databaseConnection/database');
const google = require('./googleClient');

const PARENT_PAGE = 'dashboard';
const CALENDAR_NAME = 'Portfolio tasks';
const WINDOW_BACK_DAYS = 7;
const WINDOW_AHEAD_DAYS = 90;
const MAX_WRITES = 50;               // Google writes per request; the rest continue next call
const WRITE_CONCURRENCY = 4;
const PULL_OVERLAP_MS = 60 * 1000;   // re-read the last minute on every pull (clock skew); idempotent
const RETRY_DELAYS_MS = [300, 900];  // in-request retries on rate limits / 5xx
const BACKOFF_BASE_MS = 60 * 1000;   // then back off across requests: 1, 2, 4 ... 30 min
const BACKOFF_MAX_MS = 30 * 60 * 1000;
const COMPLETE_PREFIX = '✓ ';
const MARKER_QUERY = 'portfolioApp=1';

// ── errors ────────────────────────────────────────────────────────────────

class ExportError extends Error {
  constructor(code, message, httpStatus = 409) {
    super(message);
    this.name = 'ExportError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const isRateLimit = (err) => err instanceof google.GoogleApiError && (err.status === 429
  || (err.status === 403 && /rateLimitExceeded|userRateLimitExceeded|quotaExceeded/i.test(err.reason || '')));
const isTransient = (err) => isRateLimit(err) || (err instanceof google.GoogleApiError && err.status >= 500);
const isGone = (err) => err instanceof google.GoogleApiError && (err.status === 404 || err.status === 410);

// ── dates, times and time zones ───────────────────────────────────────────

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const isYmd = (v) => typeof v === 'string' && YMD.test(v.slice(0, 10)) && !Number.isNaN(Date.parse(v.slice(0, 10)));

function isValidTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }); // eslint-disable-line no-new
    return true;
  } catch (e) {
    return false;
  }
}

const formatters = new Map();
function partsIn(ms, tz) {
  if (!formatters.has(tz)) {
    formatters.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }));
  }
  const p = Object.fromEntries(formatters.get(tz).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, s: +p.second };
}

/** Offset of `tz` from UTC at instant `ms`, in ms. */
function offsetMs(ms, tz) {
  const p = partsIn(ms, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/** UTC instant of local wall time `minutes` after midnight of `ymd` in `tz` (minutes may overflow). */
function zonedToUtcMs(ymd, minutes, tz) {
  const [y, m, d] = ymd.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, minutes);
  const off = offsetMs(guess, tz);
  let utc = guess - off;
  const off2 = offsetMs(utc, tz);
  if (off2 !== off) utc = guess - off2;
  return utc;
}

const pad = (n) => String(n).padStart(2, '0');

/** Local date + minutes after midnight of an instant in `tz`. */
function localOf(ms, tz) {
  const p = partsIn(ms, tz);
  return { date: `${p.y}-${pad(p.m)}-${pad(p.d)}`, minutes: p.h * 60 + p.mi };
}

/** RFC 3339 with the zone's offset, e.g. 2026-12-08T09:00:00+01:00. */
function rfc3339InZone(ms, tz) {
  const off = Math.round(offsetMs(ms, tz) / 60000);
  const { date, minutes } = localOf(ms, tz);
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return `${date}T${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}:00${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

function exportWindow(tz, now = Date.now()) {
  const today = localOf(now, tz).date;
  return { from: addDays(today, -WINDOW_BACK_DAYS), to: addDays(today, WINDOW_AHEAD_DAYS) };
}
const inWindow = (date, win) => date >= win.from && date <= win.to;

/** 'h:mmam' / 'h:mm PM' / 'HH:mm' -> minutes after midnight, or null. */
function parseTime(value) {
  const m = /^\s*(\d{1,2}):(\d{2})\s*([ap]\.?m\.?)?\s*$/i.exec(String(value || ''));
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  if (min > 59) return null;
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    const pm = m[3][0].toLowerCase() === 'p';
    if (pm && h !== 12) h += 12;
    if (!pm && h === 12) h = 0;
  } else if (h > 23) return null;
  return h * 60 + min;
}

/** minutes -> 'h:mmam' (the app's format). */
function formatTime(total) {
  const t = Math.max(0, Math.min(total, 24 * 60 - 1));
  const h = Math.floor(t / 60);
  return `${h % 12 === 0 ? 12 : h % 12}:${pad(t % 60)}${h >= 12 ? 'pm' : 'am'}`;
}

// ── colours ───────────────────────────────────────────────────────────────

// Google Calendar's fixed event colours (colors.get "event").
const EVENT_COLORS = {
  1: '#a4bdfc', 2: '#7ae7bf', 3: '#dbadff', 4: '#ff887c', 5: '#fbd75b', 6: '#ffb878',
  7: '#46d6db', 8: '#e1e1e1', 9: '#5484ed', 10: '#51b749', 11: '#dc2127',
};
function hexToRgb(hex) {
  let h = String(hex || '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(h)) h = h.split('').map((c) => c + c).join('');
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}
/** Nearest Google event colorId to a hex colour (or null). */
function nearestColorId(hex) {
  const rgb = hexToRgb(hex);
  if (!rgb) return null;
  let best = null;
  let bestDist = Infinity;
  Object.entries(EVENT_COLORS).forEach(([id, c]) => {
    const [r, g, b] = hexToRgb(c);
    // weighted ("redmean") distance, closer to perceived difference than plain RGB
    const rm = (rgb[0] + r) / 2;
    const dist = (2 + rm / 256) * (rgb[0] - r) ** 2 + 4 * (rgb[1] - g) ** 2 + (2 + (255 - rm) / 256) * (rgb[2] - b) ** 2;
    if (dist < bestDist) { bestDist = dist; best = id; }
  });
  return best;
}

// ── item <-> event ────────────────────────────────────────────────────────

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Deterministic Google event id for an item (base32hex charset), so retries/two tabs can't duplicate. */
const eventIdFor = (itemId) => `pt${sha256(String(itemId)).slice(0, 40)}`;

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((acc, k) => { acc[k] = stable(value[k]); return acc; }, {});
  }
  return value;
}
const hashBody = (body) => sha256(JSON.stringify(stable({
  summary: body.summary, description: body.description, start: body.start, end: body.end, colorId: body.colorId || null,
})));

const itemText = (item) => String(item.textString || '').replace(/\s+/g, ' ').trim();

/**
 * The event an item should have, or null if it isn't exported (no text, no start time).
 * @returns {{ date, body, hash } | null}
 */
function desiredEvent(item, list, storedDate, tz) {
  if (!item || typeof item !== 'object' || !item.itemId) return null;
  const text = itemText(item);
  if (!text) return null;
  const start = parseTime(item.scheduledStartTime || item.scheduledTime);
  if (start == null) return null;
  const date = isYmd(item.scheduledDate) ? item.scheduledDate.slice(0, 10) : storedDate;
  const end = parseTime(item.scheduledEndTime || item.endingTime);
  const duration = Math.max(15, end != null && end > start ? end - start : (Number(item.taskTimeEstimate) || 30));
  const startMs = zonedToUtcMs(date, start, tz);
  const endMs = zonedToUtcMs(date, start + duration, tz);
  const colorId = nearestColorId(item.color || (list && list.color));
  const body = {
    summary: `${item.complete ? COMPLETE_PREFIX : ''}${text}`,
    description: `${(list && list.title) || 'List'}\nCreated by Portfolio`,
    start: { dateTime: rfc3339InZone(startMs, tz), timeZone: tz },
    end: { dateTime: rfc3339InZone(endMs, tz), timeZone: tz },
    ...(colorId ? { colorId } : {}),
    extendedProperties: { private: { portfolioApp: '1', portfolioItemId: String(item.itemId) } },
  };
  return { date, body, hash: hashBody(body) };
}

/** What a Google event says about the task, or null if it can't be represented (all-day, bad data). */
function remoteFields(event, tz) {
  const s = event.start && event.start.dateTime && Date.parse(event.start.dateTime);
  const e = event.end && event.end.dateTime && Date.parse(event.end.dateTime);
  if (!s || Number.isNaN(s)) return null;
  const startLocal = localOf(s, tz);
  const endMs = e && !Number.isNaN(e) && e > s ? e : s + 30 * 60000;
  const endLocal = localOf(endMs, tz);
  const duration = Math.round((endMs - s) / 60000);
  const endMinutes = endLocal.date === startLocal.date ? endLocal.minutes : 24 * 60 - 1;
  const summary = String(event.summary || '');
  const complete = summary.startsWith(COMPLETE_PREFIX.trim());
  const text = summary.replace(/^✓\s*/, '').trim();
  return { date: startLocal.date, start: startLocal.minutes, end: endMinutes, duration, text, complete };
}

function unschedule(item) {
  item.scheduledStartTime = '';
  item.scheduledTime = '';
  item.scheduledEndTime = '';
  if ('endingTime' in item) item.endingTime = '';
  item.scheduledCheckbox = false;
}

// ── database ──────────────────────────────────────────────────────────────

const parseJson = (v, fallback) => {
  if (v == null) return fallback;
  if (typeof v === 'string') { try { return JSON.parse(v); } catch (e) { return fallback; } }
  return v;
};
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const dbTimestamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

async function loadLinks(userId) {
  const { rows } = await pool.query('SELECT * FROM get_google_event_links($1)', [userId]);
  return rows.map((r) => ({ ...r, list_date: String(r.list_date).slice(0, 10) }));
}
async function saveLink(ctx, link) {
  await pool.query('SELECT upsert_google_event_link($1, $2, $3, $4, $5, $6, $7, $8)', [
    ctx.userId, link.item_id, link.calendar_id, link.event_id, link.list_date, link.pushed_hash,
    link.etag || null, link.google_updated || null,
  ]);
  const old = ctx.links.get(link.item_id);
  if (old && old.event_id !== link.event_id) ctx.linksByEvent.delete(old.event_id);
  ctx.links.set(link.item_id, link);
  ctx.linksByEvent.set(link.event_id, link);
}
async function dropLink(ctx, link) {
  await pool.query('SELECT delete_google_event_link($1, $2)', [ctx.userId, link.item_id]);
  ctx.links.delete(link.item_id);
  ctx.linksByEvent.delete(link.event_id);
}
async function dropAllLinks(userId) {
  await pool.query('SELECT delete_google_event_links($1)', [userId]);
}

async function loadDay(ctx, date) {
  if (!ctx.days.has(date)) {
    const { rows } = await pool.query('SELECT * FROM fetch_list_object($1, $2, $3)', [ctx.userId, PARENT_PAGE, date]);
    const lists = rows[0] ? clone(parseJson(rows[0].lists_json, [])) : null;
    ctx.days.set(date, { date, lists: Array.isArray(lists) ? lists : null, dirty: false });
  }
  return ctx.days.get(date);
}
async function loadDayRange(ctx, from, to) {
  const { rows } = await pool.query('SELECT * FROM fetch_lists_by_date_range($1, $2, $3, $4)', [ctx.userId, PARENT_PAGE, from, to]);
  rows.forEach((r) => {
    const date = String(r.list_date).slice(0, 10);
    if (ctx.days.has(date)) return;
    const lists = clone(parseJson(r.lists_json, []));
    ctx.days.set(date, { date, lists: Array.isArray(lists) ? lists : null, dirty: false });
  });
}
async function saveDirtyDays(ctx) {
  for (const day of ctx.days.values()) {
    if (!day.dirty) continue;
    // eslint-disable-next-line no-await-in-loop
    await pool.query('SELECT update_list_object($1, $2, $3, $4, $5)', [
      ctx.userId, PARENT_PAGE, day.date, JSON.stringify(day.lists || []), dbTimestamp(),
    ]);
    day.dirty = false;
    ctx.changedDates.add(day.date);
  }
}

function findInDay(day, itemId) {
  if (!day || !Array.isArray(day.lists)) return null;
  for (const list of day.lists) {
    const items = Array.isArray(list && list.items) ? list.items : [];
    const index = items.findIndex((i) => i && i.itemId === itemId);
    if (index !== -1) return { day, list, item: items[index], index };
  }
  return null;
}
async function findItem(ctx, itemId, preferredDate) {
  if (preferredDate) {
    const hit = findInDay(await loadDay(ctx, preferredDate), itemId);
    if (hit) return hit;
  }
  for (const day of ctx.days.values()) {
    const hit = findInDay(day, itemId);
    if (hit) return hit;
  }
  return null;
}

/** Move an item to another day's list object (same list title; list/day created if missing). */
async function moveItem(ctx, found, toDate) {
  const { day, list, index } = found;
  const [item] = list.items.splice(index, 1);
  day.dirty = true;
  const target = await loadDay(ctx, toDate);
  if (!Array.isArray(target.lists)) target.lists = [];
  let targetList = target.lists.find((l) => l && (l.title || '') === (list.title || ''));
  if (!targetList) {
    targetList = { title: list.title, items: [], visible: list.visible !== false, color: list.color };
    target.lists.push(targetList);
  }
  if (!Array.isArray(targetList.items)) targetList.items = [];
  targetList.items = targetList.items.filter((i) => !(i && i.itemId === item.itemId));
  // replace a lone empty placeholder row the UI keeps in empty lists
  if (targetList.items.length === 1 && !itemText(targetList.items[0] || {})) targetList.items = [];
  targetList.items.push(item);
  target.dirty = true;
  return { day: target, list: targetList, item, index: targetList.items.length - 1 };
}

// ── settings ──────────────────────────────────────────────────────────────

async function saveExportSettings(userId, value) {
  const settings = await google.updateSettings(userId, 'export', value);
  return (settings && settings.export) || {};
}

function publicExport(exp) {
  const e = exp || {};
  return {
    enabled: !!e.enabled,
    calendarId: e.calendarId || null,
    calendarName: e.calendarId ? (e.calendarName || CALENDAR_NAME) : null,
    timeZone: e.timeZone || null,
    lastSyncAt: e.lastSyncAt || null,
    lastPullAt: e.lastPullAt || null,
    lastError: e.lastError || null,
    backoffUntil: e.backoffUntil || null,
  };
}

async function requireAccount(userId) {
  const account = await google.getAccount(userId);
  if (!account) throw new google.GoogleNotConnectedError();
  if (account.status === 'revoked') throw new google.GoogleRevokedError();
  return account;
}

// ── Google calls ──────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const calPath = (calendarId) => `/calendar/v3/calendars/${encodeURIComponent(calendarId)}`;

/** googleFetch with short retries on rate limits / 5xx. */
async function gcall(ctx, path, opts) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await google.googleFetch(ctx.userId, path, opts);
    } catch (err) {
      if (!isTransient(err) || attempt >= RETRY_DELAYS_MS.length) throw err;
      // eslint-disable-next-line no-await-in-loop
      await sleep(RETRY_DELAYS_MS[attempt] * (0.75 + Math.random() * 0.5));
    }
  }
}

/** Reserve one Google write from the per-request budget. */
function takeWrite(ctx) {
  if (ctx.writes >= MAX_WRITES) { ctx.more = true; return false; }
  ctx.writes += 1;
  return true;
}

const eventsPath = (ctx) => `${calPath(ctx.calendarId)}/events`;

/** Create or overwrite the event for an item; returns Google's event. */
async function putEvent(ctx, itemId, link, body) {
  const full = { ...body, status: 'confirmed' };
  if (link) {
    try {
      return await gcall(ctx, `${eventsPath(ctx)}/${encodeURIComponent(link.event_id)}`, { method: 'PATCH', body: full });
    } catch (err) {
      if (!(err instanceof google.GoogleApiError && err.status === 404)) throw err;
      // the event is gone: create it again below (calendar existence is checked by the pull)
    }
  }
  const id = eventIdFor(itemId);
  try {
    return await gcall(ctx, eventsPath(ctx), { method: 'POST', body: { id, ...body } });
  } catch (err) {
    if (!(err instanceof google.GoogleApiError && err.status === 409)) throw err;
    // Already exists (retry, another tab, old link lost): overwrite it, which also restores a deleted one.
    return gcall(ctx, `${eventsPath(ctx)}/${encodeURIComponent(id)}`, { method: 'PUT', body: { id, ...full } });
  }
}

async function deleteEvent(ctx, eventId) {
  try {
    await gcall(ctx, `${eventsPath(ctx)}/${encodeURIComponent(eventId)}`, { method: 'DELETE' });
  } catch (err) {
    if (!isGone(err)) throw err; // already deleted
  }
}

/** Run async jobs with limited concurrency; stops starting new ones after an error. */
async function runLimited(jobs, limit) {
  let next = 0;
  let failure = null;
  const worker = async () => {
    while (next < jobs.length && !failure) {
      const job = jobs[next];
      next += 1;
      try {
        // eslint-disable-next-line no-await-in-loop
        await job();
      } catch (err) {
        failure = failure || err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
  if (failure) throw failure;
}

// ── pull: Google -> app ───────────────────────────────────────────────────

async function pull(ctx) {
  const startedAt = Date.now();
  const since = ctx.exp.lastPullAt ? new Date(Date.parse(ctx.exp.lastPullAt) - PULL_OVERLAP_MS).toISOString() : undefined;
  const events = [];
  let pageToken;
  do {
    let page;
    try {
      // eslint-disable-next-line no-await-in-loop
      page = await gcall(ctx, eventsPath(ctx), {
        query: { updatedMin: since, showDeleted: 'true', privateExtendedProperty: MARKER_QUERY, maxResults: 250, pageToken },
      });
    } catch (err) {
      if (isGone(err)) throw new ExportError('calendar_deleted', 'The Portfolio tasks calendar was deleted in Google Calendar.');
      throw err;
    }
    events.push(...((page && page.items) || []));
    pageToken = page && page.nextPageToken;
  } while (pageToken);

  for (const event of events) {
    // eslint-disable-next-line no-await-in-loop
    await applyRemoteChange(ctx, event);
  }
  ctx.pulledAt = new Date(startedAt).toISOString();
}

async function applyRemoteChange(ctx, event) {
  const link = ctx.linksByEvent.get(event.id);
  if (!link) return; // not (or no longer) linked to an item
  if (link.etag && event.etag === link.etag) return; // our own write, or already applied

  const found = await findItem(ctx, link.item_id, link.list_date);
  if (!found) {
    // The item isn't where it was: deleted or moved in the app and not pushed yet. The app's
    // pending push decides (app wins); a Google delete just drops the link.
    if (event.status === 'cancelled') await dropLink(ctx, link);
    return;
  }

  const current = desiredEvent(found.item, found.list, found.day.date, ctx.tz);
  const appChanged = !current || current.hash !== link.pushed_hash;

  if (appChanged) {
    // Conflict: changed on both sides since the last sync -> the app wins.
    console.info(`[gcal-export] conflict on item ${link.item_id} (user ${ctx.userId}); app version wins`);
    ctx.stats.conflicts += 1;
    if (!current) {
      if (event.status !== 'cancelled') {
        if (!takeWrite(ctx)) return;
        await deleteEvent(ctx, event.id);
        ctx.stats.deleted += 1;
      }
      await dropLink(ctx, link);
      return;
    }
    if (!takeWrite(ctx)) return;
    const written = await putEvent(ctx, link.item_id, link, current.body);
    ctx.stats.updated += 1;
    await saveLink(ctx, {
      ...link, event_id: written.id, list_date: found.day.date, pushed_hash: current.hash,
      etag: written.etag, google_updated: written.updated,
    });
    return;
  }

  if (event.status === 'cancelled') {
    // Deleted in Google: the task stays but loses its scheduled time.
    unschedule(found.item);
    found.day.dirty = true;
    await dropLink(ctx, link);
    ctx.stats.pulled += 1;
    return;
  }

  const remote = remoteFields(event, ctx.tz);
  if (!remote) {
    // e.g. turned into an all-day event: not representable as a timed task -> restore ours.
    if (!takeWrite(ctx)) return;
    const written = await putEvent(ctx, link.item_id, link, current.body);
    ctx.stats.updated += 1;
    await saveLink(ctx, { ...link, pushed_hash: current.hash, etag: written.etag, google_updated: written.updated });
    return;
  }

  const { item } = found;
  const before = JSON.stringify(item);
  if (remote.text) item.textString = remote.text;
  item.complete = remote.complete;
  item.scheduledStartTime = formatTime(remote.start);
  item.scheduledTime = item.scheduledStartTime;
  item.scheduledEndTime = formatTime(remote.end);
  if ('endingTime' in item) item.endingTime = item.scheduledEndTime;
  item.taskTimeEstimate = remote.duration;
  if (JSON.stringify(item) !== before) found.day.dirty = true; // else e.g. only the colour changed in Google

  let where = found;
  if (remote.date !== current.date) {
    item.scheduledDate = remote.date;
    found.day.dirty = true;
    if (found.day.date !== remote.date) where = await moveItem(ctx, found, remote.date);
  }

  const after = desiredEvent(where.item, where.list, where.day.date, ctx.tz);
  await saveLink(ctx, {
    ...link, list_date: where.day.date, pushed_hash: after ? after.hash : link.pushed_hash,
    etag: event.etag, google_updated: event.updated,
  });
  ctx.stats.pulled += 1;
}

// ── push: app -> Google ───────────────────────────────────────────────────

/**
 * Diff the loaded days in `scopeDates` against the links and write the differences.
 * Links whose list_date is in scope but whose item is gone / unscheduled / out of the window
 * are deleted. Days outside the window are never touched.
 */
async function push(ctx, scopeDates) {
  const scope = new Set(scopeDates);
  const desired = new Map(); // itemId -> { day, list, item, ev }

  scopeDates.forEach((date) => {
    const day = ctx.days.get(date);
    if (!day || !Array.isArray(day.lists)) return;
    day.lists.forEach((list) => {
      (Array.isArray(list && list.items) ? list.items : []).forEach((item) => {
        if (!item || typeof item !== 'object') return;
        if (!item.itemId && itemText(item) && parseTime(item.scheduledStartTime || item.scheduledTime) != null) {
          // Not opened in an updated client yet: give it a stable id here (reported in changedDates).
          item.itemId = crypto.randomUUID();
          day.dirty = true;
        }
        const ev = desiredEvent(item, list, date, ctx.tz);
        if (!ev || !inWindow(ev.date, ctx.window)) return;
        if (desired.has(item.itemId)) {
          console.warn(`[gcal-export] duplicate itemId ${item.itemId} (user ${ctx.userId}); exporting the first only`);
          return;
        }
        desired.set(item.itemId, { day, list, item, ev });
      });
    });
  });

  const jobs = [];
  desired.forEach(({ day, ev }, itemId) => {
    const link = ctx.links.get(itemId);
    if (link && link.calendar_id === ctx.calendarId && link.pushed_hash === ev.hash) {
      if (link.list_date !== day.date) jobs.push(() => saveLink(ctx, { ...link, list_date: day.date }));
      return;
    }
    jobs.push(async () => {
      if (!takeWrite(ctx)) return;
      const usable = link && link.calendar_id === ctx.calendarId ? link : null;
      const written = await putEvent(ctx, itemId, usable, ev.body);
      if (usable) ctx.stats.updated += 1; else ctx.stats.created += 1;
      await saveLink(ctx, {
        item_id: itemId, calendar_id: ctx.calendarId, event_id: written.id, list_date: day.date,
        pushed_hash: ev.hash, etag: written.etag, google_updated: written.updated,
      });
    });
  });
  [...ctx.links.values()]
    .filter((link) => scope.has(link.list_date) && !desired.has(link.item_id))
    .forEach((link) => {
      jobs.push(async () => {
        if (link.calendar_id === ctx.calendarId) {
          if (!takeWrite(ctx)) return;
          await deleteEvent(ctx, link.event_id);
          ctx.stats.deleted += 1;
        }
        await dropLink(ctx, link);
      });
    });

  await runLimited(jobs, WRITE_CONCURRENCY);
}

// ── entry points ──────────────────────────────────────────────────────────

function backoffDelay(failures) {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1));
}

/**
 * Pull + push for a user.
 * @param {{ dates?: string[], timeZone?: string, full?: boolean, force?: boolean }} opts
 *   dates: day list objects saved since the last call; full: reconcile the whole window
 *   (enable / Sync now); force: ignore the rate-limit back-off.
 */
async function sync(userId, { dates = [], timeZone, full = false, force = false } = {}) {
  const account = await requireAccount(userId);
  const exp = (account.settings && account.settings.export) || {};
  if (!exp.enabled || !exp.calendarId) throw new ExportError('export_disabled', 'Google Calendar export is turned off.');

  if (!force && exp.backoffUntil && Date.parse(exp.backoffUntil) > Date.now()) {
    return { ok: false, error: 'rate_limited', retryAt: exp.backoffUntil, changedDates: [], more: false, export: publicExport(exp) };
  }

  const tz = isValidTimeZone(timeZone) ? timeZone : (isValidTimeZone(exp.timeZone) ? exp.timeZone : 'UTC');
  const links = await loadLinks(userId);
  const ctx = {
    userId, exp, tz, calendarId: exp.calendarId, window: exportWindow(tz),
    links: new Map(links.map((l) => [l.item_id, l])),
    linksByEvent: new Map(links.map((l) => [l.event_id, l])),
    days: new Map(), changedDates: new Set(), writes: 0, more: false, pulledAt: null,
    stats: { created: 0, updated: 0, deleted: 0, pulled: 0, conflicts: 0 },
  };

  let scopeDates;
  if (full) {
    await loadDayRange(ctx, ctx.window.from, ctx.window.to);
    scopeDates = [];
    for (let d = ctx.window.from; d <= ctx.window.to; d = addDays(d, 1)) scopeDates.push(d);
  } else {
    scopeDates = [...new Set((dates || []).filter(isYmd).map((d) => d.slice(0, 10)))].filter((d) => inWindow(d, ctx.window));
    for (const d of scopeDates) await loadDay(ctx, d); // eslint-disable-line no-await-in-loop
  }

  const result = (extra) => ({
    ok: true, changedDates: [...ctx.changedDates].sort(), more: ctx.more, ...ctx.stats, ...extra,
  });

  try {
    await pull(ctx);
    await push(ctx, scopeDates);
    await saveDirtyDays(ctx);
    const saved = await saveExportSettings(userId, {
      // write budget used up: keep the old pull mark so skipped Google changes are seen again
      timeZone: tz, lastPullAt: ctx.more ? (exp.lastPullAt || ctx.pulledAt) : ctx.pulledAt, lastSyncAt: new Date().toISOString(),
      lastError: null, backoffUntil: null, failures: 0,
    });
    return result({ export: publicExport(saved) });
  } catch (err) {
    try { await saveDirtyDays(ctx); } catch (e) { console.warn('[gcal-export] saving pulled changes failed:', e.message); }
    const at = new Date().toISOString();

    if (err instanceof ExportError && err.code === 'calendar_deleted') {
      await dropAllLinks(userId);
      await saveExportSettings(userId, {
        enabled: false, calendarId: null, lastPullAt: null,
        lastError: { code: 'calendar_deleted', message: 'The Portfolio tasks calendar was deleted in Google Calendar. Turn the export on again to re-create it.', at },
      });
      throw err;
    }
    if (isTransient(err)) {
      const failures = (Number(exp.failures) || 0) + 1;
      const retryAt = new Date(Date.now() + backoffDelay(failures)).toISOString();
      const saved = await saveExportSettings(userId, {
        timeZone: tz, ...(ctx.pulledAt ? { lastPullAt: ctx.pulledAt } : {}), failures, backoffUntil: retryAt,
        lastError: { code: 'rate_limited', message: 'Google Calendar is busy (rate limit). Syncing will resume automatically.', at },
      });
      console.warn(`[gcal-export] ${err.message}; backing off until ${retryAt}`);
      return result({ ok: false, error: 'rate_limited', retryAt, export: publicExport(saved) });
    }
    if (err instanceof google.GoogleApiError) {
      const saved = await saveExportSettings(userId, {
        ...(ctx.pulledAt ? { lastPullAt: ctx.pulledAt } : {}),
        lastError: { code: 'google_error', message: `Google Calendar returned an error (${err.status}).`, at },
      });
      console.warn(`[gcal-export] ${err.message}`);
      return result({ ok: false, error: 'google_error', status: err.status, export: publicExport(saved) });
    }
    throw err;
  }
}

/** Turn the export on: make sure the export calendar exists (create / re-create), then reconcile. */
async function enable(userId, { timeZone } = {}) {
  const account = await requireAccount(userId);
  const exp = (account.settings && account.settings.export) || {};
  const tz = isValidTimeZone(timeZone) ? timeZone : (isValidTimeZone(exp.timeZone) ? exp.timeZone : 'UTC');
  const ctx = { userId };

  let calendarId = exp.calendarId || null;
  if (calendarId) {
    try {
      await gcall(ctx, calPath(calendarId));
    } catch (err) {
      if (!isGone(err)) throw err;
      calendarId = null; // deleted in Google: make a new one
    }
  }
  const now = new Date().toISOString();
  let lastPullAt = exp.lastPullAt || now;
  if (!calendarId) {
    const cal = await gcall(ctx, '/calendar/v3/calendars', {
      method: 'POST',
      body: { summary: CALENDAR_NAME, description: 'Scheduled tasks from Portfolio. Edits made here flow back to the app.', timeZone: tz },
    });
    calendarId = cal.id;
    lastPullAt = now;
    await dropAllLinks(userId); // links of a previous calendar are meaningless now
  }
  await saveExportSettings(userId, {
    enabled: true, calendarId, calendarName: CALENDAR_NAME, timeZone: tz, lastPullAt,
    lastError: null, backoffUntil: null, failures: 0,
  });
  return sync(userId, { timeZone: tz, full: true, force: true });
}

/** Turn the export off; optionally delete the export calendar (and with it its events). */
async function disable(userId, { removeCalendar = false } = {}) {
  const account = await google.getAccount(userId);
  if (!account) throw new google.GoogleNotConnectedError();
  const exp = (account.settings && account.settings.export) || {};
  if (removeCalendar && exp.calendarId) {
    if (account.status === 'revoked') throw new google.GoogleRevokedError();
    try {
      await gcall({ userId }, calPath(exp.calendarId), { method: 'DELETE' });
    } catch (err) {
      if (!isGone(err)) throw err;
    }
  }
  if (removeCalendar) await dropAllLinks(userId);
  const saved = await saveExportSettings(userId, {
    enabled: false, lastError: null, backoffUntil: null, failures: 0,
    ...(removeCalendar ? { calendarId: null, lastPullAt: null } : {}),
  });
  return { ok: true, removedCalendar: !!(removeCalendar && exp.calendarId), export: publicExport(saved) };
}

// Disconnect keeps the Google data (calendar + events) but forgets the links.
google.onDisconnect((userId) => dropAllLinks(userId));

module.exports = {
  sync,
  enable,
  disable,
  publicExport,
  ExportError,
  CALENDAR_NAME,
  MAX_WRITES,
  // exported for tests / reuse
  _internal: {
    parseTime, formatTime, nearestColorId, desiredEvent, remoteFields, zonedToUtcMs, rfc3339InZone,
    eventIdFor, exportWindow, isValidTimeZone,
  },
};
