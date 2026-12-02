# Veynt Pro (beta) server

A Cloudflare Worker that watches subscribers' Aave V3, Spark and Morpho positions every 5 minutes and emails alerts:

- **24/7 alerts:** health factor warning and danger levels, borrow rate spikes.
- **Predictive:** time to liquidation at the last hour's price trend, market price vs the protocol's price feed, interest drift.
- **Risk events:** liquidation threshold or LTV cuts on collateral, paused or frozen markets.

It reuses the extension's own code in `../lib` for every on-chain read and all of the risk math. Wallets are read in batched Multicall3 calls, a few per chain per run.

## Pieces

| | |
| --- | --- |
| `src/index.js` | API for veynt.app/pro (signup, confirm, manage, pause, delete) and the cron entry |
| `src/monitor.js` | The 5-minute check and alert decisions |
| `src/email.js` | Resend API and email templates |
| `src/util.js` | Signed manage links, rate limits, D1 helpers |
| `schema.sql` | D1 tables |
| `wrangler.toml` | Production config; `wrangler.test.toml` points everything at local mocks |

Manage links are signed (HMAC with `TOKEN_SECRET`), not stored. Confirmation tokens are stored only as SHA-256 hashes. The beta cap (`BETA_MAX_USERS`) turns extra signups into a waitlist, and open seats are filled automatically.

## Deploy

1. Cloudflare **Workers Paid** plan is needed: the free plan allows 10 ms of CPU per cron run.
2. Create the D1 database `veynt-pro` and run `schema.sql`.
3. `npx wrangler deploy` (or paste `dist/veynt-pro-worker.js` into a dashboard Worker, then add a D1 binding named `DB`, a cron trigger `*/5 * * * *` and the custom domain `api.veynt.app`).
4. Secrets: `TOKEN_SECRET` (random, 32+ characters) and `RESEND_API_KEY` (Resend, with veynt.app verified as a sending domain).
5. Optional secrets for steadier reads: `RPC_ETHEREUM`, `RPC_ARBITRUM`, `RPC_BASE`, `RPC_OPTIMISM`, `RPC_POLYGON`.

Check `https://api.veynt.app/api/health` after the first run.

## Test locally

```sh
npx wrangler d1 execute veynt-pro --local --config wrangler.test.toml --file=schema.sql
npx wrangler dev --config wrangler.test.toml --test-scheduled
```

With the mock chain and mock Morpho, DefiLlama and Resend servers running, the end-to-end suite covers signup, confirmation, alert emails, the waitlist, pause and delete.
