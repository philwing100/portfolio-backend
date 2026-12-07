// T-010: app -> Google sync (scheduled tasks as events in a "Portfolio tasks" calendar,
// with edits made in Google flowing back to the tasks). Logic in services/googleCalendarExport.js.
// Mounted at /api/google-calendar/export (JWT-protected) by routes/googleCalendar.js.
//
//   POST /enable  { timeZone }                -> create/re-create the calendar, full reconcile
//   POST /sync    { dates?, timeZone, full? } -> pull Google changes, push the given saved days
//                                                (full: whole window, i.e. "Sync now")
//   POST /disable { removeCalendar? }         -> stop syncing; optionally delete the calendar
//
// /enable and /sync answer { ok, changedDates, more, created, updated, deleted, pulled, conflicts,
// export } (ok:false + error 'rate_limited'|'google_error' when Google failed part-way; changes
// already applied are still reported). 409 { error: 'not_connected'|'revoked'|'export_disabled'|
// 'calendar_deleted' }, 400 for bad input.
const express = require('express');
const google = require('../services/googleClient');
const exporter = require('../services/googleCalendarExport');

const router = express.Router();

const userIdOf = (req) => req.user && (req.user.id ?? req.user.user_id);
const MAX_DATES = 200;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof exporter.ExportError) return res.status(err.httpStatus).json({ error: err.code, message: err.message });
    if (err instanceof google.GoogleNotConnectedError) return res.status(409).json({ error: 'not_connected', message: err.message });
    if (err instanceof google.GoogleRevokedError) return res.status(409).json({ error: 'revoked', message: err.message });
    if (err instanceof google.GoogleApiError) {
      console.warn(err.message);
      return res.status(502).json({ error: 'google_error', status: err.status, reason: err.reason });
    }
    console.error('google-calendar export route error:', err);
    return res.status(500).json({ error: 'server_error' });
  }
};

const badRequest = (res, message) => res.status(400).json({ error: 'bad_request', message });
const validTz = (tz) => tz === undefined || tz === null || exporter._internal.isValidTimeZone(tz);

router.post('/enable', handle(async (req, res) => {
  const { timeZone } = req.body || {};
  if (!validTz(timeZone)) return badRequest(res, 'timeZone must be an IANA time zone');
  res.json(await exporter.enable(userIdOf(req), { timeZone }));
}));

router.post('/sync', handle(async (req, res) => {
  const { dates = [], timeZone, full = false } = req.body || {};
  if (!Array.isArray(dates) || dates.length > MAX_DATES || !dates.every((d) => typeof d === 'string' && YMD.test(d))) {
    return badRequest(res, `dates must be an array of up to ${MAX_DATES} YYYY-MM-DD strings`);
  }
  if (!validTz(timeZone)) return badRequest(res, 'timeZone must be an IANA time zone');
  // "Sync now" (full) is an explicit request, so it ignores the rate-limit back-off.
  res.json(await exporter.sync(userIdOf(req), { dates, timeZone, full: !!full, force: !!full }));
}));

router.post('/disable', handle(async (req, res) => {
  const { removeCalendar = false } = req.body || {};
  res.json(await exporter.disable(userIdOf(req), { removeCalendar: !!removeCalendar }));
}));

module.exports = router;
