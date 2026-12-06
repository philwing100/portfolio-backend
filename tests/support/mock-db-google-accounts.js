// mock-db extension: google_accounts table + functions (migration 20261206000000_google_accounts.sql).
const SETTINGS_SECTIONS = ['import', 'export'];

module.exports = {
  init(state) { state.google_accounts = []; },
  reset(state) { state.google_accounts = []; },

  query(sql, params, { state, ok }) {
    const rows = () => state.google_accounts;
    const find = (userId) => rows().find((a) => a.user_id === Number(userId));

    if (sql.includes('upsert_google_account')) {
      const [user_id, google_sub, email, refresh_token_enc, access_token_enc, access_token_expires, scopes] = params;
      const existing = find(user_id);
      const row = {
        user_id: Number(user_id), google_sub, email,
        refresh_token_enc: refresh_token_enc || existing?.refresh_token_enc || null,
        access_token_enc, access_token_expires: access_token_expires ? new Date(access_token_expires) : null,
        scopes: scopes || '', status: 'connected', settings: existing?.settings || {},
        connected_at: new Date(), updated_at: new Date(),
      };
      state.google_accounts = rows().filter((a) => a.user_id !== row.user_id).concat(row);
      return ok();
    }
    if (sql.includes('get_google_account')) {
      const a = find(params[0]);
      return ok(a ? [a] : []);
    }
    if (sql.includes('update_google_access_token')) {
      const a = find(params[0]);
      if (a) Object.assign(a, { access_token_enc: params[1], access_token_expires: new Date(params[2]), updated_at: new Date() });
      return ok();
    }
    if (sql.includes('set_google_account_status')) {
      const a = find(params[0]);
      if (a) Object.assign(a, { status: params[1], updated_at: new Date() });
      return ok();
    }
    if (sql.includes('update_google_settings')) {
      const a = find(params[0]);
      if (!a) return ok([{ settings: null }]);
      const section = params[1];
      if (!SETTINGS_SECTIONS.includes(section)) throw new Error(`bad settings section ${section}`);
      const value = typeof params[2] === 'string' ? JSON.parse(params[2]) : params[2];
      a.settings = { ...a.settings, [section]: { ...(a.settings[section] || {}), ...value } };
      a.updated_at = new Date();
      return ok([{ settings: a.settings }]);
    }
    if (sql.includes('delete_google_account')) {
      state.google_accounts = rows().filter((a) => a.user_id !== Number(params[0]));
      return ok();
    }
    return undefined;
  },
};
