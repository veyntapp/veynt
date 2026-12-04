# Veynt API (accounts + Pro email alerts)

A Cloudflare Worker at api.veynt.app. It runs Veynt accounts (email + password) for veynt.app and the extension, saves each account's wallets and shared settings, and watches the positions of users who turn on email alerts every 5 minutes:

- **24/7 alerts:** health factor warning and danger levels, borrow rate spikes.
- **Predictive:** time to liquidation at the last hour's price trend, market price vs the protocol's price feed, interest drift.
- **Risk events:** liquidation threshold or LTV cuts on collateral, paused or frozen markets.

It reuses the extension's own code in `../lib` for every on-chain read and all of the risk math. Wallets are read in batched Multicall3 calls, a few per chain per run.

## Pieces

| | |
| --- | --- |
| `src/index.js` | API: accounts (`/api/auth/*`, `/api/account`), `/api/ask`, email confirm, Pro manage links, pause, and the cron entry |
| `src/plans.js` | Plans and entitlements (wallet limits, alert kinds, AI questions per day, switches for features not built yet) |
| `src/ai.js` | Veynt Intelligence (`POST /api/ask`): reads the account's positions on-chain, runs Veynt's calculations as tools (including the Borrow Optimizer), and has Claude (Anthropic API) explain them |
| `src/auth.js` | Password hashing (PBKDF2-SHA256, 100k rounds), sessions, synced settings validation |
| `src/monitor.js` | The 5-minute check and alert decisions |
| `src/optimizer.js` | Borrow Optimizer data (`POST /api/optimizer`): Aave V3 and Spark reserve catalogue (rates, cash, caps, LT/LTV, cached 15 min), listed Morpho markets for the requested pairs (registry list cached 6 h, state read on-chain), 7-day averages from history. Takes markets and token contracts only, never wallet addresses |
| `src/history.js` | Hourly history: borrow rates for every Aave V3 and Spark reserve (and Morpho markets in use), position samples for accounts with email alerts; `GET /api/rates`, `GET /api/history`; 90-day retention |
| `src/email.js` | Resend API and email templates |
| `src/util.js` | Signed manage links, rate limits, D1 helpers |
| `schema.sql` | D1 tables for a fresh install |
| `migrations/0002_accounts.sql` | Adds accounts to a database created before them (run once) |
| `migrations/0003_history.sql` | Adds the history tables (`rate_samples`, `position_samples`) to an existing database (run once). Until it runs, the Worker skips sampling and `/api/rates` and `/api/history` answer 503 `history_off` |
| `wrangler.toml` | Production config; `wrangler.test.toml` points everything at local mocks |

Passwords are stored only as salted PBKDF2 hashes. Session, confirmation and reset tokens are stored only as SHA-256 hashes; sessions last 60 days from last use, and a password change or reset ends the other sessions. Sign-in is rate-limited per IP and per email. RPC links never reach the server. Manage links in emails are signed (HMAC with `TOKEN_SECRET`), not stored. The beta cap (`BETA_MAX_USERS`) turns extra signups into a waitlist, and open seats are filled automatically.

## Deploy

1. Cloudflare **Workers Paid** plan is needed: the free plan allows 10 ms of CPU per cron run.
2. Create the D1 database `veynt-pro` and run `schema.sql` (fresh install). On an existing database, run each migration in `migrations/` once, in order, that it hasn't had yet.
3. `npx wrangler deploy` (or paste `dist/veynt-pro-worker.js` into a dashboard Worker, then add a D1 binding named `DB`, a cron trigger `*/5 * * * *` and the custom domain `api.veynt.app`).
4. Secrets: `TOKEN_SECRET` (random, 32+ characters), `RESEND_API_KEY` (Resend, with veynt.app verified as a sending domain) and, for Ask Veynt, `ANTHROPIC_API_KEY` (Claude Console; set a monthly spend limit there). Optional variable `AI_MODEL` (default `claude-haiku-5-5`).
5. Optional secrets for steadier reads: `RPC_ETHEREUM`, `RPC_ARBITRUM`, `RPC_BASE`, `RPC_OPTIMISM`, `RPC_POLYGON`.

Check `https://api.veynt.app/api/health` after the first run.

## Test locally

```sh
npx wrangler d1 execute veynt-pro --local --config wrangler.test.toml --file=schema.sql
npx wrangler dev --config wrangler.test.toml --test-scheduled
```

With the mock chain and mock Morpho, DefiLlama and Resend servers running, the end-to-end suites cover sign-up, log-in, sessions, password change and reset, account sync, email alerts on/off, beta Pro users from before accounts, rate limits, CORS, the waitlist, pause and delete.
