# CONNECTORS — how to reach and work with every service

How to connect to each external service the portfolio productivity app uses, locally and in production, how to interact with it, and what replaces it in tests.

**Secrets never go in this file, in commits, or in logs/terminal output.** Only env var *names* appear here. Local values live in `D:\Dev\portfolio-backend\.env` (gitignored). Production values live in the Vercel project settings. When you check a connection, print a yes/no or a count, never the value.

| Service | Used for | Config | Test replacement |
|---|---|---|---|
| [Supabase Postgres](#supabase-postgres) | All app data | `DATABASE_URL` (optional: `SUPABASE_ACCESS_TOKEN`, MCP login) | `tests/support/mock-db.js` (+ `mock-db-*.js`) |
| [Backend API](#backend-api-express) | Frontend ↔ data | — | real app in `tests/support/test-server.js`; frontend: `e2e/support/mock-api.js` |
| [Frontend](#frontend-vue) | UI | — | Playwright drives Edge |
| [Google OAuth (login)](#google-oauth-login) | Sign-in | `googleClientId`, `googleClientSecret`, JWT secrets | `/__test/login` route |
| [Google Calendar API](#google-calendar-api) | Calendar sync (T-009/T-010) | `GOOGLE_TOKEN_KEY` + OAuth client | `tests/support/fake-google/` |
| [Vercel](#vercel) | Hosting (frontend + backend) | Vercel project env | — |
| [GitHub](#github) | Source | `gh` auth | — |
| [Local tools](#local-tools) | Backlog dashboard, dev servers | — | — |

Repos: backend `D:\Dev\portfolio-backend` (https://github.com/philwing100/portfolio-backend), frontend `D:\Dev\portfolio-vue-frontend` (https://github.com/philwing100/portfolio-vue-frontend), backlog `D:\Dev\portfolio-tasks` (local only).

---

## Environment variables (backend)

| Name | What | Where the value comes from |
|---|---|---|
| `DATABASE_URL` | Postgres connection string (transaction pooler) | Supabase dashboard → Project → Connect → *Transaction pooler* (password: Database settings) |
| `JWT_SECRET` | Signs the app's access tokens | Any long random string; generate one |
| `JWT_REFRESH_SECRET` | Signs refresh tokens (optional; falls back to `JWT_SECRET`) | Same |
| `googleClientId`, `googleClientSecret` | Google OAuth client | Google Cloud console → APIs & Services → Credentials |
| `SUPABASE_ACCESS_TOKEN` | Optional: Supabase personal access token for the Management API (local scripts only, not Vercel) | Dashboard → Account → Access Tokens. See [Supabase Postgres](#supabase-postgres) → C |
| `GOOGLE_TOKEN_KEY` | Encrypts stored Google tokens (AES-256-GCM), 32 bytes base64 | `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. Changing it makes stored Google tokens unreadable, so users must reconnect |
| `GOOGLE_CALENDAR_REDIRECT_URI` | Optional override of the Calendar OAuth callback URL | Defaults to `<host>/api/auth/google-calendar/callback` |
| `FRONTEND_URL` | Optional: where OAuth callbacks redirect | Defaults from `FRONTENDPORT` |
| `FRONTENDPORT` | `3000` (or unset) = local dev: listen on :3000, frontend at :8080. Anything else = production/serverless (export the app, prod frontend URL) | — |
| `NODE_ENV` | `production` → secure, `SameSite=None` refresh cookie | — |
| `GOOGLE_API_BASE`, `GOOGLE_OAUTH_BASE`, `GOOGLE_AUTH_URL` | Test-only overrides pointing at the fake Google | Set by `tests/support/test-server.js` |
| `host`, `user`, `password`, `name`, `port`, `key`, `secret`, `origin` | **Legacy** Aiven MySQL settings, unused (the app is on Supabase). Remove when convenient | — |

Check which variables are set without printing values:

```bash
grep -o '^[A-Za-z_]*=' D:/Dev/portfolio-backend/.env | tr -d '='
```

---

## Supabase Postgres

- **Project ref:** `gbmxhcvptphwgfhzuafg`, region us-west-2. Dashboard: https://supabase.com/dashboard/project/gbmxhcvptphwgfhzuafg
- **Connect through the transaction pooler** (what `DATABASE_URL` uses): host `aws-1-us-west-2.pooler.supabase.com`, port `6543`, user `postgres.gbmxhcvptphwgfhzuafg`, database `postgres`, SSL required (`ssl: { rejectUnauthorized: false }` in `databaseConnection/database.js`).
- **Gotchas:**
  - The *direct* host `db.gbmxhcvptphwgfhzuafg.supabase.co:5432` is **IPv6-only** and unreachable from this machine. Use the pooler.
  - Transaction-pooler mode doesn't support session state (prepared statements across transactions, `SET`, `LISTEN`).
  - Free-tier projects **pause after inactivity**. A paused project fails with connection/DNS errors. Resume it in the dashboard (owner action), then wait a minute.
  - `psql` and the Supabase CLI are **not installed** here. Use Node + `pg` (`scripts/db-migrations.js`, below), the MCP server or the Management API.
- **Check the connection** (prints only OK/error):

  ```bash
  cd D:/Dev/portfolio-backend
  node -e "require('dotenv').config(); const {Pool}=require('pg'); const p=new Pool({connectionString:process.env.DATABASE_URL, ssl:{rejectUnauthorized:false}}); p.query('select 1').then(()=>console.log('DB OK')).catch(e=>console.log('DB error:', e.message)).finally(()=>p.end())"
  ```
- **Interacting:**
  - All app queries go through Postgres functions defined in `supabase/migrations/` (house rule; see `CLAUDE.md`).
  - Run ad-hoc **read-only** queries with the same one-liner pattern (e.g. `select count(*) from lists`).
  - Don't write to production data by hand; change data through the app or a migration.
- **Migrations:**
  - The files are in `supabase/migrations/`, ordered by timestamp prefix. New changes go in a new file; never edit an applied one.
  - **Applying is an owner decision.** Do it only when the owner asks, e.g. "apply the pending migrations".
  - The database has **no migration history table** (`supabase_migrations.schema_migrations` is absent): the early files were run in the SQL editor. `scripts/db-migrations.js status` works out what is live from the objects each file creates (tables, added columns, functions).
  - **Status as of 2026-12-06:** all 12 files are applied, through `20261207000000_flashcard_set_study_settings.sql`.
  - Ways to reach the database are below. Use **A** unless there's a reason not to.

### A. Direct Postgres from Node (`DATABASE_URL`): works here, no extra setup

`scripts/db-migrations.js` uses `pg` with the `.env` connection. It prints file names and states only, never connection values.

```bash
cd D:/Dev/portfolio-backend      # from a worktree with no .env: export ENV_FILE=D:/Dev/portfolio-backend/.env
node scripts/db-migrations.js status                       # applied / MISSING / PARTIAL per file (read-only)
node scripts/db-migrations.js apply --dry-run <file>...    # runs them in one transaction, then rolls back
node scripts/db-migrations.js apply <file>...              # each file in its own transaction; stops at the first error
```

Recommended order when applying:
1. Run `status`.
2. Read the MISSING files. Look for `ALTER`/`DROP` on existing tables, and for `CREATE OR REPLACE` of a function the deployed code already uses.
3. Run `apply --dry-run` on them.
4. For a change to an existing table, run the app's read functions inside a rolled-back transaction with the change applied. This catches a fixed-column function (`RETURNS TABLE`) that selects `*` from the altered table.
5. Run `apply`, then `status` again.

`apply` takes file names in `supabase/migrations/` or paths. A file name can be given more than once, and files that use `CREATE ... IF NOT EXISTS` / `CREATE OR REPLACE` are safe to re-run. Use the transaction pooler (`DATABASE_URL`). DDL works there, and so does a multi-statement file sent as one query.

### B. Supabase MCP server: for Claude sessions, needs a one-time login by the owner

The hosted server is `https://mcp.supabase.com/mcp`. Its tools include `list_tables`, `execute_sql`, `list_migrations`, `apply_migration` and `get_logs`. `apply_migration` also records the migration in Supabase's history.

- **Add it to Claude Code** (once, by the owner, in a normal terminal), scoped to this project:

  ```bash
  claude mcp add --scope user --transport http supabase "https://mcp.supabase.com/mcp?project_ref=gbmxhcvptphwgfhzuafg"
  ```

  Then, inside `claude`, run `/mcp` → *supabase* → *Authenticate* (browser login to Supabase). No token goes in a file.
- **Read-only variant** for everyday use: append `&read_only=true`. Queries then run as a read-only Postgres user, and writes and DDL are refused. Use the read-write URL only for a session that is meant to apply migrations.
- Always keep `project_ref` in the URL. Without it, the server can reach every project in the account.
- The claude.ai **Supabase connector** is a separate path to the same tools (`execute_sql`, `apply_migration`). If it's enabled, the `read_only` flag above doesn't restrict it. Turn it off if you want the read-only guarantee.
- **Status here:** configured 2026-12-06, user scope (`~/.claude.json`), **read-only**, locked to this project, logged in via `/mcp`. Re-run `/mcp` → *Authenticate* if the login expires. To apply migrations through MCP, add a second, read-write entry, or use A.
- **History caveat:** the history table doesn't exist yet. The first `apply_migration` creates it, recording only that migration. Before relying on `list_migrations`, record the existing files as applied (see D).

### C. Supabase Management API (HTTPS + personal access token)

For scripts or CI without database credentials, the API needs a personal access token (PAT). Create one in the dashboard → Account → Access Tokens. A *scoped* token with Database read-write is enough. Keep it as `SUPABASE_ACCESS_TOKEN` in `.env` (gitignored) or the shell; **never** in this file or in a commit. A PAT has the same powers as the account. The API allows 60 requests per minute per user.

| Purpose | Request |
|---|---|
| Run SQL (experimental endpoint) | `POST https://api.supabase.com/v1/projects/gbmxhcvptphwgfhzuafg/database/query` body `{"query": "...", "read_only": true}` |
| Read-only SQL (beta) | `POST .../database/query/read-only` body `{"query": "..."}` (schema-qualify names, e.g. `public.lists`) |
| Apply + record a migration | `POST .../database/migrations` body `{"query": "<file contents>", "name": "<file name without .sql>"}`, optional `Idempotency-Key` header |
| List recorded migrations | `GET .../database/migrations` |
| Record without running (backfill history) | `PUT .../database/migrations` body `{"query": "<file contents>", "name": "..."}` |

```bash
# Example: read-only query. The token comes from the environment and is never echoed.
curl -s -X POST "https://api.supabase.com/v1/projects/gbmxhcvptphwgfhzuafg/database/query" \
  -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H "Content-Type: application/json" \
  --data '{"query": "select count(*) from public.lists", "read_only": true}'
```

**Status here:** set up 2026-12-06. `SUPABASE_ACCESS_TOKEN` is in `D:\Dev\portfolio-backend\.env`; query and migration-list calls verified. Test it without printing the token:

```bash
cd D:/Dev/portfolio-backend
node -e "require('dotenv').config(); fetch('https://api.supabase.com/v1/projects/gbmxhcvptphwgfhzuafg/database/query',{method:'POST',headers:{Authorization:'Bearer '+process.env.SUPABASE_ACCESS_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({query:'select 1',read_only:true})}).then(r=>console.log('API', r.status))"
```

### D. Supabase CLI / SQL editor

- **SQL editor** (dashboard): paste a file and run it. Nothing is recorded.
- **CLI:** not installed; `npx supabase` works. Run `npx supabase login`, then `npx supabase link --project-ref gbmxhcvptphwgfhzuafg`. Because the history table is missing, **`db push` would try to re-run every file**. First mark them applied: `npx supabase migration repair --status applied 20260407000000 20260407000001 ...`, listing every version that `status` reports as applied. After that, `npx supabase db push` applies only new files and records them.

- **Tests:** never touch Supabase. `tests/support/test-server.js` swaps `databaseConnection/database.js` for the in-memory `tests/support/mock-db.js`. Each feature adds its tables/functions in its own `tests/support/mock-db-<feature>.js` (loaded automatically).

## Backend API (Express)

- **Local:** `cd D:/Dev/portfolio-backend && npm run dev` (`node --watch`) → http://localhost:3000. CORS allows http://localhost:8080.
- **Production:** https://portfolio-backend-pi-liart.vercel.app (Vercel serverless; `vercel.json` routes everything to `app.js`). CORS allows https://phillip-ring.vercel.app.
- **All routes are under `/api`.**
  - Everything except `/api/auth/*` needs `authorization: <jwt>` (a `Bearer ` prefix is optional).
  - Invalid or expired token → **401**, which tells the frontend to refresh.
- **Getting a token locally:** log in through the frontend, then read `localStorage.token` in the browser devtools. In tests, use `signAccessToken()` from `tests/support/helpers.js` or `POST /__test/login`.
- **Example calls:**

  ```bash
  TOKEN=...   # from localStorage; don't paste it into files
  curl -s -H "authorization: $TOKEN" http://localhost:3000/api/auth/check-auth
  curl -s -H "authorization: $TOKEN" -H 'content-type: application/json' \
       -d '{"action":"getList","params":{"parent_page":"dashboard","date":"2026-12-06"}}' \
       http://localhost:3000/api/lists
  curl -s -H "authorization: $TOKEN" http://localhost:3000/api/google-calendar/status
  ```
- **Endpoint list:** `CLAUDE.md` → API Endpoints.
- **Tests:** `npm test` (Playwright API tests).
  - Runs the real app on `TEST_PORT` (default 3999), with the mock DB and the fake Google on `FAKE_GOOGLE_PORT` (default `TEST_PORT + 100`).
  - Set different ports to run two checkouts at once.
  - See `tests/README.md`.

## Frontend (Vue)

- **Local:** `cd D:/Dev/portfolio-vue-frontend && npm run serve` → http://localhost:8080. It calls http://localhost:3000 when served from `localhost`, otherwise the production API (`src/axios.js`).
- **Production:** https://phillip-ring.vercel.app (Vercel).
- **Tests:** `npm run test:e2e` (Playwright in the installed **Microsoft Edge**, desktop + Pixel 7 projects).
  - The backend is faked in the browser by `e2e/support/mock-api.js`, so no backend is needed and no data is written.
  - `E2E_PORT` runs the dev server for a checkout on its own port (default 8080; set it in worktrees so you don't reuse another checkout's server).
  - See `e2e/README.md`.

## Google OAuth (login)

- **Flow:** `GET /api/auth/google` (passport, scope `email`) → Google → `GET /api/auth/google/callback` → the backend creates/loads the `users` row (`google_id`), issues a 4-day JWT plus a refresh cookie, and redirects to `<frontend>/login?token=...`.
- **Google Cloud console** (owner's project): APIs & Services → Credentials → the OAuth 2.0 client whose id is `googleClientId`.
  - **Authorized redirect URIs** must include:
    - `http://localhost:3000/api/auth/google/callback`
    - `https://portfolio-backend-pi-liart.vercel.app/api/auth/google/callback`
    - the Calendar callbacks below
  - **Authorized JavaScript origins:** http://localhost:8080 and https://phillip-ring.vercel.app.
- **Rotating the client secret:** create a new secret in the console → update `.env` and Vercel → redeploy → delete the old secret.
- **Tests:** real Google is never used.
  - `POST /__test/login` runs the same session-issuing code as the callback.
  - Frontend tests put a fake token in `localStorage` (`login()` fixture).

## Google Calendar API

Shared foundation for T-009 (Google → app) and T-010 (app → Google). Code: `services/googleClient.js`, `routes/googleCalendar*.js`, frontend `src/googleCalendar.js` and `GoogleCalendarSettings.vue`.

- **Connecting (per user):** Settings → Google Calendar → *Connect*.
  1. `POST /api/google-calendar/connect` returns Google's consent URL (offline access, signed `state`).
  2. Google redirects to `GET /api/auth/google-calendar/callback`.
  3. The callback checks it is the **same Google account** as the login, then stores the tokens.
- **Scopes:**
  - `calendar.calendarlist.readonly`
  - `calendar.events.readonly`
  - `calendar.app.created` (create/manage only calendars the app created)
  - `openid email`
- **Where tokens live:** only in the backend table `google_accounts`, encrypted with `GOOGLE_TOKEN_KEY`. They are never sent to the frontend. Access tokens refresh automatically; a revoked grant marks the account `revoked` (the UI offers *Reconnect*).
- **Calling Google:** use `googleFetch(userId, '/calendar/v3/...', { method, query, body })` from `services/googleClient.js`. Don't call Google with raw `fetch`; `googleFetch` handles tokens, refresh and errors.
- **Owner setup before real use** (one-time, Google Cloud console):
  1. Enable the **Google Calendar API** for the project.
  2. OAuth consent screen: add the three calendar scopes. They are *sensitive*: until Google verifies the app, only listed **test users** (max 100) can connect, and they see an "unverified app" warning.
  3. Add the redirect URIs `http://localhost:3000/api/auth/google-calendar/callback` and `https://portfolio-backend-pi-liart.vercel.app/api/auth/google-calendar/callback`.
  4. Set `GOOGLE_TOKEN_KEY` in `.env` (done locally) and in Vercel.
  5. Apply the Google migrations to Supabase (`20261206000000`–`20261206000002`). Done 2026-12-06.
- **Quotas:** per-project and per-user limits. Google answers 403 `rateLimitExceeded` / `userRateLimitExceeded` or 429; back off and keep serving cached data.
- **Tests:** `tests/support/fake-google/` is an in-memory Google (OAuth + Calendar API) with `/__fake/*` controls to simulate a person editing events. See its README. Frontend tests fake the backend's `/google-calendar/*` endpoints in `mock-api.js` (`mockApi.connectGoogle()`).

## Vercel

- **Two projects:** the backend (serves `portfolio-backend-pi-liart.vercel.app`, config `vercel.json`) and the frontend (`phillip-ring.vercel.app`). Deploys are expected to come from GitHub pushes to the production branch (not verified here; check the Vercel dashboard).
- **CLI:** `vercel` is installed (`D:\Tools\node-global`). `vercel login` once, then `vercel link` in a repo.
  - Env vars: `vercel env ls`, `vercel env add NAME production`. Never `vercel env pull` into a tracked file.
  - Logs: `vercel logs <deployment-url>`.
- **Production backend env needs:**
  - `DATABASE_URL`, `JWT_SECRET` (+ `JWT_REFRESH_SECRET`)
  - `googleClientId`, `googleClientSecret`, `GOOGLE_TOKEN_KEY`
  - `NODE_ENV=production`
  - `FRONTENDPORT` set to something other than `3000`
- **Serverless:** no long-running processes or timers. Work must finish within the request (sync is triggered by requests, not cron).

## GitHub

- **Repos:**
  - https://github.com/philwing100/portfolio-backend
  - https://github.com/philwing100/portfolio-vue-frontend
- **CLI:** `gh` is installed (`D:\Tools\gh`). `gh auth status` to check; `gh pr create`, `gh pr view`.
- **Local working branch:** `fixes/backlog` (not pushed yet), plus feature branches `gcal/import` and `gcal/export` in worktrees under `D:\Dev\worktrees\`. Push only when the owner asks.

## Local tools

- **Backlog dashboard:** `cd D:/Dev/portfolio-tasks && npm run dashboard` → http://127.0.0.1:4000.
  - Shows the tickets (folders `tasks/new|in-progress|done`) and whether the frontend and backend are running, with Start buttons.
  - Tests: `npm test` (port 4100).
- **Dev servers:** frontend :8080 (`npm run serve`), backend :3000 (`npm run dev`).
- **Ports used by tests:**

  | Port | Used by |
  |---|---|
  | 3999 | Backend tests (`TEST_PORT`) |
  | 4099 | Fake Google (`FAKE_GOOGLE_PORT`) |
  | 4100 | Backlog dashboard tests |
  | 8081 / 8082 | Frontend tests in the T-009 / T-010 worktrees (`E2E_PORT`) |
  | 3911 / 3912 | Backend tests in those worktrees |

- **Disk:** large things (venvs, caches, clones) go on `D:` (`D:\Dev\...`). npm cache for new installs: `--cache D:\Dev\.npm-cache`.
- **Legacy, unused:** Aiven MySQL (old database; `stored_procedures/`, the legacy env vars above; the `mysql2` package was removed in T-014). Don't connect to it.
