// Predictive risk math (pure, unit-tested). Used by Veynt Pro's server.
// Assets and models come from lib/risk.js: { symbol, asset, price, supplied, borrowed, suppliedUsd,
// borrowedUsd, collateral, ltPct, borrowApy, supplyApy }, model { k, W, D }.

const HOUR_MS = 60 * 60 * 1000;
const effLt = (model, a) => (a.collateral ? (a.ltPct / 100) * model.k : 0);

/** Health factor if asset prices were `prices` (Map of lowercase asset address -> USD) instead of the oracle's. */
export function hfAtPrices(model, assets, prices) {
  let W = 0;
  let D = 0;
  for (const a of assets) {
    const p = prices.get(String(a.asset).toLowerCase());
    const f = p > 0 && a.price > 0 ? p / a.price : 1;
    W += a.suppliedUsd * f * effLt(model, a);
    D += a.borrowedUsd * f;
  }
  return D > 0 ? W / D : null;
}

/**
 * Compare the protocol's oracle prices with market prices.
 * Returns the health factor at market prices and each asset's gap (market vs oracle, in %).
 */
export function oracleGap(model, assets, marketPrices) {
  const gaps = [];
  for (const a of assets) {
    const m = marketPrices.get(String(a.asset).toLowerCase());
    if (!(m > 0) || !(a.price > 0)) continue;
    gaps.push({ symbol: a.symbol, oracle: a.price, market: m, gapPct: (m / a.price - 1) * 100, collateral: !!a.collateral && a.suppliedUsd > 0 });
  }
  return { hfMarket: hfAtPrices(model, assets, marketPrices), gaps };
}

/**
 * Price trend from samples [[timestampMs, price], ...]: least-squares slope of ln(price), per hour.
 * Needs at least 6 samples spanning 30+ minutes; returns null otherwise.
 */
export function trendPerHour(samples, now = Date.now(), windowMs = HOUR_MS) {
  const pts = samples.filter(([t, p]) => now - t <= windowMs && p > 0);
  if (pts.length < 6) return null;
  const span = pts[pts.length - 1][0] - pts[0][0];
  if (span < 30 * 60 * 1000) return null;
  const xs = pts.map(([t]) => (t - pts[0][0]) / HOUR_MS);
  const ys = pts.map(([, p]) => Math.log(p));
  const n = xs.length;
  const mx = xs.reduce((s, x) => s + x, 0) / n;
  const my = ys.reduce((s, y) => s + y, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  return den > 0 ? num / den : null; // d ln(price) / d hour
}

/**
 * Hours until the price reaches the liquidation price at the current trend, or null when it's moving away
 * (or too slowly to matter: under 0.1% an hour).
 */
export function hoursToLiquidation(liq, price, slopePerHour) {
  if (!liq || !(price > 0) || slopePerHour === null || slopePerHour === undefined) return null;
  if (Math.abs(slopePerHour) < 0.001) return null;
  const needed = Math.log(liq.price / price); // negative for a fall, positive for a rise
  if ((liq.direction === 'down' && slopePerHour >= 0) || (liq.direction === 'up' && slopePerHour <= 0)) return null;
  const h = needed / slopePerHour;
  return h > 0 && Number.isFinite(h) ? h : null;
}

/**
 * Days until interest alone (no price change) pulls the health factor down to `targetHF`.
 * Collateral grows at its supply APY, debt at its borrow APY. Null if the position isn't drifting down.
 */
export function driftDays(model, assets, targetHF) {
  if (!(model.D > 0) || !(model.W > 0)) return null;
  let wGrowth = 0;
  let dGrowth = 0;
  for (const a of assets) {
    const w = a.suppliedUsd * effLt(model, a);
    wGrowth += w * Math.log(1 + (a.supplyApy || 0) / 100);
    dGrowth += a.borrowedUsd * Math.log(1 + (a.borrowApy || 0) / 100);
  }
  const sW = wGrowth / model.W; // continuous yearly growth of weighted collateral
  const sD = dGrowth / model.D; // continuous yearly growth of debt
  const net = sW - sD;
  const hf = model.W / model.D;
  if (!(net < 0) || !(hf > targetHF)) return null;
  const years = Math.log(targetHF / hf) / net;
  return years > 0 ? years * 365 : null;
}

/** What changed in a reserve's risk settings since last time, relevant to someone holding it. */
export function reserveChanges(prev, cur) {
  if (!prev) return [];
  const out = [];
  if (cur.ltBps < prev.ltBps) out.push({ kind: 'lt', from: prev.ltBps / 100, to: cur.ltBps / 100 });
  if (cur.ltvBps < prev.ltvBps) out.push({ kind: 'ltv', from: prev.ltvBps / 100, to: cur.ltvBps / 100 });
  if (cur.paused && !prev.paused) out.push({ kind: 'paused' });
  if (!cur.paused && prev.paused) out.push({ kind: 'unpaused' });
  if (cur.frozen && !prev.frozen) out.push({ kind: 'frozen' });
  return out;
}
