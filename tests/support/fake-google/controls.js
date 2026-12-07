// Test controls for the fake Google, under /__fake. Used by tests (see tests/support/google.js)
// to set up users/calendars, simulate a person editing events in Google, and inject failures.
const store = require('./store');

module.exports = function register(app) {
  const r = (method, p, fn) => app[method](`/__fake${p}`, (req, res) => {
    try { return fn(req, res); } catch (e) { return res.status(500).json({ error: e.message }); }
  });

  r('post', '/reset', (req, res) => { store.reset(); res.json({ ok: true }); });

  r('get', '/state', (req, res) => {
    const users = Object.fromEntries(Object.entries(store.state.users).map(([sub, u]) => [sub, {
      email: u.email,
      calendars: Object.fromEntries(Object.entries(u.calendars).map(([id, c]) => [id, {
        ...c, events: Object.values(c.events).map(store.publicEvent),
      }])),
    }]));
    res.json({
      users,
      seq: store.state.seq,
      lastAuthRequest: store.state.lastAuthRequest,
      refreshTokens: Object.entries(store.state.refreshTokens).map(([token, t]) => ({ token, ...t })),
      accessTokens: Object.keys(store.state.accessTokens),
      requests: store.state.requests,
    });
  });

  // Who approves the next consent screen, and how: { sub, email, scopes?: string[], deny?: bool }
  r('post', '/consent', (req, res) => { store.state.consent = req.body || null; res.json({ ok: true }); });

  r('post', '/users', (req, res) => {
    const { sub, email } = req.body;
    const user = store.ensureUser(sub, email);
    res.json({ sub, primaryCalendarId: Object.values(user.calendars).find((c) => c.primary).id });
  });

  r('post', '/calendars', (req, res) => {
    const { sub, ...cal } = req.body;
    res.json(store.publicEvent(store.createCalendar(sub, cal)));
  });
  r('post', '/calendars/delete', (req, res) => res.json({ ok: store.deleteCalendar(req.body.sub, req.body.calendarId) }));

  // Simulate the person changing events in Google.
  r('post', '/events', (req, res) => {
    const { sub, calendarId = 'primary', event } = req.body;
    const created = store.insertEvent(sub, calendarId, event);
    return created ? res.json(store.publicEvent(created)) : res.status(404).json({ error: 'no calendar' });
  });
  r('post', '/events/patch', (req, res) => {
    const { sub, calendarId = 'primary', eventId, patch } = req.body;
    const ev = store.patchEvent(sub, calendarId, eventId, patch);
    return ev ? res.json(store.publicEvent(ev)) : res.status(404).json({ error: 'no event' });
  });
  r('post', '/events/delete', (req, res) => {
    const { sub, calendarId = 'primary', eventId } = req.body;
    const ev = store.deleteEvent(sub, calendarId, eventId);
    return ev ? res.json(store.publicEvent(ev)) : res.status(404).json({ error: 'no event' });
  });

  r('post', '/expire-access-tokens', (req, res) => {
    Object.values(store.state.accessTokens).forEach((t) => { t.expiresAt = 0; });
    res.json({ ok: true });
  });
  r('post', '/revoke-refresh-tokens', (req, res) => {
    Object.values(store.state.refreshTokens)
      .filter((t) => !req.body?.sub || t.sub === req.body.sub)
      .forEach((t) => { t.revoked = true; });
    Object.keys(store.state.accessTokens).forEach((k) => { delete store.state.accessTokens[k]; });
    res.json({ ok: true });
  });
  r('post', '/access-ttl', (req, res) => { store.state.accessTtlSeconds = Number(req.body.seconds); res.json({ ok: true }); });
  r('post', '/invalidate-sync-tokens', (req, res) => { store.state.minSyncSeq = store.state.seq + 1; res.json({ ok: true }); });
  // Slow Google down: { ms, path?: substring of the API path } ({ ms: 0 } turns it off)
  r('post', '/latency', (req, res) => { store.state.latency = { ms: Number(req.body.ms) || 0, path: req.body.path || '' }; res.json({ ok: true }); });
  r('post', '/page-size', (req, res) => { store.state.pageSize = req.body.size || null; res.json({ ok: true }); });
  // { method?, path: substring of the API path, status, reason?, times? (default 1) }
  r('post', '/fail', (req, res) => {
    store.state.failures.push({ times: 1, ...req.body });
    res.json({ ok: true });
  });
  r('get', '/requests', (req, res) => res.json(store.state.requests));
};
