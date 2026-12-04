// Portfolio-wide numbers across every wallet, protocol and chain (pure, unit-tested).
// Shared by the extension, the veynt.app dashboard and (later) the server and the AI assistant, so every
// surface shows the same figures. Input positions are the ones lib/check.js returns, optionally with
// { wallet: { address, label } } added by the caller.
//
// Rules:
// - Totals come from one check run, so every value shares one valuation time.
// - A position counts once per wallet and market, even if it is passed twice.
// - Positions without USD values (e.g. a Morpho loan token with no price) are left out of USD totals and counted.
// - Protocol risk metrics (health factors, LLTVs) are never merged into a portfolio-wide number.

import { isStable } from './risk.js';

const DAY = 1 / 365;

/** ETH-like, BTC-like, stablecoin or other, from the token symbol. Used for exposure and stress scenarios. */
export function assetGroup(symbol) {
  const s = String(symbol || '');
  if (isStable(s)) return 'stable';
  if (/btc/i.test(s)) return 'btc';
  if (/(eth|ethx)$/i.test(s) || /^weth\.e$/i.test(s)) return 'eth';
  return 'other';
}

export const GROUP_NAMES = { eth: 'ETH and staked ETH', btc: 'BTC', stable: 'Stablecoins', other: 'Other assets' };

/** Interest for `years` on `usd` at a yearly APY in % (compounded, the way the protocols quote APY). */
export const interestFor = (usd, apyPct, years) => (usd > 0 && apyPct > 0 ? usd * (Math.pow(1 + apyPct / 100, years) - 1) : 0);

/**
 * One position's borrowing cost at current rates, from its borrowed assets.
 * Returns null when the assets aren't known (details failed), so callers can say "unknown" instead of $0.
 */
export function positionInterest(p) {
  const assets = p?.details?.assets;
  const debt = p?.debtUsd > 0 ? p.debtUsd : 0;
  if (!assets) return debt > 0 ? null : { perDay: 0, per7d: 0, per30d: 0, perYear: 0, apy: null, debtUsd: 0 };
  const borrowed = assets.filter((a) => a.borrowedUsd > 0 && Number.isFinite(a.borrowApy));
  const sum = (years) => borrowed.reduce((s, a) => s + interestFor(a.borrowedUsd, a.borrowApy, years), 0);
  const debtUsd = borrowed.reduce((s, a) => s + a.borrowedUsd, 0);
  return {
    perDay: sum(DAY),
    per7d: sum(7 * DAY),
    per30d: sum(30 * DAY),
    perYear: sum(1),
    apy: debtUsd > 0 ? borrowed.reduce((s, a) => s + a.borrowApy * a.borrowedUsd, 0) / debtUsd : null,
    debtUsd,
  };
}

const hasDebt = (p) => p.healthFactor !== null && p.healthFactor !== undefined;
const posKey = (p) => `${String(p.wallet?.address || p.address || '').toLowerCase()}|${p.chain}`;

/** Keep the first copy of each wallet + market. */
export function uniquePositions(positions) {
  const seen = new Set();
  return (positions || []).filter((p) => {
    const k = posKey(p);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Portfolio summary: totals, borrowing cost, counts and the lowest health factor (with its position).
 * @param {Array} positions
 */
export function portfolioSummary(positions) {
  const list = uniquePositions(positions);
  let collateralUsd = 0;
  let debtUsd = 0;
  let unpriced = 0;
  const cost = { perDay: 0, per7d: 0, per30d: 0, perYear: 0 };
  let apyNum = 0;
  let apyDen = 0;
  let unknownCost = 0;
  for (const p of list) {
    if (p.collateralUsd === null || p.collateralUsd === undefined || p.debtUsd === null || p.debtUsd === undefined) unpriced++;
    if (p.collateralUsd > 0) collateralUsd += p.collateralUsd;
    if (p.debtUsd > 0) debtUsd += p.debtUsd;
    const i = positionInterest(p);
    if (!i) {
      unknownCost++;
      continue;
    }
    for (const k of Object.keys(cost)) cost[k] += i[k];
    if (i.apy !== null) {
      apyNum += i.apy * i.debtUsd;
      apyDen += i.debtUsd;
    }
  }
  const withDebt = list.filter(hasDebt).sort((a, b) => a.healthFactor - b.healthFactor);
  return {
    collateralUsd,
    debtUsd,
    netUsd: collateralUsd - debtUsd,
    positions: list.length,
    borrowing: withDebt.length,
    protocols: new Set(list.map((p) => p.protocol)).size,
    chains: new Set(list.map((p) => p.chainName)).size,
    wallets: new Set(list.map((p) => String(p.wallet?.address || p.address || '').toLowerCase()).filter(Boolean)).size,
    interest: cost,
    avgBorrowApy: apyDen > 0 ? apyNum / apyDen : null,
    unknownCost, // positions with debt whose borrowed assets couldn't be read
    unpriced, // positions left out of USD totals
    stale: list.filter((p) => p.stale).length,
    lowest: withDebt[0] || null,
  };
}

/**
 * Collateral and debt by asset and by group, in USD. Value a position reports but whose assets couldn't be
 * read goes to `unattributed`, so the parts always add up to the totals.
 */
export function exposure(positions) {
  const list = uniquePositions(positions);
  const coll = new Map();
  const debt = new Map();
  const add = (m, symbol, usd) => {
    const cur = m.get(symbol) || { symbol, group: assetGroup(symbol), usd: 0 };
    cur.usd += usd;
    m.set(symbol, cur);
  };
  let unCollateral = 0;
  let unDebt = 0;
  for (const p of list) {
    const assets = p.details?.assets;
    if (!assets) {
      if (p.collateralUsd > 0) unCollateral += p.collateralUsd;
      if (p.debtUsd > 0) unDebt += p.debtUsd;
      continue;
    }
    for (const a of assets) {
      if (a.collateral && a.suppliedUsd > 0) add(coll, a.symbol, a.suppliedUsd);
      if (a.borrowedUsd > 0) add(debt, a.symbol, a.borrowedUsd);
    }
  }
  const sorted = (m) => [...m.values()].sort((a, b) => b.usd - a.usd);
  const groups = (rows) => {
    const g = { eth: 0, btc: 0, stable: 0, other: 0 };
    for (const r of rows) g[r.group] += r.usd;
    return g;
  };
  const c = sorted(coll);
  const d = sorted(debt);
  const share = (rows, extra) => {
    const total = rows.reduce((s, r) => s + r.usd, 0) + extra;
    return rows.map((r) => ({ ...r, pct: total > 0 ? (r.usd / total) * 100 : 0 }));
  };
  return {
    collateral: share(c, unCollateral),
    debt: share(d, unDebt),
    collateralGroups: groups(c),
    debtGroups: groups(d),
    unattributed: { collateralUsd: unCollateral, debtUsd: unDebt },
  };
}

/** Largest share of collateral in one asset group, e.g. { group: 'eth', pct: 82 }. */
export function concentration(exp) {
  const g = exp.collateralGroups;
  const total = Object.values(g).reduce((s, v) => s + v, 0) + exp.unattributed.collateralUsd;
  if (!(total > 0)) return null;
  const [group, usd] = Object.entries(g).sort((a, b) => b[1] - a[1])[0];
  return { group, pct: (usd / total) * 100 };
}

/** The assets a position lists, as short text: "12.5 WETH, 3,000 USDC". */
export function assetsText(assets, side) {
  const rows = (assets || []).filter((a) => (side === 'collateral' ? a.collateral && a.suppliedUsd > 0.01 : a.borrowedUsd > 0.01));
  return rows
    .sort((a, b) => (side === 'collateral' ? b.suppliedUsd - a.suppliedUsd : b.borrowedUsd - a.borrowedUsd))
    .map((a) => `${fmtAmount(side === 'collateral' ? a.supplied : a.borrowed)} ${a.symbol}`)
    .join(', ');
}

export function fmtAmount(n) {
  if (!Number.isFinite(n)) return '—';
  if (n >= 1000) return Math.round(n).toLocaleString('en-US');
  if (n >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 3 });
  return n === 0 ? '0' : n.toPrecision(3);
}
