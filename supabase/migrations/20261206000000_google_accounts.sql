-- Migration: google_accounts (shared foundation for T-009 / T-010 Google Calendar sync)
-- One row per user who connected Google Calendar. Tokens are stored ENCRYPTED by the
-- backend (AES-256-GCM, key GOOGLE_TOKEN_KEY); the database never sees plaintext tokens.

CREATE TABLE IF NOT EXISTS google_accounts (
  user_id              INT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  google_sub           VARCHAR(255) NOT NULL,
  email                VARCHAR(255),
  refresh_token_enc    TEXT NOT NULL,
  access_token_enc     TEXT,
  access_token_expires TIMESTAMPTZ,
  scopes               TEXT NOT NULL DEFAULT '',
  status               VARCHAR(16) NOT NULL DEFAULT 'connected', -- connected | revoked
  settings             JSONB NOT NULL DEFAULT '{}'::jsonb,       -- { import: {...}, export: {...} }
  connected_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Insert or replace the tokens after a (re)connect. Keeps existing settings.
-- A NULL refresh token keeps the stored one (Google omits it on some re-consents).
CREATE OR REPLACE FUNCTION upsert_google_account(
  p_user_id              INT,
  p_google_sub           VARCHAR,
  p_email                VARCHAR,
  p_refresh_token_enc    TEXT,
  p_access_token_enc     TEXT,
  p_access_token_expires TIMESTAMPTZ,
  p_scopes               TEXT
) RETURNS void AS $$
BEGIN
  INSERT INTO google_accounts (
    user_id, google_sub, email, refresh_token_enc, access_token_enc,
    access_token_expires, scopes, status, connected_at, updated_at
  ) VALUES (
    p_user_id, p_google_sub, p_email, p_refresh_token_enc, p_access_token_enc,
    p_access_token_expires, p_scopes, 'connected', now(), now()
  )
  ON CONFLICT (user_id) DO UPDATE SET
    google_sub           = EXCLUDED.google_sub,
    email                = EXCLUDED.email,
    refresh_token_enc    = COALESCE(EXCLUDED.refresh_token_enc, google_accounts.refresh_token_enc),
    access_token_enc     = EXCLUDED.access_token_enc,
    access_token_expires = EXCLUDED.access_token_expires,
    scopes               = EXCLUDED.scopes,
    status               = 'connected',
    connected_at         = now(),
    updated_at           = now();
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION get_google_account(p_user_id INT)
RETURNS SETOF google_accounts AS $$
  SELECT * FROM google_accounts WHERE user_id = p_user_id;
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION update_google_access_token(
  p_user_id INT, p_access_token_enc TEXT, p_access_token_expires TIMESTAMPTZ
) RETURNS void AS $$
  UPDATE google_accounts
     SET access_token_enc = p_access_token_enc,
         access_token_expires = p_access_token_expires,
         updated_at = now()
   WHERE user_id = p_user_id;
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION set_google_account_status(p_user_id INT, p_status VARCHAR)
RETURNS void AS $$
  UPDATE google_accounts SET status = p_status, updated_at = now() WHERE user_id = p_user_id;
$$ LANGUAGE sql;

-- Shallow-merge p_value into settings[p_section]; returns the new settings.
CREATE OR REPLACE FUNCTION update_google_settings(p_user_id INT, p_section VARCHAR, p_value JSONB)
RETURNS JSONB AS $$
  UPDATE google_accounts
     SET settings = jsonb_set(
           settings, ARRAY[p_section],
           COALESCE(settings -> p_section, '{}'::jsonb) || p_value, true),
         updated_at = now()
   WHERE user_id = p_user_id
  RETURNING settings;
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION delete_google_account(p_user_id INT)
RETURNS void AS $$
  DELETE FROM google_accounts WHERE user_id = p_user_id;
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION get_user_by_id(p_user_id INT)
RETURNS SETOF users AS $$
  SELECT * FROM users WHERE user_id = p_user_id;
$$ LANGUAGE sql;
