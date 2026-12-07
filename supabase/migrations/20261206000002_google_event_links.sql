-- Migration: google_event_links (T-010, scheduled tasks -> Google Calendar export)
--
-- One row per exported dashboard item: which Google event mirrors it, in which calendar (the
-- "Portfolio tasks" calendar the app created, id in google_accounts.settings.export.calendarId),
-- which day list object it was stored under, and a hash of the event fields last pushed
-- (pushed_hash) plus Google's etag/updated of the event as last seen. The export service diffs
-- the stored lists against these rows to decide what to create / patch / delete, and uses
-- pushed_hash + etag to tell app-side from Google-side changes when pulling.

CREATE TABLE IF NOT EXISTS google_event_links (
  user_id        INT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  item_id        VARCHAR(64) NOT NULL,           -- the dashboard item's itemId (UUID)
  calendar_id    TEXT NOT NULL,
  event_id       TEXT NOT NULL,
  list_date      DATE NOT NULL,                  -- date of the day list object holding the item
  pushed_hash    VARCHAR(64) NOT NULL,           -- sha256 of the exported event fields
  etag           TEXT,
  google_updated TIMESTAMPTZ,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, item_id),
  UNIQUE (user_id, event_id)
);

CREATE INDEX IF NOT EXISTS google_event_links_user_date ON google_event_links (user_id, list_date);

-- All links of a user (list_date as text so the driver doesn't shift it by the server's time zone).
CREATE OR REPLACE FUNCTION get_google_event_links(p_user_id INT)
RETURNS TABLE(
  item_id VARCHAR, calendar_id TEXT, event_id TEXT, list_date TEXT,
  pushed_hash VARCHAR, etag TEXT, google_updated TIMESTAMPTZ, last_synced_at TIMESTAMPTZ
) AS $$
  SELECT l.item_id, l.calendar_id, l.event_id, to_char(l.list_date, 'YYYY-MM-DD'),
         l.pushed_hash, l.etag, l.google_updated, l.last_synced_at
    FROM google_event_links l
   WHERE l.user_id = p_user_id;
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION upsert_google_event_link(
  p_user_id        INT,
  p_item_id        VARCHAR,
  p_calendar_id    TEXT,
  p_event_id       TEXT,
  p_list_date      DATE,
  p_pushed_hash    VARCHAR,
  p_etag           TEXT,
  p_google_updated TIMESTAMPTZ
) RETURNS void AS $$
BEGIN
  -- An event id belongs to one item: drop a stale link that still claims it.
  DELETE FROM google_event_links
   WHERE user_id = p_user_id AND event_id = p_event_id AND item_id <> p_item_id;

  INSERT INTO google_event_links (
    user_id, item_id, calendar_id, event_id, list_date, pushed_hash, etag, google_updated, last_synced_at
  ) VALUES (
    p_user_id, p_item_id, p_calendar_id, p_event_id, p_list_date, p_pushed_hash, p_etag, p_google_updated, now()
  )
  ON CONFLICT (user_id, item_id) DO UPDATE SET
    calendar_id    = EXCLUDED.calendar_id,
    event_id       = EXCLUDED.event_id,
    list_date      = EXCLUDED.list_date,
    pushed_hash    = EXCLUDED.pushed_hash,
    etag           = EXCLUDED.etag,
    google_updated = EXCLUDED.google_updated,
    last_synced_at = now();
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION delete_google_event_link(p_user_id INT, p_item_id VARCHAR)
RETURNS void AS $$
  DELETE FROM google_event_links WHERE user_id = p_user_id AND item_id = p_item_id;
$$ LANGUAGE sql;

-- Disconnect / export calendar removed or re-created: forget every link (Google data untouched).
CREATE OR REPLACE FUNCTION delete_google_event_links(p_user_id INT)
RETURNS void AS $$
  DELETE FROM google_event_links WHERE user_id = p_user_id;
$$ LANGUAGE sql;

-- Day list objects of one page in a date range (inclusive), for the export reconcile.
CREATE OR REPLACE FUNCTION fetch_lists_by_date_range(
  p_user_id     INT,
  p_parent_page VARCHAR,
  p_from        DATE,
  p_to          DATE
) RETURNS TABLE(list_date TEXT, lists_json JSONB, list_timestamp TIMESTAMP) AS $$
  SELECT to_char(l.list_date, 'YYYY-MM-DD'), l.lists_json, l.list_timestamp
    FROM lists l
   WHERE l.user_id = p_user_id
     AND l.parent_page = p_parent_page
     AND l.list_date BETWEEN p_from AND p_to
   ORDER BY l.list_date;
$$ LANGUAGE sql;
