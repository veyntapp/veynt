# Veynt implementation roadmap

This roadmap follows `VEYNT_PRODUCT_AUDIT.md`. Complexity scale: **S** is under a day, **M** is 1–3 days, **L** is a week or more. "Owner decision" marks items that need a choice, a key or an account from you before they can be built.

## Guiding rules

- Build on what exists:
  - vanilla ES modules and no build step on the site
  - the Cloudflare Worker + D1 backend
  - `lib/` shared by the extension, dashboard and server
- All financial math lives in `lib/` as pure, unit-tested functions. The UI and the future AI assistant only call those functions.
- Anything that isn't the protocol's own number is labelled as an estimate on screen.
- No new runtime dependencies unless a feature can't reasonably be built without one.

## The five highest-impact improvements (no architecture changes)

| # | Improvement | Why it matters | Complexity |
| --- | --- | --- | --- |
| 1 | **Portfolio math library** (`lib/portfolio.js`): aggregation, interest per day/7d/30d/year at current rates, weighted borrow APY, exposure by asset and asset group, protocol/chain counts | Answers "how much do I owe, and what does it cost me" from one tested source. The AI assistant and server reuse it later | M |
| 2 | **Dashboard Overview v2 + Positions view**: new summary tiles, exposure bars, filters (protocol, network, wallet, collateral asset, borrowed asset, risk) and sorting (debt, collateral, health factor, APY, daily interest), richer position cards (assets with quantities, liquidation threshold, daily interest, "as of") | Turns the dashboard into the borrowing-first view in the brief | M |
| 3 | **Risk Center: portfolio stress test** (`lib/stress.js` + dashboard view): ETH/BTC/other/stable shocks, presets and custom values, per-position results with protocol-specific thresholds, liquidatable list, which breaks first, repay/add to restore a target, side-by-side comparison of scenarios | The strongest differentiator in the brief, built on the per-position model Veynt already has | M–L |
| 4 | **Honest liquidation prices**: say "if other prices hold" whenever a single-asset liquidation price isn't the whole story (several collateral assets, or volatile debt), and mark eMode-scaled thresholds as estimates. Applies to the dashboard, popup, desktop notifications and emails | Required by the brief's calculation rules. Avoids implying an exact price when there isn't one | S |
| 5 | **Monitoring transparency**: carry over the last good reading of a position when its market can't be read this round (marked stale, with its time, and counted separately in totals); check time, interval and data source in alert emails; daily cleanup of expired sessions, rate-limit rows and orphaned address caches | Today a failed RPC makes positions vanish and totals drop silently. The brief requires stale data to be visible. The cleanup closes a retention gap found in the audit | M |

These five are Phase 1 below and are being built first (see `VEYNT_CHANGELOG.md`).

## Phase 1: Core borrowing dashboard (now)

### 1.1 Portfolio math (`lib/portfolio.js`), **M**

- **Components:** new `lib/portfolio.js`, `tests/run-tests.mjs`, the site copy in `site/js/veynt/`.
- **Functions:**
  - `positionInterest(p)`: USD per day at current rates, from each borrowed asset: `borrowedUsd × ((1 + APY)^(1/365) − 1)`.
  - `portfolioSummary(positions)`:
    - totals: collateral, debt, net
    - counts: positions, protocols, chains, wallets
    - interest per day, 7d, 30d and year
    - debt-weighted average APY
    - lowest health factor
    - positions without USD values
    - stale positions
  - `exposure(positions)`:
    - collateral and debt by asset symbol
    - grouping into ETH-like, BTC-like, stablecoins and other (`assetGroup(symbol)`)
- **Acceptance criteria:**
  - Totals equal the sum of position values from one check (one timestamp).
  - Positions without USD values are excluded from USD totals and counted separately.
  - Interest per day at 10% APY on $100,000 is $26.12 (unit-tested).
  - The weighted APY of $1,000 at 5% and $3,000 at 9% is 8% (unit-tested).
  - The same address can't be counted twice. The server already enforces unique addresses, and the function also de-duplicates by wallet + market.

### 1.2 Dashboard Overview v2 and Positions view, **M**

- **Components:** `site/app/index.html`, `site/app/app.css`, `site/js/dashboard.js`.
- **Overview tiles:**
  - Collateral, Debt, Net
  - Interest per day (7d and 30d underneath)
  - Avg borrow APY
  - Lowest health factor
  - Positions (protocols · chains · wallets)
- **Exposure:** a bar per asset for collateral and for debt.
- **Positions toolbar:**
  - view: by wallet or all positions
  - filters: protocol, network, wallet, collateral asset, borrowed asset, risk level
  - sort: highest debt, highest collateral, lowest health factor, highest APY, highest daily interest
  - Filters and sort are kept in the URL hash so a view can be bookmarked.
- **Position card additions:**
  - collateral and borrowed assets with quantities
  - liquidation threshold (Aave) or LLTV (Morpho)
  - interest per day
  - "as of" time
  - stale badge
- **Acceptance criteria:**
  - Every filter combination shows the right positions.
  - Sorting is stable, and positions without debt sort last for health factor.
  - The layout works at 360px with no horizontal scroll.
  - No new network calls: everything is computed from the latest check.

### 1.3 Risk Center: portfolio stress test, **M–L**

- **Components:** new `lib/stress.js` + tests, and a Risk Center view in the dashboard.
- **Engine** (`applyScenario(position, shocks)`):
  - Shocks are per asset group (`eth`, `btc`, `stable`, `other`) plus optional per-symbol overrides, in %.
  - **Aave/Spark:** recompute weighted collateral with each asset's (k-scaled) liquidation threshold, and debt with debt-asset prices shocked too. Borrowed ETH going up raises debt.
  - **Morpho:** health = LLTV × collateral value / debt value with both legs shocked, which matches Morpho's oracle ratio.
  - Output:
    - new health factor, collateral, debt and level
    - liquidatable yes/no
    - repay or add needed to restore the target health factor (largest debt / largest collateral)
- **Which breaks first:** `breakingPoint(position, direction)` finds the uniform crypto move (stables fixed) at which health factor reaches 1, by bisection. Positions are ranked by it.
- **Presets:**
  - ETH −5/−10/−20/−30%
  - BTC −5/−10/−20/−30%
  - All crypto −20%
  - Stablecoin depeg −5% (on collateral and debt sides)
  - ETH +20% (for ETH debt)
- **Custom:** custom per-group values and a comparison table of up to 4 scenarios side by side.
- **Acceptance criteria:**
  - At 0% shock, each position's health factor equals the one Veynt shows (within 0.5% for eMode estimates; exact otherwise).
  - Unit tests cover single-collateral Aave, multi-collateral Aave, volatile debt, Morpho, and stable depeg on the debt side.
  - Every number on the view carries "estimate at current oracle prices".
  - Results recompute instantly with no network calls.

### 1.4 Honest liquidation prices, **S**

- **Components:** `lib/risk.js` (`liq.othersMove` flag), `lib/check.js`, `pro/src/monitor.js`, `popup/popup.js`, `site/js/dashboard.js`.
- **Rule:** if the position has another volatile collateral asset or volatile debt, the liquidation price text says "if other prices hold". If the position's thresholds were scaled to match the protocol (eMode, `k` ≠ 1), the details panel notes "thresholds estimated from the protocol's total".
- **Acceptance criteria:**
  - Single-collateral, stablecoin-debt positions keep the short text.
  - All others show the qualifier in all four surfaces.

### 1.5 Monitoring transparency and retention, **M**

- **Components:** `lib/check.js` (accepts `previous` results), `background.js`, `site/js/dashboard.js`, `pro/src/email.js`, `pro/src/monitor.js`, `pro/src/index.js` (cron cleanup).
- **Stale carry-over:**
  - When a market can't be read, the previous reading of a position on that market is kept with `stale: true` and `asOf`.
  - Shown with a "last read N min ago" badge and counted in totals with a "includes N stale" note.
  - Dropped after 24 hours.
- **Emails:**
  - Every alert email ends with "Checked at HH:MM UTC · Veynt checks every 5 minutes, not continuously · Data: on-chain through public RPCs; prices from protocol oracles and DefiLlama".
  - The alert title shows which position triggered it (already there).
- **Cleanup:** once a day in the cron, delete:
  - sessions past `expires_at`
  - `rate_limit` rows past `reset_at`
  - `kv` `mor:` rows for addresses no longer in any account
- **Acceptance criteria:**
  - Simulated RPC failure keeps the position visible as stale, and totals say so.
  - The email shows the check time.
  - The cleanup is covered by an API test.

## Phase 2: Intelligence

| Feature | Components | Dependencies | Complexity | Acceptance criteria |
| --- | --- | --- | --- | --- |
| **Rate and health history** | D1 tables `rate_samples (market, asset, ts, apy)` and `position_samples (user_id, position_key, ts, hf, coll, debt)`, written by the cron. Retention 90 days. API `GET /api/history`. Dashboard charts (hand-drawn SVG; Lightweight Charts only if needed) | 1.1. D1 migration (owner runs it). Pro-only for position samples (server only watches Pro users) | M–L | 24h/7d/30d average APY per borrowed asset. HF and APR charts per position. Deleted with the account |
| **Accrued interest** | From `position_samples`: debt growth not explained by repay/borrow events (approximate), or exact via aToken/debt-token index deltas | History table | M | Labelled estimate. Matches index-based calculation on test data |
| **Borrow Optimizer (read-only)** ✅ built 2026-12-04 | `lib/markets.js`: Aave reserves (rates, liquidity, LT, caps) from on-chain; Morpho markets (rate, LLTV, liquidity, oracle) from Morpho's API. Comparison for the same collateral/loan pair | Market catalogue cached server-side (cron, every 15 min) | L | Shows APY gap, $ per year at current debt, LLTV difference, available liquidity vs your debt, oracle type, gas estimate placeholder. Never says "move". Labelled "not a recommendation" |
| **Concentration analysis** | `exposure()` + thresholds (e.g. over 70% of collateral in one asset group) | 1.1 | S | Shown in Risk Center and available to alerts |
| **Advanced alerts** | `positionChecks`: HF deterioration (drop of X in 1 h/24 h), collateral price drop X%, utilization above Y%, liquidity below your debt, concentration. Portfolio digest email ("2 positions approaching liquidation, borrowing cost up 12% in 24 h") | History for 24 h comparisons | M | Each alert includes check time, source, position, severity, reason and values. Repeat windows prevent spam |
| **Veynt Intelligence (AI)** | Worker endpoint `POST /api/ask`: retrieves the user's latest positions, exposes `portfolioSummary`, `applyScenario`, `toReachTarget`, `exposure` and optimizer results as tools. The model explains tool outputs; every figure cites its timestamp. Dashboard chat panel | **Owner decision:** model provider and API key (stored as a Worker secret), spending cap, privacy page update (the provider receives position data). Plan entitlement | L | Answers the example questions using tool outputs only. Refuses to invent numbers. Separates facts, estimates and suggestions. Never claims to execute |

## Phase 3: Expansion

| Feature | Notes | Complexity |
| --- | --- | --- |
| **Protocol adapter interface** | Formalise `{ id, chains, discover(wallet), read(wallet, markets), model(position), stressRules }`, and move Aave/Spark and Morpho behind it. Unit tests per adapter | M |
| **Compound III, Fluid, Euler v2** | One adapter each, behind feature flags until validated against the protocols' own UIs | L each |
| **More chains** (e.g. Avalanche, Gnosis, Scroll, Linea for Aave; Unichain and others for Morpho) | Address book entries + RPC fallbacks + tests | S–M each |
| **Discord webhooks** | User pastes a webhook URL (validated to `discord.com/api/webhooks/…`, stored server-side). No Veynt key needed | S |
| **Telegram** | **Owner decision:** create a bot with @BotFather and set `TELEGRAM_BOT_TOKEN` as a Worker secret. Link flow via a one-time code | M |
| **Generic webhooks** | Signed JSON (HMAC with a per-user secret), retries with backoff | M |
| **Web push** | VAPID keys (owner sets them as secrets) and a service worker on veynt.app | M |
| **API access** | Per-user API keys (hashed), read-only endpoints, rate limits per plan | M |
| **Institutional** | Teams/orgs, roles, shared wallet lists, CSV/PDF reports. See the B2B discussion | L |

## Phase 4: Advanced management (not before a security review)

Automated strategies, transaction building, migration and execution. Every transaction must:
- be built for the user to review and sign in their own wallet
- be simulated first (e.g. Tenderly or eth_call)
- never be sent without explicit approval

Veynt would stop being purely read-only, which changes the extension's store listing, the privacy policy and the security model. This needs its own threat model before any code.

## Owner decisions needed

1. **Preview without an account:**
   - The brief asks for a read-only preview of a wallet before signing up.
   - On 2026-12-03 you chose to put the dashboard and calculator behind login.
   - Option: a limited preview on the home page (totals + lowest health factor, no details, no saving). It runs in the browser, so the address never reaches Veynt.
   - Waiting on your call.
2. **Plans and prices:**
   - Today: Free (2 wallets) and Pro (10 wallets, free beta).
   - The brief suggests Free / Pro $12 / Premium $29 / Whale $79, with unlimited wallets on Pro.
   - Recommendation: add an `entitlements` map (features and limits per plan) on the server now, and decide tiers and the payment provider (Stripe is the usual choice) before building billing.
3. **AI provider and key** for Veynt Intelligence, plus a spending limit.
4. **Telegram bot token, VAPID keys** (when those channels are built).
5. **Server plan:** the Workers paid plan is needed once Pro users × wallets grows (subrequest limits).
6. **D1 migrations** for history tables (you run them, as with `0002_accounts.sql`).
