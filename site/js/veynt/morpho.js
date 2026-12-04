// Morpho Blue positions. Read-only.
// Which markets a wallet uses comes from Morpho's public API (the only step that shares the address with Morpho).
// Everything else (collateral, debt, oracle price, borrow rate) is read on-chain, the same way the Morpho app does.

import { multicall } from './reserves.js';
import { MULTICALL3 } from './chains.js';
import { words, toAddr, addrWord, strip, decodeString } from './abi.js';
import { buildModel, withLiquidationPrices, isStable } from './risk.js';

export const MORPHO_API = 'https://api.morpho.org';

const SEL = {
  idToMarketParams: '0x2c3c9157',
  market: '0x5c60e39a',
  position: '0x93c52062',
  price: '0xa035b1fe',
  symbol: '0x95d89b41',
  decimals: '0x313ce567',
  borrowRateView: '0x8c00bf6b',
  blockTimestamp: '0x0f28c97d', // Multicall3.getCurrentBlockTimestamp()
};

const WAD = 10n ** 18n;
const ORACLE_SCALE = 10n ** 36n;
const VIRTUAL_SHARES = 10n ** 6n;
const VIRTUAL_ASSETS = 1n;
const SECONDS_PER_YEAR = 31536000;

const isId = (s) => /^0x[0-9a-fA-F]{64}$/.test(s || '');

/**
 * Ask Morpho's API which markets this wallet has a borrow or collateral in.
 * Returns [{ chainId, id }]. Supply-only positions are skipped: they can't be liquidated.
 */
export async function fetchMorphoMarkets(user, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${MORPHO_API}/v0/blue/users/${user}/positions?active_only=true&limit=100`, {
      signal: ctrl.signal,
      credentials: 'omit',
    });
    if (!res.ok) throw new Error(`Morpho API HTTP ${res.status}`);
    const json = await res.json();
    if (!Array.isArray(json.data)) throw new Error('unexpected Morpho API response');
    return json.data
      .filter((p) => isId(p.market_id) && (BigInt(p.borrow_shares || 0) > 0n || BigInt(p.collateral_assets || 0) > 0n))
      .map((p) => ({ chainId: Number(p.chain_id), id: p.market_id.toLowerCase() }));
  } finally {
    clearTimeout(timer);
  }
}

/** Morpho's wTaylorCompounded: e^(rate*elapsed) - 1, three terms, in WAD. */
export function taylorCompounded(rateWad, elapsed) {
  const first = rateWad * elapsed;
  const second = (first * first) / (2n * WAD);
  const third = (second * first) / (3n * WAD);
  return first + second + third;
}

/** Shares to assets, rounding up (debt). */
export const toAssetsUp = (shares, totalAssets, totalShares) =>
  (shares * (totalAssets + VIRTUAL_ASSETS) + (totalShares + VIRTUAL_SHARES) - 1n) / (totalShares + VIRTUAL_SHARES);

/**
 * Pure position math (unit-tested). All on-chain values are BigInt.
 * params: { lltv }, market: { totalBorrowAssets, totalBorrowShares, lastUpdate },
 * position: { borrowShares, collateral }, price: oracle price (1e36 scale),
 * rateWad: borrow rate per second (WAD), now: block timestamp (seconds).
 */
export function morphoHealth({ params, market, position, price, rateWad = 0n, now = 0n }) {
  const elapsed = now > market.lastUpdate ? now - market.lastUpdate : 0n;
  const interest = rateWad > 0n && elapsed > 0n ? (market.totalBorrowAssets * taylorCompounded(rateWad, elapsed)) / WAD : 0n;
  const borrowAssets = position.borrowShares > 0n
    ? toAssetsUp(position.borrowShares, market.totalBorrowAssets + interest, market.totalBorrowShares)
    : 0n;
  const collateralInLoan = (position.collateral * price) / ORACLE_SCALE; // loan-token base units
  const maxBorrow = (collateralInLoan * params.lltv) / WAD;
  const healthFactor = borrowAssets > 0n ? Number((maxBorrow * WAD) / borrowAssets) / 1e18 : null;
  return { borrowAssets, collateralInLoan, maxBorrow, healthFactor };
}

export const borrowApyFromRate = (rateWad) => (Math.exp((Number(rateWad) / 1e18) * SECONDS_PER_YEAR) - 1) * 100;

const u = (hex) => words(hex)[0] ?? 0n;

/** Read every listed market on one chain, on-chain, and build Veynt positions. */
export async function loadMorphoPositions(chain, rpcs, user, ids, usdPrices) {
  if (!ids.length) return [];
  const r1 = await multicall(rpcs, [
    { target: MULTICALL3, data: SEL.blockTimestamp },
    ...ids.flatMap((id) => [
      { target: chain.morpho, data: SEL.idToMarketParams + strip(id) },
      { target: chain.morpho, data: SEL.market + strip(id) },
      { target: chain.morpho, data: SEL.position + strip(id) + addrWord(user) },
    ]),
  ]);
  const now = r1[0]?.success ? u(r1[0].data) : BigInt(Math.floor(Date.now() / 1000));
  const rows = ids.map((id, i) => {
    const [mp, mk, ps] = r1.slice(1 + 3 * i, 4 + 3 * i);
    if (!mp?.success || !mk?.success || !ps?.success) throw new Error('could not read a Morpho market');
    const p = words(mp.data);
    const m = words(mk.data);
    const q = words(ps.data);
    return {
      id,
      paramsHex: strip(mp.data).slice(0, 64 * 5),
      marketHex: strip(mk.data).slice(0, 64 * 6),
      params: { loanToken: toAddr(p[0]), collateralToken: toAddr(p[1]), oracle: toAddr(p[2]), irm: toAddr(p[3]), lltv: p[4] },
      market: { totalBorrowAssets: m[2], totalBorrowShares: m[3], lastUpdate: m[4] },
      position: { borrowShares: q[1], collateral: q[2] },
    };
  });
  const live = rows.filter((r) => r.position.borrowShares > 0n || r.position.collateral > 0n);
  if (!live.length) return [];

  const r2 = await multicall(
    rpcs,
    live.flatMap((r) => [
      { target: r.params.oracle, data: SEL.price },
      { target: r.params.loanToken, data: SEL.symbol },
      { target: r.params.loanToken, data: SEL.decimals },
      { target: r.params.collateralToken, data: SEL.symbol },
      { target: r.params.collateralToken, data: SEL.decimals },
      // AdaptiveCurveIrm.borrowRateView(MarketParams, Market): two static tuples, inlined
      { target: /^0x0+$/.test(r.params.irm) ? MULTICALL3 : r.params.irm, data: SEL.borrowRateView + r.paramsHex + r.marketHex },
    ]),
  );

  const sym = (res, addr) => {
    try {
      if (res?.success) return decodeString(res.data) || addr.slice(0, 6);
    } catch {
      /* fall through */
    }
    return addr.slice(0, 6);
  };

  // Loan-token USD prices by token address (no wallet address is sent). Stablecoins fall back to $1.
  const prices = await usdPrices(live.map((r) => `${chain.id}:${r.params.loanToken}`)).catch(() => new Map());
  const out = [];
  for (const [i, r] of live.entries()) {
    const [pr, ls, ld, cs, cd, rate] = r2.slice(6 * i, 6 * i + 6);
    if (!pr?.success) throw new Error('could not read a Morpho oracle');
    const price = u(pr.data);
    const loanSym = sym(ls, r.params.loanToken);
    const collSym = sym(cs, r.params.collateralToken);
    const loanDec = ld?.success ? Number(u(ld.data)) : 18;
    const collDec = cd?.success ? Number(u(cd.data)) : 18;
    const rateWad = rate?.success && !/^0x0+$/.test(r.params.irm) ? u(rate.data) : 0n;
    const h = morphoHealth({ params: r.params, market: r.market, position: r.position, price, rateWad, now });

    const lltvPct = Number(r.params.lltv) / 1e16;
    const loanUsd = prices.get(`${chain.id}:${r.params.loanToken}`.toLowerCase()) ?? (isStable(loanSym) ? 1 : null);
    const collateralAmt = Number(r.position.collateral) / 10 ** collDec;
    const debtAmt = Number(h.borrowAssets) / 10 ** loanDec;
    const collInLoanAmt = Number(h.collateralInLoan) / 10 ** loanDec;
    const collUsdValue = loanUsd !== null ? collInLoanAmt * loanUsd : null;
    if (debtAmt === 0 && !(collUsdValue >= 1)) continue; // leftover dust with no debt: nothing to watch
    const pos = {
      chain: `morpho-${chain.id}-${r.id.slice(2, 10)}`,
      chainName: chain.name,
      protocol: 'Morpho',
      market: `${collSym}/${loanSym}`,
      marketId: r.id,
      lltvPct,
      app: `https://app.morpho.org/${chain.id}/market/${r.id}`,
      healthFactor: h.healthFactor,
      liquidationThresholdPct: lltvPct,
      dropToLiquidationPct: h.healthFactor ? Math.max(0, (1 - 1 / h.healthFactor) * 100) : null,
      collateralLabel: `${fmtAmt(collateralAmt)} ${collSym}`,
      debtLabel: `${fmtAmt(debtAmt)} ${loanSym}`,
      collateralUsd: collUsdValue,
      debtUsd: loanUsd !== null ? debtAmt * loanUsd : null,
    };
    if (loanUsd !== null && collateralAmt > 0) {
      const collPrice = (collInLoanAmt / collateralAmt) * loanUsd;
      const assets = [
        { symbol: collSym, asset: r.params.collateralToken, price: collPrice, supplied: collateralAmt, borrowed: 0,
          suppliedUsd: collateralAmt * collPrice, borrowedUsd: 0, collateral: true, ltPct: lltvPct, borrowApy: 0 },
      ];
      if (debtAmt > 0) {
        assets.push({ symbol: loanSym, asset: r.params.loanToken, price: loanUsd, supplied: 0, borrowed: debtAmt,
          suppliedUsd: 0, borrowedUsd: debtAmt * loanUsd, collateral: false, ltPct: 0, borrowApy: borrowApyFromRate(rateWad) });
      }
      const model = buildModel(assets, { collateralUsd: pos.collateralUsd, liquidationThresholdPct: lltvPct });
      pos.details = { assets: withLiquidationPrices(model, assets), model };
    } else if (debtAmt > 0) {
      pos.detailsError = `no USD price for ${loanSym}`;
    }
    out.push(pos);
  }
  return out;
}

function fmtAmt(n) {
  if (n >= 1000) return Math.round(n).toLocaleString('en-US');
  if (n >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 3 });
  return n === 0 ? '0' : n.toPrecision(3);
}


/**
 * Markets in Morpho's public registry ("listed") on one chain, from Morpho's API. Immutable config only:
 * [{ id, loanToken, collateralToken, lltvPct, oracle }]. No wallet address is sent. Cache it: it rarely changes.
 */
export async function fetchListedMorphoMarkets(chainId, { timeoutMs = 15000, maxPages = 5 } = {}) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < maxPages; page++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const q = `chain_id=${Number(chainId)}&listed=true&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await fetch(`${MORPHO_API}/v0/blue/markets?${q}`, { signal: ctrl.signal, credentials: 'omit' });
      if (!res.ok) throw new Error(`Morpho API HTTP ${res.status}`);
      const json = await res.json();
      if (!Array.isArray(json.data)) throw new Error('unexpected Morpho API response');
      for (const m of json.data) {
        if (!isId(m.market_id) || !/^0x[0-9a-fA-F]{40}$/.test(m.loan_token || '') || !/^0x[0-9a-fA-F]{40}$/.test(m.collateral_token || '')) continue;
        const lltv = Number(BigInt(m.lltv_wad || 0) / 10n ** 12n) / 1e4; // percent, 2 decimals
        if (!(lltv > 0)) continue; // idle markets (no collateral) can't be borrowed from
        out.push({ id: m.market_id.toLowerCase(), loanToken: m.loan_token.toLowerCase(), collateralToken: m.collateral_token.toLowerCase(), lltvPct: lltv, oracle: (m.oracle_address || '').toLowerCase() });
      }
      cursor = json.cursor || null;
      if (!cursor) break;
    } finally {
      clearTimeout(timer);
    }
  }
  return out;
}

/**
 * Live borrow side of some Morpho markets on one chain, read on-chain (Borrow Optimizer):
 * borrow APY, cash available to borrow, LLTV, symbols and the loan token's USD price.
 */
export async function loadMorphoMarketStates(chain, rpcs, ids, usdPrices) {
  if (!ids.length) return [];
  const r1 = await multicall(
    rpcs,
    ids.flatMap((id) => [
      { target: chain.morpho, data: SEL.idToMarketParams + strip(id) },
      { target: chain.morpho, data: SEL.market + strip(id) },
    ]),
  );
  const rows = [];
  ids.forEach((id, i) => {
    const [mp, mk] = r1.slice(2 * i, 2 * i + 2);
    if (!mp?.success || !mk?.success) return;
    const p = words(mp.data);
    const m = words(mk.data);
    rows.push({
      id,
      paramsHex: strip(mp.data).slice(0, 64 * 5),
      marketHex: strip(mk.data).slice(0, 64 * 6),
      params: { loanToken: toAddr(p[0]), collateralToken: toAddr(p[1]), oracle: toAddr(p[2]), irm: toAddr(p[3]), lltv: p[4] },
      cash: m[0] > m[2] ? m[0] - m[2] : 0n,
    });
  });
  if (!rows.length) return [];
  const r2 = await multicall(
    rpcs,
    rows.flatMap((r) => [
      { target: r.params.loanToken, data: SEL.symbol },
      { target: r.params.loanToken, data: SEL.decimals },
      { target: r.params.collateralToken, data: SEL.symbol },
      { target: /^0x0+$/.test(r.params.irm) ? MULTICALL3 : r.params.irm, data: SEL.borrowRateView + r.paramsHex + r.marketHex },
    ]),
  );
  const sym = (res, addr) => {
    try {
      if (res?.success) return decodeString(res.data) || addr.slice(0, 6);
    } catch {
      /* fall through */
    }
    return addr.slice(0, 6);
  };
  const prices = await usdPrices(rows.map((r) => `${chain.id}:${r.params.loanToken}`)).catch(() => new Map());
  return rows.map((r, i) => {
    const [ls, ld, cs, rate] = r2.slice(4 * i, 4 * i + 4);
    const loanSym = sym(ls, r.params.loanToken);
    const dec = ld?.success ? Number(u(ld.data)) : 18;
    const rateWad = rate?.success && !/^0x0+$/.test(r.params.irm) ? u(rate.data) : 0n;
    const price = prices.get(`${chain.id}:${r.params.loanToken}`.toLowerCase()) ?? (isStable(loanSym) ? 1 : null);
    const cash = Number(r.cash) / 10 ** dec;
    return {
      market: `morpho-${chain.id}-${r.id.slice(2, 10)}`,
      marketId: r.id,
      chain: chain.id,
      protocol: 'Morpho',
      app: `https://app.morpho.org/${chain.id}/market/${r.id}`,
      asset: r.params.loanToken.toLowerCase(),
      symbol: loanSym,
      collateralToken: r.params.collateralToken.toLowerCase(),
      collateralSymbol: sym(cs, r.params.collateralToken),
      lltvPct: Number(r.params.lltv) / 1e16,
      priceUsd: price,
      borrowApy: borrowApyFromRate(rateWad),
      canBorrow: true,
      borrowableUsd: price !== null ? cash * price : null,
    };
  });
}
