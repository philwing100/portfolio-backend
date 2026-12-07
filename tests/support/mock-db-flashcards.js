// mock-db extension: flashcard folders, sets and cards (the Postgres functions in
// supabase/migrations/*flashcard* and *folder*), enough for the flashcard route tests.
// Rows mimic each SQL function's own column list: e.g. fetch_flashcard_sets / fetch_folder_sets
// return no study_settings (the route attaches them), while functions returning
// SETOF flashcard_sets return the whole row including study_settings (T-017).
const crypto = require('crypto');

const today = () => new Date().toISOString().slice(0, 10);
const clone = (v) => JSON.parse(JSON.stringify(v));

module.exports = {
  // POST /__test/flashcards/raw-study-settings { set_id, study_settings }: store settings as-is,
  // bypassing validation, e.g. a key a later version added.
  testRoutes(router, state) {
    router.post('/flashcards/raw-study-settings', (req, res) => {
      const s = state.flashcard_sets.find((x) => x.set_id === req.body.set_id);
      if (!s) return res.status(404).json({ ok: false });
      s.study_settings = req.body.study_settings;
      return res.json({ ok: true });
    });
    // POST /__test/flashcards/missing-migration { on }: behave like a database without
    // migration 20261207000000 (the study_settings functions don't exist).
    router.post('/flashcards/missing-migration', (req, res) => {
      state.flashcardsMissingMigration = !!req.body.on;
      res.json({ ok: true });
    });
    // POST /__test/flashcards/card-state { card_id, ...fields } (T-022): set a card's SM-2 columns
    // directly, e.g. { repetitions: 2, interval_days: 6, due_date: '2026-01-01' } to make it due.
    router.post('/flashcards/card-state', (req, res) => {
      const { card_id, ...fields } = req.body;
      const c = state.flashcard_cards.find((x) => x.card_id === card_id);
      if (!c) return res.status(404).json({ ok: false });
      Object.assign(c, fields);
      return res.json({ ok: true });
    });
  },
  init(state) { this.reset(state); },
  reset(state) {
    state.flashcardsMissingMigration = false;
    state.flashcard_folders = [];
    state.flashcard_sets = [];
    state.flashcard_cards = [];
  },

  query(sql, params, { state, ok }) {
    const uid = (v) => Number(v);
    const sets = () => state.flashcard_sets;
    const cards = () => state.flashcard_cards;
    const folders = () => state.flashcard_folders;
    const ownSet = (setId, userId) => sets().find((s) => s.set_id === setId && s.user_id === uid(userId));
    const setRow = (s) => clone(s); // SETOF flashcard_sets: the whole row
    const listRow = (s) => {        // fetch_flashcard_sets / fetch_folder_sets column list
      const { study_settings, ...rest } = clone(s); // eslint-disable-line no-unused-vars
      const own = cards().filter((c) => c.set_id === s.set_id);
      return {
        ...rest,
        card_count: own.length,
        due_count: own.filter((c) => c.repetitions > 0 && c.due_date <= today()).length,
      };
    };
    const cardRow = (c, extra = {}) => ({ ...clone(c), ...extra });
    const subtree = (rootId, userId) => {
      const out = [];
      const walk = (id) => {
        out.push(id);
        folders().filter((f) => f.parent_folder_id === id && f.user_id === uid(userId)).forEach((f) => walk(f.folder_id));
      };
      if (folders().some((f) => f.folder_id === rootId && f.user_id === uid(userId))) walk(rootId);
      return out;
    };
    const sessionRows = (userId, setFilter, newLimit) => {
      const mine = cards().filter((c) => c.user_id === uid(userId) && setFilter(sets().find((s) => s.set_id === c.set_id)));
      const title = (c) => sets().find((s) => s.set_id === c.set_id).title;
      const due = mine.filter((c) => c.repetitions > 0 && c.due_date <= today())
        .map((c) => cardRow(c, { set_title: title(c), card_type: 'review' }));
      const fresh = mine.filter((c) => c.repetitions === 0).slice(0, newLimit)
        .map((c) => cardRow(c, { set_title: title(c), card_type: 'new' }));
      return [...due, ...fresh];
    };

    if (state.flashcardsMissingMigration && /flashcard_set_study_settings\(/.test(sql)) {
      const err = new Error('function does not exist');
      err.code = '42883';
      throw err;
    }

    // transactions (withTransaction): nothing to do in memory
    if (/^\s*(BEGIN|COMMIT|ROLLBACK)\s*$/i.test(sql)) return ok();

    // ── folders ─────────────────────────────────────────────────────────────
    if (sql.includes('create_flashcard_folder(')) {
      const [user_id, title, color, parent_folder_id] = params;
      if (parent_folder_id && !folders().some((f) => f.folder_id === parent_folder_id && f.user_id === uid(user_id))) {
        throw new Error('Parent folder not found or not owned by user');
      }
      const row = { folder_id: crypto.randomUUID(), user_id: uid(user_id), title, color, parent_folder_id: parent_folder_id || null, created_at: new Date().toISOString() };
      folders().push(row);
      return ok([clone(row)]);
    }
    if (sql.includes('fetch_flashcard_folder_meta(')) {
      return ok(folders().filter((f) => f.folder_id === params[0] && f.user_id === uid(params[1])).map(clone));
    }
    if (sql.includes('fetch_folder_subfolders(')) {
      const [user_id, folder_id] = params;
      return ok(folders().filter((f) => f.user_id === uid(user_id) && f.parent_folder_id === (folder_id || null)).map(clone));
    }
    if (/FROM\s+flashcard_folders\s+WHERE\s+user_id\s*=\s*\$1\s+ORDER BY created_at/i.test(sql)) { // GET /folders, /folders/tree
      return ok(folders().filter((f) => f.user_id === uid(params[0])).map(clone));
    }
    if (sql.includes('update_flashcard_folder(')) {
      const [folder_id, user_id, title, color, set_parent, new_parent] = params;
      const f = folders().find((x) => x.folder_id === folder_id && x.user_id === uid(user_id));
      if (!f) return ok([]);
      if (set_parent && new_parent) {
        if (subtree(folder_id, user_id).includes(new_parent)) {
          throw new Error('Moving this folder would create a circular reference');
        }
        if (!folders().some((x) => x.folder_id === new_parent && x.user_id === uid(user_id))) {
          throw new Error('Parent folder not found or not owned by user');
        }
      }
      if (title) f.title = title;           // COALESCE(NULLIF(p_title, ''), title)
      if (color != null) f.color = color;   // COALESCE(p_color, color)
      if (set_parent) f.parent_folder_id = new_parent || null;
      f.updated_at = new Date().toISOString();
      return ok([clone(f)]);
    }
    if (/DELETE FROM flashcard_folders WHERE folder_id/i.test(sql)) {
      const f = folders().find((x) => x.folder_id === params[0] && x.user_id === uid(params[1]));
      if (!f) return { rows: [], rowCount: 0 };
      state.flashcard_folders = folders().filter((x) => x !== f);
      // ON DELETE SET NULL on child folders and sets
      folders().forEach((x) => { if (x.parent_folder_id === f.folder_id) x.parent_folder_id = null; });
      sets().forEach((x) => { if (x.folder_id === f.folder_id) x.folder_id = null; });
      return { rows: [], rowCount: 1 };
    }
    if (/SELECT 1 FROM flashcard_folders WHERE folder_id/i.test(sql)) {
      return ok(folders().filter((f) => f.folder_id === params[0] && f.user_id === uid(params[1])).map(() => ({ '?column?': 1 })));
    }

    // ── sets ────────────────────────────────────────────────────────────────
    if (sql.includes('fetch_flashcard_set_study_settings(')) {
      return ok(sets().filter((s) => s.user_id === uid(params[0])).map((s) => ({ set_id: s.set_id, study_settings: clone(s.study_settings) })));
    }
    if (sql.includes('update_flashcard_set_study_settings(')) {
      const [set_id, user_id, patch] = params;
      const s = ownSet(set_id, user_id);
      if (!s) return ok([]);
      const merged = { ...s.study_settings, ...(typeof patch === 'string' ? JSON.parse(patch) : patch || {}) };
      s.study_settings = Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== null)); // jsonb_strip_nulls
      return ok([setRow(s)]);
    }
    if (sql.includes('create_flashcard_set(')) {
      const [user_id, title, description, tags, folder_id] = params;
      const now = new Date().toISOString();
      const row = {
        set_id: crypto.randomUUID(), user_id: uid(user_id), title, description, tags: tags || [],
        folder_id: folder_id || null, study_settings: {}, created_at: now, updated_at: now,
      };
      sets().push(row);
      return ok([setRow(row)]);
    }
    if (sql.includes('update_flashcard_set(')) {
      const [set_id, user_id, title, description, tags, folder_id] = params;
      const s = ownSet(set_id, user_id);
      if (!s) return ok([]);
      Object.assign(s, { title, description, tags: tags || [], folder_id: folder_id || null, updated_at: new Date().toISOString() });
      return ok([setRow(s)]);
    }
    if (sql.includes('move_flashcard_set(')) {
      const [set_id, user_id, folder_id] = params;
      if (folder_id && !folders().some((f) => f.folder_id === folder_id && f.user_id === uid(user_id))) {
        throw new Error('Folder not found or not owned by user');
      }
      const s = ownSet(set_id, user_id);
      if (!s) return ok([]);
      s.folder_id = folder_id || null;
      return ok([setRow(s)]);
    }
    if (sql.includes('fetch_flashcard_set_meta(')) {
      const s = ownSet(params[0], params[1]);
      return ok(s ? [setRow(s)] : []);
    }
    if (sql.includes('fetch_flashcard_sets(')) {
      const [user_id, limit, offset, folder_id] = params;
      return ok(sets()
        .filter((s) => s.user_id === uid(user_id) && (!folder_id || s.folder_id === folder_id))
        .slice(offset, offset + limit)
        .map(listRow));
    }
    if (/SELECT COUNT\(\*\) FROM flashcard_sets/i.test(sql)) {
      const [user_id, folder_id] = params;
      return ok([{ count: String(sets().filter((s) => s.user_id === uid(user_id) && (!folder_id || s.folder_id === folder_id)).length) }]);
    }
    if (sql.includes('fetch_folder_sets(')) {
      const [user_id, folder_id] = params;
      return ok(sets().filter((s) => s.user_id === uid(user_id) && s.folder_id === (folder_id || null)).map(listRow));
    }
    if (sql.includes('delete_flashcard_set(')) {
      const s = ownSet(params[0], params[1]);
      if (s) {
        state.flashcard_sets = sets().filter((x) => x !== s);
        state.flashcard_cards = cards().filter((c) => c.set_id !== s.set_id);
      }
      return ok([{ deleted: !!s }]);
    }

    // ── cards ───────────────────────────────────────────────────────────────
    if (sql.includes('insert_flashcard_card(')) {
      const [set_id, user_id, term, definition, content_hash] = params;
      if (!ownSet(set_id, user_id)) return ok([]); // not found / not owned (as the SQL function)
      const now = new Date().toISOString();
      const row = {
        card_id: crypto.randomUUID(), set_id, user_id: uid(user_id), term, definition, content_hash,
        ease_factor: '2.50', interval_days: 0, repetitions: 0, due_date: today(), last_reviewed: null,
        created_at: now, updated_at: now,
      };
      cards().push(row);
      return ok([clone(row)]);
    }
    if (sql.includes('update_flashcard_card(')) {
      const [card_id, user_id, term, definition, hash] = params;
      const c = cards().find((x) => x.card_id === card_id && x.user_id === uid(user_id));
      if (!c) return ok([]);
      if (hash !== c.content_hash) { // edited content: SM-2 starts over
        Object.assign(c, { ease_factor: '2.50', interval_days: 0, repetitions: 0, due_date: today() });
      }
      Object.assign(c, { term, definition, content_hash: hash, updated_at: new Date().toISOString() });
      return ok([cardRow(c)]);
    }
    if (sql.includes('delete_flashcard_card(')) {
      const c = cards().find((x) => x.card_id === params[0] && x.user_id === uid(params[1]));
      if (c) state.flashcard_cards = cards().filter((x) => x !== c);
      return ok([{ deleted: !!c }]);
    }
    if (sql.includes('fetch_flashcard_cards(')) {
      return ok(cards().filter((c) => c.set_id === params[0] && c.user_id === uid(params[1])).map((c) => cardRow(c)));
    }
    if (sql.includes('fetch_flashcard_card(')) {
      return ok(cards().filter((c) => c.card_id === params[0] && c.user_id === uid(params[1])).map((c) => cardRow(c)));
    }
    if (sql.includes('review_flashcard_card(')) {
      const [card_id, user_id, ease_factor, interval_days, repetitions, due_date] = params;
      const c = cards().find((x) => x.card_id === card_id && x.user_id === uid(user_id));
      if (c) Object.assign(c, { ease_factor: String(ease_factor), interval_days, repetitions, due_date, last_reviewed: new Date().toISOString() });
      return ok([{ success: !!c }]);
    }
    if (sql.includes('fetch_all_flashcard_cards(')) {
      const [user_id, limit, offset] = params;
      const rows = cards().filter((c) => c.user_id === uid(user_id)).map((c) => {
        const s = sets().find((x) => x.set_id === c.set_id);
        return cardRow(c, { set_title: s.title, folder_id: s.folder_id });
      });
      return ok(limit == null ? rows : rows.slice(offset, offset + limit));
    }
    if (/SELECT COUNT\(\*\) FROM flashcard_cards/i.test(sql)) {
      return ok([{ count: String(cards().filter((c) => c.user_id === uid(params[0])).length) }]);
    }
    if (sql.includes('fetch_study_session_for_folder(')) {
      const [folder_id, user_id, newLimit] = params;
      const ids = subtree(folder_id, user_id);
      return ok(sessionRows(user_id, (s) => ids.includes(s.folder_id), newLimit));
    }
    if (sql.includes('fetch_study_session(')) {
      const [user_id, tags, newLimit] = params;
      return ok(sessionRows(user_id, (s) => !tags || (s.tags || []).some((t) => tags.includes(t)), newLimit));
    }

    return undefined;
  },
};
