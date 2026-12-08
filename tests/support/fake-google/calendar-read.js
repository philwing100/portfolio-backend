// Fake Google Calendar API, read side: calendarList.list and events.list.
// Also exports `authenticate` and `requireCalendar` for other fake-google files (e.g. T-010's
// calendar-write.js) to reuse.
const store = require('./store');

const gError = (res, status, reason, message = reason) =>
  res.status(status).json({ error: { code: status, message, errors: [{ reason, message }] } });

/** Bearer token -> req.gtoken ({ sub, scope }); 401 like Google if missing/expired. */
function authenticate(req, res, next) {
  const raw = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const token = store.state.accessTokens[raw];
  if (!token || token.expiresAt <= Date.now()) return gError(res, 401, 'authError', 'Invalid Credentials');
  req.gtoken = token;
  return next();
}

/**
 * Look up the calendar in the URL and check access.
 * mode 'read': events.readonly scope, or app.created for calendars the app created.
 * mode 'write': app.created scope and a calendar the app created.
 */
function requireCalendar(req, res, mode = 'read') {
  const cal = store.getCalendar(req.gtoken.sub, req.params.calendarId);
  if (!cal) { gError(res, 404, 'notFound', 'Not Found'); return null; }
  const appOwned = cal.createdByApp && store.hasScope(req.gtoken, store.SCOPE.appCreated);
  const ok = mode === 'write' ? appOwned : appOwned || store.hasScope(req.gtoken, store.SCOPE.eventsRead);
  if (!ok) { gError(res, 403, 'insufficientPermissions', 'Insufficient Permission'); return null; }
  return cal;
}

/** Failure injection (POST /__fake/fail): first matching rule answers instead of the API. */
function injectFailures(req, res, next) {
  const rule = store.state.failures.find((f) =>
    f.times > 0 && (!f.method || f.method === req.method) && req.path.includes(f.path || ''));
  if (!rule) return next();
  rule.times -= 1;
  return gError(res, rule.status, rule.reason || 'backendError');
}

const asList = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

module.exports = function register(app) {
  app.use('/calendar/v3', (req, res, next) => {
    store.state.requests.push({ method: req.method, path: req.path, query: { ...req.query } });
    const { ms, path } = store.state.latency || {};
    if (ms > 0 && req.path.includes(path || '')) setTimeout(next, ms);
    else next();
  }, injectFailures, authenticate);

  app.get('/calendar/v3/users/me/calendarList', (req, res) => {
    if (!store.hasScope(req.gtoken, store.SCOPE.calendarList)) return gError(res, 403, 'insufficientPermissions');
    const user = store.state.users[req.gtoken.sub];
    const items = Object.values(user?.calendars || {})
      .filter((c) => !c.deleted)
      .map((c) => ({
        kind: 'calendar#calendarListEntry', id: c.id, summary: c.summary, primary: c.primary || undefined,
        accessRole: c.accessRole, backgroundColor: c.backgroundColor, timeZone: c.timeZone,
      }));
    return res.json({ kind: 'calendar#calendarList', items });
  });

  app.get('/calendar/v3/calendars/:calendarId/events', (req, res) => {
    const cal = requireCalendar(req, res, 'read');
    if (!cal) return undefined;
    const q = req.query;
    const max = Math.min(Number(store.state.pageSize || q.maxResults || 250), 2500);

    // pageToken = base64url({ offset, snapshot, syncFrom }) keeps paging consistent.
    let page = { offset: 0, snapshot: store.state.seq, syncFrom: null };
    if (q.pageToken) {
      try { page = JSON.parse(Buffer.from(String(q.pageToken), 'base64url').toString()); } catch (e) { return gError(res, 400, 'invalid', 'Invalid pageToken'); }
    } else if (q.syncToken) {
      const forbidden = ['timeMin', 'timeMax', 'updatedMin', 'privateExtendedProperty', 'sharedExtendedProperty', 'orderBy', 'q', 'iCalUID'];
      if (forbidden.some((k) => q[k] !== undefined)) return gError(res, 400, 'invalid', 'syncToken cannot be combined with these parameters');
      const m = /^sync-(.+)-(\d+)$/.exec(String(q.syncToken));
      if (!m || m[1] !== cal.id || Number(m[2]) < store.state.minSyncSeq) {
        return gError(res, 410, 'fullSyncRequired', 'Sync token is no longer valid, a full sync is required.');
      }
      page.syncFrom = Number(m[2]);
    }

    let events = Object.values(cal.events).filter((e) => e._seq <= page.snapshot);
    if (page.syncFrom !== null) {
      // incremental: everything changed since the token, deletions included
      events = events.filter((e) => e._seq > page.syncFrom);
    } else {
      const showDeleted = q.showDeleted === 'true';
      if (!showDeleted) events = events.filter((e) => e.status !== 'cancelled');
      if (q.timeMin) events = events.filter((e) => store.endMs(e) > Date.parse(q.timeMin));
      if (q.timeMax) events = events.filter((e) => store.startMs(e) < Date.parse(q.timeMax));
      if (q.updatedMin) events = events.filter((e) => Date.parse(e.updated) >= Date.parse(q.updatedMin));
      asList(q.privateExtendedProperty).forEach((pair) => {
        const [k, ...rest] = String(pair).split('=');
        const v = rest.join('=');
        events = events.filter((e) => e.extendedProperties?.private?.[k] === v);
      });
    }
    events.sort((a, b) => a._seq - b._seq);

    const slice = events.slice(page.offset, page.offset + max);
    const body = { kind: 'calendar#events', summary: cal.summary, timeZone: cal.timeZone, items: slice.map(store.publicEvent) };
    if (page.offset + max < events.length) {
      body.nextPageToken = Buffer.from(JSON.stringify({ ...page, offset: page.offset + max })).toString('base64url');
    } else {
      body.nextSyncToken = `sync-${cal.id}-${page.snapshot}`;
    }
    return res.json(body);
  });
};

module.exports.authenticate = authenticate;
module.exports.requireCalendar = requireCalendar;
module.exports.gError = gError;
