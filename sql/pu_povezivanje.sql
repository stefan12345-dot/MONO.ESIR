CREATE TABLE IF NOT EXISTS pu_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  api_key_enc TEXT,
  cert_name TEXT,
  cert_enc TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
