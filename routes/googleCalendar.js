// Google Calendar connection (shared foundation for T-009 / T-010).
//
// JWT-protected, mounted at /api/google-calendar:
//   GET  /status      -> { connected, status, email, scopes, connectedAt, settings }
//   POST /connect     -> { url }  Google consent URL (frontend navigates to it)
//   POST /disconnect  -> revoke at Google, run cleanup hooks, delete the account row
//   POST /settings    { section: 'import'|'export', value: {...} } -> { settings }
//   GET  /calendars   -> { calendars: [{ id, summary, primary, accessRole, backgroundColor }] }
//   /import/*         -> routes/googleCalendarImport.js (T-009)
//   /export/*         -> routes/googleCalendarExport.js (T-010)
//
// Public (no JWT; identity comes from the signed `state`), mounted at /api/auth/google-calendar:
//   GET  /callback    Google redirects here after consent
const express = require('express');
const jwt = require('jsonwebtoken');
const pool = require('../databaseConnection/database');
const google = require('../services/googleClient');

const router = express.Router();
const publicRouter = express.Router();

const STATE_PURPOSE = 'gcal-connect';
const SECTIONS = ['import', 'export'];

const frontendUrl = () => {
  if (process.env.FRONTEND_URL) return process.env.FRONTEND_URL;
  const port = process.env.FRONTENDPORT || 3000;
  return port == 3000 ? 'http://localhost:8080' : 'https://phillip-ring.vercel.app';
};

/** Callback URL Google redirects to; must be registered in the Google Cloud OAuth client. */
const redirectUri = (req) => {
  if (process.env.GOOGLE_CALENDAR_REDIRECT_URI) return process.env.GOOGLE_CALENDAR_REDIRECT_URI;
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${req.get('host')}/api/auth/google-calendar/callback`;
};

const userIdOf = (req) => req.user && (req.user.id ?? req.user.user_id);

async function getUser(userId) {
  const { rows } = await pool.query('SELECT * FROM get_user_by_id($1)', [userId]);
  return rows[0] || null;
}

function publicStatus(account) {
  if (!account) return { connected: false, status: null, email: null, scopes: [], connectedAt: null, settings: {} };
  return {
    connected: account.status === 'connected',
    status: account.status,
    email: account.email,
    scopes: String(account.scopes || '').split(/\s+/).filter(Boolean),
    connectedAt: account.connected_at,
    settings: account.settings || {},
  };
}

/** Express handler wrapper: maps typed Google errors to HTTP responses. */
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof google.GoogleNotConnectedError) return res.status(409).json({ error: 'not_connected', message: err.message });
    if (err instanceof google.GoogleRevokedError) return res.status(409).json({ error: 'revoked', message: err.message });
    if (err instanceof google.GoogleApiError) {
      console.warn(err.message);
      return res.status(502).json({ error: 'google_error', status: err.status, reason: err.reason });
    }
    console.error('google-calendar route error:', err);
    return res.status(500).json({ error: 'server_error' });
  }
};

router.get('/status', handle(async (req, res) => {
  res.json(publicStatus(await google.getAccount(userIdOf(req))));
}));

router.post('/connect', handle(async (req, res) => {
  const userId = userIdOf(req);
  const user = await getUser(userId);
  if (!user) return res.status(404).json({ error: 'user_not_found' });
  const state = jwt.sign({ uid: userId, purpose: STATE_PURPOSE }, process.env.JWT_SECRET, { expiresIn: '10m' });
  return res.json({ url: google.buildConsentUrl({ state, redirectUri: redirectUri(req), loginHint: user.email }) });
}));

router.post('/disconnect', handle(async (req, res) => {
  await google.disconnect(userIdOf(req));
  res.json({ connected: false });
}));

router.post('/settings', handle(async (req, res) => {
  const { section, value } = req.body || {};
  if (!SECTIONS.includes(section) || !value || typeof value !== 'object' || Array.isArray(value)) {
    return res.status(400).json({ error: 'bad_request', message: 'section must be import|export and value an object' });
  }
  const userId = userIdOf(req);
  if (!(await google.getAccount(userId))) throw new google.GoogleNotConnectedError();
  const settings = await google.updateSettings(userId, section, value);
  return res.json({ settings });
}));

router.get('/calendars', handle(async (req, res) => {
  const items = [];
  let pageToken;
  do {
    // eslint-disable-next-line no-await-in-loop
    const page = await google.googleFetch(userIdOf(req), '/calendar/v3/users/me/calendarList', {
      query: { pageToken, maxResults: 250 },
    });
    items.push(...(page?.items || []));
    pageToken = page?.nextPageToken;
  } while (pageToken);
  res.json({
    calendars: items.map((c) => ({
      id: c.id, summary: c.summaryOverride || c.summary, primary: !!c.primary,
      accessRole: c.accessRole, backgroundColor: c.backgroundColor || null,
    })),
  });
}));

router.use('/import', require('./googleCalendarImport'));
router.use('/export', require('./googleCalendarExport'));

// ── OAuth callback ──────────────────────────────────────────────────────

publicRouter.get('/callback', async (req, res) => {
  const back = (params) => res.redirect(`${frontendUrl()}/settings?${new URLSearchParams(params)}`);
  const { code, state, error } = req.query;
  if (error) return back({ google: 'error', reason: error === 'access_denied' ? 'denied' : 'google_error' });

  let uid;
  try {
    const decoded = jwt.verify(String(state || ''), process.env.JWT_SECRET);
    if (decoded.purpose !== STATE_PURPOSE) throw new Error('wrong purpose');
    uid = decoded.uid;
  } catch (e) {
    return back({ google: 'error', reason: 'bad_state' });
  }
  if (!code) return back({ google: 'error', reason: 'no_code' });

  try {
    const user = await getUser(uid);
    if (!user) return back({ google: 'error', reason: 'user_not_found' });

    const tokens = await google.exchangeCode(String(code), redirectUri(req));
    const claims = google.decodeIdToken(tokens.id_token);
    if (!claims || claims.aud !== process.env.googleClientId) {
      return back({ google: 'error', reason: 'bad_id_token' });
    }
    // Only the Google account the user logs in with may be connected.
    if (String(claims.sub) !== String(user.google_id)) {
      await google.revokeToken(tokens.refresh_token || tokens.access_token);
      return back({ google: 'error', reason: 'wrong_account' });
    }
    const granted = String(tokens.scope || '').split(/\s+/);
    const missing = google.SCOPES.filter((s) => s.startsWith('https://') && !granted.includes(s));
    if (missing.length) {
      await google.revokeToken(tokens.refresh_token || tokens.access_token);
      return back({ google: 'error', reason: 'missing_scopes' });
    }
    const existing = await google.getAccount(uid);
    if (!tokens.refresh_token && !existing) return back({ google: 'error', reason: 'no_refresh_token' });

    await google.saveTokens(uid, {
      sub: claims.sub, email: claims.email, refreshToken: tokens.refresh_token,
      accessToken: tokens.access_token, expiresIn: tokens.expires_in, scope: tokens.scope,
    });
    return back({ google: 'connected' });
  } catch (err) {
    console.warn('Google Calendar connect failed:', err.message);
    return back({ google: 'error', reason: 'exchange_failed' });
  }
});

router.publicRouter = publicRouter;
module.exports = router;
