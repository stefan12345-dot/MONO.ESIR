CREATE TABLE IF NOT EXISTS receipt_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  template TEXT NOT NULL DEFAULT 'obican' CHECK (template IN ('obican','linije','istaknut','kompaktan')),
  header TEXT NOT NULL DEFAULT '' CHECK (length(header) <= 300),
  footer TEXT NOT NULL DEFAULT '' CHECK (length(footer) <= 300),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
