-- Migration: flashcard_card_audio (T-018, pre-rendered card audio for car study)
--
-- One spoken clip per card side and voice, rendered in the browser with Kokoro (kokoro-js) and
-- uploaded by "Prepare car audio". The clip records the card's content_hash (SHA-256 of
-- term|definition) at render time, so a clip whose hash no longer matches the card is outdated.
--
-- Stored as BYTEA in Postgres, not Supabase Storage: the backend only has DATABASE_URL (no Storage
-- keys), clips are small (Ogg Opus 32 kbps mono, ~4 KB per second of speech, typically 8-30 KB),
-- and the database keeps ownership, cascade delete and staleness in one place.
-- Size math (T-018 ticket, Resolution): 1,000 cards x 2 sides ~ 20-60 MB.
--
-- Cleanup:
--   * card deleted (or its set, or the user)  -> ON DELETE CASCADE
--   * card text edited (content_hash changes)  -> trigger flashcard_cards_prune_card_audio
--   * a re-render replaces the clip in place    -> UNIQUE (card_id, side, voice) + upsert

CREATE TABLE IF NOT EXISTS flashcard_card_audio (
  card_id      UUID NOT NULL REFERENCES flashcard_cards(card_id) ON DELETE CASCADE,
  user_id      INT  NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  side         VARCHAR(10) NOT NULL CHECK (side IN ('term', 'definition')),
  voice        VARCHAR(40) NOT NULL,                       -- Kokoro voice id, e.g. af_heart
  content_hash CHAR(64)    NOT NULL,                       -- card content_hash when rendered
  mime         VARCHAR(20) NOT NULL CHECK (mime IN ('audio/ogg', 'audio/mpeg')),
  bytes        INT         NOT NULL CHECK (bytes > 0 AND bytes <= 204800),
  audio        BYTEA       NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (card_id, side, voice)
);

CREATE INDEX IF NOT EXISTS flashcard_card_audio_user ON flashcard_card_audio (user_id);

-- The audio is already compressed: store it out of line without trying pglz on it.
ALTER TABLE flashcard_card_audio ALTER COLUMN audio SET STORAGE EXTERNAL;

-- Only the backend reads this table (it connects as the table owner, which RLS doesn't restrict).
-- RLS with no policies keeps Supabase's public REST API (anon/authenticated roles) out of it.
ALTER TABLE flashcard_card_audio ENABLE ROW LEVEL SECURITY;

-- ─── Cleanup on card edit ─────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION card_audio_prune_on_card_edit()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.content_hash IS DISTINCT FROM OLD.content_hash THEN
    DELETE FROM flashcard_card_audio
     WHERE card_id = NEW.card_id AND content_hash <> NEW.content_hash;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS flashcard_cards_prune_card_audio ON flashcard_cards;
CREATE TRIGGER flashcard_cards_prune_card_audio
  AFTER UPDATE OF content_hash ON flashcard_cards
  FOR EACH ROW EXECUTE FUNCTION card_audio_prune_on_card_edit();

-- ─── Functions (routes/cardAudio.js) ──────────────────────────────────────────

-- Does the user own the set?
CREATE OR REPLACE FUNCTION card_audio_owns_set(p_set_id UUID, p_user_id INT)
RETURNS BOOLEAN AS $$
  SELECT EXISTS (SELECT 1 FROM flashcard_sets WHERE set_id = p_set_id AND user_id = p_user_id);
$$ LANGUAGE sql STABLE;

-- A deck's cards with their clips for one voice: one row per (card, clip), or one row with
-- side NULL for a card without clips. Text is included so the browser can render what's missing.
CREATE OR REPLACE FUNCTION card_audio_deck_status(p_set_id UUID, p_user_id INT, p_voice VARCHAR)
RETURNS TABLE(
  card_id UUID, term TEXT, definition TEXT, content_hash CHAR(64),
  side VARCHAR, clip_hash CHAR(64), mime VARCHAR, bytes INT, created_at TIMESTAMPTZ
) AS $$
  SELECT c.card_id, c.term, c.definition, c.content_hash,
         a.side, a.content_hash, a.mime, a.bytes, a.created_at
    FROM flashcard_cards c
    LEFT JOIN flashcard_card_audio a
           ON a.card_id = c.card_id AND a.voice = p_voice
   WHERE c.set_id = p_set_id AND c.user_id = p_user_id
   ORDER BY c.created_at ASC, c.card_id, a.side;
$$ LANGUAGE sql STABLE;

-- Save (insert or replace) one clip.
-- Returns 'saved', 'not_found' (no such card for this user) or 'stale' (the card's text changed
-- since the clip was rendered: p_content_hash isn't the card's current hash).
CREATE OR REPLACE FUNCTION card_audio_save(
  p_card_id      UUID,
  p_user_id      INT,
  p_side         VARCHAR,
  p_voice        VARCHAR,
  p_content_hash CHAR(64),
  p_mime         VARCHAR,
  p_audio        BYTEA
) RETURNS TEXT AS $$
DECLARE
  v_hash CHAR(64);
BEGIN
  SELECT c.content_hash INTO v_hash
    FROM flashcard_cards c
   WHERE c.card_id = p_card_id AND c.user_id = p_user_id
   FOR SHARE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF v_hash <> p_content_hash THEN RETURN 'stale'; END IF;

  INSERT INTO flashcard_card_audio (card_id, user_id, side, voice, content_hash, mime, bytes, audio, created_at)
  VALUES (p_card_id, p_user_id, p_side, p_voice, p_content_hash, p_mime, octet_length(p_audio), p_audio, now())
  ON CONFLICT (card_id, side, voice) DO UPDATE SET
    content_hash = EXCLUDED.content_hash,
    mime         = EXCLUDED.mime,
    bytes        = EXCLUDED.bytes,
    audio        = EXCLUDED.audio,
    created_at   = now();
  RETURN 'saved';
END;
$$ LANGUAGE plpgsql;

-- One clip's audio (owner only); current = clip hash still matches the card.
CREATE OR REPLACE FUNCTION card_audio_fetch(p_card_id UUID, p_user_id INT, p_side VARCHAR, p_voice VARCHAR)
RETURNS TABLE(mime VARCHAR, bytes INT, content_hash CHAR(64), audio BYTEA, created_at TIMESTAMPTZ, current BOOLEAN) AS $$
  SELECT a.mime, a.bytes, a.content_hash, a.audio, a.created_at, a.content_hash = c.content_hash
    FROM flashcard_card_audio a
    JOIN flashcard_cards c ON c.card_id = a.card_id
   WHERE a.card_id = p_card_id AND a.user_id = p_user_id AND c.user_id = p_user_id
     AND a.side = p_side AND a.voice = p_voice;
$$ LANGUAGE sql STABLE;

-- Delete a deck's clips (all voices when p_voice is NULL). Returns the number deleted.
CREATE OR REPLACE FUNCTION card_audio_delete_set(p_set_id UUID, p_user_id INT, p_voice VARCHAR DEFAULT NULL)
RETURNS INT AS $$
DECLARE
  n INT;
BEGIN
  DELETE FROM flashcard_card_audio a
   USING flashcard_cards c
   WHERE a.card_id = c.card_id AND c.set_id = p_set_id AND c.user_id = p_user_id
     AND a.user_id = p_user_id AND (p_voice IS NULL OR a.voice = p_voice);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$ LANGUAGE plpgsql;

-- The user's total clip count and size (for the storage note in the UI).
CREATE OR REPLACE FUNCTION card_audio_usage(p_user_id INT)
RETURNS TABLE(clips BIGINT, bytes BIGINT) AS $$
  SELECT COUNT(*)::BIGINT, COALESCE(SUM(a.bytes), 0)::BIGINT
    FROM flashcard_card_audio a
   WHERE a.user_id = p_user_id;
$$ LANGUAGE sql STABLE;
