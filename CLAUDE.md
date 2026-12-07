# Portfolio Backend — Agent Context

A Node.js/Express REST API for a personal productivity app. Handles user auth, list management, habit streak tracking, flashcard study and Google Calendar sync. Deployed to Vercel (serverless), backed by Supabase (PostgreSQL).
The frontend is at [github.com/philwing100/portfolio-vue-frontend](https://github.com/philwing100/portfolio-vue-frontend) (local: `D:\Dev\portfolio-vue-frontend`), which is useful for its API usage.

**How to connect to every service (Supabase, Google, Vercel, GitHub, local tools, test fakes): see [`CONNECTORS.md`](CONNECTORS.md).** Never print or commit secrets; `.env` is gitignored.

Tickets/backlog: `D:\Dev\portfolio-tasks` (dashboard at http://127.0.0.1:4000).

Use your caveman skill.

---

## Stack

- **Runtime:** Node.js 26 (`engines` in package.json, `.nvmrc`), Express 4
- **Database:** PostgreSQL via `pg` (Supabase), all queries go through PostgreSQL functions
- **Auth:** Google OAuth 2.0 (passport) + JWT access token and rotating refresh token, 4-day sliding sessions
- **Google Calendar:** per-user OAuth connection (offline access), encrypted tokens, Calendar API via `services/googleClient.js`
- **Tests:** Playwright API tests against the real app with an in-memory DB and a fake Google (`npm test`)
- **Deployment:** Vercel (`vercel.json` routes everything to `app.js`)

---

## Project Layout

```
app.js                    Entry point, middleware setup, JWT guard
helpers.js                Date utility functions
databaseConnection/
  database.js             PostgreSQL connection pool (Supabase via DATABASE_URL)
routes/
  index.js                Aggregates all routes under /api
  auth.js                 Google OAuth login + session/JWT endpoints (issueSession, refresh, logout)
  lists.js                List CRUD
  streaks.js              Habit streak tracking
  flashcards.js           Flashcard sets, cards, and SM-2 study sessions
  cardAudio.js            T-018: pre-rendered card audio clips (/api/card-audio)
  googleCalendar.js       Google Calendar connect/status/settings/calendars + OAuth callback (foundation)
  googleCalendarImport.js T-009: Google -> app sync (/api/google-calendar/import)
  googleCalendarExport.js T-010: app -> Google sync (/api/google-calendar/export)
services/
  googleClient.js         Google OAuth + googleFetch (token refresh, typed errors, disconnect hooks)
  tokenCrypto.js          AES-256-GCM for stored Google tokens (GOOGLE_TOKEN_KEY)
supabase/
  migrations/             Timestamp-ordered .sql files (tables + Postgres functions); add new files, never edit applied ones
tests/                    Playwright API tests (see tests/README.md)
  support/test-server.js  Real app + mock DB + fake Google on TEST_PORT (3999) / FAKE_GOOGLE_PORT (4099)
  support/mock-db.js      In-memory DB; feature tables in support/mock-db-<feature>.js (auto-loaded)
  support/fake-google/    Fake Google OAuth + Calendar API (README inside)
stored_procedures/        Legacy MySQL .sql files — no longer used
```

---

## Environment Variables

Names only; values in `.env` (local, gitignored) and Vercel (prod). Details and where each value comes from: `CONNECTORS.md`.

```
# Database
DATABASE_URL              Supabase connection string (Transaction Pooler, port 6543)

# Auth
JWT_SECRET                  Access token signing secret
JWT_REFRESH_SECRET          Refresh token secret (falls back to JWT_SECRET)
googleClientId              Google OAuth client ID
googleClientSecret          Google OAuth client secret

# Google Calendar sync (T-009/T-010, routes/googleCalendar*.js, services/googleClient.js)
GOOGLE_TOKEN_KEY            32 random bytes, base64: encrypts stored Google tokens (required to connect)
GOOGLE_CALENDAR_REDIRECT_URI  Optional; default <request host>/api/auth/google-calendar/callback
FRONTEND_URL                Optional; where the callback redirects (default from FRONTENDPORT)
GOOGLE_API_BASE / GOOGLE_OAUTH_BASE / GOOGLE_AUTH_URL  Optional; tests point these at a fake

# Server
FRONTENDPORT                Defaults to 3000; != 3000 means Vercel/prod
NODE_ENV                    "production" enables secure/sameSite=none cookies
```

---

## Auth Flow

**Login:**
1. `GET /api/auth/google` → redirects to Google (scope `email`)
2. `GET /api/auth/google/callback` → `issueSession()`: access token + refresh token, **both valid 4 days**, carrying a session id `sid`; refresh token has a unique `jti`
3. Refresh token stored in an HTTP-only cookie (hash in `sessions`); access token passed via redirect URL param (`/login?token=`)

**Token Refresh (sliding 4-day session, T-004):**
- `POST /api/auth/refresh` — uses the refresh token (cookie, `x-refresh-token` header or body); if cookies are blocked (cross-site), falls back to the still-valid access token's `sid`
- Rotates the refresh token (`rotate_refresh_token`) and returns `{ token }` valid another 4 days; 401 when the session is expired/revoked
- The frontend refreshes once the token is a day old, so daily users stay logged in

**Protected Routes:**
- All `/api/*` routes except `/api/auth/*` require `authorization: <token>` (`Bearer ` prefix optional)
- Middleware verifies the token and sets `req.user = { id, email, sid }`; invalid/expired → **401** (frontend refreshes on 401)

**Logout:**
- `POST /api/auth/logout` — revokes the session by cookie and by `sid`, clears cookie

**Google Calendar connection (separate from login):** see API Endpoints → Google Calendar and `CONNECTORS.md`.

---

## API Endpoints

### Auth (`/api/auth`)
| Route | Method | Purpose |
|---|---|---|
| `/google` | GET | Start OAuth |
| `/google/callback` | GET | OAuth callback |
| `/refresh` | POST | Rotate refresh token |
| `/check-auth` | GET | Validate token, return user |
| `/logout` | POST | Revoke refresh token |

### Google Calendar (`/api/google-calendar`, JWT) — foundation for T-009/T-010
| Route | Method | Purpose |
|---|---|---|
| `/status` | GET | `{ connected, status: connected\|revoked\|null, email, scopes, connectedAt, settings }` |
| `/connect` | POST | `{ url }` Google consent URL (offline, signed `state`, 10 min) |
| `/disconnect` | POST | Revoke at Google, run `onDisconnect` hooks, delete `google_accounts` row |
| `/settings` | POST | `{ section: 'import'\|'export', value }` → merged `settings` |
| `/calendars` | GET | User's Google calendars |
| `/import/*` | | T-009 (Google → app) |
| `/export/*` | | T-010 (app → Google) |

Public callback: `GET /api/auth/google-calendar/callback` (checks `id_token.sub == users.google_id` and scopes, stores encrypted tokens, redirects to `<frontend>/settings?google=connected|error&reason=`). Errors: 409 `not_connected`/`revoked`, 502 `google_error`.

### Lists (`/api/lists`) — action-dispatch POST
| Action | Purpose |
|---|---|
| `createList` | Upsert list by `parent_page` + `date` |
| `getList` | Fetch list by `parent_page` + `date`, or by `title` (legacy) |

### Streaks (`/api/streaks`) — action-dispatch POST
| Action | Purpose |
|---|---|
| `getStreaks` | Fetch all streaks; auto-resets any streak not updated in 7+ days |
| `incrementStreak` | Increment count (idempotent — once per day) |
| `updateStreak` | Upsert streak metadata |
| `deleteStreak` | Delete a streak |

### Flashcards (`/api/flashcards`) — REST style
| Route | Method | Purpose |
|---|---|---|
| `/sets` | GET | Paginated list of sets (`?page=1&limit=20&folder_id=`) |
| `/sets` | POST | Create a set (`{ title, description?, tags?, folder_id?, study_settings? }`) |
| `/sets/bulk` | POST | Create set + cards from delimited text |
| `/sets/:setId` | GET | Set metadata + all cards |
| `/sets/:setId` | PUT | Update set metadata (`{ title, description?, tags?, folder_id?, study_settings? }`) |
| `/sets/:setId` | DELETE | Delete set and all its cards (cascade) |
| `/sets/:setId/cards` | POST | Add one or more cards (`{ term, definition }` or array) |
| `/cards/all` | GET | All cards for the user across every set (`?page=&limit=`) |
| `/cards/:cardId` | PUT | Update card content; resets SM-2 if content changed |
| `/cards/:cardId` | DELETE | Delete a card |
| `/cards/:cardId/review` | POST | Submit SM-2 grade (0–5), persists new state |
| `/study` | GET | Study session: due cards + new cards (`?tags=&new_limit=20`) |
| `/study/folder/:folderId` | GET | Study session scoped to folder + all subfolders recursively |
| `/folders` | GET | All folders for the user (flat list with `parent_folder_id`) |
| `/folders` | POST | Create folder (`{ title, color?, parent_folder_id? }`) |
| `/folders/:folderId` | PUT | Update folder (`{ title?, color?, parent_folder_id? }`) |
| `/folders/:folderId` | DELETE | Delete folder; children/sets become top-level (SET NULL) |

**Per-deck study settings (T-017):** `study_settings` is a JSON object on each set. Today's only key is `prompt_side: 'term' | 'definition'`; a missing key means "use the app's global default". On POST/PUT, `study_settings` is a patch: omitted keys stay as they are, `null` removes a key, any other key or value → 400. Keys already stored that this version doesn't know are kept. Set responses carry `study_settings`. Mixed-deck card lists (`/cards/all`, `/study`, `/study/folder/:id`) carry each card's deck settings as `set_study_settings`. The list functions return fixed columns, so the route adds these values with one extra query (`attachStudySettings`). If the migration is missing (e.g. an unmigrated database), decks load and save without settings and a warning is logged.

### Card audio (`/api/card-audio`, JWT) — T-018 pre-rendered card audio
Clips are rendered in the browser (Kokoro) and uploaded one per card side + voice. Owner only (anything else 404).
| Route | Method | Purpose |
|---|---|---|
| `/sets/:setId?voice=af_heart` | GET | Deck status: `{ cards: [{ card_id, term, definition, content_hash, clips: { term\|definition: { content_hash, mime, bytes, current } } }], summary, usage }` |
| `/sets/:setId[?voice=]` | DELETE | Delete a deck's clips (one voice or all) |
| `/usage` | GET | `{ clips, bytes }` over all the user's clips |
| `/cards/:cardId/:side/:voice?content_hash=` | PUT | Upload one clip: raw body `audio/ogg` or `audio/mpeg`, max 200 KB (route-scoped `express.raw`; the global JSON limit is unchanged). 409 `stale` if the card's hash changed, 413/415/400 on size/type/content |
| `/cards/:cardId/:side/:voice[?content_hash=]` | GET | Clip bytes with its Content-Type, ETag/304, `X-Clip-Current`; immutable cache when `content_hash` matches |

---

## Database Schema (key tables)

**`users`**
- `user_id` (SERIAL PK), `google_id` (VARCHAR UNIQUE), `email` (VARCHAR UNIQUE)

**`sessions`**
- `session_id` (VARCHAR PK), `user_id` (FK), `expires` (BIGINT), `data` (JSONB)
- `refresh_token_hash`, `refresh_token_expires`, `refresh_token_revoked`, `refresh_token_replaced_by`

**`google_accounts`** (migration `20261206000000`)
- `user_id` (PK, FK users), `google_sub`, `email`, `refresh_token_enc`, `access_token_enc` (AES-256-GCM, never plaintext), `access_token_expires`, `scopes`, `status` (`connected`/`revoked`), `settings` (JSONB `{ import, export }`), timestamps
- Functions: `upsert_google_account`, `get_google_account`, `update_google_access_token`, `set_google_account_status`, `update_google_settings`, `delete_google_account`, `get_user_by_id`

**`lists`**
- `list_id` (SERIAL PK), `user_id` (FK), `parent_page` (VARCHAR), `list_date` (DATE)
- `lists_json` (JSONB), `list_timestamp` (TIMESTAMP), `last_modified` (auto-update trigger)
- UNIQUE: `(user_id, parent_page, list_date)`

**`listitems`**
- `item_id` (SERIAL PK), `parent_list_id` (FK), `parent_item_id` (nullable FK — nesting)
- `text_string`, `completed`, `scheduled_date`, `due_date`, `recurring_task`, etc.

**`streaks`**
- `streak_id` (SERIAL PK), `user_id` (FK), `title`, `current_streak`, `highest_streak`
- `days` (SMALLINT bitmask — which days of week), `last_updated` (DATE), `color` (CHAR 7)

**`flashcard_folders`**
- `folder_id` (UUID PK), `user_id` (FK), `title`, `color`
- `parent_folder_id` (nullable FK → self, ON DELETE SET NULL) — enables arbitrary nesting
- `created_at`, `updated_at` (auto-update trigger)

**`flashcard_sets`**
- `set_id` (UUID PK), `user_id` (FK), `title`, `description`, `tags` (TEXT[])
- `folder_id` (nullable FK → `flashcard_folders`, ON DELETE SET NULL)
- `study_settings` (JSONB, default `{}`; migration `20261207000000`). Functions: `update_flashcard_set_study_settings` (merge), `fetch_flashcard_set_study_settings`
- `created_at`, `updated_at` (auto-update trigger)

**`flashcard_cards`**
- `card_id` (UUID PK), `set_id` (FK → cascade delete), `user_id` (FK)
- `term`, `definition`, `content_hash` (SHA-256 of `term|definition`)
- SM-2 state: `ease_factor` (FLOAT, default 2.5), `interval_days` (INT), `repetitions` (INT), `due_date` (DATE)

**`flashcard_card_audio`** (migration `20261208000000`, T-018, not applied yet)
- PK `(card_id, side, voice)`; `card_id` FK → `flashcard_cards` ON DELETE CASCADE, `user_id` FK users
- `side` (`term`/`definition`), `voice` (Kokoro id), `content_hash` (card hash when rendered), `mime`, `bytes` (≤ 200 KB), `audio` BYTEA, `created_at`
- Trigger `flashcard_cards_prune_card_audio`: editing a card (hash change) deletes its old clips
- Functions: `card_audio_owns_set`, `card_audio_deck_status`, `card_audio_save` (`saved`/`not_found`/`stale`), `card_audio_fetch`, `card_audio_delete_set`, `card_audio_usage`

---

## Key Patterns

**Action-dispatch routes (lists, streaks):** Single `POST` endpoint per resource; `action` field selects operation.

**REST routes (flashcards):** Standard HTTP verbs on resource URLs — no action-dispatch.

**PostgreSQL functions for all DB work:** No raw SQL in route files (except `COUNT(*)` on flashcards for pagination). All operations call functions defined in `supabase/migrations/`.

**SM-2 spaced repetition:** Grade 0–5 computed in JS (`computeSM2()` in `flashcards.js`), result persisted via `review_flashcard_card()`. Content hash (`SHA-256` of `term|definition`) triggers SM-2 reset on card edit.

**Transactions:** `withTransaction(fn)` helper in `flashcards.js` wraps multi-step operations (bulk create, multi-card insert) in `BEGIN/COMMIT` with automatic rollback.

**Duplicate detection on lists:** `stableStringify()` + `normalizeValue()` in `helpers.js` produce deterministic JSON for comparison before upsert.

**Streak auto-reset:** `getStreaks` checks `last_updated`; if >7 days ago, calls `reset_streaks_by_ids` before returning.

**Dashboard list objects:** one row per user/`parent_page`/date; the JSON is stored as-is. Pages in use: `dashboard` (per day), `recurring-tasks` (date `2000-01-01`: the user's recurring-task rules + ledger, T-006). Items may carry `status` (kanban), `recurringTaskId`/`recurringDate` (recurring instances).

**Google API calls:** always through `googleFetch(userId, path, opts)` in `services/googleClient.js` (handles token refresh, 401 retry, `invalid_grant` → `revoked`, typed errors). Feature cleanup on disconnect via `onDisconnect(hook)`.

**Two list addressing schemes:**
- **Current:** `parent_page` + `date` → `update_list_object` / `fetch_list_object`
- **Legacy:** `title` → `update_list` / `fetch_list` (still supported)

**Date helpers (helpers.js):**
- `getTodayDate()` — today as `YYYY-MM-DD`
- `normalizeDate(dt)` — any datetime string → `YYYY-MM-DD`
- `getWeekDayFromDate(dt)` — datetime → weekday name string

---

## Tests

- `npm test` — Playwright API tests (`tests/*.spec.js`), real Express app on `TEST_PORT` (3999) with the DB swapped for the in-memory `tests/support/mock-db.js` and a fake Google on `FAKE_GOOGLE_PORT` (4099). Never touches Supabase or Google.
- Test-only routes under `/__test` (test server only): `db`, `reset`, `users`, `login`, `expire-session`.
- Helpers: `tests/support/helpers.js` (`signAccessToken`, `resetDb`, `dbState`), `tests/support/google.js` (`connectGoogle`, `fake`).
- New feature tables: add `tests/support/mock-db-<feature>.js`; new fake Google endpoints: add a file in `tests/support/fake-google/`.
- Run two checkouts at once with different `TEST_PORT`s. Details: `tests/README.md`.
- Card audio (T-018): `tests/card-audio.spec.js`; mock tables in `tests/support/mock-db-card-audio.js` (own decks/cards seeded via `POST /__test/card-audio/deck`, plus `edit-card`, `delete-card`, `GET clips`).

## Dev Notes

- `npm run dev` uses `node --watch` (restarts on changes to loaded files; restart by hand after editing `.env`); `npm start` for production
- Frontend origins: `http://localhost:8080` (dev) / `https://phillip-ring.vercel.app` (prod)
- The app exports itself as a module when `FRONTENDPORT != 3000` (Vercel serverless requirement)
- Migrations live in `supabase/migrations/`; applying them to production is an owner decision (how: `CONNECTORS.md` → Supabase). Check and apply them with `node scripts/db-migrations.js status | apply [--dry-run] <file>` (no history table in the database; see `CONNECTORS.md`). All files through `20261207000000` were applied on 2026-12-06; the card audio migration (`20261208000000`, T-018) is not applied yet
- Supabase: use the transaction pooler (the direct host is IPv6-only here); the free project pauses when idle
- Branch with all backlog work: `fixes/backlog` (pushed to GitHub, not merged to `main`), including the Google Calendar import/export work merged from `gcal/import` and `gcal/export`
