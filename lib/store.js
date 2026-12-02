// chrome.storage.local wrapper with defaults.

import { CHAINS } from './chains.js';

export const MAX_WALLETS = 5;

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
  const data = await chrome.storage.local.get(['settings', 'wallets', 'results', 'alertLog', 'rateHistory', 'reserveCache', 'morphoCache']);
  return {
    settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
    wallets: data.wallets || [],
    results: data.results || null,
    alertLog: data.alertLog || {},
    rateHistory: data.rateHistory || {},
    reserveCache: data.reserveCache || {},
    morphoCache: data.morphoCache || {},
  };
}

export const save = (obj) => chrome.storage.local.set(obj);
