CREATE TABLE IF NOT EXISTS rate_samples (market TEXT NOT NULL, asset TEXT NOT NULL, at INTEGER NOT NULL, symbol TEXT, borrow_apy REAL, supply_apy REAL, PRIMARY KEY (market, asset, at));
CREATE INDEX IF NOT EXISTS rate_samples_at ON rate_samples(at);
CREATE TABLE IF NOT EXISTS position_samples (user_id INTEGER NOT NULL, position_key TEXT NOT NULL, at INTEGER NOT NULL, health_factor REAL, collateral_usd REAL, debt_usd REAL, interest_per_day_usd REAL, PRIMARY KEY (user_id, position_key, at));
CREATE INDEX IF NOT EXISTS position_samples_at ON position_samples(at);
