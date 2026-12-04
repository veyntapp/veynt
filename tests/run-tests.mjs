// Run with: node tests/run-tests.mjs
import assert from 'node:assert/strict';
import { encodeCall, decodeAccountData, isAddress, SELECTOR } from '../lib/aave.js';
import { hfLevel, depegLevel, decideAlerts, REPEAT_MS, recordRate, rateLevel, RATE_REPEAT_MS } from '../lib/alerts.js';
import { rpcPlan, isAllowedRpcUrl, hostOf } from '../lib/rpc.js';
import { apyFromRay, isStable, buildModel, liquidationPrice, hfAfterMove, toReachTarget } from '../lib/risk.js';
import { morphoHealth, taylorCompounded, toAssetsUp, borrowApyFromRate } from '../lib/morpho.js';
import { aaveStyleMarkets, chainByNumber, SPARK } from '../lib/chains.js';
import { placeName } from '../lib/format.js';
import { hfAtPrices, oracleGap, trendPerHour, hoursToLiquidation, driftDays, reserveChanges } from '../lib/predict.js';
import { parseReserveData } from '../lib/reserves.js';
import { mergeSettings, sharedSettings, walletsFrom, SHARED_KEYS } from '../lib/account.js';

const word = (n) => BigInt(n).toString(16).padStart(64, '0');
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('  ✓', name); };

console.log('aave.js');
test('encodes getUserAccountData calldata', () => {
  const data = encodeCall('0x1111111111111111111111111111111111111111');
  assert.equal(data, SELECTOR + '0'.repeat(24) + '1'.repeat(40));
  assert.equal(data.length, 10 + 64);
});
test('rejects bad addresses', () => {
  assert.equal(isAddress('0x123'), false);
  assert.equal(isAddress('hello'), false);
  assert.throws(() => encodeCall('0xZZ11111111111111111111111111111111111111'));
});
test('decodes a position with debt', () => {
  // $10,000 collateral, $6,000 debt, $1,500 available, LT 82.5%, LTV 80%, HF 1.375
  const hex = '0x' + word(10000n * 10n ** 8n) + word(6000n * 10n ** 8n) + word(1500n * 10n ** 8n) + word(8250) + word(8000) + word(1375n * 10n ** 15n);
  const p = decodeAccountData(hex);
  assert.equal(p.collateralUsd, 10000);
  assert.equal(p.debtUsd, 6000);
  assert.equal(p.liquidationThresholdPct, 82.5);
  assert.equal(p.ltvPct, 80);
  assert.ok(Math.abs(p.healthFactor - 1.375) < 1e-12);
  assert.ok(Math.abs(p.dropToLiquidationPct - (1 - 1 / 1.375) * 100) < 1e-9); // ~27.3%
});
test('no debt => health factor null (max uint)', () => {
  const max = (1n << 256n) - 1n;
  const hex = '0x' + word(500n * 10n ** 8n) + word(0) + word(0) + word(8000) + word(7500) + word(max);
  const p = decodeAccountData(hex);
  assert.equal(p.healthFactor, null);
  assert.equal(p.dropToLiquidationPct, null);
});
test('throws on empty response (wrong chain / no contract)', () => {
  assert.throws(() => decodeAccountData('0x'));
});

console.log('alerts.js');
const S = { warnHF: 1.5, dangerHF: 1.2, depegEnabled: true, depegPct: 0.5 };
test('health factor levels', () => {
  assert.equal(hfLevel(null, S), 'ok');
  assert.equal(hfLevel(2, S), 'ok');
  assert.equal(hfLevel(1.4, S), 'warning');
  assert.equal(hfLevel(1.1, S), 'danger');
});
test('depeg levels', () => {
  assert.equal(depegLevel(0.999, S), 'ok');
  assert.equal(depegLevel(0.994, S), 'danger');
  assert.equal(depegLevel(1.006, S), 'danger');
  assert.equal(depegLevel(0.9, { ...S, depegEnabled: false }), 'ok');
});
test('first warning sends; repeat within an hour does not', () => {
  const c = [{ key: 'a', level: 'warning' }];
  const r1 = decideAlerts(c, {}, 1000);
  assert.equal(r1.toSend.length, 1);
  const r2 = decideAlerts(c, r1.log, 1000 + 60_000);
  assert.equal(r2.toSend.length, 0);
});
test('escalation to danger sends right away', () => {
  const r1 = decideAlerts([{ key: 'a', level: 'warning' }], {}, 1000);
  const r2 = decideAlerts([{ key: 'a', level: 'danger' }], r1.log, 2000);
  assert.equal(r2.toSend.length, 1);
});
test('same alert repeats after an hour', () => {
  const r1 = decideAlerts([{ key: 'a', level: 'danger' }], {}, 0);
  const r2 = decideAlerts([{ key: 'a', level: 'danger' }], r1.log, REPEAT_MS);
  assert.equal(r2.toSend.length, 1);
});
test('recovery resets, so a new drop alerts again', () => {
  const r1 = decideAlerts([{ key: 'a', level: 'warning' }], {}, 0);
  const r2 = decideAlerts([{ key: 'a', level: 'ok' }], r1.log, 10);
  assert.deepEqual(r2.log, {});
  const r3 = decideAlerts([{ key: 'a', level: 'warning' }], r2.log, 20);
  assert.equal(r3.toSend.length, 1);
});

console.log('risk.js');
const close = (a, b, tol, m) => assert.ok(Math.abs(a - b) <= tol, `${m}: ${a} vs ${b}`);
// Ethereum example: 10 WETH @ $3,000 (LT 83%) + 2 wstETH @ $3,600 (LT 81%) collateral, 27,000 USDC debt
const A = (symbol, price, supplied, borrowed, collateral, ltPct) => ({ symbol, price, supplied, borrowed, suppliedUsd: supplied * price, borrowedUsd: borrowed * price, collateral, ltPct });
const ethAssets = [A('WETH', 3000, 10, 0, true, 83), A('wstETH', 3600, 2, 0, true, 81), A('USDC', 1, 0, 27000, false, 78)];
const ethAccount = { collateralUsd: 37200, liquidationThresholdPct: (30732 / 37200) * 100 };
const m1 = buildModel(ethAssets, ethAccount);
test('model matches Aave totals (k = 1 outside E-Mode)', () => {
  close(m1.k, 1, 1e-9, 'k'); close(m1.W, 30732, 1e-6, 'W'); close(m1.D, 27000, 1e-9, 'D');
});
test('liquidation price of the main collateral', () => {
  const l = liquidationPrice(m1, ethAssets[0]);
  close(l.price, (27000 - 5832) / 8.3, 1e-6, 'WETH liq'); assert.equal(l.direction, 'down'); close(l.changePct, -14.98, 0.01, 'pct');
});
test('what-if: 20% crypto drop, stablecoins unchanged', () => close(hfAfterMove(m1, ethAssets, -20), (30732 * 0.8) / 27000, 1e-9, 'hf'));
test('repay or add to reach 1.5', () => {
  const t = toReachTarget(m1, ethAssets, 1.5);
  close(t.repayUsd, 27000 - 30732 / 1.5, 1e-6, 'repay'); assert.equal(t.repaySymbol, 'USDC');
  close(t.addAmount, (1.5 * 27000 - 30732) / 0.83 / 3000, 1e-9, 'add WETH'); assert.equal(t.addSymbol, 'WETH');
});
// Base E-Mode example: 5 wstETH (reserve LT 79%, E-Mode 95%) against 3.5 WETH debt
const baseAssets = [A('wstETH', 3600, 5, 0, true, 79), A('WETH', 3000, 0, 3.5, false, 83)];
const m2 = buildModel(baseAssets, { collateralUsd: 18000, liquidationThresholdPct: 95 });
test('E-Mode thresholds are respected', () => close(m2.W, 17100, 1e-6, 'W'));
test('debt asset gets an upward liquidation price', () => {
  const l = liquidationPrice(m2, baseAssets[1]);
  close(l.price, 17100 / 3.5, 1e-6, 'up price'); assert.equal(l.direction, 'up');
});
test('no debt => no liquidation price or targets', () => {
  const m = buildModel([A('USDC', 1, 5000, 0, true, 78)], { collateralUsd: 5000, liquidationThresholdPct: 78 });
  assert.equal(liquidationPrice(m, A('USDC', 1, 5000, 0, true, 78)), null);
  assert.equal(toReachTarget(m, [], 1.5), null);
});
test('borrow APY from a ray rate', () => close(apyFromRay(16n * 10n ** 25n), (Math.exp(0.16) - 1) * 100, 0.001, 'apy'));
test('stablecoin detection', () => {
  for (const s of ['USDC', 'USDT', 'DAI', 'GHO', 'USDe', 'sUSDe', 'USDC.e', 'EURC', 'USD₮0']) assert.ok(isStable(s), s);
  for (const s of ['WETH', 'wstETH', 'WBTC', 'cbBTC', 'LINK', 'AAVE']) assert.ok(!isStable(s), s);
});

console.log('rate alerts');
const RS = { rateAlertsEnabled: true, rateMaxPct: 15, rateJumpPts: 5 };
test('rate above the ceiling warns', () => assert.equal(rateLevel(17.4, null, RS).level, 'warning'));
test('a 5-point jump within 24h warns', () => {
  const h = {}; const t0 = 1_000_000_000_000;
  recordRate(h, 'k', 6, t0);
  const min = recordRate(h, 'k', 11.5, t0 + 3_600_000);
  assert.equal(min, 6); assert.equal(rateLevel(11.5, min, RS).reason, 'jump');
});
test('samples older than 24h are dropped', () => {
  const h = {}; const t0 = 1_000_000_000_000;
  recordRate(h, 'k', 2, t0);
  assert.equal(recordRate(h, 'k', 9, t0 + 25 * 3_600_000), null);
});
test('rate alerts repeat at most every 12h', () => {
  const c = [{ key: 'r', level: 'warning', repeatMs: RATE_REPEAT_MS }];
  const r1 = decideAlerts(c, {}, 0);
  assert.equal(decideAlerts(c, r1.log, 2 * REPEAT_MS).toSend.length, 0);
  assert.equal(decideAlerts(c, r1.log, RATE_REPEAT_MS).toSend.length, 1);
});
test('rate alerts can be turned off', () => assert.equal(rateLevel(40, 1, { ...RS, rateAlertsEnabled: false }).level, 'ok'));

console.log('rpc.js (Own RPC only)');
const CH = { id: 'base', rpcs: ['https://base-rpc.publicnode.com', 'https://base.drpc.org'] };
test('public mode uses public RPCs', () => assert.deepEqual(rpcPlan(CH, { rpcOverrides: {} }), { mode: 'public', rpcs: CH.rpcs }));
test('custom RPC goes first, public as backup', () => {
  const p = rpcPlan(CH, { rpcOverrides: { base: 'https://my.node/KEY' } });
  assert.equal(p.mode, 'custom'); assert.deepEqual(p.rpcs, ['https://my.node/KEY', ...CH.rpcs]);
});
test('Own RPC only never includes a public RPC', () => {
  const p = rpcPlan(CH, { ownRpcOnly: true, rpcOverrides: { base: 'http://localhost:8545' } });
  assert.deepEqual(p, { mode: 'own', rpcs: ['http://localhost:8545'], missing: false });
});
test('Own RPC only with no RPC set => nothing to call (fails closed)', () => {
  assert.deepEqual(rpcPlan(CH, { ownRpcOnly: true, rpcOverrides: {} }), { mode: 'own', rpcs: [], missing: true });
});
test('RPC URL rules: https anywhere, http only on this computer', () => {
  for (const u of ['https://eth.example.com/v2/abc', 'http://localhost:8545', 'http://127.0.0.1:8545', 'http://[::1]:8545']) assert.ok(isAllowedRpcUrl(u), u);
  for (const u of ['http://example.com', 'http://192.168.1.5:8545', 'ws://localhost:8546', 'not a url', '']) assert.ok(!isAllowedRpcUrl(u), u);
});
test('only the host is ever shown, never an API key in the path', () => assert.equal(hostOf('https://eth-mainnet.g.alchemy.com/v2/SECRETKEY'), 'eth-mainnet.g.alchemy.com'));

console.log('morpho.js + markets');
test('toAssetsUp matches Morpho share math (virtual shares, rounds up)', () => {
  // 1,000 USDC borrowed by 1e15 shares total; user holds 1% of shares
  const total = 1000n * 10n ** 6n, shares = 10n ** 15n;
  const mine = toAssetsUp(shares / 100n, total, shares);
  assert.ok(mine >= 10n * 10n ** 6n - 1n && mine <= 10n * 10n ** 6n + 1n);
});
test('taylorCompounded ~ e^x - 1', () => {
  const rate = 1585489599n; // ~5% a year per second, in WAD
  const t = taylorCompounded(rate, 31536000n);
  assert.ok(Math.abs(Number(t) / 1e18 - (Math.exp(0.05) - 1)) < 1e-4);
});
test('morphoHealth: 1 BTC at $60k vs 40k USDC, LLTV 86% => HF 1.29', () => {
  // cbBTC 8 decimals, USDC 6 decimals: price = 60000 * 1e36 * 1e6 / 1e8
  const price = 60000n * 10n ** 36n * 10n ** 6n / 10n ** 8n;
  const h = morphoHealth({
    params: { lltv: 86n * 10n ** 16n },
    market: { totalBorrowAssets: 40000n * 10n ** 6n, totalBorrowShares: 40000n * 10n ** 12n, lastUpdate: 100n },
    position: { borrowShares: 40000n * 10n ** 12n, collateral: 10n ** 8n },
    price, rateWad: 0n, now: 100n,
  });
  assert.ok(Math.abs(h.healthFactor - (60000 * 0.86) / 40000) < 1e-6);
  assert.equal(h.collateralInLoan, 60000n * 10n ** 6n);
});
test('morphoHealth accrues interest since the last update', () => {
  const base = {
    params: { lltv: 86n * 10n ** 16n },
    market: { totalBorrowAssets: 40000n * 10n ** 6n, totalBorrowShares: 40000n * 10n ** 12n, lastUpdate: 0n },
    position: { borrowShares: 40000n * 10n ** 12n, collateral: 10n ** 8n },
    price: 60000n * 10n ** 34n,
  };
  const later = morphoHealth({ ...base, rateWad: 3170979198n, now: 31536000n }); // ~10%/yr for a year
  const fresh = morphoHealth({ ...base, rateWad: 3170979198n, now: 0n });
  assert.ok(later.healthFactor < fresh.healthFactor * 0.92);
});
test('no borrow => health factor null', () => {
  const h = morphoHealth({ params: { lltv: 86n * 10n ** 16n }, market: { totalBorrowAssets: 0n, totalBorrowShares: 0n, lastUpdate: 0n },
    position: { borrowShares: 0n, collateral: 10n ** 8n }, price: 10n ** 36n });
  assert.equal(h.healthFactor, null);
});
test('borrow APY from per-second WAD rate', () => {
  assert.ok(Math.abs(borrowApyFromRate(1585489599n) - (Math.exp(0.05) - 1) * 100) < 1e-3);
});
test('markets: Spark rides on Ethereum and can be turned off', () => {
  const all = aaveStyleMarkets({ chainsEnabled: {} });
  assert.equal(all.length, 6);
  const spark = all.find((m) => m.id === 'spark');
  assert.equal(spark.pool, SPARK.pool);
  assert.equal(spark.chain.id, 'ethereum');
  assert.equal(aaveStyleMarkets({ chainsEnabled: {}, sparkEnabled: false }).length, 5);
  assert.ok(!aaveStyleMarkets({ chainsEnabled: { ethereum: false } }).some((m) => m.id === 'spark'));
  assert.equal(chainByNumber(8453).id, 'base');
});
test('placeName labels each protocol', () => {
  assert.equal(placeName({ chainName: 'Base', protocol: 'Aave V3' }), 'Base');
  assert.equal(placeName({ chainName: 'Ethereum', protocol: 'Spark' }), 'Spark · Ethereum');
  assert.equal(placeName({ chainName: 'Base', protocol: 'Morpho', market: 'cbBTC/USDC' }), 'Morpho cbBTC/USDC · Base');
});

console.log('predict.js (Pro)');
{
  // 10 ETH at $3,000 (LT 83%) vs 20,000 USDC: HF = 24,900 / 20,000 = 1.245
  const assets = [
    { symbol: 'WETH', asset: '0xA', price: 3000, supplied: 10, borrowed: 0, suppliedUsd: 30000, borrowedUsd: 0, collateral: true, ltPct: 83, borrowApy: 2, supplyApy: 2 },
    { symbol: 'USDC', asset: '0xB', price: 1, supplied: 0, borrowed: 20000, suppliedUsd: 0, borrowedUsd: 20000, collateral: false, ltPct: 78, borrowApy: 10, supplyApy: 5 },
  ];
  const model = buildModel(assets, { collateralUsd: 30000, liquidationThresholdPct: 83 });
  test('hfAtPrices: market ETH 5% lower => HF 5% lower', () => {
    const hf = hfAtPrices(model, assets, new Map([['0xa', 2850]]));
    assert.ok(Math.abs(hf - (28500 * 0.83) / 20000) < 1e-9);
  });
  test('oracleGap reports the market-vs-oracle gap per asset', () => {
    const g = oracleGap(model, assets, new Map([['0xa', 2850], ['0xb', 1]]));
    assert.ok(Math.abs(g.gaps.find((x) => x.symbol === 'WETH').gapPct + 5) < 1e-9);
    assert.ok(g.hfMarket < 1.245 && g.hfMarket > 1.18);
  });
  test('trendPerHour: steady 2%/hour fall', () => {
    const now = 10 * 3600e3;
    const samples = Array.from({ length: 13 }, (_, i) => [now - (12 - i) * 5 * 60e3, 3000 * Math.exp(-0.02 * ((i * 5) / 60))]);
    assert.ok(Math.abs(trendPerHour(samples, now) + 0.02) < 1e-9);
    assert.equal(trendPerHour(samples.slice(-4), now), null); // too few samples
  });
  test('hoursToLiquidation: ln(2550/3000)/-0.02 = 8.1 h; moving away => null', () => {
    const h = hoursToLiquidation({ price: 2550, direction: 'down' }, 3000, -0.02);
    assert.ok(Math.abs(h - Math.log(2550 / 3000) / -0.02) < 1e-9);
    assert.equal(hoursToLiquidation({ price: 2550, direction: 'down' }, 3000, 0.01), null);
    assert.equal(hoursToLiquidation({ price: 2550, direction: 'down' }, 3000, -0.0001), null);
  });
  test('driftDays: 10% debt vs 2% collateral growth from HF 1.245 to 1.2', () => {
    const d = driftDays(model, assets, 1.2);
    const net = Math.log(1.02) - Math.log(1.1);
    assert.ok(Math.abs(d - (Math.log(1.2 / 1.245) / net) * 365) < 1e-6);
    assert.equal(driftDays(model, assets, 1.3), null); // already below target
  });
  test('reserveChanges: LT cut, pause, freeze', () => {
    const prev = { ltBps: 8100, ltvBps: 7800, paused: false, frozen: false };
    const ch = reserveChanges(prev, { ltBps: 7900, ltvBps: 7800, paused: true, frozen: true });
    assert.deepEqual(ch.map((c) => c.kind), ['lt', 'paused', 'frozen']);
    assert.equal(ch[0].to, 79);
    assert.deepEqual(reserveChanges(null, prev), []);
  });
  test('parseReserveData reads LTV, frozen and paused bits', () => {
    const cfg = 7500n | (8000n << 16n) | (18n << 48n) | (1n << 56n) | (1n << 57n) | (1n << 60n);
    const hex = '0x' + [cfg, 0n, 3n * 10n ** 25n, 0n, 5n * 10n ** 25n, 0n, 0n, 4n, 0xaan, 0n, 0xbbn, 0n, 0n, 0n, 0n].map((v) => v.toString(16).padStart(64, '0')).join('');
    const p = parseReserveData(hex);
    assert.equal(p.ltvBps, 7500);
    assert.equal(p.ltBps, 8000);
    assert.equal(p.active && p.frozen && p.paused, true);
    assert.equal(p.liquidityRate, 3n * 10n ** 25n);
    assert.equal(p.borrowingEnabled, false);
  });
  test('parseReserveData reads borrowing, isolation, caps and debt ceiling', () => {
    const cfg = 7500n | (8000n << 16n) | (6n << 48n) | (1n << 56n) | (1n << 58n) | (1n << 61n) | (2_000_000n << 80n) | (5_000_000n << 116n) | (150_000_000n << 212n);
    const hex = '0x' + [cfg, ...Array(14).fill(0n)].map((v) => v.toString(16).padStart(64, '0')).join('');
    const p = parseReserveData(hex);
    assert.equal(p.decimals, 6);
    assert.equal(p.borrowingEnabled && p.borrowableInIsolation, true);
    assert.equal(p.siloed || p.frozen || p.paused, false);
    assert.equal(p.borrowCap, 2_000_000);
    assert.equal(p.supplyCap, 5_000_000);
    assert.equal(p.debtCeiling, 1_500_000); // 2 decimals
  });
}

// Account sync: what goes to the server and what stays on the device
{
  test('sharedSettings never includes RPC links, Own RPC only or notifications', () => {
    const s = sharedSettings({ warnHF: 1.6, rpcOverrides: { base: 'https://key.example' }, ownRpcOnly: true, notifyEnabled: false, morphoEnabled: true });
    assert.deepEqual(s, { warnHF: 1.6, morphoEnabled: true });
    for (const k of ['rpcOverrides', 'ownRpcOnly', 'notifyEnabled']) assert.equal(SHARED_KEYS.includes(k), false);
  });
  test('mergeSettings keeps device-only settings and applies the account', () => {
    const local = { warnHF: 1.5, rpcOverrides: { base: 'https://mine' }, ownRpcOnly: true, notifyEnabled: true, chainsEnabled: { base: true, polygon: true } };
    const m = mergeSettings(local, { warnHF: 1.8, chainsEnabled: { polygon: false }, rpcOverrides: { base: 'https://evil' } });
    assert.equal(m.warnHF, 1.8);
    assert.equal(m.rpcOverrides.base, 'https://mine');
    assert.equal(m.ownRpcOnly, true);
    assert.deepEqual(m.chainsEnabled, { base: true, polygon: false });
  });
  test('walletsFrom maps the account list', () => {
    assert.deepEqual(walletsFrom({ wallets: [{ address: '0xabc', label: null }] }), [{ address: '0xabc', label: '' }]);
    assert.deepEqual(walletsFrom(null), []);
  });
  const { walletLimitOf, FREE_WALLETS, PRO_WALLETS } = await import('../lib/store.js');
  test('wallet limit comes from the account, Free until it says', () => {
    assert.equal(FREE_WALLETS, 2);
    assert.equal(PRO_WALLETS, 10);
    assert.equal(walletLimitOf(null), 2);
    assert.equal(walletLimitOf({ walletLimit: null }), 2);
    assert.equal(walletLimitOf({ walletLimit: 10 }), 10);
    assert.equal(walletLimitOf({ walletLimit: 999 }), 10);
    assert.equal(walletLimitOf({ walletLimit: 2, entitlements: { wallets: 10 } }), 10, 'entitlements win');
  });
}

// Portfolio math and stress testing
{
  const { assetGroup, interestFor, positionInterest, portfolioSummary, exposure, concentration, uniquePositions, assetsText } = await import('../lib/portfolio.js');
  const { applyScenario, runScenario, breakingPoint, breakOrder, factorFor, PRESETS } = await import('../lib/stress.js');
  const { buildModel, withLiquidationPrices } = await import('../lib/risk.js');
  const { liqSentence } = await import('../lib/format.js');
  const asset = (symbol, price, supplied, borrowed, ltPct, borrowApy = 0, collateral = supplied > 0) => ({
    symbol, asset: '0x' + symbol, price, supplied, borrowed, suppliedUsd: supplied * price, borrowedUsd: borrowed * price, collateral, ltPct, borrowApy,
  });
  // A position as lib/check.js returns it, with the account figures the protocol would report
  const pos = (chain, assets, extra = {}) => {
    const collateralUsd = assets.reduce((s, a) => s + (a.collateral ? a.suppliedUsd : 0), 0);
    const debtUsd = assets.reduce((s, a) => s + a.borrowedUsd, 0);
    const lt = extra.ltPct ?? (collateralUsd > 0 ? assets.reduce((s, a) => s + (a.collateral ? a.suppliedUsd * a.ltPct : 0), 0) / collateralUsd : 0);
    const model = buildModel(assets, { collateralUsd, liquidationThresholdPct: lt });
    return {
      chain, chainName: extra.chainName || 'Ethereum', protocol: extra.protocol || 'Aave V3', wallet: { address: extra.wallet || '0xaaa' },
      collateralUsd, debtUsd, healthFactor: debtUsd > 0 ? (collateralUsd * lt) / 100 / debtUsd : null,
      details: { assets: withLiquidationPrices(model, assets), model },
    };
  };
  const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

  const single = pos('ethereum', [asset('WETH', 3000, 10, 0, 82.5), asset('USDC', 1, 0, 15000, 0, 6)]);
  const multi = pos('arbitrum', [asset('WETH', 3000, 10, 0, 82.5), asset('WBTC', 60000, 0.5, 0, 78), asset('USDC', 1, 0, 40000, 0, 10)], { chainName: 'Arbitrum' });
  const ethDebt = pos('base', [asset('wstETH', 3600, 10, 0, 81), asset('WETH', 3000, 0, 8, 0, 2.5)], { chainName: 'Base' });
  const usdcColl = pos('optimism', [asset('USDC', 1, 10000, 0, 78), asset('WETH', 3000, 0, 2, 0, 3)], { chainName: 'Optimism' });
  const morpho = pos('morpho-8453-abcdef01', [asset('cbBTC', 60000, 1, 0, 86), asset('USDC', 1, 0, 40000, 0, 7)], { protocol: 'Morpho', chainName: 'Base', wallet: '0xbbb' });

  test('asset groups', () => {
    for (const s of ['WETH', 'wstETH', 'weETH', 'ezETH', 'rETH', 'cbETH', 'ETHx', 'WETH.e']) assert.equal(assetGroup(s), 'eth', s);
    for (const s of ['WBTC', 'cbBTC', 'tBTC', 'LBTC']) assert.equal(assetGroup(s), 'btc', s);
    for (const s of ['USDC', 'USDT', 'DAI', 'GHO', 'USDe', 'sUSDe', 'EURC']) assert.equal(assetGroup(s), 'stable', s);
    for (const s of ['LINK', 'AAVE', 'ETHFI', 'ARB']) assert.equal(assetGroup(s), 'other', s);
  });
  test('interest at 10% APY on $100,000: $26.12 a day, $10,000 a year', () => {
    close(interestFor(100000, 10, 1 / 365), 26.1154, 1e-3);
    close(interestFor(100000, 10, 1), 10000);
    assert.equal(interestFor(0, 10, 1), 0);
  });
  test('position interest and debt-weighted APY', () => {
    const i = positionInterest(pos('x', [asset('WETH', 3000, 10, 0, 80), asset('USDC', 1, 0, 1000, 0, 5), asset('USDT', 1, 0, 3000, 0, 9)]));
    close(i.apy, 8);
    close(i.perYear, 1000 * 0.05 + 3000 * 0.09);
    assert.equal(positionInterest({ debtUsd: 500, healthFactor: 2 }), null, 'unknown assets: null, not $0');
  });
  test('portfolio summary: totals, counts, weighted APY, lowest health factor', () => {
    const s = portfolioSummary([single, multi, morpho, single]); // single passed twice: counted once
    assert.equal(s.positions, 3);
    close(s.collateralUsd, 30000 + 60000 + 60000);
    close(s.debtUsd, 15000 + 40000 + 40000);
    close(s.netUsd, 150000 - 95000);
    assert.equal(s.protocols, 2);
    assert.equal(s.chains, 3);
    assert.equal(s.wallets, 2);
    close(s.avgBorrowApy, (15000 * 6 + 40000 * 10 + 40000 * 7) / 95000);
    assert.equal(s.lowest, multi);
    assert.equal(s.unknownCost, 0);
  });
  test('summary leaves positions without USD values out of totals and counts them', () => {
    const noPrice = { chain: 'morpho-1-x', chainName: 'Ethereum', protocol: 'Morpho', wallet: { address: '0xccc' }, collateralUsd: null, debtUsd: null, healthFactor: 1.4, debtLabel: '5 FOO' };
    const s = portfolioSummary([single, noPrice]);
    assert.equal(s.unpriced, 1);
    close(s.collateralUsd, 30000);
  });
  test('exposure by asset and group adds up, with unattributed value kept separate', () => {
    const bare = { chain: 'polygon', chainName: 'Polygon', protocol: 'Aave V3', wallet: { address: '0xaaa' }, collateralUsd: 1000, debtUsd: 200, healthFactor: 4 };
    const e = exposure([single, multi, bare]);
    close(e.collateral.find((r) => r.symbol === 'WETH').usd, 60000);
    close(e.collateralGroups.btc, 30000);
    close(e.debtGroups.stable, 55000);
    close(e.unattributed.collateralUsd, 1000);
    close(e.collateral.reduce((s, r) => s + r.pct, 0) + (1000 / 91000) * 100, 100, 1e-9);
    assert.deepEqual(concentration(e).group, 'eth');
  });
  test('assets as text', () => {
    assert.equal(assetsText(multi.details.assets, 'collateral'), '10 WETH, 0.500 WBTC');
    assert.equal(assetsText(multi.details.assets, 'debt'), '40,000 USDC');
  });
  test('stress: no move reproduces the current health factor', () => {
    for (const p of [single, multi, ethDebt, usdcColl, morpho]) close(applyScenario(p, { moves: {} }).healthFactor, p.healthFactor);
  });
  test('stress: eMode thresholds stay consistent with the protocol figure', () => {
    const em = pos('ethereum', [asset('wstETH', 3600, 10, 0, 81), asset('WETH', 3000, 0, 10, 0, 2.5)], { ltPct: 95 }); // eMode LT 95% vs 81% normal
    close(em.details.model.k, 95 / 81);
    close(applyScenario(em, { moves: {} }).healthFactor, em.healthFactor);
    close(applyScenario(em, { symbols: { wstETH: -10 } }).healthFactor, (32400 * 0.95) / 30000);
  });
  test('stress: Aave with one and several collateral assets', () => {
    close(applyScenario(single, { moves: { eth: -20 } }).healthFactor, (24000 * 0.825) / 15000);
    close(applyScenario(multi, { moves: { eth: -20 } }).healthFactor, (24000 * 0.825 + 30000 * 0.78) / 40000);
    close(applyScenario(multi, { moves: { eth: -20, btc: -20 } }).healthFactor, multi.healthFactor * 0.8);
  });
  test('stress: borrowed ETH going up, and correlated collateral and debt', () => {
    close(applyScenario(usdcColl, { moves: { eth: 20 } }).healthFactor, 7800 / 7200);
    close(applyScenario(ethDebt, { moves: { eth: -30 } }).healthFactor, ethDebt.healthFactor); // both sides move
    assert.equal(breakingPoint(ethDebt, { eth: 1 }), null); // moving together can't liquidate it
  });
  test('stress: stablecoin depeg on collateral and on debt', () => {
    close(applyScenario(usdcColl, { moves: { stable: -5 } }).healthFactor, 7410 / 6000);
    close(applyScenario(single, { moves: { stable: -5 } }).healthFactor, 24750 / 14250); // cheaper debt
  });
  test('stress: Morpho uses the market LLTV on both legs', () => {
    close(applyScenario(morpho, { moves: { btc: -20 } }).healthFactor, (48000 * 0.86) / 40000);
    close(applyScenario(morpho, { moves: { stable: 5 } }).healthFactor, 51600 / 42000);
  });
  test('stress: one asset can override its group', () => {
    assert.equal(factorFor('WETH', { moves: { eth: -10 }, symbols: { WETH: -50 } }), 0.5);
    assert.equal(factorFor('weETH', { moves: { eth: -10 }, symbols: { WETH: -50 } }), 0.9);
    assert.equal(factorFor('WETH', { moves: { eth: -200 } }), 0);
  });
  test('stress: liquidatable flag and the fix to get back to the target', () => {
    const r = applyScenario(single, { moves: { eth: -45 } }, { target: 1.5 });
    assert.ok(r.liquidatable);
    close(r.toTarget.repayUsd, 15000 - (16500 * 0.825) / 1.5, 1e-6);
    close(r.toTarget.addAmount * 3000 * 0.55, r.toTarget.addUsd, 1e-6); // added WETH at the shocked price
  });
  test('stress: break points match the health factor formula', () => {
    close(breakingPoint(single).movePct, (15000 / 24750 - 1) * 100);
    close(applyScenario(single, { moves: { eth: breakingPoint(single).movePct } }).healthFactor, 1);
    const up = breakingPoint(usdcColl);
    assert.equal(up.direction, 'up');
    close(up.movePct, 30);
    assert.equal(breakingPoint(pos('z', [asset('WETH', 3000, 1, 0, 80)])), null, 'no debt');
  });
  test('stress: portfolio run ranks positions and totals add up', () => {
    const r = runScenario([single, multi, ethDebt, morpho], { moves: { eth: -30, btc: -30 } });
    assert.equal(r.rows[0].position, multi);
    close(r.totals.before.debtUsd, 15000 + 40000 + 24000 + 40000);
    close(r.totals.after.debtUsd, 15000 + 40000 + 24000 * 0.7 + 40000);
    assert.equal(r.liquidatable, 2); // multi 0.84, morpho 0.903
    assert.equal(r.unknown, 0);
    const order = breakOrder([single, multi, morpho]);
    assert.equal(order[0].position, multi);
    assert.ok(PRESETS.every((p) => p.id && p.name && p.moves));
  });
  test('liquidation prices say when other prices matter', () => {
    const p$ = (p) => `$${Math.round(p).toLocaleString('en-US')}`;
    const s1 = single.details.assets.find((a) => a.symbol === 'WETH');
    assert.equal(s1.liq.othersMove, false);
    assert.equal(liqSentence(s1, p$), 'Liquidated if WETH falls to $1,818 (−39.4%)');
    const m1 = multi.details.assets.find((a) => a.symbol === 'WETH');
    assert.equal(m1.liq.othersMove, true);
    assert.match(liqSentence(m1, p$), /, if other prices hold$/);
    const e1 = usdcColl.details.assets.find((a) => a.symbol === 'WETH');
    assert.equal(e1.liq.direction, 'up');
    assert.match(liqSentence(e1, p$), /^Liquidated if WETH rises to \$3,900 \(\+30\.0%\)$/);
  });
  test('stress: positions without asset details are reported as unknown', () => {
    const r = runScenario([single, { chain: 'x', healthFactor: 2, collateralUsd: 10, debtUsd: 5 }], { moves: { eth: -10 } });
    assert.equal(r.unknown, 1);
  });
}

// Stale readings: a market that can't be read keeps its last reading, marked stale
{
  const { carryOverStale, STALE_KEEP_MS } = await import('../lib/check.js');
  const now = 1_800_000_000_000;
  const prev = { updatedAt: now - 5 * 60e3, wallets: [{ address: '0xAbC', positions: [
    { chain: 'ethereum', healthFactor: 1.4 }, { chain: 'morpho-base-12345678', healthFactor: 1.2 }, { chain: 'arbitrum', healthFactor: 2, asOf: now - STALE_KEEP_MS - 1 },
  ] }] };
  test('unreadable markets keep their last reading, marked stale', () => {
    const cur = { address: '0xabc', positions: [{ chain: 'ethereum', healthFactor: 1.3 }], errors: [{ chain: 'morpho-base' }, { chain: 'arbitrum' }] };
    const kept = carryOverStale(cur, prev, now);
    assert.deepEqual(kept.map((p) => p.chain), ['morpho-base-12345678']); // ethereum was read; arbitrum is over 24 h old
    assert.equal(kept[0].stale, true);
    assert.equal(kept[0].asOf, prev.updatedAt);
  });
  test('no errors, no stale readings', () => {
    assert.deepEqual(carryOverStale({ address: '0xabc', positions: [], errors: [] }, prev, now), []);
    assert.deepEqual(carryOverStale({ address: '0xabc', positions: [], errors: [{ chain: 'ethereum' }] }, null, now), []);
  });
}

{
  const { rateStats, accruedInterest, downsample, sparkPath, rateKey, HOUR, DAY } = await import('../lib/history.js');
  console.log('\nhistory.js');
  const now = Date.UTC(2026, 11, 4, 12);
  // 40 days of hourly samples: 4% until 10 days ago, then 6%
  const series = [];
  for (let t = now - 40 * DAY; t <= now; t += HOUR) series.push([t, t < now - 10 * DAY ? 4 : 6]);
  test('rate averages over 24 hours, 7 and 30 days', () => {
    const s = rateStats(series, now);
    assert.equal(s.latest, 6);
    assert.equal(s.avg24h, 6);
    assert.equal(s.avg7d, 6);
    assert.ok(Math.abs(s.avg30d - (4 * 480 + 6 * 241) / 721) < 1e-9, String(s.avg30d)); // 20 days at 4%, 10 at 6%
    assert.equal(s.min30d, 4);
    assert.equal(s.max30d, 6);
    assert.equal(s.change24h, 0);
    assert.deepEqual(s.partial, []);
  });
  test('a young series says which averages are partial', () => {
    const s = rateStats(series.filter(([t]) => t >= now - 3 * DAY), now);
    assert.deepEqual(s.partial, ['avg7d', 'avg30d']);
    assert.equal(s.since, now - 3 * DAY);
    assert.equal(rateStats([], now), null);
    assert.equal(rateStats([[now, NaN]], now), null);
  });
  test('24 hour change compares with the last sample a day old', () => {
    const pts = [[now - 2 * DAY, 3], [now - DAY - HOUR, 5], [now, 4.5]];
    assert.equal(rateStats(pts, now).change24h, -0.5);
    assert.equal(rateStats([[now - HOUR, 5], [now, 4]], now).change24h, null);
  });
  test('interest paid: trapezoid sum, gaps add nothing', () => {
    const pts = [];
    for (let t = 0; t <= DAY; t += HOUR) pts.push([t, 24]); // $24/day for a day
    assert.ok(Math.abs(accruedInterest(pts) - 24) < 1e-9);
    assert.ok(Math.abs(accruedInterest([[0, 10], [HOUR, 14]]) - 0.5) < 1e-9); // mean 12/day for an hour
    assert.equal(accruedInterest([[0, 24], [10 * HOUR, 24]]), 0); // 10 hours without samples: not counted
    assert.equal(accruedInterest([[0, 24]]), 0);
  });
  test('downsample keeps at most max points and averages each bucket', () => {
    const d = downsample(series, 100);
    assert.ok(d.length <= 100 && d.length > 90);
    assert.equal(d[d.length - 1][0], now);
    assert.equal(d[0][1], 4);
    assert.deepEqual(downsample([[2, 1], [1, 3]]), [[1, 3], [2, 1]]);
    assert.deepEqual(downsample([[0, 1, null], [1, 3, 5]], 1), [[1, 2, 5]]);
  });
  test('sparkline path fits the box; floor widens the range', () => {
    const p = sparkPath([[0, 1], [1, 3]], 100, 20, { pad: 0 });
    assert.equal(p, 'M0.0 20.0 L100.0 0.0');
    assert.equal(sparkPath([[0, 2], [1, 2]], 100, 20, { pad: 0, floor: 1 }), 'M0.0 0.0 L100.0 0.0');
    assert.equal(sparkPath([[0, 2]], 100, 20), '');
    assert.equal(sparkPath([[0, 2], [1, Infinity], [2, 2]], 100, 20).split('L').length, 2);
  });
  test('rate keys are lower case market:asset', () => {
    assert.equal(rateKey('morpho-base-ab12cd34', '0xABCDEF0000000000000000000000000000000001'), 'morpho-base-ab12cd34:0xabcdef0000000000000000000000000000000001');
  });
}

{
  const { compareBorrows, optimizerRequest, assetFamily, chainOfMarket } = await import('../lib/optimizer.js');
  console.log('\noptimizer.js');
  const USDC = '0x00000000000000000000000000000000000000c1';
  const WETH = '0x00000000000000000000000000000000000000e1';
  const WBTC = '0x00000000000000000000000000000000000000b1';
  // $20k WETH + $5k WBTC collateral, $10k USDC debt at 6% on Aave Ethereum
  const pos = {
    chain: 'ethereum', protocol: 'Aave V3', healthFactor: 2.03,
    details: { assets: [
      { symbol: 'WETH', asset: WETH, suppliedUsd: 20000, borrowedUsd: 0, collateral: true, ltPct: 83 },
      { symbol: 'WBTC', asset: WBTC, suppliedUsd: 5000, borrowedUsd: 0, collateral: true, ltPct: 78 },
      { symbol: 'USDC', asset: USDC, suppliedUsd: 0, borrowedUsd: 10000, collateral: false, borrowApy: 6 },
    ] },
  };
  const row = (market, chain, symbol, asset, o = {}) => ({ market, chain, protocol: market === 'spark' ? 'Spark' : 'Aave V3', asset, symbol, borrowApy: 0, ltPct: 0, ltvPct: 0, canBorrow: true, canSupply: true, isolatedCollateral: false, borrowableInIsolation: false, siloed: false, borrowableUsd: 1e9, ...o });
  const cat = {
    aave: [
      row('ethereum', 'ethereum', 'USDC', USDC, { borrowApy: 6 }),
      row('spark', 'ethereum', 'USDC', USDC, { borrowApy: 4.5 }),
      row('spark', 'ethereum', 'WETH', WETH, { ltPct: 80, ltvPct: 75 }), // WBTC isn't on Spark here
      row('base', 'base', 'USDC', '0x0000000000000000000000000000000000000ba5', { borrowApy: 3, borrowableUsd: 4000 }),
      row('base', 'base', 'WETH', '0x0000000000000000000000000000000000000ba6', { ltPct: 83, ltvPct: 80 }),
      row('base', 'base', 'cbBTC', '0x0000000000000000000000000000000000000ba7', { ltPct: 78, ltvPct: 73 }),
      row('arbitrum', 'arbitrum', 'USDC.e', '0x0000000000000000000000000000000000000a11', { borrowApy: 5 }),
      row('arbitrum', 'arbitrum', 'WETH', '0x0000000000000000000000000000000000000a12', { ltPct: 80, ltvPct: 75 }),
      row('optimism', 'optimism', 'USDC', '0x0000000000000000000000000000000000000c0c', { borrowApy: 2, canBorrow: false }),
      row('optimism', 'optimism', 'WETH', '0x0000000000000000000000000000000000000c0e', { ltPct: 80, ltvPct: 75 }),
      row('polygon', 'polygon', 'USDC', '0x0000000000000000000000000000000000000d0c', { borrowApy: 9 }),
      row('polygon', 'polygon', 'WETH', '0x0000000000000000000000000000000000000d0e', { ltPct: 80, ltvPct: 75 }),
    ],
    morpho: [
      { market: 'morpho-ethereum-aaaaaaaa', marketId: '0xaa', chain: 'ethereum', protocol: 'Morpho', asset: USDC, symbol: 'USDC', collateralToken: WETH, collateralSymbol: 'WETH', lltvPct: 86, borrowApy: 4, canBorrow: true, borrowableUsd: 50000 },
      { market: 'morpho-ethereum-bbbbbbbb', marketId: '0xbb', chain: 'ethereum', protocol: 'Morpho', asset: USDC, symbol: 'USDC', collateralToken: '0x00000000000000000000000000000000000000ff', collateralSymbol: 'X', lltvPct: 90, borrowApy: 1, canBorrow: true, borrowableUsd: 50000 },
      { market: 'morpho-base-cccccccc', marketId: '0xcc', chain: 'base', protocol: 'Morpho', asset: USDC, symbol: 'USDC', collateralToken: WETH, lltvPct: 86, borrowApy: 1, canBorrow: true, borrowableUsd: 50000 },
    ],
    averages: { [`spark:${USDC}`]: 4.8, [`ethereum:${USDC}`]: 5.5 },
  };
  const [e] = compareBorrows([pos], cat);
  test('same chain: Spark and the Morpho WETH market, cheaper first', () => {
    assert.deepEqual(e.sameChain.map((r) => r.market), ['morpho-ethereum-aaaaaaaa', 'spark']);
    const spark = e.sameChain.find((r) => r.market === 'spark');
    assert.equal(spark.deltaPts, 1.5);
    assert.equal(spark.savingPerYearUsd, 150);
    assert.ok(Math.abs(spark.healthFactor - (20000 * 0.8) / 10000) < 1e-9); // WBTC not counted
    assert.ok(spark.notes.some((n) => /WBTC not accepted/.test(n)));
    assert.ok(Math.abs(spark.savingPerYearAvgUsd - 70) < 1e-9); // 7-day averages: 5.5% vs 4.8%
    assert.equal(spark.avg7d, 4.8);
  });
  test('Morpho: only the matching collateral counts, at the market LLTV', () => {
    const m = e.sameChain[0];
    assert.ok(Math.abs(m.healthFactor - (20000 * 0.86) / 10000) < 1e-9);
    assert.ok(m.notes.some((n) => /only WETH counts/.test(n)));
    assert.equal(m.lltvPct, 86);
  });
  test('other chains match by asset family, skip disabled borrowing and pricier markets', () => {
    assert.deepEqual(e.otherChains.map((r) => r.market).sort(), ['arbitrum', 'base']);
    const arb = e.otherChains.find((r) => r.market === 'arbitrum');
    assert.ok(arb.notes.some((n) => /borrows USDC\.e, not USDC/.test(n)));
    assert.ok(arb.notes.some((n) => /WBTC not accepted/.test(n))); // cbBTC is a different asset than WBTC
  });
  test('not enough to borrow there: shown, flagged, never the best', () => {
    const base = e.otherChains.find((r) => r.market === 'base');
    assert.equal(base.enoughLiquidity, false);
    assert.equal(e.best.market, 'morpho-ethereum-aaaaaaaa');
    assert.equal(e.best.savingPerYearUsd, 200);
  });
  test('current market, rate and yearly cost', () => {
    assert.equal(e.current.market, 'ethereum');
    assert.equal(e.current.perYearUsd, 600);
    assert.equal(e.current.avg7d, 5.5);
    assert.equal(e.count, 4);
  });
  test('over the max LTV there is flagged and not best', () => {
    const tight = { ...pos, details: { assets: pos.details.assets.map((a) => (a.symbol === 'USDC' ? { ...a, borrowedUsd: 15500 } : a)) } };
    const c = { aave: cat.aave.filter((r) => r.market !== 'base'), morpho: [] };
    const [t] = compareBorrows([tight], c);
    const spark = t.sameChain.find((r) => r.market === 'spark');
    assert.equal(spark.overLtv, true); // 20k x 75% = 15k < 15.5k
    assert.notEqual(t.best?.market, 'spark');
  });
  test('isolated collateral only backs assets borrowable in isolation', () => {
    const iso = { aave: [row('spark', 'ethereum', 'USDC', USDC, { borrowApy: 1 }), row('spark', 'ethereum', 'WETH', WETH, { ltPct: 80, ltvPct: 75, isolatedCollateral: true })], morpho: [] };
    assert.equal(compareBorrows([pos], iso)[0].count, 0);
    iso.aave[0].borrowableInIsolation = true;
    const [r] = compareBorrows([pos], iso)[0].sameChain;
    assert.ok(r.notes.some((n) => /isolated collateral/.test(n)));
  });
  test('request carries markets and tokens only', () => {
    const req = optimizerRequest([{ ...pos, wallet: { address: '0xabc' } }, pos]);
    assert.equal(req.pairs.length, 1);
    assert.deepEqual(req.pairs[0], { market: 'ethereum', chain: 'ethereum', loan: USDC, loanSymbol: 'USDC', collateral: [{ asset: WETH, symbol: 'WETH' }, { asset: WBTC, symbol: 'WBTC' }] });
    assert.ok(!JSON.stringify(req).includes('0xabc'));
  });
  test('asset families and market chains', () => {
    assert.equal(assetFamily('USDC.e'), 'usdc');
    assert.equal(assetFamily('USDbC'), 'usdc');
    assert.equal(assetFamily('cbBTC'), 'cbbtc');
    assert.equal(chainOfMarket('spark'), 'ethereum');
    assert.equal(chainOfMarket('morpho-base-ab12cd34'), 'base');
    assert.equal(compareBorrows([], cat).length, 0);
  });
}

// The veynt.app dashboard and calculator run a copy of lib/ (site/js/veynt/). Keep it identical: npm run sync-site
{
  const { readdirSync, readFileSync, existsSync } = await import('node:fs');
  const lib = new URL('../lib/', import.meta.url);
  const siteLib = new URL('../site/js/veynt/', import.meta.url);
  if (existsSync(siteLib)) {
    test('site/js/veynt is an exact copy of lib/', () => {
      const names = readdirSync(lib).filter((n) => n.endsWith('.js')).sort();
      assert.deepEqual(readdirSync(siteLib).filter((n) => n.endsWith('.js')).sort(), names);
      for (const n of names) assert.equal(readFileSync(new URL(n, siteLib), 'utf8'), readFileSync(new URL(n, lib), 'utf8'), `${n} differs: run npm run sync-site`);
    });
  }
}

console.log(`\n${passed} tests passed`);
