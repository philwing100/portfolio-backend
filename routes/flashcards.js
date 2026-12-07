const express = require('express');
const crypto = require('crypto');
const pool = require('../databaseConnection/database');

const router = express.Router();

// ─── HELPERS ─────────────────────────────────────────────────────────────────

/**
 * SM-2 spaced repetition algorithm.
 * grade 0-2 → failed: reset reps and interval, ease_factor unchanged.
 * grade 3-5 → passed: update ease_factor, increment reps, compute next interval.
 * Returns new SM-2 state ready to be persisted.
 */
function computeSM2(grade, easeFactor, intervalDays, repetitions) {
  let newEf = easeFactor;
  let newInterval;
  let newReps;

  if (grade < 3) {
    newReps = 0;
    newInterval = 1;
    // ease_factor intentionally unchanged on failure (per SM-2 spec)
  } else {
    newEf = Math.max(1.3, easeFactor + 0.1 - (5 - grade) * (0.08 + (5 - grade) * 0.02));
    newReps = repetitions + 1;
    if (newReps === 1) {
      newInterval = 1;
    } else if (newReps === 2) {
      newInterval = 6;
    } else {
      newInterval = Math.round(intervalDays * newEf);
    }
  }

  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + newInterval);

  return {
    ease_factor: parseFloat(newEf.toFixed(2)),
    interval_days: newInterval,
    repetitions: newReps,
    due_date: dueDate.toISOString().slice(0, 10),
  };
}

/**
 * SHA-256 of "term|definition". Used to detect content changes on card update
 * so SM-2 state can be selectively reset.
 */
function contentHash(term, definition) {
  return crypto.createHash('sha256').update(`${term}|${definition}`).digest('hex');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

/**
 * Wraps a multi-step DB operation in a BEGIN/COMMIT transaction.
 * Automatically rolls back and releases the client on error.
 */
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ─── PER-DECK STUDY SETTINGS (T-017) ─────────────────────────────────────────

const PROMPT_SIDES = ['term', 'definition'];

/**
 * Validate a `study_settings` request value. Returns { patch } (keys to merge; null = back to
 * the default) or { error }. Only known keys are accepted.
 */
function parseStudySettings(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { error: 'study_settings must be an object' };
  }
  const unknown = Object.keys(value).filter((k) => k !== 'prompt_side');
  if (unknown.length) return { error: `Unknown study_settings key: ${unknown[0]}` };
  const patch = {};
  if ('prompt_side' in value) {
    const side = value.prompt_side;
    if (side !== null && !PROMPT_SIDES.includes(side)) {
      return { error: "study_settings.prompt_side must be 'term', 'definition' or null" };
    }
    patch.prompt_side = side;
  }
  return { patch };
}

// Until migration 20261207000000 is applied, the study_settings column/functions don't exist
// (undefined_function / undefined_column). Then decks simply have no study settings (the
// frontend uses the global default) instead of the flashcard pages failing.
const isMissingStudySettingsSchema = (err) => err && (err.code === '42883' || err.code === '42703');
let warnedMissingStudySettings = false;
function warnMissingStudySettings() {
  if (warnedMissingStudySettings) return;
  warnedMissingStudySettings = true;
  console.warn('flashcard study_settings unavailable: apply migration 20261207000000_flashcard_set_study_settings.sql');
}

/**
 * Add each row's deck study settings as `row[key]` (one extra query for all of the user's decks).
 * Used where the SQL function returns its own column list: set lists and card sessions.
 */
async function attachStudySettings(userId, rows, key) {
  if (!rows.length) return rows;
  let settings;
  try {
    ({ rows: settings } = await pool.query(
      'SELECT * FROM fetch_flashcard_set_study_settings($1)',
      [userId],
    ));
  } catch (err) {
    if (!isMissingStudySettingsSchema(err)) throw err;
    warnMissingStudySettings();
    return rows;
  }
  const bySet = new Map(settings.map((s) => [s.set_id, s.study_settings || {}]));
  rows.forEach((row) => { row[key] = bySet.get(row.set_id) || {}; });
  return rows;
}

/** Merge `patch` into the deck's study settings; returns the updated row (or `row` unchanged). */
async function saveStudySettings(row, userId, patch) {
  if (!row || !patch) return row;
  try {
    const { rows } = await pool.query(
      'SELECT * FROM update_flashcard_set_study_settings($1, $2, $3)',
      [row.set_id, userId, JSON.stringify(patch)],
    );
    return rows[0] || row;
  } catch (err) {
    if (!isMissingStudySettingsSchema(err)) throw err;
    warnMissingStudySettings();
    return row;
  }
}

// ─── SETS ─────────────────────────────────────────────────────────────────────

/**
 * GET /api/flashcards/sets?page=1&limit=20&folder_id=<uuid>
 * Returns paginated set list for the authenticated user, each with card_count and due_count.
 * Pass folder_id to scope results to a single folder; omit for all sets.
 */
router.get('/sets', async (req, res) => {
  try {
    const userId   = req.user.id;
    const page     = Math.max(1, parseInt(req.query.page)  || 1);
    const limit    = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const offset   = (page - 1) * limit;
    const folderIdRaw = req.query.folder_id || null;
    if (folderIdRaw && !isUuid(folderIdRaw)) {
      return res.status(400).json({ message: 'folder_id must be a UUID' });
    }
    const folderId = folderIdRaw;

    const countWhere = folderId
      ? 'WHERE user_id = $1 AND folder_id = $2'
      : 'WHERE user_id = $1';
    const countArgs  = folderId ? [userId, folderId] : [userId];

    const [{ rows: sets }, { rows: countRows }] = await Promise.all([
      pool.query('SELECT * FROM fetch_flashcard_sets($1, $2, $3, $4)', [userId, limit, offset, folderId]),
      pool.query(`SELECT COUNT(*) FROM flashcard_sets ${countWhere}`, countArgs),
    ]);

    await attachStudySettings(userId, sets, 'study_settings');

    const total = parseInt(countRows[0].count, 10);
    return res.json({
      success: true,
      data: sets,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error('Error fetching sets:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * POST /api/flashcards/sets
 * Body: { title, description?, tags?, folder_id?, study_settings? }
 * Creates a new flashcard set, optionally placed inside a folder.
 * study_settings: { prompt_side: 'term' | 'definition' | null } (T-017).
 */
router.post('/sets', async (req, res) => {
  try {
    const userId = req.user.id;
    const { title, description = null, tags = [], folder_id = null } = req.body;

    if (!title) return res.status(400).json({ message: 'title is required' });
    let patch = null;
    if ('study_settings' in req.body) {
      const parsed = parseStudySettings(req.body.study_settings);
      if (parsed.error) return res.status(400).json({ message: parsed.error });
      patch = parsed.patch;
    }

    const { rows } = await pool.query(
      'SELECT * FROM create_flashcard_set($1, $2, $3, $4, $5)',
      [userId, title, description, tags, folder_id],
    );
    const row = await saveStudySettings(rows[0], userId, patch);
    return res.status(201).json({ success: true, data: row });
  } catch (err) {
    console.error('Error creating set:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * POST /api/flashcards/sets/bulk
 * Body: { title, description?, tags?, content, termDelimiter?, defDelimiter? }
 *
 * Parses `content` into cards using the provided delimiters and atomically
 * creates a new set + all cards in a single transaction.
 *
 * Default delimiters mirror the common Anki TSV export format:
 *   termDelimiter = '\t'  (separates term from definition on a line)
 *   defDelimiter  = '\n'  (separates cards)
 *
 * Example content: "dog\tA domesticated animal\ncat\tA small feline"
 */
router.post('/sets/bulk', async (req, res) => {
  try {
    const userId = req.user.id;
    const {
      title,
      description = null,
      tags = [],
      content,
      termDelimiter = '\t',
      defDelimiter  = '\n',
    } = req.body;

    if (!title)   return res.status(400).json({ message: 'title is required' });
    if (!content) return res.status(400).json({ message: 'content is required' });

    const cards = content
      .split(defDelimiter)
      .map(line => {
        const idx = line.indexOf(termDelimiter);
        if (idx === -1) return null;
        return {
          term:       line.slice(0, idx).trim(),
          definition: line.slice(idx + termDelimiter.length).trim(),
        };
      })
      .filter(c => c && c.term && c.definition);

    if (cards.length === 0) {
      return res.status(400).json({ message: 'No valid cards parsed — check content and delimiters' });
    }

    const result = await withTransaction(async (client) => {
      const { rows: setRows } = await client.query(
        'SELECT * FROM create_flashcard_set($1, $2, $3, $4, $5)',
        [userId, title, description, tags, null],
      );
      const set = setRows[0];

      const insertedCards = [];
      for (const card of cards) {
        const hash = contentHash(card.term, card.definition);
        const { rows: cardRows } = await client.query(
          'SELECT * FROM insert_flashcard_card($1, $2, $3, $4, $5)',
          [set.set_id, userId, card.term, card.definition, hash],
        );
        insertedCards.push(cardRows[0]);
      }

      return { ...set, cards: insertedCards };
    });

    return res.status(201).json({ success: true, data: result });
  } catch (err) {
    console.error('Error bulk creating set:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * GET /api/flashcards/sets/:setId
 * Returns set metadata and all its cards.
 */
router.get('/sets/:setId', async (req, res) => {
  try {
    const userId = req.user.id;
    const { setId } = req.params;
    if (!isUuid(setId)) return res.status(404).json({ message: 'Set not found' });

    const [{ rows: metaRows }, { rows: cardRows }] = await Promise.all([
      pool.query('SELECT * FROM fetch_flashcard_set_meta($1, $2)', [setId, userId]),
      pool.query('SELECT * FROM fetch_flashcard_cards($1, $2)', [setId, userId]),
    ]);

    if (!metaRows[0]) return res.status(404).json({ message: 'Set not found' });
    return res.json({ success: true, data: { ...metaRows[0], cards: cardRows } });
  } catch (err) {
    console.error('Error fetching set:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * PUT /api/flashcards/sets/:setId
 * Body: { title, description?, tags?, folder_id?, study_settings? }
 * Updates set metadata. Pass folder_id: null to remove a set from its folder.
 * study_settings keys are merged into the stored ones (null = back to the default); leaving
 * study_settings out keeps them unchanged. Does not touch cards.
 */
router.put('/sets/:setId', async (req, res) => {
  try {
    const userId = req.user.id;
    const { setId } = req.params;
    if (!isUuid(setId)) return res.status(404).json({ message: 'Set not found' });
    const { title, description = null, tags = [], folder_id = null } = req.body;

    if (!title) return res.status(400).json({ message: 'title is required' });
    let patch = null;
    if ('study_settings' in req.body) {
      const parsed = parseStudySettings(req.body.study_settings);
      if (parsed.error) return res.status(400).json({ message: parsed.error });
      patch = parsed.patch;
    }

    const { rows } = await pool.query(
      'SELECT * FROM update_flashcard_set($1, $2, $3, $4, $5, $6)',
      [setId, userId, title, description, tags, folder_id],
    );
    if (!rows[0]) return res.status(404).json({ message: 'Set not found' });
    const row = await saveStudySettings(rows[0], userId, patch);
    return res.json({ success: true, data: row });
  } catch (err) {
    console.error('Error updating set:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * DELETE /api/flashcards/sets/:setId
 * Deletes set and all its cards (cascade).
 */
router.delete('/sets/:setId', async (req, res) => {
  try {
    const userId = req.user.id;
    const { setId } = req.params;
    if (!isUuid(setId)) return res.status(404).json({ message: 'Set not found' });

    const { rows } = await pool.query(
      'SELECT delete_flashcard_set($1, $2) AS deleted',
      [setId, userId],
    );
    if (!rows[0].deleted) return res.status(404).json({ message: 'Set not found' });
    return res.json({ success: true, message: 'Set deleted' });
  } catch (err) {
    console.error('Error deleting set:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * PATCH /api/flashcards/sets/:setId/move
 * Body: { folder_id: uuid | null }
 * Moves a set to another folder. Pass folder_id: null to unorganise.
 * Returns 400 if the target folder doesn't belong to the user, 404 if the set doesn't.
 */
router.patch('/sets/:setId/move', async (req, res) => {
  try {
    const userId = req.user.id;
    const { setId } = req.params;
    if (!isUuid(setId)) return res.status(404).json({ message: 'Set not found' });

    if (!('folder_id' in req.body)) {
      return res.status(400).json({ message: 'folder_id is required (use null to unorganise)' });
    }
    const folderId = req.body.folder_id ?? null;
    if (folderId !== null && !isUuid(folderId)) {
      return res.status(400).json({ message: 'folder_id must be a UUID or null' });
    }

    const { rows } = await pool.query(
      'SELECT * FROM move_flashcard_set($1, $2, $3)',
      [setId, userId, folderId],
    );
    if (!rows[0]) return res.status(404).json({ message: 'Set not found' });
    return res.json({ success: true, data: rows[0] });
  } catch (err) {
    if (err.message?.includes('Folder not found')) {
      return res.status(400).json({ message: err.message });
    }
    console.error('Error moving set:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

// ─── ALL CARDS (ANKI ALL) ─────────────────────────────────────────────────────

/**
 * GET /api/flashcards/cards/all?page=1&limit=100
 * Returns every card the user owns across all sets, joined with set title and folder_id.
 * Useful for bulk export or a unified ANKI-ALL study view.
 * Omit page/limit to retrieve all cards in one response.
 */
router.get('/cards/all', async (req, res) => {
  try {
    const userId = req.user.id;
    const paginate = req.query.page != null || req.query.limit != null;
    const page   = Math.max(1, parseInt(req.query.page)  || 1);
    const limit  = Math.min(500, Math.max(1, parseInt(req.query.limit) || 100));
    const offset = (page - 1) * limit;

    const [{ rows }, { rows: countRows }] = await Promise.all([
      pool.query(
        'SELECT * FROM fetch_all_flashcard_cards($1, $2, $3)',
        [userId, paginate ? limit : null, paginate ? offset : 0],
      ),
      paginate
        ? pool.query('SELECT COUNT(*) FROM flashcard_cards WHERE user_id = $1', [userId])
        : Promise.resolve({ rows: [{ count: null }] }),
    ]);

    await attachStudySettings(userId, rows, 'set_study_settings');

    if (!paginate) {
      return res.json({ success: true, data: rows });
    }

    const total = parseInt(countRows[0].count, 10);
    return res.json({
      success: true,
      data: rows,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error('Error fetching all cards:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

// ─── CARDS ────────────────────────────────────────────────────────────────────

/**
 * POST /api/flashcards/sets/:setId/cards
 * Body: { term, definition } OR [{ term, definition }, ...]
 * Adds one or more cards to a set. Multiple cards are inserted in a transaction.
 */
router.post('/sets/:setId/cards', async (req, res) => {
  try {
    const userId = req.user.id;
    const { setId } = req.params;
    if (!isUuid(setId)) return res.status(404).json({ message: 'Set not found' });

    const input = Array.isArray(req.body) ? req.body : [req.body];
    const valid = input.filter(c => c.term && c.definition);
    if (valid.length === 0) {
      return res.status(400).json({ message: 'Each card must have term and definition' });
    }

    if (valid.length === 1) {
      const { term, definition } = valid[0];
      const hash = contentHash(term, definition);
      const { rows } = await pool.query(
        'SELECT * FROM insert_flashcard_card($1, $2, $3, $4, $5)',
        [setId, userId, term, definition, hash],
      );
      if (!rows[0]) return res.status(404).json({ message: 'Set not found or access denied' });
      return res.status(201).json({ success: true, data: rows[0] });
    }

    const insertedCards = await withTransaction(async (client) => {
      const results = [];
      for (const { term, definition } of valid) {
        const hash = contentHash(term, definition);
        const { rows } = await client.query(
          'SELECT * FROM insert_flashcard_card($1, $2, $3, $4, $5)',
          [setId, userId, term, definition, hash],
        );
        if (!rows[0]) throw Object.assign(new Error('Set not found or access denied'), { status: 404 });
        results.push(rows[0]);
      }
      return results;
    });

    return res.status(201).json({ success: true, data: insertedCards });
  } catch (err) {
    if (err.status === 404) return res.status(404).json({ message: err.message });
    console.error('Error adding card(s):', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * PUT /api/flashcards/cards/:cardId
 * Body: { term, definition }
 * Updates card content. If the content hash changes, SM-2 state is reset.
 */
router.put('/cards/:cardId', async (req, res) => {
  try {
    const userId = req.user.id;
    const { cardId } = req.params;
    if (!isUuid(cardId)) return res.status(404).json({ message: 'Card not found' });
    const { term, definition } = req.body;

    if (!term || !definition) {
      return res.status(400).json({ message: 'term and definition are required' });
    }

    const hash = contentHash(term, definition);
    const { rows } = await pool.query(
      'SELECT * FROM update_flashcard_card($1, $2, $3, $4, $5)',
      [cardId, userId, term, definition, hash],
    );
    if (!rows[0]) return res.status(404).json({ message: 'Card not found' });
    return res.json({ success: true, data: rows[0] });
  } catch (err) {
    console.error('Error updating card:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * DELETE /api/flashcards/cards/:cardId
 * Deletes a single card.
 */
router.delete('/cards/:cardId', async (req, res) => {
  try {
    const userId = req.user.id;
    const { cardId } = req.params;
    if (!isUuid(cardId)) return res.status(404).json({ message: 'Card not found' });

    const { rows } = await pool.query(
      'SELECT delete_flashcard_card($1, $2) AS deleted',
      [cardId, userId],
    );
    if (!rows[0].deleted) return res.status(404).json({ message: 'Card not found' });
    return res.json({ success: true, message: 'Card deleted' });
  } catch (err) {
    console.error('Error deleting card:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * POST /api/flashcards/cards/:cardId/review
 * Body: { grade }  — integer 0-5 (SM-2 quality rating)
 *
 * Grades:
 *   0 — complete blackout
 *   1 — wrong, familiar after seeing answer
 *   2 — wrong, easy after seeing answer
 *   3 — correct, significant difficulty
 *   4 — correct, minor hesitation
 *   5 — perfect recall
 *
 * SM-2 is computed in JS and the result is persisted atomically.
 */
router.post('/cards/:cardId/review', async (req, res) => {
  try {
    const userId = req.user.id;
    const { cardId } = req.params;
    if (!isUuid(cardId)) return res.status(404).json({ message: 'Card not found' });
    const { grade } = req.body;

    if (grade == null || !Number.isInteger(grade) || grade < 0 || grade > 5) {
      return res.status(400).json({ message: 'grade must be an integer from 0 to 5' });
    }

    const { rows: existing } = await pool.query(
      'SELECT * FROM fetch_flashcard_card($1, $2)',
      [cardId, userId],
    );
    if (!existing[0]) return res.status(404).json({ message: 'Card not found' });

    const card = existing[0];
    const newState = computeSM2(
      grade,
      parseFloat(card.ease_factor),
      card.interval_days,
      card.repetitions,
    );

    const { rows } = await pool.query(
      'SELECT review_flashcard_card($1, $2, $3, $4, $5, $6) AS success',
      [cardId, userId, newState.ease_factor, newState.interval_days, newState.repetitions, newState.due_date],
    );
    if (!rows[0].success) return res.status(404).json({ message: 'Card not found' });

    return res.json({ success: true, data: newState });
  } catch (err) {
    console.error('Error reviewing card:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

// ─── STUDY SESSION ────────────────────────────────────────────────────────────

/**
 * GET /api/flashcards/study?tags=tag1,tag2&new_limit=20
 *
 * Returns all cards due for review today plus up to new_limit unseen cards.
 * Optionally filter to sets that share any of the provided tags (OR semantics).
 * Omit tags to study across all sets.
 *
 * Response shape:
 *   { success, data: { due: [...], new: [...] } }
 */
router.get('/study', async (req, res) => {
  try {
    const userId = req.user.id;

    const tagsRaw = req.query.tags;
    const tags = tagsRaw
      ? (Array.isArray(tagsRaw) ? tagsRaw : tagsRaw.split(','))
          .map(t => t.trim()).filter(Boolean)
      : [];

    const newLimit = Math.max(0, Math.min(200, parseInt(req.query.new_limit) || 20));

    const { rows } = await pool.query(
      'SELECT * FROM fetch_study_session($1, $2, $3)',
      [userId, tags.length > 0 ? tags : null, newLimit],
    );
    await attachStudySettings(userId, rows, 'set_study_settings');

    const due      = rows.filter(r => r.card_type === 'review');
    const newCards = rows.filter(r => r.card_type === 'new');

    return res.json({ success: true, data: { due, new: newCards } });
  } catch (err) {
    console.error('Error fetching study session:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * GET /api/flashcards/study/folder/:folderId?new_limit=20
 *
 * Study session scoped to a folder and ALL of its nested subfolders (recursive).
 * Returns all cards due for review today plus up to new_limit unseen cards whose
 * parent set lives anywhere in the folder subtree.
 *
 * Returns 404 when the folder doesn't exist or isn't owned by the user.
 *
 * Response shape: { success, data: { due: [...], new: [...] } }
 */
router.get('/study/folder/:folderId', async (req, res) => {
  try {
    const userId   = req.user.id;
    const { folderId } = req.params;
    if (!isUuid(folderId)) return res.status(404).json({ message: 'Folder not found' });
    const newLimit = Math.max(0, Math.min(200, parseInt(req.query.new_limit) || 20));

    const { rows } = await pool.query(
      'SELECT * FROM fetch_study_session_for_folder($1, $2, $3)',
      [folderId, userId, newLimit],
    );

    // Empty result with a folder param means the folder wasn't found / not owned
    if (rows.length === 0) {
      const { rows: folderCheck } = await pool.query(
        'SELECT 1 FROM flashcard_folders WHERE folder_id = $1 AND user_id = $2',
        [folderId, userId],
      );
      if (folderCheck.length === 0) {
        return res.status(404).json({ message: 'Folder not found' });
      }
    }
    await attachStudySettings(userId, rows, 'set_study_settings');

    const due      = rows.filter(r => r.card_type === 'review');
    const newCards = rows.filter(r => r.card_type === 'new');
    return res.json({ success: true, data: { due, new: newCards } });
  } catch (err) {
    console.error('Error fetching folder study session:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

// ─── FOLDERS ──────────────────────────────────────────────────────────────────

/**
 * GET /api/flashcards/folders
 * Returns all folders for the authenticated user, ordered by creation date.
 * Includes parent_folder_id so the frontend can reconstruct the tree.
 */
router.get('/folders', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT folder_id, user_id, parent_folder_id, title, color, created_at, updated_at
         FROM flashcard_folders
        WHERE user_id = $1
        ORDER BY created_at ASC`,
      [req.user.id],
    );
    return res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Error fetching folders:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * GET /api/flashcards/folders/tree
 * Returns the full folder hierarchy for the user, with sets nested inside
 * each folder and unorganised sets at the root.
 *
 * Response shape:
 *   { success, data: { folders: [rootFolder, ...], unorganised_sets: [...] } }
 *
 * Each folder node:
 *   { folder_id, user_id, title, color, parent_folder_id,
 *     created_at, updated_at, subfolders: [...], sets: [...] }
 *
 * Each set carries card_count and due_count.
 * Orphan folders (parent_folder_id points at a deleted folder — shouldn't happen
 * thanks to ON DELETE SET NULL but guarded anyway) are hoisted to the root.
 */
router.get('/folders/tree', async (req, res) => {
  try {
    const userId = req.user.id;

    const [{ rows: folders }, { rows: sets }] = await Promise.all([
      pool.query(
        `SELECT folder_id, user_id, parent_folder_id, title, color, created_at, updated_at
           FROM flashcard_folders
          WHERE user_id = $1
          ORDER BY created_at ASC`,
        [userId],
      ),
      // NULL p_folder_id → every set for the user. Huge limit = effectively unbounded.
      pool.query('SELECT * FROM fetch_flashcard_sets($1, $2, $3, $4)', [userId, 1000000, 0, null]),
    ]);

    const nodes = new Map();
    for (const f of folders) {
      nodes.set(f.folder_id, { ...f, subfolders: [], sets: [] });
    }

    const roots = [];
    for (const f of folders) {
      const node = nodes.get(f.folder_id);
      const parent = f.parent_folder_id && nodes.get(f.parent_folder_id);
      if (parent) parent.subfolders.push(node);
      else        roots.push(node);
    }

    const unorganised = [];
    for (const s of sets) {
      const parent = s.folder_id && nodes.get(s.folder_id);
      if (parent) parent.sets.push(s);
      else        unorganised.push(s);
    }

    return res.json({ success: true, data: { folders: roots, unorganised_sets: unorganised } });
  } catch (err) {
    console.error('Error fetching folder tree:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * GET /api/flashcards/folders/:folderId
 * Returns the folder plus its direct children: subfolders and sets (one level deep).
 * Pass folderId = "root" to fetch top-level folders and unorganised sets;
 * the returned `folder` field is null in that case.
 * Sets include card_count and due_count. Does not recurse.
 */
router.get('/folders/:folderId', async (req, res) => {
  try {
    const userId = req.user.id;
    const { folderId } = req.params;
    const isRoot = folderId === 'root';

    if (!isRoot && !isUuid(folderId)) {
      return res.status(404).json({ message: 'Folder not found' });
    }
    const scopeId = isRoot ? null : folderId;

    let folder = null;
    if (!isRoot) {
      const { rows } = await pool.query(
        'SELECT * FROM fetch_flashcard_folder_meta($1, $2)',
        [scopeId, userId],
      );
      if (!rows[0]) return res.status(404).json({ message: 'Folder not found' });
      folder = rows[0];
    }

    const [{ rows: subfolders }, { rows: sets }] = await Promise.all([
      pool.query('SELECT * FROM fetch_folder_subfolders($1, $2)', [userId, scopeId]),
      pool.query('SELECT * FROM fetch_folder_sets($1, $2)',       [userId, scopeId]),
    ]);
    await attachStudySettings(userId, sets, 'study_settings');

    return res.json({ success: true, data: { folder, subfolders, sets } });
  } catch (err) {
    console.error('Error fetching folder contents:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * PATCH /api/flashcards/folders/:folderId/move
 * Body: { parent_folder_id: uuid | null }
 * Moves a folder under a new parent (or to top-level with null).
 * Returns 400 on circular reference or when the target parent doesn't belong to the user.
 */
router.patch('/folders/:folderId/move', async (req, res) => {
  try {
    const userId = req.user.id;
    const { folderId } = req.params;
    if (!isUuid(folderId)) return res.status(404).json({ message: 'Folder not found' });

    if (!('parent_folder_id' in req.body)) {
      return res.status(400).json({ message: 'parent_folder_id is required (use null for top-level)' });
    }
    const newParent = req.body.parent_folder_id ?? null;
    if (newParent !== null && !isUuid(newParent)) {
      return res.status(400).json({ message: 'parent_folder_id must be a UUID or null' });
    }
    if (newParent === folderId) {
      return res.status(400).json({ message: 'A folder cannot be its own parent' });
    }

    // update_flashcard_folder preserves title/color when empty/null is passed.
    const { rows } = await pool.query(
      'SELECT * FROM update_flashcard_folder($1, $2, $3, $4, $5, $6)',
      [folderId, userId, '', null, true, newParent],
    );
    if (!rows[0]) return res.status(404).json({ message: 'Folder not found' });
    return res.json({ success: true, data: rows[0] });
  } catch (err) {
    if (err.message?.includes('circular reference') || err.message?.includes('Parent folder not found')) {
      return res.status(400).json({ message: err.message });
    }
    console.error('Error moving folder:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * POST /api/flashcards/folders
 * Body: { title: string, color?: string, parent_folder_id?: uuid }
 * Creates a new folder, optionally nested inside an existing folder.
 */
router.post('/folders', async (req, res) => {
  try {
    const { title, color = '#4CAF50', parent_folder_id = null } = req.body;
    if (!title?.trim()) {
      return res.status(400).json({ message: 'title is required' });
    }
    const { rows } = await pool.query(
      'SELECT * FROM create_flashcard_folder($1, $2, $3, $4)',
      [req.user.id, title.trim(), color, parent_folder_id],
    );
    return res.status(201).json({ success: true, data: rows[0] });
  } catch (err) {
    if (err.message?.includes('Parent folder not found')) {
      return res.status(400).json({ message: err.message });
    }
    console.error('Error creating folder:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * PUT /api/flashcards/folders/:folderId
 * Body: { title?: string, color?: string, parent_folder_id?: uuid | null }
 * Updates folder title, color, and/or parent.
 * To move a folder to the top level send parent_folder_id: null explicitly.
 * Omit parent_folder_id entirely to leave the current parent unchanged.
 * Returns 400 on a circular-reference attempt.
 */
router.put('/folders/:folderId', async (req, res) => {
  try {
    const { folderId } = req.params;
    if (!isUuid(folderId)) return res.status(404).json({ message: 'Folder not found' });
    const { title, color } = req.body;

    // Only update parent when the key is present in the body (explicit null = unparent)
    const setParent     = 'parent_folder_id' in req.body;
    const newParentId   = setParent ? (req.body.parent_folder_id ?? null) : null;

    if (!title?.trim() && !color && !setParent) {
      return res.status(400).json({ message: 'Provide title, color, or parent_folder_id to update' });
    }

    const { rows } = await pool.query(
      'SELECT * FROM update_flashcard_folder($1, $2, $3, $4, $5, $6)',
      [folderId, req.user.id, title?.trim() ?? '', color ?? null, setParent, newParentId],
    );

    if (!rows[0]) return res.status(404).json({ message: 'Folder not found' });
    return res.json({ success: true, data: rows[0] });
  } catch (err) {
    if (err.message?.includes('circular reference') || err.message?.includes('Parent folder not found')) {
      return res.status(400).json({ message: err.message });
    }
    console.error('Error updating folder:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * DELETE /api/flashcards/folders/:folderId
 * Deletes a folder. Child folders have their parent_folder_id set to NULL (they
 * become top-level). Sets inside the folder have their folder_id set to NULL.
 * Neither child folders nor sets are themselves deleted.
 */
router.delete('/folders/:folderId', async (req, res) => {
  try {
    const { folderId } = req.params;
    if (!isUuid(folderId)) return res.status(404).json({ message: 'Folder not found' });
    const { rowCount } = await pool.query(
      `DELETE FROM flashcard_folders WHERE folder_id = $1 AND user_id = $2`,
      [folderId, req.user.id],
    );
    if (rowCount === 0) return res.status(404).json({ message: 'Folder not found' });
    return res.json({ success: true, message: 'Folder deleted' });
  } catch (err) {
    console.error('Error deleting folder:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

module.exports = router;
// For unit tests (tests/flashcard-sm2.spec.js); the router is what the app mounts.
module.exports.computeSM2 = computeSM2;
