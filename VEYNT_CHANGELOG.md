# Veynt changelog

The newest entry is at the top. Each entry lists what changed, where, how it was verified, and what is still open.

## 2026-12-04 — Borrow Optimizer (Phase 2)

A read-only comparison of other lending markets for each asset you borrow. It lays out numbers and limits; it never says "move".

### What it compares (`lib/optimizer.js`, new, pure)

- For each borrowed asset: other Aave V3 and Spark markets that lend the same asset, on the same chain (same token contract) and on other chains (same asset family, e.g. USDC, USDC.e, USDbC), plus listed Morpho markets on the same chain with the same loan token and one of your collateral tokens.
- Per market:
  - borrow APY now and its 7-day average (from the stored history, once there are 24 or more samples)
  - the yearly difference at your current debt, on today's rate and on the 7-day averages
  - your health factor there: your collateral at that market's liquidation thresholds (Aave/Spark) or LLTV (Morpho, which counts one collateral only)
  - whether the loan would be over the max LTV there
  - how much can be borrowed there (cash in the pool, capped by the borrow cap), and whether it covers your debt
- Caveats on each row:
  - collateral not accepted there
  - isolated collateral, and siloed borrowing
  - a bridged version of the asset
  - limited by the borrow cap
  - only one collateral counts (Morpho)
- Ordering: markets that could take the loan as it is come first, biggest yearly difference first. The best market must have enough available, stay within the max LTV, and keep a health factor of 1.1 or more.

### Server

- `POST /api/optimizer` (signed-in users, 60 an hour):
  - Takes the borrowed and collateral token contracts (`optimizerRequest()`), never wallet addresses or amounts.
  - Returns only the matching catalogue rows.
- Aave V3 and Spark catalogue (`loadMarketCatalogue` in `lib/reserves.js`):
  - Reads oracle price, pool cash and total debt per reserve.
  - Reads reserve flags (borrowing enabled, isolation, siloed, borrow and supply caps, debt ceiling). These are now parsed by `parseReserveData`.
  - Cached 15 minutes. A market that can't be read keeps its last copy.
- Morpho: the registry's listed markets per chain from `GET /v0/blue/markets` (paginated, cached 6 hours, idle markets skipped); live state (APY, cash, LLTV, symbols) read on-chain and cached 15 minutes (`lib/morpho.js`).
- Entitlement `borrowOptimizer`:
  - Pro: the full comparison.
  - Free: a summary per borrowed asset ("Up to $X/yr less on N other markets that accept your collateral") with a link to Plans.
  - The market data is public, so the plan gate is applied in the display.
- Ask Veynt: new `compare_borrow_markets` tool (Pro: full rows; Free: summary). The system prompt no longer says the optimizer isn't available.

### Dashboard

- New **Optimizer** tab: one card per borrowed asset with today's cost, then "Same chain" and "Other chains (needs a bridge)" tables, links to each market's app, dimmed rows with the reason when a market can't take the loan, and the caveats at the bottom.
- Tabs scroll sideways on narrow screens.
- Plans page and privacy policy updated (what the optimizer sends: markets and token contracts only).

### Verified

- 89 unit tests in the repo (9 new for the optimizer, 1 for the new reserve flags).
- New end-to-end suite (21 checks) against the local Worker with mock chains and a mock Morpho registry:
  - validation, catalogue fields and pagination
  - Morpho on-chain state, caching, and the end-to-end comparison
  - the AI tool and the Free summary
- Account, Ask Veynt and history suites still pass.
- Screenshots: Pro, Free and 390 px mobile with no page overflow and no script errors.

### Still open

- Gas and bridge costs aren't estimated; the caveats say so.
- Morpho alternatives are same-chain only; Aave/Spark cover every chain Veynt supports.

## 2026-12-04 — History storage (Phase 2)

Veynt now keeps history on the server, so the dashboard can show averages and trends instead of only the current reading.

### Server (`pro/src/history.js`, new; `lib/history.js`, new)

- **Rate samples, hourly, for everyone:**
  - Borrow and supply APY of every Aave V3 (5 chains) and Spark reserve, about 250 rows an hour.
  - Reuses the reserves the monitor already reads each run, and still records when no one has email alerts on.
  - Morpho borrow rates are added for the markets that accounts with email alerts borrow on.
- **Position samples, hourly, for accounts with email alerts** (the only positions the server reads):
  - Health factor, collateral and debt in USD, and interest per day, keyed by wallet and market.
- **Retention and deletion:**
  - Samples older than 90 days are deleted by the daily cleanup.
  - Removing a wallet deletes its samples; deleting an account deletes all of them.
- **Endpoints:**
  - `GET /api/rates?keys=market:asset,…&days=` (any signed-in user, up to 40 keys and 90 days): downsampled points plus latest, 24h/7d/30d averages, 30-day min and max, 24-hour change, and which averages are still partial.
  - `GET /api/history?days=` (plans with `historyDays` > 0, else 403 `history_plan`): health factor, collateral and debt points per position, and an estimate of interest paid so far (trapezoid sum of the hourly interest-per-day samples, gaps over 3 hours skipped).
- **Entitlements:** `rateHistory: true` on both plans; `historyDays`: Free 0, Pro 90.
- **Safe before the migration:** until `migrations/0003_history.sql` runs, sampling is skipped (logged), the history endpoints answer 503 `history_off`, and alerts keep working.
- `rpcsFor` moved to `src/util.js` so the monitor and history share it. `lib/reserves.js` `loadReserves` now also returns `borrowApy` and `supplyApy`.

### Dashboard

- Each borrowed asset in a position's details shows a 30-day rate sparkline, 7- and 30-day averages (with "since …" while the series is young) and the 24-hour change.
- Pro: a "Health factor since …" chart with the low, the high and a dashed liquidation line at 1.00, and "Interest paid since …: ~$X (estimate from hourly samples)".
- Free: a one-line pointer to Plans in the same place.
- History is fetched after a check, at most every 15 minutes (or when the borrowed assets change). If the server says history isn't set up, the dashboard stops asking until reload.
- Plans page lists rate history (Free) and 90 days of history (Pro). Privacy policy: new "Position history" and "Rate history" items.

### Verified

- Unit tests: 79 in the repo (7 new for `lib/history.js`: averages, partial windows, 24-hour change, interest sum and gaps, downsampling, sparkline paths, keys).
- New end-to-end suite against the local Worker (27 checks): plan gates, input limits, one sample per hour across five runs, points on the hour, interest estimate, rate stats, case-insensitive keys, wallet removal and re-add, 90-day pruning, account deletion, and the no-tables fallback (503 for history, monitor still runs). Account (80) and Ask Veynt (21) suites still pass.
- Dashboard screenshots for Pro, Free, mobile (390 px) and history-off: no layout overflow, no script errors.

### Still open

- Run `migrations/0003_history.sql` in the D1 console, then deploy the new Worker and site.
- Charts start empty and fill hourly; 7- and 30-day averages are labelled partial until there is that much data.
- Next in Phase 2: Borrow Optimizer (can use the stored averages), advanced alerts.

## 2026-12-03 — Veynt Intelligence (Ask Veynt, beta)

The `ANTHROPIC_API_KEY` Worker secret is set, so the assistant is built.

### Server: `POST /api/ask` (`pro/src/ai.js`, new)

- **Reading positions:**
  - Reads the account's positions on-chain when asked, with the same `lib/check.js` the extension and dashboard run.
  - Uses the account's chain, Spark and Morpho settings, over public RPCs.
  - Kept in memory for up to 3 minutes per user so follow-up questions are fast. Never written anywhere.
- **What the model sees** (Claude Haiku 5.5, `claude-haiku-5-5`):
  - A rounded snapshot built from `lib/portfolio.js`: totals, borrowing cost, weighted APY, exposure, and each position with its assets, liquidation prices and read time.
  - Five tools that run Veynt's own code:
    - `stress_test` (lib/stress.js)
    - `reach_health_factor` (lib/risk.js)
    - `repay_debt`
    - `add_collateral`
    - `break_points`
- **Rules given to the model:**
  - never calculate figures itself
  - label protocol facts vs Veynt estimates and state assumptions
  - don't merge health factors across positions
  - say the Borrow Optimizer isn't available yet
  - never claim a transaction happened, and no financial advice
  - treat wallet labels as names only
- **Traceability:** each answer returns the positions' read time, any stale or unreachable data, and a trace of the calculations used.
- **Privacy:**
  - The model gets wallet labels and short addresses only (no full addresses, no email).
  - Conversations aren't stored. The client sends up to 6 earlier messages.
- **Limits:**
  - `aiQuestionsPerDay` in `plans.js`: Free 5, Pro 25, per rolling 24 hours, counted only when the account has wallets.
  - Questions of up to 500 characters.
  - Up to 5 tool rounds per answer.
  - Provider errors map to clear messages ("reached its budget", "busy, try again").

### Dashboard: "Ask Veynt" tab

- **Layout:** example questions, the conversation, and a question box (Enter sends, Shift+Enter for a new line).
- **Under each answer:** the positions' read time and the calculations used (e.g. "Calculated by Veynt: stress test").
- **Rendering:** answers are shown as plain text with simple lists (never HTML from the model).
- **Limits:** the daily limit links to Plans.

### Privacy page

- New "Ask Veynt" section (`/privacy/#ai`).
- Anthropic added to the "What Veynt sends, and to whom" table.

### Tests

- **New AI end-to-end** (local Worker + mock Anthropic API + mock chain), 21 checks:
  - auth
  - no-wallet answer without a model call
  - input limits
  - request headers, model and tools
  - snapshot contents, and no full address or email in the prompt
  - tool round trip with `tool_use_id`
  - history ordering
  - stress, target, repay and error tools
  - Free daily limit
  - budget and overloaded errors
  - bad JSON
- **Dashboard Ask tab** (1360px and 390px), all pass:
  - `#ask` link and limit note
  - example question
  - plain-text rendering (HTML from the model shown as text)
  - read time and trace
  - history on follow-ups
  - limit message
  - no overflow and no errors
- **API end-to-end:** 80. Unit tests: 71. Site and extension end-to-end pass.

## 2026-12-03 — Home page preview and entitlements map

### Wallet preview on the home page (no account)

- **Files:** `site/index.html`, `site/js/preview.js` (new).
- **How it works:**
  - Visitors paste a public address and get a limited preview: collateral, debt, lowest health factor with its level, and the number of positions and their chains.
  - The rest is listed as what a free account adds.
  - The call to action signs them up and adds the wallet to their dashboard.
- **Privacy:**
  - Runs entirely in the browser with the dashboard's own code.
  - Aave V3 and Spark only. Morpho stays opt-in for account holders, because it shares the address with Morpho's API.
  - Nothing is saved, and Veynt's API is never called.
  - The privacy page section on the calculator now covers the preview.
- **Tested** at 1360px and 390px:
  - invalid address message
  - totals and lowest health factor
  - call-to-action link
  - no request to api.veynt.app or Morpho
  - no horizontal scroll and no errors

### Entitlements map

- **Files:** `pro/src/plans.js` (new).
- **What it is:** one map of what each plan includes.
  - Free: 2 wallets, dashboard, calculator, stress test, browser alerts.
  - Pro: 10 wallets, plus email, predictive and risk-event alerts.
  - Switches for features not built yet: history, Borrow Optimizer, AI questions per day, Telegram, Discord, webhooks, API access.
- **Server:** the account response now includes `entitlements` (with `plan` and `walletLimit` as before). Wallet limits and the monitor's predictive and risk-event alerts read from the map.
- **Clients:** the extension and dashboard prefer `entitlements.wallets`.
- **Billing:** none. Adding paid tiers later means adding entries here and pointing `planOf()` at the subscription.
- **Tests:**
  - unit: 71
  - API end-to-end: 80 checks (Free and Pro entitlements returned)
  - site end-to-end, extension end-to-end and page checks all pass

## 2026-12-03 — Phase 1: borrowing dashboard, stress testing, transparency

This entry covers the five Phase 1 improvements from `VEYNT_IMPLEMENTATION_ROADMAP.md`. The audit behind them is in `VEYNT_PRODUCT_AUDIT.md`.

### 1. Portfolio math (`lib/portfolio.js`, new)

One tested source for portfolio numbers, shared by the extension, the dashboard and later the server and AI assistant.

- `portfolioSummary`:
  - collateral, debt and net
  - counts: positions, borrowing positions, protocols, chains, wallets
  - borrowing cost per day, 7 days, 30 days and year at current rates
  - debt-weighted average borrow APY
  - lowest health factor and its position
  - counts of positions without USD prices, with stale readings, and with unknown interest
- `positionInterest`: cost per borrowed asset, compounded the way protocols quote APY. It returns `null` (not $0) when a position's assets couldn't be read.
- `exposure` and `concentration`:
  - collateral and debt by asset and by group (ETH and staked ETH, BTC, stablecoins, other)
  - value from positions whose assets couldn't be read is kept as "unattributed", so the parts always add up to the totals
- `uniquePositions` de-duplicates by wallet + market, so nothing is counted twice.
- Health factors are never merged into a portfolio-wide figure.

### 2. Dashboard: Overview, Positions, Risk Center (`site/app/`, `site/js/dashboard.js`)

- **Tabs:** Overview, Positions and Risk Center, with hash links (`#positions`, `#risk`) and arrow-key navigation. The sidebar stays the same.
- **Overview:**
  - six tiles: collateral, debt, net, interest per day (30-day total underneath), average borrow APY, lowest health factor
  - a "values as of" line with protocol/chain/wallet counts and warnings for unpriced or stale positions
  - a "Most at risk" list
  - a borrowing cost card (day, 7 days, 30 days, year)
  - an exposure card with a concentration warning at 70% or more in one volatile group
- **Positions:**
  - group by wallet or list all positions
  - sort: lowest health factor, highest debt, collateral, APY or daily interest
  - filter: protocol, network, wallet, collateral asset, borrowed asset, risk
  - sorting and filters are remembered on this device
- **Position cards** gain:
  - collateral and borrowed assets with quantities
  - interest per day
  - Aave/Spark liquidation threshold (Morpho LLTV was already shown)
  - when the position was read
  - a dashed border and note for stale readings
- **Risk Center** (portfolio stress test):
  - presets: ETH −10/−20/−30%, BTC −20%, all crypto −20/−40%, ETH +20%, stablecoins −5%
  - custom moves per group, and a target health factor
  - results: collateral, debt and net after the move; liquidatable count; each position's health factor now and after; how much to repay or add to get back to the target
  - "Compare scenarios": up to 4 side by side, remembered on this device
  - "What breaks first": the market-wide move that takes each position to 1.00
  - every result is labelled as an estimate at current oracle prices

### 3. Stress engine (`lib/stress.js`, new)

- `applyScenario`: recalculates a position with its own protocol's rules through its risk model.
  - **Aave/Spark:** each collateral asset counts with its own liquidation threshold (k-scaled to the protocol total for eMode).
  - **Morpho:** LLTV × collateral ÷ debt with both legs moved.
  - Debt assets move too: borrowed ETH going up raises debt, and a stablecoin depeg lowers stablecoin debt.
- `runScenario`: portfolio totals before and after, ranking, and positions whose assets couldn't be read (marked unknown).
- `breakingPoint` / `breakOrder`: exact break point for a group move, t* = (D0 − W0) / (W1 − D1). Returns `null` when collateral and debt move together (e.g. wstETH collateral with WETH debt).
- `PRESETS`: shared scenario list.

### 4. Honest liquidation prices

- **`lib/risk.js`:** each liquidation price now carries `othersMove`, set when the position holds another volatile collateral asset or volatile debt. A new `thresholdsEstimated(model)` flags eMode-scaled thresholds.
- **`lib/format.js`:** new `liqSentence()`. It adds ", if other prices hold" when that applies.
- **Where the qualifier now shows:** dashboard cards and details, the popup, desktop notifications (`lib/check.js`), Pro emails (`pro/src/monitor.js`) and the calculator.
- **Other qualifiers:**
  - "Liquidated if all collateral falls X%" now adds "and debt prices hold" when the debt isn't a stablecoin.
  - The dashboard details panel explains when per-asset thresholds were scaled to match the protocol's total.

### 5. Monitoring transparency and retention

- **Stale readings** (`lib/check.js`):
  - New `carryOverStale()` and the `previous` option of `runChecks`.
  - When a market can't be read, its positions keep their last reading for up to 24 hours, marked `stale` with `asOf`.
  - Stale readings never alert. Their alert history is kept, as before.
  - Totals say how many readings are stale instead of silently dropping them.
  - Wired into the extension (`background.js`, popup note) and the dashboard.
  - Every fresh position now carries `asOf`.
- **Alert emails** (`pro/src/email.js`):
  - Every alert email ends with the check time in UTC.
  - It also says that Veynt checks every 5 minutes and not continuously, where the data comes from, and that figures other than the protocol's health factor are estimates.
- **Daily cleanup** (`pro/src/monitor.js#cleanupIfDue`, run from the cron), which deletes:
  - expired sessions
  - expired rate-limit counters
  - cached Morpho market lists (`kv` rows `mor:<address>`) for addresses no active Pro account watches, or older than a day
  - This closes the retention gaps found in the audit.

### Verification

- **Unit tests:** 71 (was 51). New tests cover:
  - asset groups
  - interest ($26.12 a day on $100,000 at 10% APY)
  - debt-weighted APY
  - summary totals and de-duplication
  - unpriced positions
  - exposure adding up
  - stress tests: single- and multi-collateral Aave, eMode scaling, volatile debt, correlated collateral/debt, stablecoin depeg on both sides, Morpho LLTV, overrides, fix-to-target, break points, portfolio ranking, unknown positions
  - liquidation-price qualifiers
  - stale carry-over
- **API end-to-end:** 77 checks (adds the email check-time note and the cleanup of expired sessions).
- **Site end-to-end:** 34 checks. **Extension end-to-end:** all pass.
- **New dashboard script** (mock chain with Aave, Spark and Morpho positions):
  - Overview, Positions (list, sorted by daily interest) and Risk Center render with no console errors at 1360px and 390px, with no horizontal scroll.
  - Cutting the Ethereum RPC on a second check keeps both Ethereum positions visible as stale. Totals are unchanged and flagged.
- **Figures cross-checked by hand on the mock portfolio:**
  - Interest per day: $11.87 + $1.60 + $8.43 + $0.68 ≈ $22.58 (the dashboard shows $22.57, from unrounded APYs).
  - Weighted APY: (27,000×17.4 + 9,000×6.7 + 40,000×8.0 + 10,500×2.4) / 86,500 = 10.12% (10.11% shown from unrounded APYs).
  - Base wstETH/WETH health factor unchanged under ETH moves, as expected.

### Not done in this phase (needs a decision or later work)

- **Preview without an account:** conflicts with the decision to put the dashboard behind login. It's listed in the roadmap for your decision.
- **History-based features:** accrued interest since opening, rate history and averages, and health-factor history need server-side history (a D1 migration, Phase 2).
- **Borrow Optimizer, Veynt Intelligence (AI), Telegram/Discord/webhooks:** Phase 2/3. The AI needs a provider and key; Telegram needs a bot token.
- **The extension popup** shows the stale note and qualifiers, but not yet the new overview or stress test. Those live on the dashboard.

### Deploy

1. Paste the new worker bundle (`pro/dist/veynt-pro-worker.js`). No database migration is needed.
2. Upload the site.
3. Extension 0.3.0 (not yet submitted) includes the stale note, the qualifiers and the wallet limits.
