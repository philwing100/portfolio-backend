# API tests (Playwright)

```
npm test                 # runs every tests/**/*.spec.js
npx playwright test -g jwt   # filter by name
```

`playwright.config.js` starts `tests/support/test-server.js` on port 3999: the real Express
app with `databaseConnection/database.js` swapped for the in-memory `tests/support/mock-db.js`
and fixed test secrets. Tests never touch Supabase and don't need `.env`.

Test-only endpoints (mounted by the test server, not the app):
- `POST /__test/reset` – clear the in-memory DB
- `GET  /__test/db` – inspect users/sessions/lists and recorded queries
- `POST /__test/login` – issue a session for `{ user_id, email }` through the same code as the Google callback

## Google (fake)

Google OAuth and the Calendar API are faked in-process: see `tests/support/fake-google/README.md`
and the helpers in `tests/support/google.js` (`connectGoogle`, `fake`). Feature-specific mock
database tables go in their own `tests/support/mock-db-<feature>.js` (loaded automatically).

Ports: `TEST_PORT` (default 3999) and `FAKE_GOOGLE_PORT` (default `TEST_PORT + 100`) can be set
to run several checkouts' suites at the same time, e.g. `TEST_PORT=3911 npx playwright test`.


Feature-specific test endpoints: a `tests/support/mock-db-<feature>.js` extension may export
`testRoutes(router, state)`; the test server mounts them under `/__test`.

## Google Calendar import (T-009)

`tests/gcal-import.spec.js` covers `routes/googleCalendarImport.js` / `services/googleCalendarImport.js`
(sync tokens, 410, paging, window, recurring, app-created events, calendar selection, freshness,
back-off, time box, revoked, disconnect). Its tables live in `tests/support/mock-db-gcal-import.js`, which
also adds `POST /__test/gcal-import/time-travel { userId, ms }`: pretends `ms` passed since the user's
last syncs (shifts the stored sync timestamps back), so the 5-minute freshness, 30-second Sync now
limit, back-off and 7-day window tests don't have to wait. The time-box test uses the fake's
`POST /__fake/latency` and takes ~10 s.

## Google Calendar export (T-010)

`tests/gcal-export.spec.js` covers `routes/googleCalendarExport.js` + `services/googleCalendarExport.js`
(scheduled dashboard tasks -> the "Portfolio tasks" calendar, and edits made in Google back to the
stored lists). Day lists are seeded through the real `POST /api/lists` endpoint; Google-side edits
are simulated with the `/__fake/events*` controls. Its tables live in `tests/support/mock-db-gcal-export.js`
(`google_event_links`, `fetch_lists_by_date_range`, migration `20261206000002_google_event_links.sql`).

## Card audio (T-018)

`tests/card-audio.spec.js` covers `routes/cardAudio.js` (deck status, upload/fetch/replace, voices, staleness
and the prune-on-edit trigger, cascade on card delete, owner-only access, upload validation). Its tables live in
`tests/support/mock-db-card-audio.js`, which keeps its own decks and cards (it handles only the `card_audio_*`
functions) and adds `POST /__test/card-audio/deck { user_id, cards }`, `POST /__test/card-audio/edit-card
{ card_id, term, definition, prune? }`, `POST /__test/card-audio/delete-card { card_id }` and `GET /__test/card-audio/clips`.

## Flashcards (T-022)

`tests/flashcards-api.spec.js` covers `routes/flashcards.js`: sets, cards (content hash, SM-2 reset on edit), bulk
create, review (validation, stored SM-2 state), `/study` (due + new, `new_limit`, tags), `/study/folder/:id`
(recursive), `/cards/all`, folders (tree, move, cycles, delete), and that another user gets 404 everywhere.
`tests/support/mock-db-flashcards.js` mirrors the SQL functions (ownership checks included) and adds
`POST /__test/flashcards/card-state { card_id, ...columns }` to put a card into any SM-2 state (e.g. due yesterday).
`tests/flashcard-sm2.spec.js` is a Node-only table test of `computeSM2` (exported for it) on a fixed clock
(`tests/support/fixed-clock.js`, `atTime(iso, fn)`). `test.fixme` tests document open bugs.
