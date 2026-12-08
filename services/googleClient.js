// Google OAuth + Calendar API client (shared foundation for T-009 / T-010).
//
// Tokens live only on the backend, encrypted in google_accounts (see services/tokenCrypto.js).
// Use googleFetch(userId, path, opts) for every Calendar API call: it loads the user's
// tokens, refreshes the access token when it is about to expire, retries once on 401,
// and turns failures into typed errors.
//
// Base URLs come from env so tests can point them at the fake (tests/support/fake-google):
//   GOOGLE_API_BASE    default https://www.googleapis.com          (Calendar API: /calendar/v3/...)
//   GOOGLE_OAUTH_BASE  default https://oauth2.googleapis.com       (/token, /revoke)
//   GOOGLE_AUTH_URL    default https://accounts.google.com/o/oauth2/v2/auth (consent page)
const pool = require('../databaseConnection/database');
const { encrypt, decrypt } = require('./tokenCrypto');

const SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events.readonly',
  'https://www.googleapis.com/auth/calendar.app.created',
];
const REFRESH_MARGIN_MS = 60 * 1000;

const apiBase = () => process.env.GOOGLE_API_BASE || 'https://www.googleapis.com';
const oauthBase = () => process.env.GOOGLE_OAUTH_BASE || 'https://oauth2.googleapis.com';
const authUrl = () => process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth';
const clientId = () => process.env.googleClientId;
const clientSecret = () => process.env.googleClientSecret;

// ── errors ────────────────────────────────────────────────────────────────

class GoogleNotConnectedError extends Error {
  constructor() { super('Google Calendar is not connected'); this.name = 'GoogleNotConnectedError'; this.code = 'not_connected'; }
}
class GoogleRevokedError extends Error {
  constructor() { super('Google Calendar access was revoked; reconnect needed'); this.name = 'GoogleRevokedError'; this.code = 'revoked'; }
}
class GoogleApiError extends Error {
  constructor(status, body, path) {
    const reason = body?.error?.errors?.[0]?.reason || body?.error?.status || body?.error || '';
    super(`Google API ${status} on ${path}${reason ? ` (${reason})` : ''}`);
    this.name = 'GoogleApiError';
    this.status = status;
    this.reason = typeof reason === 'string' ? reason : '';
    this.body = body;
  }
}

// ── OAuth ─────────────────────────────────────────────────────────────────

function buildConsentUrl({ state, redirectUri, loginHint }) {
  const params = new URLSearchParams({
    client_id: clientId(),
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });
  if (loginHint) params.set('login_hint', loginHint);
  return `${authUrl()}?${params}`;
}

async function tokenRequest(form) {
  const res = await fetch(`${oauthBase()}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId(), client_secret: clientSecret(), ...form }),
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

/** Exchange an authorization code. Returns Google's token response. */
async function exchangeCode(code, redirectUri) {
  const { ok, status, body } = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
  if (!ok) throw new GoogleApiError(status, body, '/token');
  return body;
}

/** Decode the id_token from the token endpoint (received directly from Google over TLS). */
function decodeIdToken(idToken) {
  try {
    return JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'));
  } catch (e) {
    return null;
  }
}

async function revokeToken(token) {
  if (!token) return;
  try {
    await fetch(`${oauthBase()}/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
    });
  } catch (e) {
    console.warn('Google token revoke failed:', e.message);
  }
}

// ── stored account ────────────────────────────────────────────────────────

async function getAccount(userId) {
  const { rows } = await pool.query('SELECT * FROM get_google_account($1)', [userId]);
  return rows[0] || null;
}

async function saveTokens(userId, { sub, email, refreshToken, accessToken, expiresIn, scope }) {
  await pool.query('SELECT upsert_google_account($1, $2, $3, $4, $5, $6, $7)', [
    userId, sub, email || null,
    refreshToken ? encrypt(refreshToken) : null,
    accessToken ? encrypt(accessToken) : null,
    accessToken ? new Date(Date.now() + (Number(expiresIn) || 3600) * 1000) : null,
    scope || '',
  ]);
}

async function updateSettings(userId, section, value) {
  const { rows } = await pool.query('SELECT update_google_settings($1, $2, $3) AS settings', [
    userId, section, JSON.stringify(value || {}),
  ]);
  return rows[0]?.settings || null;
}

async function setStatus(userId, status) {
  await pool.query('SELECT set_google_account_status($1, $2)', [userId, status]);
}

// ── disconnect hooks (T-009 / T-010 clean up their own data) ─────────────

const disconnectHooks = [];
function onDisconnect(fn) { disconnectHooks.push(fn); }

async function disconnect(userId) {
  const account = await getAccount(userId);
  if (account) {
    let refresh = null;
    try { refresh = decrypt(account.refresh_token_enc); } catch (e) { /* undecryptable: just delete */ }
    await revokeToken(refresh);
  }
  for (const hook of disconnectHooks) {
    try { await hook(userId); } catch (e) { console.warn('Google disconnect hook failed:', e.message); }
  }
  await pool.query('SELECT delete_google_account($1)', [userId]);
}

// ── access tokens ─────────────────────────────────────────────────────────

async function refreshAccessToken(userId, account) {
  const refreshToken = decrypt(account.refresh_token_enc);
  const { ok, status, body } = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
  if (!ok) {
    if (body?.error === 'invalid_grant') {
      await setStatus(userId, 'revoked');
      throw new GoogleRevokedError();
    }
    throw new GoogleApiError(status, body, '/token');
  }
  const expires = new Date(Date.now() + (Number(body.expires_in) || 3600) * 1000);
  await pool.query('SELECT update_google_access_token($1, $2, $3)', [userId, encrypt(body.access_token), expires]);
  return body.access_token;
}

/** A valid access token for the user (refreshed if < 60 s left). */
async function getAccessToken(userId, { forceRefresh = false } = {}) {
  const account = await getAccount(userId);
  if (!account) throw new GoogleNotConnectedError();
  if (account.status === 'revoked') throw new GoogleRevokedError();
  const expires = account.access_token_expires ? new Date(account.access_token_expires).getTime() : 0;
  if (!forceRefresh && account.access_token_enc && expires - Date.now() > REFRESH_MARGIN_MS) {
    return decrypt(account.access_token_enc);
  }
  return refreshAccessToken(userId, account);
}

/**
 * Call the Google API as the user.
 * @param {number} userId
 * @param {string} path  e.g. '/calendar/v3/users/me/calendarList'
 * @param {{ method?, query?, body?, headers? }} opts  query values that are arrays repeat the key
 * @returns parsed JSON (or null for 204)
 */
async function googleFetch(userId, path, { method = 'GET', query, body, headers } = {}) {
  const url = new URL(`${apiBase()}${path}`);
  Object.entries(query || {}).forEach(([k, v]) => {
    if (v === undefined || v === null) return;
    (Array.isArray(v) ? v : [v]).forEach((item) => url.searchParams.append(k, String(item)));
  });

  const send = (token) => fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  let res = await send(await getAccessToken(userId));
  if (res.status === 401) res = await send(await getAccessToken(userId, { forceRefresh: true }));
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new GoogleApiError(res.status, data, path);
  return data;
}

module.exports = {
  SCOPES,
  buildConsentUrl,
  exchangeCode,
  decodeIdToken,
  revokeToken,
  getAccount,
  saveTokens,
  updateSettings,
  setStatus,
  disconnect,
  onDisconnect,
  getAccessToken,
  googleFetch,
  GoogleNotConnectedError,
  GoogleRevokedError,
  GoogleApiError,
};
