-- Veynt Pro (beta) database. Stores only what alerts need: email, watched addresses, settings, alert history.
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | active | waitlist | paused
  settings TEXT NOT NULL DEFAULT '{}',
  verify_hash TEXT,                              -- SHA-256 of the email confirmation token
  verify_expires INTEGER,
  manage_nonce TEXT NOT NULL,                    -- rotating this signs the user out of every manage link
  created_at INTEGER NOT NULL,
  verified_at INTEGER,
  last_email_at INTEGER
);
CREATE TABLE IF NOT EXISTS wallets (
  user_id INTEGER NOT NULL,
  address TEXT NOT NULL,                         -- lowercase 0x address
  label TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, address)
);
CREATE TABLE IF NOT EXISTS user_state (
  user_id INTEGER PRIMARY KEY,
  alert_log TEXT NOT NULL DEFAULT '{}',
  rate_history TEXT NOT NULL DEFAULT '{}'
);
-- Shared caches: reserve settings per market, Morpho market lists per address, oracle price samples, run stats
CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rate_limit (
  k TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS users_status ON users(status);
