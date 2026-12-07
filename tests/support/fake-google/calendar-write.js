// Fake Google Calendar API, write side (T-010): calendars.insert/get/delete and
// events.insert/get/patch/update/delete. Writes are only allowed on calendars the app created
// (`createdByApp`), like the calendar.app.created scope; see requireCalendar in calendar-read.js.
const store = require('./store');
const { requireCalendar, gError } = require('./calendar-read');

const EVENT_ID = /^[a-v0-9]{5,1024}$/; // Google: base32hex characters, 5-1024 long
const KEEP_ON_UPDATE = new Set(['id', 'kind', 'created', 'htmlLink', 'iCalUID', 'sequence', 'etag', 'updated', '_seq']);

const publicCalendar = (c) => ({
  kind: 'calendar#calendar', etag: `"cal-${c.id}"`, id: c.id, summary: c.summary,
  description: c.description, timeZone: c.timeZone,
});

function validTimes(body) {
  const ok = (t) => t && (t.dateTime ? !Number.isNaN(Date.parse(t.dateTime)) : !!t.date);
  return ok(body.start) && ok(body.end);
}

module.exports = function register(app) {
  // calendars.insert: needs the app.created scope; the new calendar is "created by the app".
  app.post('/calendar/v3/calendars', (req, res) => {
    if (!store.hasScope(req.gtoken, store.SCOPE.appCreated)) return gError(res, 403, 'insufficientPermissions', 'Insufficient Permission');
    const { summary, description, timeZone } = req.body || {};
    if (!summary) return gError(res, 400, 'required', 'Missing title.');
    const cal = store.createCalendar(req.gtoken.sub, {
      summary, timeZone: timeZone || 'UTC', createdByApp: true, accessRole: 'owner', backgroundColor: '#9a9cff',
    });
    cal.description = description;
    return res.json(publicCalendar(cal));
  });

  app.get('/calendar/v3/calendars/:calendarId', (req, res) => {
    const cal = requireCalendar(req, res, 'read');
    return cal ? res.json(publicCalendar(cal)) : undefined;
  });

  // calendars.delete (secondary calendars; deletes its events with it)
  app.delete('/calendar/v3/calendars/:calendarId', (req, res) => {
    const cal = requireCalendar(req, res, 'write');
    if (!cal) return undefined;
    if (cal.primary) return gError(res, 400, 'cannotDeletePrimaryCalendar', 'Cannot delete primary calendar.');
    store.deleteCalendar(req.gtoken.sub, cal.id);
    return res.status(204).end();
  });

  // events.insert (client-chosen ids allowed; 409 if the id exists, even as a deleted event)
  app.post('/calendar/v3/calendars/:calendarId/events', (req, res) => {
    const cal = requireCalendar(req, res, 'write');
    if (!cal) return undefined;
    const body = req.body || {};
    if (body.id !== undefined && !EVENT_ID.test(String(body.id))) return gError(res, 400, 'invalid', 'Invalid resource id value.');
    if (body.id !== undefined && cal.events[body.id]) return gError(res, 409, 'duplicate', 'The requested identifier already exists.');
    if (!validTimes(body)) return gError(res, 400, 'required', 'Missing end time.');
    const { status, ...data } = body;
    const event = store.insertEvent(req.gtoken.sub, cal.id, { ...data, status: status || 'confirmed' });
    return res.json(store.publicEvent(event));
  });

  app.get('/calendar/v3/calendars/:calendarId/events/:eventId', (req, res) => {
    const cal = requireCalendar(req, res, 'read');
    if (!cal) return undefined;
    const event = cal.events[req.params.eventId];
    return event ? res.json(store.publicEvent(event)) : gError(res, 404, 'notFound', 'Not Found');
  });

  // events.patch (works on deleted events too; setting status 'confirmed' restores one)
  app.patch('/calendar/v3/calendars/:calendarId/events/:eventId', (req, res) => {
    const cal = requireCalendar(req, res, 'write');
    if (!cal) return undefined;
    if (!cal.events[req.params.eventId]) return gError(res, 404, 'notFound', 'Not Found');
    const event = store.patchEvent(req.gtoken.sub, cal.id, req.params.eventId, req.body || {});
    return res.json(store.publicEvent(event));
  });

  // events.update: full replacement (status defaults to confirmed)
  app.put('/calendar/v3/calendars/:calendarId/events/:eventId', (req, res) => {
    const cal = requireCalendar(req, res, 'write');
    if (!cal) return undefined;
    const existing = cal.events[req.params.eventId];
    if (!existing) return gError(res, 404, 'notFound', 'Not Found');
    if (!validTimes(req.body || {})) return gError(res, 400, 'required', 'Missing end time.');
    Object.keys(existing).forEach((k) => { if (!KEEP_ON_UPDATE.has(k)) delete existing[k]; });
    const { id, ...data } = req.body || {};
    const event = store.patchEvent(req.gtoken.sub, cal.id, req.params.eventId, { status: 'confirmed', ...data });
    return res.json(store.publicEvent(event));
  });

  // events.delete: 410 if already deleted, 404 if unknown
  app.delete('/calendar/v3/calendars/:calendarId/events/:eventId', (req, res) => {
    const cal = requireCalendar(req, res, 'write');
    if (!cal) return undefined;
    const existing = cal.events[req.params.eventId];
    if (!existing) return gError(res, 404, 'notFound', 'Not Found');
    if (existing.status === 'cancelled') return gError(res, 410, 'deleted', 'Resource has been deleted');
    store.deleteEvent(req.gtoken.sub, cal.id, req.params.eventId);
    return res.status(204).end();
  });
};
