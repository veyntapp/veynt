ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN reset_hash TEXT;
ALTER TABLE users ADD COLUMN reset_expires INTEGER;
ALTER TABLE users ADD COLUMN app_settings TEXT NOT NULL DEFAULT '{}';
ALTER TABLE users ADD COLUMN pro_since INTEGER;
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, client TEXT NOT NULL DEFAULT 'web', created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
UPDATE users SET pro_since = verified_at WHERE pro_since IS NULL AND status IN ('active','waitlist','paused');
