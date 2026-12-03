// Aave V3 Pool.getUserAccountData(address) — encoded and decoded by hand, no libraries.
// Returns (all uint256):
//   totalCollateralBase, totalDebtBase, availableBorrowsBase  -> USD, 8 decimals
//   currentLiquidationThreshold, ltv                          -> basis points
//   healthFactor                                              -> 18 decimals

import { ethCallFrom } from './rpc.js';

export const SELECTOR = '0xbf92857c'; // keccak256("getUserAccountData(address)")[0:4]
const MAX_UINT = (1n << 256n) - 1n;

export const isAddress = (s) => /^0x[0-9a-fA-F]{40}$/.test((s || '').trim());

export function encodeCall(address) {
  if (!isAddress(address)) throw new Error('invalid address');
  return SELECTOR + address.trim().slice(2).toLowerCase().padStart(64, '0');
}

export function decodeAccountData(hex) {
  const body = (hex || '').replace(/^0x/, '');
  if (body.length < 64 * 6) throw new Error('unexpected response (no Aave V3 pool here?)');
  const words = [];
  for (let i = 0; i < 6; i++) words.push(BigInt('0x' + body.slice(i * 64, (i + 1) * 64)));
  const [collateral, debt, available, liqThreshold, ltv, hf] = words;

  const collateralUsd = Number(collateral) / 1e8;
  const debtUsd = Number(debt) / 1e8;
  const healthFactor = debt === 0n || hf === MAX_UINT ? null : Number(hf) / 1e18;

  return {
    collateralUsd,
    debtUsd,
    availableBorrowsUsd: Number(available) / 1e8,
    liquidationThresholdPct: Number(liqThreshold) / 100,
    ltvPct: Number(ltv) / 100,
    healthFactor, // null = no debt, cannot be liquidated
    // How far collateral value can fall (debt unchanged) before HF hits 1.0
    dropToLiquidationPct: healthFactor ? Math.max(0, (1 - 1 / healthFactor) * 100) : null,
  };
}

/** Fetch one wallet's Aave V3 position on one chain. */
export async function getPosition(chain, address, rpcs) {
  const { result, url } = await ethCallFrom(rpcs, chain.pool, encodeCall(address));
  return { ...decodeAccountData(result), endpoint: url };
}
