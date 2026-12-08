# Fake Google (OAuth + Calendar API) for API tests

`tests/support/test-server.js` starts this next to the app on `FAKE_GOOGLE_PORT`
(default `TEST_PORT + 100`, i.e. 4099) and points the app at it with `GOOGLE_API_BASE`,
`GOOGLE_OAUTH_BASE` and `GOOGLE_AUTH_URL`. Nothing talks to the real Google.

## Files

| File | What |
|---|---|
| `store.js` | In-memory state + helpers (`ensureUser`, `createCalendar`, `insertEvent`, `patchEvent`, `deleteEvent`, ...). Every event change bumps a global `seq`; sync tokens are `sync-<calendarId>-<seq>`; deletions are `status: 'cancelled'` tombstones. |
| `oauth.js` | `GET /o/oauth2/v2/auth` (auto-consent, see `/__fake/consent`), `POST /token` (authorization_code, refresh_token → `invalid_grant` when revoked), `POST /revoke`. |
| `calendar-read.js` | Auth middleware for `/calendar/v3/*` (401 for unknown/expired tokens, failure injection), `calendarList.list`, `events.list` (`syncToken` → 410 when invalidated, `pageToken`/`maxResults`, `timeMin`/`timeMax`, `showDeleted`, `updatedMin`, `privateExtendedProperty`; `singleEvents` accepted and ignored: the fake stores single instances only). Exports `authenticate`, `requireCalendar(req, res, 'read'|'write')`, `gError`. |
| `controls.js` | `/__fake/*` test controls (below). |
| `calendar-write.js` | T-010 write side: `calendars.insert` (creates a `createdByApp` calendar; needs the app.created scope), `calendars.get`, `calendars.delete`, `events.insert` (client-chosen ids allowed, 409 `duplicate` if the id exists — also for deleted events), `events.get`, `events.patch` (status `confirmed` restores a deleted event), `events.update` (PUT, full replace), `events.delete` (410 if already deleted). Writes go through `requireCalendar(req, res, 'write')`, so the person's own calendars stay read-only. |
| *any other `*.js`* | Loaded automatically after the read side: `module.exports = function register(app, { clientId, clientSecret }) {...}`. **T-010 adds `calendar-write.js`** (calendars.insert/delete, events.insert/patch/update/delete) using `store` and `requireCalendar(req, res, 'write')` (write is only allowed on calendars with `createdByApp`, like the `calendar.app.created` scope). |

## Controls (`/__fake`)

`POST /reset` · `GET /state` · `POST /consent {sub, email, scopes?, deny?}` · `POST /users {sub, email}` →
`{primaryCalendarId}` · `POST /calendars {sub, summary, ...}` · `POST /calendars/delete {sub, calendarId}` ·
`POST /events {sub, calendarId?, event}` · `POST /events/patch {sub, calendarId?, eventId, patch}` ·
`POST /events/delete {sub, calendarId?, eventId}` · `POST /expire-access-tokens` ·
`POST /revoke-refresh-tokens {sub?}` · `POST /access-ttl {seconds}` · `POST /invalidate-sync-tokens` ·
`POST /page-size {size}` · `POST /latency {ms, path?}` (delay matching Calendar API calls) · `POST /fail {method?, path, status, reason?, times?}` · `GET /requests`.

The `/events*` controls simulate the person editing their calendar in Google.

## Helpers (`tests/support/google.js`)

`fake(request, method, path, data)`, `resetFakeGoogle(request)`, and
`connectGoogle(request, { userId, sub, email, consent? })`, which runs the real connect flow
(connect → consent → callback) and returns `{ token, sub, email, userId, primaryCalendarId, finalLocation }`.
