// T-009: Google -> app sync (read Google events into a backend cache and serve them).
// Mounted at /api/google-calendar/import (JWT-protected) by routes/googleCalendar.js.
// Logic lives in services/googleCalendarImport.js. Never writes to Google.
//
//   GET  /events?from=YYYY-MM-DD&to=YYYY-MM-DD[&force=1]
//        -> { enabled, events: [...], syncedAt, stale, lastError, backoffUntil, calendars }
//        Cached events for the range; syncs first when the cache is > 5 min old (force=1: always,
//        at most every 30 s). Sync is time-boxed (~8 s): after that the cache comes back with stale: true.
//   POST /sync   -> { synced, throttled, backingOff, stale, syncedAt, lastError, calendars }  (Sync now)
//   GET  /state  -> { enabled, calendarIds, syncedAt, lastError, backoffUntil, calendars }  (no Google calls)
//
// Errors: 409 { error: 'not_connected' | 'revoked' }, 400 { error: 'bad_request' }.
const express = require('express');
const google = require('../services/googleClient');
const importer = require('../services/googleCalendarImport');

const router = express.Router();

const userIdOf = (req) => req.user && (req.user.id ?? req.user.user_id);

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof importer.BadRangeError) return res.status(400).json({ error: 'bad_request', message: err.message });
    if (err instanceof google.GoogleNotConnectedError) return res.status(409).json({ error: 'not_connected', message: err.message });
    if (err instanceof google.GoogleRevokedError) return res.status(409).json({ error: 'revoked', message: err.message });
    if (err instanceof google.GoogleApiError) {
      console.warn(err.message);
      return res.status(502).json({ error: 'google_error', status: err.status, reason: err.reason });
    }
    console.error('google-calendar import error:', err);
    return res.status(500).json({ error: 'server_error' });
  }
};

router.get('/events', handle(async (req, res) => {
  const force = ['1', 'true'].includes(String(req.query.force || ''));
  res.json(await importer.getEvents(userIdOf(req), { from: req.query.from, to: req.query.to, force }));
}));

router.post('/sync', handle(async (req, res) => {
  res.json(await importer.syncNow(userIdOf(req)));
}));

router.get('/state', handle(async (req, res) => {
  res.json(await importer.getState(userIdOf(req)));
}));

module.exports = router;
