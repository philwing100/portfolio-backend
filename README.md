# Portfolio backend

Express API for the portfolio productivity app (see `CLAUDE.md` for the overall layout and
`tests/README.md` for the Playwright API tests: `npm test`).

## Google Calendar export (T-010)

Scheduled dashboard tasks are mirrored to a dedicated **"Portfolio tasks"** calendar that the app
creates in the user's Google account (scope `calendar.app.created`, so the app never writes to the
user's own calendars). Edits made to those events in Google flow back to the tasks.

- **Code:** `routes/googleCalendarExport.js` (mounted at `/api/google-calendar/export`, JWT-protected)
  and `services/googleCalendarExport.js` (diff / push / pull). Built on the shared foundation
  (`routes/googleCalendar.js`, `services/googleClient.js`).
- **Endpoints:** `POST /enable { timeZone }` (create or re-create the calendar, full reconcile of
  today − 7 … today + 90 days), `POST /sync { dates, timeZone, full? }` (pull Google changes, then push
  the given saved days; `full` = "Sync now"), `POST /disable { removeCalendar? }`.
- **Data:** migration `supabase/migrations/20261206000002_google_event_links.sql`:
  `google_event_links` (one row per exported item: event id, day list, hash of the pushed fields,
  Google etag) + functions, and `fetch_lists_by_date_range`. Settings in
  `google_accounts.settings.export` = `{ enabled, calendarId, calendarName, timeZone, lastPullAt,
  lastSyncAt, lastError, backoffUntil, failures }`.
- **How it decides:** the stored day lists (`lists`, `parent_page = 'dashboard'`) are the source of
  truth. Items need an `itemId` (the frontend assigns them; the backend backfills missing ones and
  reports those days in `changedDates`). An item is exported when it has text and a start time; the
  event id is derived from the item id, so retries and two tabs can't create duplicates (409 →
  overwrite). Pull = events on the export calendar changed since `lastPullAt` (marker
  `portfolioApp=1`): moves/renames/✓ are applied to the stored lists (a move to another date moves
  the item to that day's list object), a delete unschedules the task, a change on both sides is a
  conflict and the app wins.
- **Limits:** ≤ 50 Google writes per request (`more: true` → the client calls again); rate limits
  are retried twice in the request, then back off 1, 2, 4 … 30 min (`backoffUntil`, `lastError`).
- **Disconnect** deletes the links only; the calendar and its events stay in Google.

Before using it for real: apply the migration (`npx supabase db push`, or run the SQL file) and
make sure the Google Cloud project has the Calendar API enabled and the consent screen lists the
`calendar.app.created` scope (see T-009/T-010 tickets).
