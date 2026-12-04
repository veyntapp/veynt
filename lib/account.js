// Veynt account for the extension: sign-in session and wallet/settings sync with api.veynt.app.
// The session token is kept in chrome.storage.local. RPC links, Own RPC only and notification choices
// never leave this browser; wallets and the other settings are shared with the web dashboard.

import { walletLimitOf } from './store.js';

export const API = 'https://api.veynt.app';

// Settings saved to the account (same list as the web dashboard). Everything else stays on this device.
export const SHARED_KEYS = ['warnHF', 'dangerHF', 'intervalMin', 'depegEnabled', 'depegPct', 'rateAlertsEnabled', 'rateMaxPct', 'rateJumpPts', 'chainsEnabled', 'sparkEnabled', 'morphoEnabled'];

export const sharedSettings = (s) => Object.fromEntries(SHARED_KEYS.filter((k) => s[k] !== undefined).map((k) => [k, s[k]]));

/** Local settings with the account's shared ones applied on top. */
export function mergeSettings(local, accountSettings = {}) {
  return {
    ...local,
    ...sharedSettings(accountSettings),
    chainsEnabled: { ...(local.chainsEnabled || {}), ...(accountSettings.chainsEnabled || {}) },
  };
}

/** The account's wallets in the shape the extension stores them. */
export const walletsFrom = (account) => (account?.wallets || []).map((w) => ({ address: w.address, label: w.label || '' }));

export class ApiError extends Error {
  constructor(message, status = 0, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Call the Veynt API with the stored session. A 401 clears the session. */
export async function apiCall(path, { method = 'GET', body, auth = true, timeoutMs = 15000 } = {}) {
  const { session } = await chrome.storage.local.get('session');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(API + path, {
      method,
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', ...(auth && session?.token ? { authorization: `Bearer ${session.token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("Can't reach Veynt right now. Check your connection and try again.", 0);
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    if (res.status === 401 && auth && data?.code === 'auth') await chrome.storage.local.remove('session');
    throw new ApiError(data?.error || `Something went wrong (HTTP ${res.status}).`, res.status, data?.code);
  }
  return data;
}

/** Store what the server says about the account: wallets and shared settings. */
export async function applyAccount(account) {
  const { settings = {} } = await chrome.storage.local.get('settings');
  await chrome.storage.local.set({
    wallets: walletsFrom(account),
    settings: mergeSettings(settings, account.appSettings),
    accountInfo: { email: account.email, emailVerified: account.emailVerified, pro: account.pro?.status || 'off', plan: account.plan || 'free', walletLimit: account.walletLimit || null, entitlements: account.entitlements || null, syncedAt: Date.now() },
  });
}

// Versions before accounts kept up to 5 wallets in the browser; a new account may bring them all along.
export const SIGNUP_CARRYOVER = 5;

/**
 * Sign in or sign up. Wallets already in this browser (from before accounts) move into a new account,
 * or into an empty one on login (up to its plan's limit).
 */
export async function authenticate(kind, email, password) {
  const { wallets = [] } = await chrome.storage.local.get('wallets');
  const body = { email, password, client: 'extension' };
  if (kind === 'signup') Object.assign(body, { agree: true, wallets: wallets.slice(0, SIGNUP_CARRYOVER) });
  const r = await apiCall(`/api/auth/${kind}`, { method: 'POST', body, auth: false });
  await chrome.storage.local.set({ session: { token: r.token, email: r.account.email } });
  let account = r.account;
  if (kind === 'login' && !account.wallets.length && wallets.length) {
    try {
      account = await apiCall('/api/account', { method: 'PUT', body: { wallets: wallets.slice(0, walletLimitOf(account)) } });
    } catch {
      /* keep going with the empty account */
    }
  }
  await applyAccount(account);
  return account;
}

export async function signOut() {
  try {
    await apiCall('/api/auth/logout', { method: 'POST', timeoutMs: 5000 });
  } catch {
    /* the local session ends either way */
  }
  // Results and alert history belong to the account that's leaving
  await chrome.storage.local.remove(['session', 'wallets', 'results', 'alertLog', 'rateHistory', 'morphoCache', 'accountInfo']);
}
