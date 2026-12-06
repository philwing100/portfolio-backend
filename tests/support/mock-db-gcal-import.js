// mock-db extension (T-009): google_calendar_events + google_calendar_sync_state and their
// functions (migration 20261206000001_google_calendar_events.sql), in memory.
const STATE_DEFAULTS = {
  sync_token: null, last_full_sync_at: null, last_synced_at: null, last_attempt_at: null,
  last_error: null, error_count: 0, backoff_until: null, calendar_summary: null,
  calendar_color: null, is_primary: false,
};
const TIMESTAMP_COLS = ['last_full_sync_at', 'last_synced_at', 'last_attempt_at', 'backoff_until'];

const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const t = (v) => (v ? Date.parse(v) : NaN);

function eventRow(userId, calendarId, e) {
  return {
    user_id: userId, calendar_id: calendarId, event_id: e.event_id,
    summary: e.summary ?? null, location: e.location ?? null, status: e.status ?? null,
    start_at: e.start_at ? new Date(e.start_at) : null, end_at: e.end_at ? new Date(e.end_at) : null,
    start_date: e.start_date ?? null, end_date: e.end_date ?? null, all_day: !!e.all_day,
    color: e.color ?? null, html_link: e.html_link ?? null, recurring_event_id: e.recurring_event_id ?? null,
    etag: e.etag ?? null, google_updated: e.google_updated ? new Date(e.google_updated) : null,
  };
}

module.exports = {
  // POST /__test/gcal-import/time-travel { userId, ms }: pretend `ms` passed since the user's
  // last syncs (shifts every sync-state timestamp back), to test freshness/throttle/back-off.
  testRoutes(router, state) {
    router.post('/gcal-import/time-travel', (req, res) => {
      const { userId = 1, ms = 0 } = req.body || {};
      state.google_calendar_sync_state.filter((s) => s.user_id === Number(userId)).forEach((s) => {
        TIMESTAMP_COLS.forEach((c) => { if (s[c]) s[c] = new Date(new Date(s[c]).getTime() - Number(ms)); });
      });
      res.json({ ok: true });
    });
  },

  init(state) { state.google_calendar_events = []; state.google_calendar_sync_state = []; },
  reset(state) { state.google_calendar_events = []; state.google_calendar_sync_state = []; },

  query(sql, params, { state, ok }) {
    if (!sql.includes('google_calendar_')) return undefined;
    const uid = Number(params[0]);
    const sameCal = (r, cal) => r.user_id === uid && (cal == null || r.calendar_id === cal);

    const upsert = (cal, events) => {
      parse(events || '[]').forEach((e) => {
        const row = eventRow(uid, cal, e);
        state.google_calendar_events = state.google_calendar_events
          .filter((r) => !(sameCal(r, cal) && r.event_id === row.event_id))
          .concat(row);
      });
    };

    if (sql.includes('replace_google_calendar_events')) {
      state.google_calendar_events = state.google_calendar_events.filter((r) => !sameCal(r, params[1]));
      upsert(params[1], params[2]);
      return ok();
    }
    if (sql.includes('upsert_google_calendar_events')) {
      upsert(params[1], params[2]);
      return ok();
    }
    if (sql.includes('delete_google_calendar_events')) {
      const ids = new Set(params[2] || []);
      state.google_calendar_events = state.google_calendar_events.filter((r) => !(sameCal(r, params[1]) && ids.has(r.event_id)));
      return ok();
    }
    if (sql.includes('fetch_google_calendar_events')) {
      const [, from, to, fromDate, toDate] = params;
      const rows = state.google_calendar_events.filter((r) => r.user_id === uid && (r.all_day
        ? r.start_date < toDate && r.end_date > fromDate
        : r.start_at < new Date(to) && r.end_at > new Date(from)));
      rows.sort((a, b) => Number(b.all_day) - Number(a.all_day)
        || (t(a.start_at) || 0) - (t(b.start_at) || 0)
        || String(a.start_date).localeCompare(String(b.start_date))
        || String(a.summary).localeCompare(String(b.summary)));
      return ok(rows.map((r) => ({ ...r })));
    }
    if (sql.includes('get_google_calendar_sync_state')) {
      return ok(state.google_calendar_sync_state
        .filter((s) => s.user_id === uid)
        .sort((a, b) => a.calendar_id.localeCompare(b.calendar_id))
        .map((s) => ({ ...s })));
    }
    if (sql.includes('update_google_calendar_sync_state')) {
      const cal = params[1];
      const patch = parse(params[2]) || {};
      let row = state.google_calendar_sync_state.find((s) => sameCal(s, cal));
      if (!row) {
        row = { user_id: uid, calendar_id: cal, ...STATE_DEFAULTS };
        state.google_calendar_sync_state.push(row);
      }
      Object.entries(patch).forEach(([k, v]) => {
        if (!(k in STATE_DEFAULTS)) return;
        if (TIMESTAMP_COLS.includes(k)) row[k] = v ? new Date(v) : null;
        else if (k === 'error_count') row[k] = Number(v) || 0;
        else if (k === 'is_primary') row[k] = !!v;
        else row[k] = v ?? null;
      });
      return ok();
    }
    if (sql.includes('delete_google_calendar_data')) {
      const cal = params[1] ?? null;
      state.google_calendar_events = state.google_calendar_events.filter((r) => !sameCal(r, cal));
      state.google_calendar_sync_state = state.google_calendar_sync_state.filter((s) => !sameCal(s, cal));
      return ok();
    }
    return undefined;
  },
};
