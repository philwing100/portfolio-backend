-- Migration: Google Calendar import cache (T-009, Google -> app).
-- Google is the source of truth; these tables are a per-user cache of the events in the
-- calendars the user chose to show, kept fresh by incremental sync (Google sync tokens).
-- All access goes through the functions below (services/googleCalendarImport.js).

CREATE TABLE IF NOT EXISTS google_calendar_events (
  user_id            INT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  calendar_id        VARCHAR(255) NOT NULL,
  event_id           VARCHAR(1024) NOT NULL,
  summary            TEXT,
  location           TEXT,
  status             VARCHAR(16),
  start_at           TIMESTAMPTZ,          -- timed events (UTC instants)
  end_at             TIMESTAMPTZ,
  start_date         DATE,                 -- all-day events (end_date exclusive, like Google)
  end_date           DATE,
  all_day            BOOLEAN NOT NULL DEFAULT false,
  color              VARCHAR(16),          -- event colour (colorId); NULL = calendar colour
  html_link          TEXT,
  recurring_event_id VARCHAR(1024),
  etag               VARCHAR(255),
  google_updated     TIMESTAMPTZ,
  PRIMARY KEY (user_id, calendar_id, event_id)
);

CREATE INDEX IF NOT EXISTS google_calendar_events_user_start_at
  ON google_calendar_events (user_id, start_at);
CREATE INDEX IF NOT EXISTS google_calendar_events_user_start_date
  ON google_calendar_events (user_id, start_date);

CREATE TABLE IF NOT EXISTS google_calendar_sync_state (
  user_id           INT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  calendar_id       VARCHAR(255) NOT NULL,
  sync_token        TEXT,
  last_full_sync_at TIMESTAMPTZ,           -- window (today-60d .. +365d) was last re-read
  last_synced_at    TIMESTAMPTZ,           -- last successful sync (full or incremental)
  last_attempt_at   TIMESTAMPTZ,           -- last sync attempt (30 s minimum between forced syncs)
  last_error        TEXT,
  error_count       INT NOT NULL DEFAULT 0, -- consecutive failures, for exponential back-off
  backoff_until     TIMESTAMPTZ,
  calendar_summary  TEXT,
  calendar_color    VARCHAR(16),
  is_primary        BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, calendar_id)
);

-- Replace every cached event of one calendar (full sync). p_events: JSON array of rows.
CREATE OR REPLACE FUNCTION replace_google_calendar_events(p_user_id INT, p_calendar_id VARCHAR, p_events JSONB)
RETURNS void AS $$
BEGIN
  DELETE FROM google_calendar_events WHERE user_id = p_user_id AND calendar_id = p_calendar_id;
  PERFORM upsert_google_calendar_events(p_user_id, p_calendar_id, p_events);
END;
$$ LANGUAGE plpgsql;

-- Insert or update events of one calendar (incremental sync). p_events: JSON array of rows.
CREATE OR REPLACE FUNCTION upsert_google_calendar_events(p_user_id INT, p_calendar_id VARCHAR, p_events JSONB)
RETURNS void AS $$
  INSERT INTO google_calendar_events (
    user_id, calendar_id, event_id, summary, location, status, start_at, end_at,
    start_date, end_date, all_day, color, html_link, recurring_event_id, etag, google_updated
  )
  SELECT p_user_id, p_calendar_id, e.event_id, e.summary, e.location, e.status, e.start_at, e.end_at,
         e.start_date, e.end_date, COALESCE(e.all_day, false), e.color, e.html_link,
         e.recurring_event_id, e.etag, e.google_updated
    FROM jsonb_to_recordset(COALESCE(p_events, '[]'::jsonb)) AS e(
      event_id VARCHAR, summary TEXT, location TEXT, status VARCHAR, start_at TIMESTAMPTZ,
      end_at TIMESTAMPTZ, start_date DATE, end_date DATE, all_day BOOLEAN, color VARCHAR,
      html_link TEXT, recurring_event_id VARCHAR, etag VARCHAR, google_updated TIMESTAMPTZ)
  ON CONFLICT (user_id, calendar_id, event_id) DO UPDATE SET
    summary = EXCLUDED.summary, location = EXCLUDED.location, status = EXCLUDED.status,
    start_at = EXCLUDED.start_at, end_at = EXCLUDED.end_at,
    start_date = EXCLUDED.start_date, end_date = EXCLUDED.end_date, all_day = EXCLUDED.all_day,
    color = EXCLUDED.color, html_link = EXCLUDED.html_link,
    recurring_event_id = EXCLUDED.recurring_event_id, etag = EXCLUDED.etag,
    google_updated = EXCLUDED.google_updated;
$$ LANGUAGE sql;

-- Remove events (cancelled in Google, created by the app, or moved out of the window).
CREATE OR REPLACE FUNCTION delete_google_calendar_events(p_user_id INT, p_calendar_id VARCHAR, p_event_ids TEXT[])
RETURNS void AS $$
  DELETE FROM google_calendar_events
   WHERE user_id = p_user_id AND calendar_id = p_calendar_id AND event_id = ANY(p_event_ids);
$$ LANGUAGE sql;

-- Events overlapping a range: timed events by instant, all-day events by date (end exclusive).
CREATE OR REPLACE FUNCTION fetch_google_calendar_events(
  p_user_id INT, p_from TIMESTAMPTZ, p_to TIMESTAMPTZ, p_from_date DATE, p_to_date DATE
) RETURNS SETOF google_calendar_events AS $$
  SELECT * FROM google_calendar_events
   WHERE user_id = p_user_id
     AND (
       (NOT all_day AND start_at < p_to AND end_at > p_from)
       OR (all_day AND start_date < p_to_date AND end_date > p_from_date)
     )
   ORDER BY all_day DESC, start_at, start_date, summary;
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION get_google_calendar_sync_state(p_user_id INT)
RETURNS SETOF google_calendar_sync_state AS $$
  SELECT * FROM google_calendar_sync_state WHERE user_id = p_user_id ORDER BY calendar_id;
$$ LANGUAGE sql;

-- Create or update one calendar's sync state. Only the keys present in p_patch change
-- (a key with JSON null sets the column to NULL, e.g. dropping the sync token after a 410).
CREATE OR REPLACE FUNCTION update_google_calendar_sync_state(p_user_id INT, p_calendar_id VARCHAR, p_patch JSONB)
RETURNS void AS $$
  INSERT INTO google_calendar_sync_state AS s (user_id, calendar_id)
  VALUES (p_user_id, p_calendar_id)
  ON CONFLICT (user_id, calendar_id) DO NOTHING;

  UPDATE google_calendar_sync_state AS s SET
    sync_token        = CASE WHEN p_patch ? 'sync_token'        THEN p_patch->>'sync_token' ELSE s.sync_token END,
    last_full_sync_at = CASE WHEN p_patch ? 'last_full_sync_at' THEN (p_patch->>'last_full_sync_at')::timestamptz ELSE s.last_full_sync_at END,
    last_synced_at    = CASE WHEN p_patch ? 'last_synced_at'    THEN (p_patch->>'last_synced_at')::timestamptz ELSE s.last_synced_at END,
    last_attempt_at   = CASE WHEN p_patch ? 'last_attempt_at'   THEN (p_patch->>'last_attempt_at')::timestamptz ELSE s.last_attempt_at END,
    last_error        = CASE WHEN p_patch ? 'last_error'        THEN p_patch->>'last_error' ELSE s.last_error END,
    error_count       = CASE WHEN p_patch ? 'error_count'       THEN COALESCE((p_patch->>'error_count')::int, 0) ELSE s.error_count END,
    backoff_until     = CASE WHEN p_patch ? 'backoff_until'     THEN (p_patch->>'backoff_until')::timestamptz ELSE s.backoff_until END,
    calendar_summary  = CASE WHEN p_patch ? 'calendar_summary'  THEN p_patch->>'calendar_summary' ELSE s.calendar_summary END,
    calendar_color    = CASE WHEN p_patch ? 'calendar_color'    THEN p_patch->>'calendar_color' ELSE s.calendar_color END,
    is_primary        = CASE WHEN p_patch ? 'is_primary'        THEN COALESCE((p_patch->>'is_primary')::boolean, false) ELSE s.is_primary END
  WHERE s.user_id = p_user_id AND s.calendar_id = p_calendar_id;
$$ LANGUAGE sql;

-- Drop the cached events + sync state of one calendar (deselected / removed in Google),
-- or of every calendar when p_calendar_id is NULL (disconnect).
CREATE OR REPLACE FUNCTION delete_google_calendar_data(p_user_id INT, p_calendar_id VARCHAR DEFAULT NULL)
RETURNS void AS $$
  DELETE FROM google_calendar_events
   WHERE user_id = p_user_id AND (p_calendar_id IS NULL OR calendar_id = p_calendar_id);
  DELETE FROM google_calendar_sync_state
   WHERE user_id = p_user_id AND (p_calendar_id IS NULL OR calendar_id = p_calendar_id);
$$ LANGUAGE sql;
