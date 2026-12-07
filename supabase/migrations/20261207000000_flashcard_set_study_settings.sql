-- T-017: per-deck study settings.
--
-- study_settings is a small JSON object of per-deck study options. Keys so far:
--   prompt_side: 'term' | 'definition'   which side is shown/read first; missing = the user's
--                                         global default ("Start with side" in Study settings)
-- Validation of keys/values happens in routes/flashcards.js. Keys this version doesn't know are
-- kept when others are updated, so later settings don't need another migration.
--
-- Functions that return SETOF flashcard_sets (create/update/move/fetch_flashcard_set_meta) pick up
-- the new column automatically. List and card-session functions with their own column lists are
-- left as they are; the routes attach each deck's settings using
-- fetch_flashcard_set_study_settings below.

ALTER TABLE flashcard_sets
  ADD COLUMN IF NOT EXISTS study_settings JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Merge p_patch into a deck's study_settings. A key set to JSON null is removed (back to the
-- default); keys not in p_patch are kept. Returns the updated row (none if not found/not owned).
CREATE OR REPLACE FUNCTION update_flashcard_set_study_settings(
  p_set_id  UUID,
  p_user_id INT,
  p_patch   JSONB
) RETURNS SETOF flashcard_sets AS $$
BEGIN
  RETURN QUERY
  UPDATE flashcard_sets
     SET study_settings = jsonb_strip_nulls(study_settings || COALESCE(p_patch, '{}'::jsonb))
   WHERE set_id = p_set_id AND user_id = p_user_id
  RETURNING *;
END;
$$ LANGUAGE plpgsql;

-- set_id -> study_settings for all of a user's decks.
CREATE OR REPLACE FUNCTION fetch_flashcard_set_study_settings(
  p_user_id INT
) RETURNS TABLE(set_id UUID, study_settings JSONB) AS $$
  SELECT s.set_id, s.study_settings
  FROM   flashcard_sets s
  WHERE  s.user_id = p_user_id;
$$ LANGUAGE sql STABLE;
