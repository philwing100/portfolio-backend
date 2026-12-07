// mock-db extension: T-018 card audio (migration 20261208000000_flashcard_card_audio.sql).
// Handles only the card_audio_* functions. It keeps its own minimal decks and cards
// (state.card_audio_sets / card_audio_cards), seeded through the test routes below, so it never
// handles the existing flashcard functions (those belong to mock-db-flashcards.js).
//
// Test routes (under /__test):
//   POST /card-audio/deck        { user_id, cards: [{ term, definition }] } -> { set_id, cards: [{ card_id, content_hash }] }
//   POST /card-audio/edit-card   { card_id, term, definition, prune? } -> new content_hash (runs the prune trigger
//                                unless prune: false)
//   POST /card-audio/delete-card { card_id }                   (ON DELETE CASCADE)
//   GET  /card-audio/clips       clip rows without the audio bytes
const crypto = require('crypto');

const contentHash = (term, definition) => crypto.createHash('sha256').update(`${term}|${definition}`).digest('hex');

function clear(state) {
  state.card_audio_sets = [];  // { set_id, user_id }
  state.card_audio_cards = []; // { card_id, set_id, user_id, term, definition, content_hash, created_at }
  state.card_audio = [];       // { card_id, user_id, side, voice, content_hash, mime, bytes, audio, created_at }
}

module.exports = {
  init: clear,
  reset: clear,

  query(sql, params, { state, ok }) {
    if (!sql.includes('card_audio_')) return undefined;
    const uid = Number;

    if (sql.includes('card_audio_owns_set')) {
      const [setId, userId] = params;
      return ok([{ owns: state.card_audio_sets.some((s) => s.set_id === setId && s.user_id === uid(userId)) }]);
    }
    if (sql.includes('card_audio_deck_status')) {
      const [setId, userId, voice] = params;
      const rows = [];
      state.card_audio_cards
        .filter((c) => c.set_id === setId && c.user_id === uid(userId))
        .forEach((c) => {
          const base = { card_id: c.card_id, term: c.term, definition: c.definition, content_hash: c.content_hash };
          const clips = state.card_audio.filter((a) => a.card_id === c.card_id && a.voice === voice)
            .sort((a, b) => a.side.localeCompare(b.side));
          if (!clips.length) rows.push({ ...base, side: null, clip_hash: null, mime: null, bytes: null, created_at: null });
          clips.forEach((a) => rows.push({
            ...base, side: a.side, clip_hash: a.content_hash, mime: a.mime, bytes: a.bytes, created_at: a.created_at,
          }));
        });
      return ok(rows);
    }
    if (sql.includes('card_audio_save')) {
      const [cardId, userId, side, voice, hash, mime, audio] = params;
      const card = state.card_audio_cards.find((c) => c.card_id === cardId && c.user_id === uid(userId));
      if (!card) return ok([{ result: 'not_found' }]);
      if (card.content_hash !== hash) return ok([{ result: 'stale' }]);
      state.card_audio = state.card_audio.filter((a) => !(a.card_id === cardId && a.side === side && a.voice === voice));
      state.card_audio.push({
        card_id: cardId, user_id: uid(userId), side, voice, content_hash: hash, mime,
        bytes: audio.length, audio: Buffer.from(audio), created_at: new Date(),
      });
      return ok([{ result: 'saved' }]);
    }
    if (sql.includes('card_audio_fetch')) {
      const [cardId, userId, side, voice] = params;
      const card = state.card_audio_cards.find((c) => c.card_id === cardId && c.user_id === uid(userId));
      const a = card && state.card_audio.find((x) => x.card_id === cardId && x.user_id === uid(userId)
        && x.side === side && x.voice === voice);
      if (!a) return ok([]);
      return ok([{
        mime: a.mime, bytes: a.bytes, content_hash: a.content_hash, audio: a.audio, created_at: a.created_at,
        current: a.content_hash === card.content_hash,
      }]);
    }
    if (sql.includes('card_audio_delete_set')) {
      const [setId, userId, voice] = params;
      const ids = new Set(state.card_audio_cards.filter((c) => c.set_id === setId && c.user_id === uid(userId)).map((c) => c.card_id));
      const before = state.card_audio.length;
      state.card_audio = state.card_audio.filter((a) => !(ids.has(a.card_id) && a.user_id === uid(userId) && (voice == null || a.voice === voice)));
      return ok([{ deleted: before - state.card_audio.length }]);
    }
    if (sql.includes('card_audio_usage')) {
      const mine = state.card_audio.filter((a) => a.user_id === uid(params[0]));
      return ok([{ clips: String(mine.length), bytes: String(mine.reduce((s, a) => s + a.bytes, 0)) }]);
    }
    return undefined;
  },

  testRoutes(router, state) {
    router.post('/card-audio/deck', (req, res) => {
      const userId = Number(req.body.user_id || 1);
      const setId = req.body.set_id || crypto.randomUUID();
      state.card_audio_sets.push({ set_id: setId, user_id: userId });
      const cards = (req.body.cards || []).map((c, i) => {
        const row = {
          card_id: crypto.randomUUID(), set_id: setId, user_id: userId, term: c.term, definition: c.definition,
          content_hash: contentHash(c.term, c.definition), created_at: new Date(Date.now() + i),
        };
        state.card_audio_cards.push(row);
        return { card_id: row.card_id, content_hash: row.content_hash };
      });
      res.json({ set_id: setId, cards });
    });
    // Same as update_flashcard_card + the flashcard_cards_prune_card_audio trigger.
    router.post('/card-audio/edit-card', (req, res) => {
      const card = state.card_audio_cards.find((c) => c.card_id === req.body.card_id);
      if (!card) return res.status(404).json({ message: 'no such card' });
      card.term = req.body.term;
      card.definition = req.body.definition;
      card.content_hash = contentHash(card.term, card.definition);
      if (req.body.prune !== false) {
        state.card_audio = state.card_audio.filter((a) => !(a.card_id === card.card_id && a.content_hash !== card.content_hash));
      }
      return res.json({ content_hash: card.content_hash });
    });
    // Same as delete_flashcard_card + ON DELETE CASCADE on flashcard_card_audio.card_id.
    router.post('/card-audio/delete-card', (req, res) => {
      state.card_audio_cards = state.card_audio_cards.filter((c) => c.card_id !== req.body.card_id);
      state.card_audio = state.card_audio.filter((a) => a.card_id !== req.body.card_id);
      res.json({ ok: true });
    });
    router.get('/card-audio/clips', (req, res) => {
      res.json(state.card_audio.map(({ audio, ...rest }) => ({ ...rest, head: audio.toString('latin1', 0, 4) })));
    });
  },
};
