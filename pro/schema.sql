-- Veynt database: accounts (email + password), watched addresses, settings, Pro alert history.
-- Fresh installs run this file; existing Pro beta databases run migrations/0002_accounts.sql instead.
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'off',          -- email alerts: off | pending (old Pro signup) | active | waitlist | paused
  settings TEXT NOT NULL DEFAULT '{}',
  verify_hash TEXT,                              -- SHA-256 of the email confirmation token
  verify_expires INTEGER,
  manage_nonce TEXT NOT NULL,                    -- rotating this signs the user out of every manage link
  created_at INTEGER NOT NULL,
  verified_at INTEGER,
  last_email_at INTEGER,
  password_hash TEXT,
  reset_hash TEXT,
  reset_expires INTEGER,
  app_settings TEXT NOT NULL DEFAULT '{}',
  pro_since INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  client TEXT NOT NULL DEFAULT 'web',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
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
-- Hourly history, kept 90 days: borrow and supply APY per reserve (Aave V3, Spark, and Morpho markets in use),
-- and health factor, collateral, debt and interest per day for positions watched with email alerts
CREATE TABLE IF NOT EXISTS rate_samples (
  market TEXT NOT NULL,
  asset TEXT NOT NULL,
  at INTEGER NOT NULL,
  symbol TEXT,
  borrow_apy REAL,
  supply_apy REAL,
  PRIMARY KEY (market, asset, at)
);
CREATE INDEX IF NOT EXISTS rate_samples_at ON rate_samples(at);
CREATE TABLE IF NOT EXISTS position_samples (
  user_id INTEGER NOT NULL,
  position_key TEXT NOT NULL,
  at INTEGER NOT NULL,
  health_factor REAL,
  collateral_usd REAL,
  debt_usd REAL,
  interest_per_day_usd REAL,
  PRIMARY KEY (user_id, position_key, at)
);
CREATE INDEX IF NOT EXISTS position_samples_at ON position_samples(at);
