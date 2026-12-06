// In-memory stand-in for databaseConnection/database.js, used only by the test server.
// It understands the SQL calls the routes make (by function name) and keeps state in
// plain objects, so tests never touch the real Supabase database.

const state = {
  users: [],      // { user_id, google_id, email }
  sessions: [],   // rows shaped like the `sessions` table
  lists: [],      // { user_id, parent_page, list_date, lists_json, list_timestamp }
  calls: [],      // [{ text, params }] for assertions
};

// Extensions: every tests/support/mock-db-*.js exports { init(state), reset(state), query(sql, params, ctx) }.
// query returns a result ({ rows, rowCount }) when it handles the SQL, else undefined.
// Each feature adds its tables/functions in its own file instead of editing this one.
const fs = require('fs');
const path = require('path');
const extensions = fs.readdirSync(__dirname)
  .filter((f) => /^mock-db-.+\.js$/.test(f))
  .sort()
  .map((f) => require(path.join(__dirname, f)));

function reset() {
  state.users = [];
  state.sessions = [];
  state.lists = [];
  state.calls = [];
  extensions.forEach((ext) => ext.reset && ext.reset(state));
}
extensions.forEach((ext) => ext.init && ext.init(state));

const isActiveSession = (s) =>
  !s.refresh_token_revoked &&
  (!s.refresh_token_expires || new Date(s.refresh_token_expires) > new Date());

const dateKey = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

async function query(text, params = []) {
  state.calls.push({ text, params });
  const sql = String(text);
  const ok = (rows = []) => ({ rows, rowCount: rows.length });

  // ── sessions ────────────────────────────────────────────────────────────
  if (sql.includes('upsert_session_with_refresh')) {
    const [session_id, user_id, expires, data, refresh_token_hash, refresh_token_expires] = params;
    state.sessions = state.sessions.filter((s) => s.session_id !== session_id);
    state.sessions.push({
      session_id, user_id, expires, data: typeof data === 'string' ? JSON.parse(data) : data,
      refresh_token_hash, refresh_token_expires: new Date(refresh_token_expires),
      refresh_token_revoked: null, refresh_token_replaced_by: null,
    });
    return ok();
  }
  if (sql.includes('get_session_by_refresh_hash')) {
    return ok(state.sessions.filter((s) => s.refresh_token_hash === params[0] && isActiveSession(s)).slice(0, 1));
  }
  if (sql.includes('rotate_refresh_token')) {
    const [oldHash, newHash, newExpires] = params;
    state.sessions
      .filter((s) => s.refresh_token_hash === oldHash)
      .forEach((s) => {
        s.refresh_token_hash = newHash;
        s.refresh_token_expires = new Date(newExpires);
        s.refresh_token_revoked = null;
      });
    return ok();
  }
  if (sql.includes('revoke_refresh_token')) {
    state.sessions
      .filter((s) => s.refresh_token_hash === params[0])
      .forEach((s) => { s.refresh_token_revoked = new Date(); });
    return ok();
  }
  if (/FROM\s+sessions\s+WHERE\s+session_id/i.test(sql)) {
    return ok(state.sessions.filter((s) => s.session_id === params[0]).slice(0, 1));
  }

  // ── users ───────────────────────────────────────────────────────────────
  if (/FROM\s+users\s+WHERE\s+google_id/i.test(sql)) {
    return ok(state.users.filter((u) => u.google_id === params[0]));
  }
  if (/INSERT\s+INTO\s+users/i.test(sql)) {
    state.users.push({ user_id: state.users.length + 1, google_id: params[0], email: params[1] });
    return ok();
  }
  if (sql.includes('get_user_by_id')) {
    return ok(state.users.filter((u) => u.user_id === Number(params[0])));
  }

  // ── lists (per-day list objects) ────────────────────────────────────────
  if (sql.includes('fetch_list_object')) {
    const [user_id, parent_page, list_date] = params;
    return ok(state.lists.filter((l) =>
      l.user_id === user_id && l.parent_page === parent_page && l.list_date === dateKey(list_date)));
  }
  if (sql.includes('update_list_object')) {
    const [user_id, parent_page, list_date, lists_json, list_timestamp] = params;
    const key = dateKey(list_date);
    state.lists = state.lists.filter((l) =>
      !(l.user_id === user_id && l.parent_page === parent_page && l.list_date === key));
    state.lists.push({ user_id, parent_page, list_date: key, lists_json: JSON.parse(lists_json), list_timestamp });
    return ok();
  }

  for (const ext of extensions) {
    // eslint-disable-next-line no-await-in-loop
    const result = await ext.query(sql, params, { state, ok, dateKey });
    if (result !== undefined) return result;
  }

  throw new Error(`mock-db: unhandled query: ${sql.slice(0, 120)}`);
}

const pool = {
  query,
  connect(cb) {
    const client = { query, release() {} };
    if (typeof cb === 'function') { cb(null, client, () => {}); return undefined; }
    return Promise.resolve(client);
  },
  on() {},
  end() { return Promise.resolve(); },
  __state: state,
  __reset: reset,
};

module.exports = pool;
