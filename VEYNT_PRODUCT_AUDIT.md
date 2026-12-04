# Veynt product audit

Written on 2026-12-03 against the code in this repository (extension 0.3.0, the veynt.app site in `site/`, and the API Worker in `pro/`). It compares what exists with the "DeFi Borrow Intelligence Platform" brief. Everything below was checked in the code. Where something is an estimate or an assumption, it says so.

## 1. What Veynt is today

Veynt is a read-only liquidation monitor for Aave V3, Spark and Morpho Blue borrowers. It has three surfaces that share one account and one calculation library:

| Surface | Where | What it does |
| --- | --- | --- |
| Chrome extension (MV3) | `background.js`, `popup/`, `options/`, `lib/` | Checks every N minutes (default 5) while Chrome runs. Shows desktop notifications and a toolbar badge with the lowest health factor |
| Web dashboard | `site/app/`, `site/js/dashboard.js` (runs `site/js/veynt/` = a copy of `lib/`) | Same check as the extension, run in the browser while the page is open. Optional browser notifications |
| Calculator | `site/calculator/`, `site/js/calculator.js` | One-off check of an address (Aave V3 and Spark only), plus a planner for a new position |
| API + 24/7 monitor | `pro/src/` (Cloudflare Worker, D1, cron every 5 min, Resend email) | Accounts, wallet/settings sync, Pro email alerts with predictive warnings and protocol risk events |

The static marketing site (home, plans, support, privacy, auth pages) is plain HTML and CSS on Cloudflare Pages.

## 2. Architecture

### 2.1 Stack

- **Frontend:** vanilla ES modules, no framework, no build step. Pages are hand-written HTML with inline CSS plus a shared `site/css/site.css` (header and footer) and `site/app/app.css` (dashboard). DOM is built with a small `el()` helper using `textContent` (no `innerHTML` with data).
- **Backend:** one Cloudflare Worker (`pro/src/index.js`), bundled with esbuild into `pro/dist/veynt-pro-worker.js` for dashboard paste-deploys.
- **Database:** Cloudflare D1 (SQLite). The tables are `users`, `sessions`, `wallets`, `user_state` (alert log and rate history per user), `kv` (shared caches: reserve configs, Morpho market lists, price samples, run stats) and `rate_limit`.
- **Email:** Resend (`RESEND_API_KEY`), sender `alerts@veynt.app`.
- **Secrets:** `TOKEN_SECRET` (HMAC for legacy manage links) and `RESEND_API_KEY`, both set by the owner in Cloudflare. No secret is in the repo.
- **Tests:**
  - `tests/run-tests.mjs`: 51 unit tests (ABI encoding, Aave decoding, risk math, Morpho math, alerts, predictive math, rate parsing, site copy of `lib/` kept identical).
  - End-to-end scripts kept outside the repo (puppeteer + `wrangler dev` + mock RPC): API 75 checks, site 34, extension 34+.

### 2.2 Data flow (client checks)

`lib/check.js#runChecks` is the single pipeline used by both the extension and the dashboard:

1. **Aave V3 and Spark position:** `Pool.getUserAccountData` per wallet × market (`lib/aave.js`), using public keyless RPCs with fallbacks (`lib/rpc.js`), or the user's own RPC ("Own RPC only" fails closed).
2. **Asset details:**
   - Reserves come from `getReservesList` + `getReserveData` (cached 6 h).
   - The user's assets come from `getUserConfiguration`, then aToken/variable-debt `balanceOf` and oracle prices, batched through Multicall3 (`lib/reserves.js`).
3. **Morpho Blue (opt-in):**
   - Morpho's public API lists the markets a wallet uses (cached 3 h). This is the only step that shares the address with a third party besides RPCs.
   - Positions, oracle price and IRM borrow rate are then read on-chain (`lib/morpho.js`).
   - Health uses Morpho's own share rounding and accrued interest (`morphoHealth`).
4. **Risk model** (`lib/risk.js`): per-position model `{k, W, D}`. The weighted collateral `W` is scaled by `k` so it matches the protocol's reported liquidation threshold, which keeps eMode positions consistent. From it come:
   - per-asset liquidation prices (one price moving, others fixed)
   - a what-if for "every non-stable asset moves X%"
   - repay/add amounts to reach a target health factor
5. **Stablecoin prices** (USDT, USDC, DAI, USDe, USDS) come from DefiLlama.
6. **Alerts** (`lib/alerts.js`): health factor warning/danger, depeg, borrow rate above X% or up by Y points in 24 h, and "own RPC down". De-duplicated with repeat windows (1 h, 12 h for rates, 6 h for RPC).

### 2.3 Data flow (server monitor, Pro)

`pro/src/monitor.js#runMonitor` runs every 5 minutes for users whose email alerts are active.

- It batches every unique address across users per market (one multicall per market, not per user).
- It reads reserve configurations, keeps the previous copy and diffs them, which produces risk events: LT/LTV cuts and paused/frozen markets.
- It samples oracle prices about every 4 minutes (kept 2 hours) for trend estimates.
- Per user it builds checks with `positionChecks()`:
  - health factor
  - time to liquidation at the last hour's price trend
  - market price vs protocol oracle gap
  - interest drift ("interest takes you below the warning level in N days")
  - borrow rates
  - risk events
- Alerts for one user in one run are combined into one email, most severe first.

### 2.4 Accounts and plans

- **Login:** email + password, PBKDF2-SHA256 with 100,000 iterations (the Workers maximum).
- **Sessions:**
  - Tokens are random 32 bytes (`vs_…`) and only their SHA-256 hash is stored.
  - Sessions slide over 60 days.
  - A password change signs out other sessions; a password reset signs out all of them.
- **Rate limits** (stored in D1): login 20 per 15 min per IP and 10 per hour per email; signup 10 per hour per IP; reset, verify and delete are limited too.
- **Plans** (`WALLET_LIMITS` in `pro/src/index.js`):
  - Free: 2 wallets. Pro (email alerts seat, active or paused): 10 wallets.
  - Enforced on every wallet change, with grandfathering: existing extra wallets are kept and watched, but the list can't grow while over the limit.
  - Pro is a free beta capped by `BETA_MAX_USERS` (waitlist beyond it).
  - There is no billing.
- **What syncs:** shared settings sync through the account. RPC links, Own RPC only and notification choices stay on the device.

### 2.5 Supported protocols and chains

| Protocol | Chains | Notes |
| --- | --- | --- |
| Aave V3 (core markets) | Ethereum, Arbitrum, Base, Optimism, Polygon | Lido/Prime, EtherFi and other non-core Aave markets are not covered |
| Spark | Ethereum | Aave V3 fork, same code path |
| Morpho Blue | Ethereum, Base, Arbitrum, Optimism, Polygon | Opt-in, because market discovery uses Morpho's API. Off whenever Own RPC only is on |

## 3. Features already present (verified)

| Brief area | Present today |
| --- | --- |
| Multi-wallet monitoring | Yes. Up to 2 (Free) or 10 (Pro) public addresses per account, synced across extension, dashboard and email |
| Portfolio overview | Partial. Totals for collateral, debt, net, position count, wallet count and lowest health factor. No interest, APR average, protocol/chain counts or exposure |
| Position cards | Partial. Protocol, chain, collateral and debt USD, weighted borrow APY, health factor and level, LLTV (Morpho only), buffer %, main liquidation price. Expanding shows per-asset quantities, prices, borrow APY, per-asset liquidation prices, a what-if slider and repay/add to reach a target |
| Filters and sorting | No. Positions are grouped by wallet and sorted by health factor within each wallet |
| Cross-wallet aggregation | Yes for totals. Addresses are de-duplicated server-side, so the same address can't be counted twice |
| Stress testing | Per position only: one slider that moves all non-stable assets together. No portfolio-wide engine, asset-group shocks, depeg scenarios or comparison |
| Interest tracking | Borrow APY per asset and weighted per position. No interest per day or projections. Accrued interest since opening is not available (needs history) |
| Rate history | 24-hour minimum per borrowed asset, kept only for the "jump" alert. No charts and no 7/30-day averages |
| Borrow Optimizer | No |
| Alerts | Health factor (2 levels), depeg, rate level and rate jump, own RPC down. Pro adds time to liquidation, oracle gap, interest drift, and risk events (LT/LTV cut, paused, frozen). Per-alert repeat windows. One combined email per run |
| Channels | Chrome notifications, browser notifications (dashboard tab open), email. No Telegram, Discord, push or webhooks |
| Monitoring transparency | The dashboard says "checks every N min while this page is open". The RPC status bar shows the host per chain. Unreachable chains are named under each wallet. Alert emails don't state when the data was read |
| AI assistant | No |
| Onboarding preview without account | No. The dashboard and calculator have required login since 2026-12-03 (owner decision) |
| Protocol adapters | Informal: Aave/Spark share one adapter (`aave.js` + `reserves.js`) and Morpho has its own (`morpho.js`). Both return a common position shape `{chain, chainName, protocol, healthFactor, collateralUsd, debtUsd, liquidationThresholdPct, details:{assets, model}}`. There is no formal adapter interface |

## 4. Gaps against the brief

1. **Portfolio summary:**
   - no interest per day, 7-day or 30-day projections
   - no weighted average borrow APY across the portfolio
   - no protocol/chain counts
   - no exposure by asset (collateral and debt)
2. **Positions:**
   - no filters (protocol, chain, wallet, collateral asset, borrowed asset, risk)
   - no sorting (debt, collateral, health factor, APY, daily interest)
   - asset quantities are hidden until the card is expanded
   - the Aave liquidation threshold isn't shown on the card
   - there is no per-position "as of" time
3. **Portfolio stress testing:** nothing portfolio-wide. Missing:
   - group shocks (ETH-like, BTC-like, stables, other)
   - debt-asset appreciation and depeg scenarios
   - scenario comparison
   - "which breaks first"
   - restore-to-target per position under a scenario
4. **Rate intelligence:** no stored rate history (needs server storage), so no 24h/7d/30d averages or charts. Incentive-adjusted rates are not read (Merkl/Aave incentives are off-chain or in separate contracts).
5. **Borrow Optimizer:** needs a market-wide data set: all Aave reserves' borrow rates and liquidity, and the Morpho market list with rates, LLTV, liquidity and oracle. None of it is collected today beyond the user's own reserves.
6. **Alerts:**
   - no consolidated portfolio-level summary (one email per run exists, but no portfolio framing)
   - no health-factor deterioration-rate alert
   - no collateral price drop % alert
   - no concentration alert
   - no utilization/liquidity alerts
   - Telegram/Discord/webhooks are missing
   - user-selectable severity and frequency are limited to levels and intervals
7. **Transparency:**
   - Emails don't carry the check time, interval or data source.
   - When a market can't be read in a check, its positions disappear from that check's results, so **the dashboard totals silently drop**. There is a note naming the chain, but no stale carry-over.
8. **AI assistant:** absent. Needs a model provider decision, an API key, a server endpoint and a privacy disclosure.
9. **Formal protocol adapter interface:** absent. Needed before adding Compound, Fluid or Euler.

## 5. Calculation review

| Topic | Today | Assessment |
| --- | --- | --- |
| Aave/Spark health factor | Read from `getUserAccountData` | Exact (the protocol's own number, includes eMode and isolation) |
| Aave per-asset model | Per-asset LT from reserve config, scaled by `k` so the sum matches the protocol's weighted LT | Good approximation. **Estimate** when the account is in eMode with mixed categories, because `k` scales all assets equally. Should be labelled |
| Aave liquidation price | Price of one asset at HF = 1 with every other price fixed (`liquidationPrice`) | Correct as a one-variable estimate. **Misleading when shown alone** for multi-collateral or volatile-debt positions. The UI and alert texts say "Liquidated if WETH falls to $X" without "if other prices stay the same" |
| Aave close factor, liquidation bonus | Not modeled | Not needed for when liquidation starts (HF < 1). Needed to estimate how much gets liquidated and the penalty cost |
| Morpho health | LLTV × collateral value in loan units (oracle, 1e36 scale) over debt with accrued interest and share rounding up | Matches Morpho Blue's `_isHealthy` |
| Morpho USD values | Loan-token price from DefiLlama (stablecoins fall back to $1). Collateral USD is derived through the market oracle | Sound. When the loan token has no price, USD values are missing and the position is excluded from totals (now visible only per card) |
| Borrow rate | Aave: variable rate (ray APR) compounded per second to APY, as Aave's app shows. Morpho: `borrowRateView` per second, exp-compounded | Correct. Displayed as **APY**. The brief says APR; APY is what both protocol UIs show, so keep APY and say so |
| What-if | All non-stable assets move together; stables fixed | Reasonable simple scenario. Treats ETH and BTC as moving together, and stables (including debt) as fixed |
| Interest drift (Pro) | Days until interest alone takes HF below the warning level at current rates and prices | Estimate, labelled in the email |
| Totals | Sum of `collateralUsd` and `debtUsd` of all positions in one check run (one timestamp) | No double counting across wallets (addresses unique). Aave/Spark totals use the protocol's own USD (oracle) |

## 6. Technical limitations

- **No server-side history** of positions or rates (only a 24 h rate minimum per user and 2 h of oracle samples for Pro). Charts, averages, "accrued since" and health-factor history need new D1 tables and a retention policy.
- **Checks happen in the browser for Free users.** The dashboard checks only while the tab is open and the extension only while Chrome runs. Only Pro users are checked server-side.
- **Server work grows with Pro users × wallets.** Aave/Spark reads are batched per market, but Morpho needs per-address calls. With 100 Pro users at 10 wallets (1,000 addresses), the 5-minute cron needs the Workers paid plan's subrequest limit.
- **Public RPCs are keyless and rate limited.** Heavy users should set their own RPC.
- **Two check pipelines:** `lib/check.js` (clients) and `pro/src/monitor.js` (server) share `lib/` math but not orchestration, so features must be added twice.
- **The calculator has a third pipeline** (Aave/Spark only, no Morpho).
- **No design tokens:** colors and type are repeated in each page's inline CSS (now partly in `site/css/site.css`).
- **`site/js/veynt/` is a copy of `lib/`**, kept identical by `npm run sync-site` and a unit test.

## 7. Duplicated logic and technical debt

- The `el()` DOM helper is defined in `popup.js`, `dashboard.js` and `calculator.js`.
- Two API helpers: `lib/account.js#apiCall` (extension) and `site/js/account.js#api` (site), plus the legacy `site/js/pro.js` (old Pro manage page).
- The main liquidation line text is built in four places (`check.js`, `monitor.js`, `dashboard.js`, `popup.js`).
- "Weighted borrow APY of a position" is computed inline in the dashboard and popup.
- Legacy Pro code paths remain:
  - `/api/me` with signed manage links
  - `pending` status
  - the `/pro/manage/` page
  These are still needed for pre-account beta users.

## 8. Security and privacy review

What's good:

- Read-only: no keys, seed phrases, signatures or wallet connection anywhere. Extension permissions are `storage`, `alarms` and `notifications` only (no host permissions).
- Passwords are hashed (PBKDF2), session tokens are hashed at rest, and the API rate-limits by IP hash and email hash.
- CORS echoes only veynt.app, extension origins and configured test origins.
- Input validation: addresses `^0x[0-9a-f]{40}$`, labels capped at 24 characters, settings range-checked, request bodies capped at 10 KB, all SQL parameterised, email HTML escaped.
- RPC links (which can contain API keys) never leave the device. Only hosts are displayed.
- Worker logs carry user ids and market ids, not wallet addresses.

Concerns, in priority order:

1. **No Content Security Policy on veynt.app.** The session token lives in `localStorage`, so any XSS would expose it. Add a CSP via Pages `_headers`. Pages currently use small inline scripts, which need hashes or moving to files.
2. **Retention:**
   - Expired `sessions` and `rate_limit` rows are never deleted.
   - `kv` rows `mor:<address>` (Morpho market list per address) are kept after the user deletes their account or wallet, so the address persists in a cache row.
   - A daily cleanup in the cron would fix all three.
3. **PBKDF2 at 100k iterations** is below the current OWASP guidance for SHA-256 (600k). It's limited by Workers CPU, and the rate limits mitigate it. Revisit if Workers raises the cap, or if a memory-hard hash becomes available.
4. **Rate-limit counter isn't atomic** (read, then update). A burst can exceed the limit slightly. Low risk.
5. **Third parties that see data:**
   - Public RPC providers see the address and IP.
   - Morpho's API sees the address and IP when Morpho is on.
   - DefiLlama sees token addresses only.
   - Resend sees email addresses and alert text (labels, short addresses, amounts).
   - The privacy page states these; keep it in step with new integrations (an AI provider would be a new recipient).

## 9. Recommended implementation sequence

1. **Shared portfolio math in `lib/`**, pure and unit-tested, so the extension, dashboard and server use the same numbers:
   - aggregation
   - interest per day, 7d, 30d and year
   - weighted APY
   - exposure
   - portfolio stress scenarios
2. **Dashboard:**
   - portfolio overview v2
   - positions toolbar (filters and sorting)
   - richer position cards
   - honest liquidation-price labelling
3. **Risk Center on the dashboard:** portfolio stress test with presets, custom shocks, scenario comparison and "first to break".
4. **Monitoring transparency:**
   - stale carry-over of positions when a market can't be read
   - check time and source on positions and in alert emails
   - retention cleanup
5. **Server history:** rate and health-factor samples in D1. This unlocks APR averages, charts and health-factor history.
6. **Borrow Optimizer** (read-only): market catalogue for Aave reserves and Morpho markets with liquidity, LLTV and oracle. Compare like-for-like collateral/loan pairs.
7. **Alerts v2:** portfolio digest, deterioration and price-drop alerts, Discord webhooks (no key needed), Telegram (needs a bot token), generic webhooks.
8. **Veynt Intelligence (AI):** server endpoint with tool calls into the deterministic functions from step 1. Needs a provider and key.
9. **Formal adapter interface**, then new protocols.
10. **Entitlements and billing:** after the feature set settles. Needs a payment provider decision.
