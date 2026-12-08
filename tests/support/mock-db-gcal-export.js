// mock-db extension: google_event_links + functions and the list range fetch
// (migration 20261206000002_google_event_links.sql, T-010 Google Calendar export).
module.exports = {
  init(state) { state.google_event_links = []; },
  reset(state) { state.google_event_links = []; },

  query(sql, params, { state, ok, dateKey }) {
    const uid = (v) => Number(v);

    if (sql.includes('get_google_event_links')) {
      return ok(state.google_event_links.filter((l) => l.user_id === uid(params[0])).map((l) => ({ ...l })));
    }
    if (sql.includes('upsert_google_event_link')) {
      const [user_id, item_id, calendar_id, event_id, list_date, pushed_hash, etag, google_updated] = params;
      const row = {
        user_id: uid(user_id), item_id, calendar_id, event_id, list_date: dateKey(list_date), pushed_hash,
        etag, google_updated, last_synced_at: new Date().toISOString(),
      };
      state.google_event_links = state.google_event_links
        .filter((l) => !(l.user_id === row.user_id && (l.item_id === item_id || l.event_id === event_id)))
        .concat(row);
      return ok();
    }
    if (sql.includes('delete_google_event_links')) {
      state.google_event_links = state.google_event_links.filter((l) => l.user_id !== uid(params[0]));
      return ok();
    }
    if (sql.includes('delete_google_event_link')) {
      state.google_event_links = state.google_event_links
        .filter((l) => !(l.user_id === uid(params[0]) && l.item_id === params[1]));
      return ok();
    }
    if (sql.includes('fetch_lists_by_date_range')) {
      const [user_id, parent_page, from, to] = params;
      return ok(state.lists
        .filter((l) => l.user_id === user_id && l.parent_page === parent_page
          && l.list_date >= dateKey(from) && l.list_date <= dateKey(to))
        .sort((a, b) => a.list_date.localeCompare(b.list_date))
        .map((l) => ({ list_date: l.list_date, lists_json: JSON.parse(JSON.stringify(l.lists_json)), list_timestamp: l.list_timestamp })));
    }
    return undefined;
  },
};
