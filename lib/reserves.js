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
    ltBps: Number((cfg >> 16n) & 0xffffn),
    decimals: Number((cfg >> 48n) & 0xffn),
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
      return { asset, id: p.id, symbol, decimals: p.decimals, aToken: p.aToken, vDebt: p.vDebt };
    })
    .filter(Boolean);
}

/** The user's collateral and debt, asset by asset, with prices, thresholds and borrow APY. */
export async function loadUserAssets(chain, rpcs, user, reserves) {
  const cfg = words(await ethCall(rpcs, chain.pool, SEL.getUserConfiguration + addrWord(user)))[0] ?? 0n;
  // Two bits per reserve id: borrowing at 2*id, used as collateral at 2*id + 1
  const flagged = reserves.filter((r) => ((cfg >> BigInt(r.id * 2)) & 3n) !== 0n);
  if (!flagged.length) return [];
  const res = await multicall(
    rpcs,
    flagged.flatMap((r) => [
      { target: chain.pool, data: SEL.getReserveData + addrWord(r.asset) },
      { target: chain.oracle, data: SEL.getAssetPrice + addrWord(r.asset) },
      { target: r.aToken, data: SEL.balanceOf + addrWord(user) },
      { target: r.vDebt, data: SEL.balanceOf + addrWord(user) },
    ]),
  );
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
      };
    })
    .filter((a) => a.suppliedUsd > 0.01 || a.borrowedUsd > 0.01);
}
