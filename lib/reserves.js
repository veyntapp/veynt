// Per-asset Aave V3 data, read in batches through Multicall3. Read-only.

import { ethCall } from './rpc.js';
import { MULTICALL3 } from './chains.js';
import { encodeAggregate3, decodeAggregate3, decodeAddressArray, decodeString, words, toAddr, addrWord } from './abi.js';
import { apyFromRay } from './risk.js';

const SEL = {
  getReservesList: '0xd1946dbc',
  getReserveData: '0x35ea6a75',
  getUserConfiguration: '0x4417a583',
  symbol: '0x95d89b41',
  balanceOf: '0x70a08231',
  getAssetPrice: '0xb3596f07',
};

export async function multicall(rpcs, calls) {
  return decodeAggregate3(await ethCall(rpcs, MULTICALL3, encodeAggregate3(calls), 15000));
}

/** Pool.getReserveData returns ReserveDataLegacy: 15 words, same layout from v3.0 to today. */
export function parseReserveData(hex) {
  const w = words(hex);
  if (w.length < 15) throw new Error('unexpected reserve data');
  const cfg = w[0];
  return {
    ltvBps: Number(cfg & 0xffffn),
    ltBps: Number((cfg >> 16n) & 0xffffn),
    decimals: Number((cfg >> 48n) & 0xffn),
    active: ((cfg >> 56n) & 1n) === 1n,
    frozen: ((cfg >> 57n) & 1n) === 1n,
    paused: ((cfg >> 60n) & 1n) === 1n,
    borrowingEnabled: ((cfg >> 58n) & 1n) === 1n,
    borrowableInIsolation: ((cfg >> 61n) & 1n) === 1n,
    siloed: ((cfg >> 62n) & 1n) === 1n,
    borrowCap: Number((cfg >> 80n) & ((1n << 36n) - 1n)), // whole tokens, 0 = no cap
    supplyCap: Number((cfg >> 116n) & ((1n << 36n) - 1n)),
    debtCeiling: Number((cfg >> 212n) & ((1n << 40n) - 1n)) / 100, // USD, > 0 = isolated collateral
    liquidityRate: w[2],
    variableBorrowRate: w[4],
    id: Number(w[7]),
    aToken: toAddr(w[8]),
    vDebt: toAddr(w[10]),
  };
}

/** The market's reserve list with symbols and token addresses (cache this; it rarely changes). */
export async function loadReserves(chain, rpcs) {
  const list = decodeAddressArray(await ethCall(rpcs, chain.pool, SEL.getReservesList));
  if (!list.length) return [];
  const res = await multicall(
    rpcs,
    list.flatMap((a) => [
      { target: chain.pool, data: SEL.getReserveData + addrWord(a) },
      { target: a, data: SEL.symbol },
    ]),
  );
  return list
    .map((asset, i) => {
      const rd = res[2 * i];
      const sy = res[2 * i + 1];
      if (!rd?.success) return null;
      const p = parseReserveData(rd.data);
      let symbol = asset.slice(0, 6);
      try {
        if (sy?.success) symbol = decodeString(sy.data) || symbol;
      } catch {
        /* keep fallback */
      }
      return {
        asset, id: p.id, symbol, decimals: p.decimals, aToken: p.aToken, vDebt: p.vDebt,
        ltBps: p.ltBps, ltvBps: p.ltvBps, frozen: p.frozen, paused: p.paused,
        borrowingEnabled: p.borrowingEnabled, borrowableInIsolation: p.borrowableInIsolation, siloed: p.siloed,
        borrowCap: p.borrowCap, supplyCap: p.supplyCap, debtCeiling: p.debtCeiling,
        borrowApy: apyFromRay(p.variableBorrowRate), supplyApy: apyFromRay(p.liquidityRate),
      };
    })
    .filter(Boolean);
}

/** Reserves a user touches, from their getUserConfiguration bitmap. */
export function flaggedReserves(reserves, cfg) {
  // Two bits per reserve id: borrowing at 2*id, used as collateral at 2*id + 1
  return reserves.filter((r) => ((cfg >> BigInt(r.id * 2)) & 3n) !== 0n);
}

/** The 4 reads per flagged reserve (reserve data, oracle price, aToken and debt balances), for batching. */
export function userAssetCalls(market, user, flagged) {
  return flagged.flatMap((r) => [
    { target: market.pool, data: SEL.getReserveData + addrWord(r.asset) },
    { target: market.oracle, data: SEL.getAssetPrice + addrWord(r.asset) },
    { target: r.aToken, data: SEL.balanceOf + addrWord(user) },
    { target: r.vDebt, data: SEL.balanceOf + addrWord(user) },
  ]);
}

/** Turn the results of userAssetCalls into assets. */
export function parseUserAssets(flagged, res, cfg) {
  return flagged
    .map((r, i) => {
      const [rd, pr, ab, db] = res.slice(4 * i, 4 * i + 4);
      if (!rd?.success || !pr?.success || !ab?.success || !db?.success) throw new Error(`could not read ${r.symbol}`);
      const p = parseReserveData(rd.data);
      const price = Number(words(pr.data)[0]) / 1e8; // Aave V3 oracles quote USD with 8 decimals
      const scale = 10 ** p.decimals;
      const supplied = Number(words(ab.data)[0]) / scale;
      const borrowed = Number(words(db.data)[0]) / scale;
      return {
        symbol: r.symbol,
        asset: r.asset,
        price,
        supplied,
        borrowed,
        suppliedUsd: supplied * price,
        borrowedUsd: borrowed * price,
        collateral: ((cfg >> BigInt(r.id * 2 + 1)) & 1n) === 1n,
        ltPct: p.ltBps / 100,
        borrowApy: apyFromRay(p.variableBorrowRate),
        supplyApy: apyFromRay(p.liquidityRate),
        frozen: p.frozen,
        paused: p.paused,
      };
    })
    .filter((a) => a.suppliedUsd > 0.01 || a.borrowedUsd > 0.01);
}

export const getUserConfigurationCall = (market, user) => ({ target: market.pool, data: SEL.getUserConfiguration + addrWord(user) });

/** The user's collateral and debt, asset by asset, with prices, thresholds and borrow APY. */
export async function loadUserAssets(chain, rpcs, user, reserves) {
  const cfg = words(await ethCall(rpcs, chain.pool, SEL.getUserConfiguration + addrWord(user)))[0] ?? 0n;
  const flagged = flaggedReserves(reserves, cfg);
  if (!flagged.length) return [];
  const res = await multicall(rpcs, userAssetCalls(chain, user, flagged));
  return parseUserAssets(flagged, res, cfg);
}

const SEL_TOTAL_SUPPLY = '0x18160ddd';

/**
 * Borrow-side view of every reserve in an Aave V3 / Spark market, for comparing markets (Borrow Optimizer).
 * Adds the oracle price, cash available to borrow, and room under the borrow cap, to loadReserves' list.
 * @param reserves the market's loadReserves() result (reused when the caller already has it)
 */
export async function loadMarketCatalogue(market, rpcs, reserves = null) {
  const list = reserves || (await loadReserves(market, rpcs));
  if (!list.length) return [];
  const res = await multicall(
    rpcs,
    list.flatMap((r) => [
      { target: market.oracle, data: SEL.getAssetPrice + addrWord(r.asset) },
      { target: r.asset, data: SEL.balanceOf + addrWord(r.aToken) },
      { target: r.vDebt, data: SEL_TOTAL_SUPPLY },
    ]),
  );
  return list.map((r, i) => {
    const [pr, cash, debt] = res.slice(3 * i, 3 * i + 3);
    const price = pr?.success ? Number(words(pr.data)[0]) / 1e8 : null;
    const scale = 10 ** r.decimals;
    const cashTokens = cash?.success ? Number(words(cash.data)[0]) / scale : null;
    const debtTokens = debt?.success ? Number(words(debt.data)[0]) / scale : null;
    const capRoom = r.borrowCap > 0 && debtTokens !== null ? Math.max(0, r.borrowCap - debtTokens) : null;
    const borrowable = cashTokens === null ? null : capRoom === null ? cashTokens : Math.min(cashTokens, capRoom);
    return {
      market: market.id,
      chain: market.chain.id,
      protocol: market.protocol,
      app: market.app,
      asset: r.asset.toLowerCase(),
      symbol: r.symbol,
      priceUsd: price,
      borrowApy: r.borrowApy,
      ltPct: r.ltBps / 100,
      ltvPct: r.ltvBps / 100,
      canBorrow: r.borrowingEnabled && !r.frozen && !r.paused,
      canSupply: !r.frozen && !r.paused,
      isolatedCollateral: r.debtCeiling > 0,
      borrowableInIsolation: r.borrowableInIsolation,
      siloed: r.siloed,
      borrowableUsd: borrowable !== null && price !== null ? borrowable * price : null,
      capLimited: capRoom !== null && cashTokens !== null && capRoom < cashTokens,
    };
  });
}
