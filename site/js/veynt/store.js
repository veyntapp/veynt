// chrome.storage.local wrapper with defaults. Wallets and shared settings mirror the Veynt account (lib/account.js).

import { CHAINS } from './chains.js';

// Wallets per plan (the Veynt server enforces these): Free 2, Pro 10. The account says which applies.
export const MAX_WALLETS = 10;
export const FREE_WALLETS = 2;
export const PRO_WALLETS = 10;
export const PLANS_URL = 'https://veynt.app/plans/';
/** How many wallets this account may watch: from the server, or the Free limit until it has said. */
export const walletLimitOf = (info) => Math.min(MAX_WALLETS, Number(info?.entitlements?.wallets ?? info?.walletLimit) || FREE_WALLETS);

export const DEFAULT_SETTINGS = {
  warnHF: 1.5,
  dangerHF: 1.2,
  intervalMin: 5,
  notifyEnabled: true,
  depegEnabled: true,
  depegPct: 0.5,
  rateAlertsEnabled: true,
  rateMaxPct: 15,
  rateJumpPts: 5,
  chainsEnabled: Object.fromEntries(CHAINS.map((c) => [c.id, true])),
  rpcOverrides: {},
  ownRpcOnly: false,
  sparkEnabled: true,
  morphoEnabled: false, // opt-in: finding Morpho markets shares the wallet address with Morpho's API
};

export async function getAll() {
  const data = await chrome.storage.local.get(['settings', 'wallets', 'results', 'alertLog', 'rateHistory', 'reserveCache', 'morphoCache', 'session', 'accountInfo', 'syncError']);
  return {
    settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
    wallets: data.wallets || [],
    results: data.results || null,
    alertLog: data.alertLog || {},
    rateHistory: data.rateHistory || {},
    reserveCache: data.reserveCache || {},
    morphoCache: data.morphoCache || {},
    session: data.session || null,
    accountInfo: data.accountInfo || null,
    syncError: data.syncError || null,
  };
}

export const save = (obj) => chrome.storage.local.set(obj);
