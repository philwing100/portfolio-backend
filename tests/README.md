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
