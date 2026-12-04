// Portfolio stress testing (pure, unit-tested).
//
// Each position is recalculated with its own protocol's rules, through the per-position model from lib/risk.js:
// - Aave V3 and Spark: every collateral asset counts with its own liquidation threshold, scaled (k) so the total
//   matches the threshold the protocol reports (this is what keeps eMode positions consistent). Debt counts at
//   its own price, so borrowed ETH going up raises the debt.
// - Morpho Blue: one collateral and one loan asset per market; health = LLTV x collateral value / debt value,
//   both at the market's oracle prices. Moving either leg changes the ratio, like Morpho's own check.
// All results are estimates at current oracle prices: real liquidations follow the protocol's price feeds,
// which can lag or differ from market prices.

import { toReachTarget } from './risk.js';
import { assetGroup } from './portfolio.js';

/** Ready-made scenarios. Moves are in % per asset group; `symbols` overrides one asset. */
export const PRESETS = [
  { id: 'eth-10', name: 'ETH −10%', moves: { eth: -10 } },
  { id: 'eth-20', name: 'ETH −20%', moves: { eth: -20 } },
  { id: 'eth-30', name: 'ETH −30%', moves: { eth: -30 } },
  { id: 'btc-20', name: 'BTC −20%', moves: { btc: -20 } },
  { id: 'crypto-20', name: 'All crypto −20%', moves: { eth: -20, btc: -20, other: -20 } },
  { id: 'crypto-40', name: 'All crypto −40%', moves: { eth: -40, btc: -40, other: -40 } },
  { id: 'eth+20', name: 'ETH +20%', moves: { eth: 20 } },
  { id: 'depeg-5', name: 'Stablecoins −5%', moves: { stable: -5 } },
];

/** Price factor for an asset under a scenario: 1 + move/100, never below 0. */
export function factorFor(symbol, scenario) {
  const s = scenario || {};
  const move = s.symbols?.[symbol] ?? s.moves?.[assetGroup(symbol)] ?? 0;
  return Math.max(0, 1 + Number(move || 0) / 100);
}

const effLt = (model, a) => (a.collateral ? (a.ltPct / 100) * model.k : 0);

/** The position's assets at scenario prices, and its model rebuilt from them. */
export function shockedAssets(position, scenario) {
  const { assets, model } = position.details;
  const out = assets.map((a) => {
    const f = factorFor(a.symbol, scenario);
    return { ...a, price: a.price * f, suppliedUsd: a.suppliedUsd * f, borrowedUsd: a.borrowedUsd * f, factor: f };
  });
  const W = out.reduce((s, a) => s + a.suppliedUsd * effLt(model, a), 0);
  const D = out.reduce((s, a) => s + a.borrowedUsd, 0);
  return { assets: out, model: { k: model.k, W, D } };
}

/**
 * One position under a scenario.
 * Returns { known:false } when the position's assets couldn't be read (no model).
 */
export function applyScenario(position, scenario, { target = 1.5 } = {}) {
  if (!position?.details?.model || !position.details.assets?.length) return { known: false };
  const { assets, model } = shockedAssets(position, scenario);
  const collateralUsd = assets.reduce((s, a) => s + (a.collateral ? a.suppliedUsd : 0), 0);
  const hf = model.D > 0 ? model.W / model.D : null;
  const fix = hf !== null && hf < target ? toReachTarget(model, assets, target) : null;
  return {
    known: true,
    healthFactor: hf,
    collateralUsd,
    debtUsd: model.D,
    liquidatable: hf !== null && hf < 1,
    toTarget: fix,
  };
}

/**
 * The whole portfolio under a scenario: every position, and totals before and after.
 * Positions are ranked by their health factor after the move (no debt last).
 */
export function runScenario(positions, scenario, opts = {}) {
  const rows = positions.map((p) => ({ position: p, before: p.healthFactor ?? null, after: applyScenario(p, scenario, opts) }));
  const known = rows.filter((r) => r.after.known);
  const sum = (arr, f) => arr.reduce((s, x) => s + (f(x) > 0 ? f(x) : 0), 0);
  const totals = {
    before: { collateralUsd: sum(known, (r) => r.position.collateralUsd), debtUsd: sum(known, (r) => r.position.debtUsd) },
    after: { collateralUsd: sum(known, (r) => r.after.collateralUsd), debtUsd: sum(known, (r) => r.after.debtUsd) },
  };
  totals.before.netUsd = totals.before.collateralUsd - totals.before.debtUsd;
  totals.after.netUsd = totals.after.collateralUsd - totals.after.debtUsd;
  const rank = (r) => (r.after.known && r.after.healthFactor !== null ? r.after.healthFactor : Infinity);
  rows.sort((a, b) => rank(a) - rank(b));
  return {
    rows,
    totals,
    liquidatable: known.filter((r) => r.after.liquidatable).length,
    unknown: rows.length - known.length,
  };
}

/**
 * How far the selected asset groups can move together before this position reaches health factor 1.
 * `weights` says which groups move (1) and which hold (0), e.g. { eth: 1, btc: 1, other: 1, stable: 0 }.
 * The health factor is (W0 + t·W1) / (D0 + t·D1) for a move of t, so the break point is exact:
 * t* = (D0 − W0) / (W1 − D1). Returns { movePct, direction } or null when that move can't liquidate it.
 */
export function breakingPoint(position, weights = { eth: 1, btc: 1, other: 1, stable: 0 }) {
  const d = position?.details;
  if (!d?.model || !(d.model.D > 0)) return null;
  let W0 = 0;
  let W1 = 0;
  let D0 = 0;
  let D1 = 0;
  for (const a of d.assets) {
    const w = weights[assetGroup(a.symbol)] || 0;
    const wc = a.suppliedUsd * effLt(d.model, a);
    W0 += wc;
    W1 += wc * w;
    D0 += a.borrowedUsd;
    D1 += a.borrowedUsd * w;
  }
  if (W0 <= D0) return { movePct: 0, direction: 'now' }; // already at or below 1
  const denom = W1 - D1;
  if (Math.abs(denom) < 1e-9) return null; // the move changes both sides equally
  const t = (D0 - W0) / denom; // as a fraction
  if (t <= -1 + 1e-9) return null; // would need prices at or below zero (e.g. collateral and debt that move together)
  return { movePct: t * 100, direction: t < 0 ? 'down' : 'up' };
}

/** Positions ordered by how small a market move liquidates them (the first to break first). */
export function breakOrder(positions, weights) {
  return positions
    .map((p) => ({ position: p, point: breakingPoint(p, weights) }))
    .filter((x) => x.point)
    .sort((a, b) => Math.abs(a.point.movePct) - Math.abs(b.point.movePct));
}
