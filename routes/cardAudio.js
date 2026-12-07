// T-018: pre-rendered card audio (spoken clips of each card side, for car study).
// Clips are rendered in the browser (Kokoro via kokoro-js) and uploaded here one at a time.
// Storage: table flashcard_card_audio (BYTEA), migration 20261208000000_flashcard_card_audio.sql.
//
//   GET    /api/card-audio/sets/:setId?voice=af_heart       deck clip status (what is missing/outdated)
//   DELETE /api/card-audio/sets/:setId[?voice=]              delete a deck's clips
//   GET    /api/card-audio/usage                             the user's clip count + bytes
//   PUT    /api/card-audio/cards/:cardId/:side/:voice?content_hash=<sha256>   upload one clip (raw body)
//   GET    /api/card-audio/cards/:cardId/:side/:voice[?content_hash=]         one clip's audio bytes
//
// Only the owner can read or write clips (anything else is 404).
const express = require('express');
const pool = require('../databaseConnection/database');

const router = express.Router();

const MAX_CLIP_BYTES = 200 * 1024;
const MIME_TYPES = ['audio/ogg', 'audio/mpeg'];
const SIDES = ['term', 'definition'];
const DEFAULT_VOICE = 'af_heart';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VOICE_RE = /^[a-z]{2}_[a-z0-9]{1,30}$/; // Kokoro voice ids: af_heart, bm_george, ...
const HASH_RE = /^[0-9a-f]{64}$/;
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const isVoice = (v) => typeof v === 'string' && VOICE_RE.test(v);

/** True when the bytes look like the declared container (Ogg page / MP3 frame or ID3 tag). */
function looksLike(mime, buf) {
  if (!buf || buf.length < 4) return false;
  if (mime === 'audio/ogg') return buf.toString('latin1', 0, 4) === 'OggS';
  return buf.toString('latin1', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0);
}

const contentMime = (req) => {
  const t = req.is(MIME_TYPES);
  return typeof t === 'string' ? t : null;
};

// ─── Deck status ──────────────────────────────────────────────────────────────

/**
 * GET /sets/:setId?voice=af_heart
 * { set_id, voice, cards: [{ card_id, term, definition, content_hash,
 *   clips: { term|definition: { content_hash, mime, bytes, created_at, current } } }],
 *   summary: { cards, clips_total, clips_current, clips_outdated, clips_missing, bytes },
 *   usage: { clips, bytes } }   (usage = all of the user's clips, every deck and voice)
 */
router.get('/sets/:setId', async (req, res) => {
  try {
    const userId = req.user.id;
    const { setId } = req.params;
    const voice = req.query.voice || DEFAULT_VOICE;
    if (!isUuid(setId)) return res.status(404).json({ message: 'Set not found' });
    if (!isVoice(voice)) return res.status(400).json({ message: 'invalid voice' });

    const { rows: own } = await pool.query('SELECT card_audio_owns_set($1, $2) AS owns', [setId, userId]);
    if (!own[0] || !own[0].owns) return res.status(404).json({ message: 'Set not found' });

    const [{ rows }, { rows: usageRows }] = await Promise.all([
      pool.query('SELECT * FROM card_audio_deck_status($1, $2, $3)', [setId, userId, voice]),
      pool.query('SELECT * FROM card_audio_usage($1)', [userId]),
    ]);

    const cards = [];
    const byId = new Map();
    const summary = { cards: 0, clips_total: 0, clips_current: 0, clips_outdated: 0, clips_missing: 0, bytes: 0 };
    for (const r of rows) {
      let card = byId.get(r.card_id);
      if (!card) {
        card = { card_id: r.card_id, term: r.term, definition: r.definition, content_hash: String(r.content_hash).trim(), clips: {} };
        byId.set(r.card_id, card);
        cards.push(card);
      }
      if (r.side) {
        const clipHash = String(r.clip_hash).trim();
        card.clips[r.side] = {
          content_hash: clipHash, mime: r.mime, bytes: Number(r.bytes), created_at: r.created_at,
          current: clipHash === card.content_hash,
        };
      }
    }
    for (const card of cards) {
      summary.cards += 1;
      for (const side of SIDES) {
        summary.clips_total += 1;
        const clip = card.clips[side];
        if (!clip) summary.clips_missing += 1;
        else {
          summary.bytes += clip.bytes;
          if (clip.current) summary.clips_current += 1;
          else summary.clips_outdated += 1;
        }
      }
    }
    const u = usageRows[0] || { clips: 0, bytes: 0 };
    return res.json({
      success: true,
      data: { set_id: setId, voice, cards, summary, usage: { clips: Number(u.clips), bytes: Number(u.bytes) } },
    });
  } catch (err) {
    console.error('Error fetching card audio status:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/** DELETE /sets/:setId[?voice=] — remove a deck's clips (one voice, or all voices). */
router.delete('/sets/:setId', async (req, res) => {
  try {
    const userId = req.user.id;
    const { setId } = req.params;
    const voice = req.query.voice || null;
    if (!isUuid(setId)) return res.status(404).json({ message: 'Set not found' });
    if (voice !== null && !isVoice(voice)) return res.status(400).json({ message: 'invalid voice' });

    const { rows: own } = await pool.query('SELECT card_audio_owns_set($1, $2) AS owns', [setId, userId]);
    if (!own[0] || !own[0].owns) return res.status(404).json({ message: 'Set not found' });
    const { rows } = await pool.query('SELECT card_audio_delete_set($1, $2, $3) AS deleted', [setId, userId, voice]);
    return res.json({ success: true, data: { deleted: Number(rows[0] ? rows[0].deleted : 0) } });
  } catch (err) {
    console.error('Error deleting card audio:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/** GET /usage — { clips, bytes } over all of the user's clips. */
router.get('/usage', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM card_audio_usage($1)', [req.user.id]);
    const u = rows[0] || { clips: 0, bytes: 0 };
    return res.json({ success: true, data: { clips: Number(u.clips), bytes: Number(u.bytes) } });
  } catch (err) {
    console.error('Error fetching card audio usage:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

// ─── One clip ─────────────────────────────────────────────────────────────────

function clipParams(req, res) {
  const { cardId, side, voice } = req.params;
  if (!isUuid(cardId)) { res.status(404).json({ message: 'Card not found' }); return null; }
  if (!SIDES.includes(side)) { res.status(400).json({ message: 'side must be term or definition' }); return null; }
  if (!isVoice(voice)) { res.status(400).json({ message: 'invalid voice' }); return null; }
  return { cardId, side, voice };
}

// Validate everything that doesn't need the body before reading it.
function checkUpload(req, res, next) {
  if (!clipParams(req, res)) return undefined;
  const hash = String(req.query.content_hash || '').toLowerCase();
  if (!HASH_RE.test(hash)) return res.status(400).json({ message: 'content_hash (sha-256 hex) is required' });
  if (!contentMime(req)) {
    return res.status(415).json({ message: `Content-Type must be one of ${MIME_TYPES.join(', ')}` });
  }
  return next();
}

// Raw body for this route only (the app-wide express.json limit stays as it is).
const rawAudio = express.raw({ type: MIME_TYPES, limit: MAX_CLIP_BYTES });

/**
 * PUT /cards/:cardId/:side/:voice?content_hash=<card content_hash the clip was rendered from>
 * Body: the clip (audio/ogg or audio/mpeg), at most 200 KB.
 * 201 { card_id, side, voice, content_hash, mime, bytes } | 404 not your card | 409 card changed
 */
router.put('/cards/:cardId/:side/:voice', checkUpload, rawAudio, async (req, res) => {
  try {
    const { cardId, side, voice } = req.params;
    const hash = String(req.query.content_hash).toLowerCase();
    const mime = contentMime(req);
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) return res.status(400).json({ message: 'empty body' });
    if (body.length > MAX_CLIP_BYTES) return res.status(413).json({ message: 'clip too large' });
    if (!looksLike(mime, body)) return res.status(400).json({ message: `body is not ${mime}` });

    const { rows } = await pool.query(
      'SELECT card_audio_save($1, $2, $3, $4, $5, $6, $7) AS result',
      [cardId, req.user.id, side, voice, hash, mime, body],
    );
    const result = rows[0] && rows[0].result;
    if (result === 'not_found') return res.status(404).json({ message: 'Card not found' });
    if (result === 'stale') {
      return res.status(409).json({ message: 'The card changed since this clip was rendered', error: 'stale' });
    }
    return res.status(201).json({
      success: true, data: { card_id: cardId, side, voice, content_hash: hash, mime, bytes: body.length },
    });
  } catch (err) {
    console.error('Error saving card audio:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

/**
 * GET /cards/:cardId/:side/:voice[?content_hash=]
 * The clip's bytes with its Content-Type. ETag + If-None-Match. When ?content_hash= matches the
 * stored clip the URL names one rendering, so it is cacheable for a year.
 * Header X-Clip-Current: 1|0 (0 = the card was edited since; re-render).
 */
router.get('/cards/:cardId/:side/:voice', async (req, res) => {
  try {
    const p = clipParams(req, res);
    if (!p) return undefined;
    const { rows } = await pool.query(
      'SELECT * FROM card_audio_fetch($1, $2, $3, $4)',
      [p.cardId, req.user.id, p.side, p.voice],
    );
    const clip = rows[0];
    if (!clip) return res.status(404).json({ message: 'Clip not found' });

    const hash = String(clip.content_hash).trim();
    const etag = `"${hash.slice(0, 16)}-${new Date(clip.created_at).getTime()}"`;
    const pinned = String(req.query.content_hash || '').toLowerCase() === hash;
    res.set({
      'Content-Type': clip.mime,
      ETag: etag,
      'Cache-Control': pinned ? 'private, max-age=31536000, immutable' : 'private, no-cache',
      'X-Content-Hash': hash,
      'X-Clip-Current': clip.current ? '1' : '0',
      'Access-Control-Expose-Headers': 'ETag, X-Content-Hash, X-Clip-Current',
    });
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    return res.status(200).send(Buffer.from(clip.audio));
  } catch (err) {
    console.error('Error fetching card audio:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
});

// Body-parser errors on the upload route (too large, aborted).
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ message: `clip too large (max ${MAX_CLIP_BYTES} bytes)` });
  }
  if (err && err.status && err.status < 500) return res.status(err.status).json({ message: err.message });
  console.error('Card audio error:', err);
  return res.status(500).json({ success: false, error: 'Server error' });
});

module.exports = router;
module.exports.MAX_CLIP_BYTES = MAX_CLIP_BYTES;
