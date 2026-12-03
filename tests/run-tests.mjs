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
