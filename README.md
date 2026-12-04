# Veynt

**Read-only liquidation alerts for Aave, Spark and Morpho borrowers.** A free browser extension and web dashboard that watch your lending positions and warn you before they get liquidated. No wallet connection, no keys, no signatures. A free Veynt account (email + password) keeps your wallets in sync between the extension, the dashboard and optional email alerts.

[Chrome Web Store](https://chromewebstore.google.com/detail/hoflhjfjjkbmmaacnjjlpmfifknhlggf) · [Website](https://veynt.app) · [Web dashboard](https://veynt.app/app/) · [Free liquidation calculator](https://veynt.app/calculator/) · [Privacy](https://veynt.app/privacy/)

![Veynt popup](https://veynt.app/assets/popup.png)

## What it does

- **Health factor alerts:** a warning (default below 1.5) and a danger alert (below 1.2), as desktop notifications and a toolbar badge.
- **Liquidation prices:** the price each collateral asset would have to hit for you to be liquidated.
- **What-if:** a slider that shows your health factor if crypto prices move X%, and how much to repay or add to reach a target health factor.
- **Borrow rate alerts:** when a rate you pay goes above 15% APY, or jumps 5 points in 24 hours (both adjustable).
- **Stablecoin depeg alerts:** USDT, USDC, DAI, USDe and USDS, at 0.5% off $1 by default.

### Coverage

| Protocol | Chains | How Veynt finds positions |
| --- | --- | --- |
| Aave V3 (core markets) | Ethereum, Arbitrum, Base, Optimism, Polygon | On-chain: `Pool.getUserAccountData` |
| Spark (SparkLend) | Ethereum | On-chain: same interface as Aave V3 |
| Morpho Blue (opt-in) | Ethereum, Base, Arbitrum, Optimism, Polygon | Morpho's API lists which markets a wallet uses; positions are then read on-chain |

## Web dashboard

[veynt.app/app](https://veynt.app/app/) shows the same positions without the extension, in any browser including on phones: health factors, liquidation prices, the what-if tools, borrow rates and stablecoin prices, with the same settings. It runs the extension's own check (`lib/check.js`) inside the page. It needs the same Veynt account as the extension; the wallet list and shared settings come from the account, and positions are read from the browser, so addresses go to the RPCs (and to Morpho's API if Morpho is on), not to Veynt's server. It checks only while the page is open, with optional browser notifications. The site's source is in [`site/`](site/).

## Veynt Pro (free beta)

Browsers only run extensions while they're open, so [Veynt Pro](https://veynt.app/plans/) email alerts, switched on from the dashboard, watch your account's wallets from a server 24/7. It adds predictive alerts (time to liquidation at the current price trend, market price vs the protocol's price feed, interest drift) and risk events (liquidation threshold or LTV cuts, paused or frozen markets). The server is a Cloudflare Worker in [`pro/`](pro/) that reuses this extension's `lib/` code. The same Worker runs accounts (`/api/auth/*`, `/api/account`). Users can delete their account and data anytime.

**Plans.** Free accounts watch 2 wallets; Pro (an email alerts seat, active or paused) watches up to 10. Plans and what they include live in one entitlements map (`pro/src/plans.js`): wallet limits, which alert kinds run, and switches for features not built yet. The server enforces it on every wallet change and in the 24/7 monitor, and returns `plan`, `walletLimit` and `entitlements` with the account, so clients never hard-code limits. Wallets an account already has above its limit (after leaving Pro, or brought from an older extension at signup, up to 5) are kept and still watched, but the list can't grow until it's back under the limit.

## Privacy and safety

- You paste a public address. Veynt never asks for a private key, seed phrase, signature or wallet connection, and it cannot move funds.
- Permissions: `storage`, `alarms` and `notifications` only. No host permissions, no content scripts. The extension reaches api.veynt.app (sign-in and sync) through CORS.
- A Veynt account (email + password) is required. The server stores the email, a salted PBKDF2 password hash, the wallet addresses and labels, and shared settings. RPC links, Own RPC only, notification choices and check results stay in the browser. No analytics, tracking or ads.
- Positions are read from the browser, not by Veynt's server (except for users who turn on email alerts).
- Reads go to public RPCs by default (PublicNode, with backups). An RPC operator can see which address is checked and your IP.
- **Own RPC only** mode uses only the RPCs you set (including a local node) and never falls back to a public provider. If your RPC goes down, Veynt stops checking that chain and tells you.
- **Morpho is off by default** because finding your markets means asking Morpho's API about your address. It's also forced off in Own RPC only mode.
- Token and stablecoin prices come from DefiLlama, by token address only.

Full policy: [veynt.app/privacy](https://veynt.app/privacy/)

## How it works

Every few minutes (default 5) the background service worker:

1. Calls `getUserAccountData(address)` on each Aave V3 and Spark Pool. That returns collateral, debt and the health factor, the same number the protocol's app shows.
2. Reads each asset's balance, oracle price, liquidation threshold and borrow rate in one batched Multicall3 call, then works out liquidation prices. E-Mode is handled by scaling thresholds so the total matches the protocol's own weighted figure.
3. For Morpho (if on): reads `position`, `market`, `idToMarketParams`, the market oracle's `price()` and the IRM's `borrowRateView` on-chain. Health factor = collateral × price × LLTV ÷ borrowed, with interest accrued to the current block, matching Morpho's own math.
4. Decides which alerts to send. Each alert repeats at most once an hour, but straight away if things get worse (warning → danger).

All ABI encoding and decoding is hand-written in `lib/abi.js`. There are no runtime dependencies.

**Limit:** browsers only run extensions while they're open. If the browser is closed, the extension can't alert you ([Veynt Pro](https://veynt.app/plans/) covers that).

### Contract addresses

- Aave V3: [bgd-labs/aave-address-book](https://github.com/bgd-labs/aave-address-book)
- Spark: [sparkdotfi/spark-address-registry](https://github.com/sparkdotfi/spark-address-registry), checked on-chain against the PoolAddressesProvider
- Morpho Blue: checked on-chain on each chain against markets listed by Morpho's API

## Install from source

The extension needs a Veynt account; it signs in against api.veynt.app.

1. Clone this repo.
2. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
3. Click **Load unpacked** and pick this folder (the one with `manifest.json`).

## Tests

```sh
node tests/run-tests.mjs
```

Unit tests cover decoding, alert logic, risk math (liquidation prices, what-if, E-Mode), Morpho share and interest math, and RPC rules. Releases are also tested end to end in headless Chrome against a mock chain encoded with ethers (independent of Veynt's own codec), and against live mainnet positions.

## Files

| Path | What it does |
| --- | --- |
| `manifest.json` | Extension config (MV3) |
| `background.js` | Schedules checks, shows notifications and the badge |
| `lib/check.js` | One full check: positions, details, prices and alert decisions (shared by the extension and the web dashboard) |
| `lib/account.js` | Sign-in, session and wallet/settings sync with api.veynt.app |
| `lib/chains.js` | Chains, Pool/Oracle/Morpho addresses, RPCs |
| `lib/aave.js` | `getUserAccountData` encode/decode |
| `lib/reserves.js` | Per-asset reads via Multicall3 (Aave and Spark) |
| `lib/morpho.js` | Morpho Blue market discovery and on-chain reads |
| `lib/risk.js` | Per-position risk model: liquidation prices, what-if, repay/add math |
| `lib/portfolio.js` | Portfolio totals, borrowing cost at current rates, debt-weighted APY, exposure by asset and group |
| `lib/stress.js` | Portfolio stress tests with each protocol's own thresholds, scenario presets, break points |
| `lib/predict.js` | Pro: time to liquidation, oracle gap, interest drift, risk events |
| `lib/alerts.js` | When to alert (pure logic) |
| `lib/rpc.js` | JSON-RPC client, fallbacks, Own RPC only |
| `lib/prices.js` | Prices from DefiLlama |
| `lib/abi.js` | Minimal ABI encoding/decoding |
| `popup/`, `options/`, `ui/` | Toolbar dashboard and settings |
| `tests/` | Unit tests |
| `pro/` | Veynt API: accounts and Pro email alerts (Cloudflare Worker + D1) |
| `site/` | veynt.app (static site on Cloudflare Pages): home, web dashboard, calculator, Pro signup. `site/js/veynt/` is a copy of `lib/`, kept in sync with `npm run sync-site` and checked by the tests |

## Not financial advice

Veynt shows public data and threshold alerts. It does not tell you what to do with your funds. Alerts can be late or missed (RPC outages, a closed browser, a sleeping computer), so don't rely on it as your only safeguard.

## Contact

Bugs and ideas: open an issue, or email veyntapp@gmail.com. Website: https://veynt.app

## License

[AGPL-3.0](LICENSE). You can use, study and change it. If you ship a modified version, including as a hosted service, you share your source under the same license.
