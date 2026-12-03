// Pure alert logic (no Chrome APIs) so it can be unit-tested.

const RANK = { ok: 0, warning: 1, danger: 2 };
export const REPEAT_MS = 60 * 60 * 1000; // same alert repeats at most hourly

export function hfLevel(hf, settings) {
  if (hf === null || hf === undefined) return 'ok';
  if (hf < settings.dangerHF) return 'danger';
  if (hf < settings.warnHF) return 'warning';
  return 'ok';
}

export function depegLevel(price, settings) {
  if (!settings.depegEnabled || price === null || price === undefined) return 'ok';
  return Math.abs(price - 1) * 100 >= settings.depegPct ? 'danger' : 'ok';
}

/**
 * Decide which alerts to send.
 * @param {Array<{key:string, level:string, title:string, message:string, url?:string}>} checks
 * @param {Object<string,{level:string, at:number}>} log  last alert sent per key
 * @returns {{toSend: Array, log: Object}}
 */
export function decideAlerts(checks, log, now = Date.now()) {
  const next = { ...log };
  const toSend = [];
  for (const c of checks) {
    const prev = next[c.key];
    if (c.level === 'ok') {
      delete next[c.key]; // recovered: reset so a new drop alerts again
      continue;
    }
    const worse = !prev || RANK[c.level] > RANK[prev.level];
    const stale = prev && now - prev.at >= (c.repeatMs ?? REPEAT_MS);
    if (worse || stale) {
      toSend.push(c);
      next[c.key] = { level: c.level, at: now };
    }
  }
  // drop log entries for keys no longer checked (removed wallets)
  const live = new Set(checks.map((c) => c.key));
  for (const k of Object.keys(next)) if (!live.has(k)) delete next[k];
  return { toSend, log: next };
}

// ---- Borrow rate alerts ----
export const RATE_REPEAT_MS = 12 * 60 * 60 * 1000; // rate alerts repeat at most every 12 hours
const DAY_MS = 24 * 60 * 60 * 1000;
const SAMPLE_MS = 15 * 60 * 1000;

/**
 * Record a borrow APY sample and return the lowest APY seen in the previous 24 hours (before this sample).
 * history: { [key]: [[timestamp, apy], ...] }, kept to 24 hours, one sample per 15 minutes.
 */
export function recordRate(history, key, apy, now = Date.now()) {
  const samples = (history[key] || []).filter(([t]) => now - t < DAY_MS);
  const min24h = samples.length ? Math.min(...samples.map(([, v]) => v)) : null;
  const last = samples[samples.length - 1];
  if (!last || now - last[0] >= SAMPLE_MS) samples.push([now, apy]);
  history[key] = samples;
  return min24h;
}

/** 'warning' when the rate is above the user's ceiling or jumped sharply within 24 hours. */
export function rateLevel(apy, min24h, settings) {
  if (!settings.rateAlertsEnabled || apy === null || apy === undefined) return { level: 'ok' };
  if (apy >= settings.rateMaxPct) return { level: 'warning', reason: 'above' };
  if (min24h !== null && min24h !== undefined && apy - min24h >= settings.rateJumpPts) {
    return { level: 'warning', reason: 'jump', from: min24h };
  }
  return { level: 'ok' };
}
