// Borrow Optimizer (pure, unit-tested). Read-only comparison: for each asset you borrow, which other markets lend
// the same asset against the collateral you already have, at what rate, how much is available there, and what
// your health factor would be. It never tells anyone to move: it lays out the numbers and their limits.
//
// Inputs come from two places: your positions (lib/check.js) and a market catalogue built by the server from
// public on-chain data (Aave V3 and Spark reserves via loadMarketCatalogue, Morpho markets via
// loadMorphoMarketStates), with 7-day rate averages from the stored history when there are any.

import { rateKey } from './history.js';

// Same asset under different names (bridged versions, native vs wrapped). Matching across chains goes through this.
const FAMILY = {
  usdc: 'usdc', 'usdc.e': 'usdc', usdbc: 'usdc', 'usdc.e (bridged)': 'usdc',
  usdt: 'usdt', usdt0: 'usdt', 'usd₮0': 'usdt', 'usd₮': 'usdt',
  weth: 'weth', eth: 'weth',
  dai: 'dai', 'dai.e': 'dai', usds: 'usds', gho: 'gho', usde: 'usde', susde: 'susde', pyusd: 'pyusd', frax: 'frax',
  wbtc: 'wbtc', 'wbtc.e': 'wbtc', cbbtc: 'cbbtc', tbtc: 'tbtc', lbtc: 'lbtc',
  wsteth: 'wsteth', weeth: 'weeth', reth: 'reth', cbeth: 'cbeth', rseth: 'rseth', ezeth: 'ezeth', oseth: 'oseth',
};
export const assetFamily = (symbol) => {
  const s = String(symbol || '').trim().toLowerCase();
  return FAMILY[s] || s;
};

/** The chain a market is on: 'spark' -> 'ethereum', 'morpho-base-ab12cd34' -> 'base', 'arbitrum' -> 'arbitrum'. */
export function chainOfMarket(market) {
  const m = String(market || '');
  if (m === 'spark') return 'ethereum';
  if (m.startsWith('morpho-')) return m.split('-')[1];
  return m;
}

const collateralOf = (p) => (p.details?.assets || []).filter((a) => a.collateral && a.suppliedUsd > 0.01);
const borrowsOf = (p) => (p.details?.assets || []).filter((a) => a.borrowedUsd > 0.01 && a.asset);

/**
 * What the server needs to build a catalogue for these positions: borrowed and collateral assets, with chains.
 * Only markets and token contracts, never a wallet address.
 */
export function optimizerRequest(positions) {
  const pairs = [];
  const seen = new Set();
  for (const p of positions) {
    const coll = collateralOf(p);
    for (const a of borrowsOf(p)) {
      const pair = {
        market: p.chain,
        chain: chainOfMarket(p.chain),
        loan: a.asset.toLowerCase(),
        loanSymbol: a.symbol,
        collateral: coll.map((c) => ({ asset: c.asset.toLowerCase(), symbol: c.symbol })).slice(0, 8),
      };
      const k = JSON.stringify(pair);
      if (seen.has(k)) continue;
      seen.add(k);
      pairs.push(pair);
    }
  }
  return { pairs: pairs.slice(0, 20) };
}

function aaveAlternative(p, row, market, coll, debtUsd) {
  const same = chainOfMarket(market.id) === chainOfMarket(p.chain);
  const match = (c) => (r) => (same ? r.asset === c.asset.toLowerCase() : assetFamily(r.symbol) === assetFamily(c.symbol));
  const notes = [];
  let ltw = 0;
  let ltvw = 0;
  const counted = [];
  const missing = [];
  for (const c of coll) {
    const r = market.rows.find(match(c));
    const accepted = r && r.canSupply && r.ltPct > 0 && (!r.isolatedCollateral || row.borrowableInIsolation);
    if (!accepted) {
      missing.push(c.symbol);
      continue;
    }
    if (r.isolatedCollateral) notes.push(`${r.symbol} is isolated collateral there (capped total borrowing)`);
    ltw += (c.suppliedUsd * r.ltPct) / 100;
    ltvw += (c.suppliedUsd * r.ltvPct) / 100;
    counted.push(c.symbol);
  }
  if (!(ltw > 0)) return null;
  if (missing.length) notes.push(`${missing.join(', ')} not accepted as collateral there`);
  if (row.siloed) notes.push(`${row.symbol} is siloed there: it can't be borrowed alongside other assets`);
  return { hf: ltw / debtUsd, overLtv: debtUsd > ltvw, notes, counted };
}

/**
 * Compare every borrowed asset against the catalogue.
 * @param positions positions with details (from lib/check.js); each may carry `wallet` for display
 * @param catalogue { aave: rows, morpho: rows, averages: { 'market:asset': avg7d }, at }
 * @returns one entry per borrowed asset: { position, asset, current, sameChain, otherChains, best, count }
 */
export function compareBorrows(positions, catalogue, { perGroup = 5, minDeltaPts = 0.05 } = {}) {
  const aaveRows = catalogue?.aave || [];
  const morphoRows = catalogue?.morpho || [];
  const avg = catalogue?.averages || {};
  // Group Aave rows by market, once
  const markets = new Map(); // market id -> { id, rows }
  for (const r of aaveRows) {
    if (!markets.has(r.market)) markets.set(r.market, { id: r.market, rows: [] });
    markets.get(r.market).rows.push(r);
  }

  const out = [];
  for (const p of positions) {
    const coll = collateralOf(p);
    const chain = chainOfMarket(p.chain);
    for (const a of borrowsOf(p)) {
      const debtUsd = a.borrowedUsd;
      const cur = { market: p.chain, protocol: p.protocol, apy: a.borrowApy, avg7d: avg[rateKey(p.chain, a.asset)] ?? null };
      cur.perYearUsd = (debtUsd * cur.apy) / 100;
      const rows = [];
      const push = (row, fit, kind) => {
        const r7 = avg[rateKey(row.market, row.asset)] ?? null;
        const deltaPts = cur.apy - row.borrowApy;
        const cheaperOnAvg = cur.avg7d !== null && r7 !== null ? cur.avg7d - r7 >= minDeltaPts : null;
        if (!(deltaPts >= minDeltaPts) && !cheaperOnAvg) return;
        const notes = [...fit.notes];
        if (assetFamily(row.symbol) === assetFamily(a.symbol) && row.symbol !== a.symbol) notes.push(`borrows ${row.symbol}, not ${a.symbol}`);
        if (row.capLimited) notes.push('limited by the borrow cap');
        rows.push({
          kind,
          market: row.market,
          marketId: row.marketId || null,
          chain: row.chain,
          protocol: row.protocol,
          app: row.app,
          symbol: row.symbol,
          collateralSymbol: row.collateralSymbol || null,
          lltvPct: row.lltvPct ?? null,
          apy: row.borrowApy,
          avg7d: r7,
          deltaPts,
          savingPerYearUsd: (debtUsd * deltaPts) / 100,
          savingPerYearAvgUsd: cheaperOnAvg !== null ? (debtUsd * (cur.avg7d - r7)) / 100 : null,
          healthFactor: fit.hf,
          overLtv: fit.overLtv,
          borrowableUsd: row.borrowableUsd ?? null,
          enoughLiquidity: row.borrowableUsd === null || row.borrowableUsd === undefined ? null : row.borrowableUsd >= debtUsd,
          sameChain: row.chain === chain,
          notes,
        });
      };

      // Aave V3 and Spark: the same asset (same chain: same contract; other chains: same asset family)
      for (const [id, m] of markets) {
        if (id === p.chain) continue;
        const same = chainOfMarket(id) === chain;
        const row = m.rows.find((r) => r.canBorrow && (same ? r.asset === a.asset.toLowerCase() : assetFamily(r.symbol) === assetFamily(a.symbol)));
        if (!row) continue;
        const fit = aaveAlternative(p, row, m, coll, debtUsd);
        if (fit) push(row, fit, 'aave');
      }
      // Morpho: same chain, same loan token, against one of your collateral tokens
      for (const row of morphoRows) {
        if (row.market === p.chain || row.chain !== chain || row.asset !== a.asset.toLowerCase() || !row.canBorrow) continue;
        const c = coll.filter((x) => x.asset.toLowerCase() === row.collateralToken).sort((x, y) => y.suppliedUsd - x.suppliedUsd)[0];
        if (!c) continue;
        const hf = (c.suppliedUsd * row.lltvPct) / 100 / debtUsd;
        const others = coll.filter((x) => x !== c).map((x) => x.symbol);
        push(row, { hf, overLtv: hf < 1, notes: others.length ? [`only ${c.symbol} counts as collateral there (not ${others.join(', ')})`] : [] }, 'morpho');
      }

      const usable = (r) => r.enoughLiquidity !== false && !r.overLtv && r.healthFactor >= 1.1;
      const bySaving = (x, y) => Number(usable(y)) - Number(usable(x)) || y.savingPerYearUsd - x.savingPerYearUsd;
      const sameChain = rows.filter((r) => r.sameChain).sort(bySaving);
      const otherChains = rows.filter((r) => !r.sameChain).sort(bySaving);
      const best = rows.filter(usable).sort((x, y) => y.savingPerYearUsd - x.savingPerYearUsd)[0] || null;
      out.push({
        position: p,
        positionChain: p.chain,
        protocol: p.protocol,
        wallet: p.wallet || null,
        healthFactor: p.healthFactor ?? null,
        asset: { symbol: a.symbol, address: a.asset.toLowerCase(), debtUsd },
        current: cur,
        multiDebt: borrowsOf(p).length > 1,
        sameChain: sameChain.slice(0, perGroup),
        otherChains: otherChains.slice(0, perGroup),
        count: rows.length,
        usableCount: rows.filter(usable).length,
        best,
      });
    }
  }
  return out.sort((x, y) => (y.best?.savingPerYearUsd || 0) - (x.best?.savingPerYearUsd || 0));
}

export const OPTIMIZER_NOTES = [
  'Rates move. A lower rate today can be higher tomorrow; the 7-day average is a steadier guide.',
  'Moving a loan means repaying here and borrowing there: several transactions and gas, and on another chain a bridge as well.',
  'Health factors there assume this debt and the collateral listed move together, at today’s prices.',
  'Other markets carry their own risks (oracles, parameters, liquidity). Not a recommendation.',
];
