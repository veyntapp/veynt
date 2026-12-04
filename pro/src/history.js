// Stored history: hourly borrow-rate samples for every Aave V3 / Spark reserve (and the Morpho markets Pro users
// borrow on), and hourly position samples for users with email alerts (the only positions the server watches).
// Kept 90 days. Everything here tolerates the tables not existing yet (before migration 0003 is run): sampling
// is skipped and the API says history isn't set up, so the rest of Veynt keeps working.

import { aaveStyleMarkets } from '../../lib/chains.js';
import { loadReserves } from '../../lib/reserves.js';
import { positionInterest } from '../../lib/portfolio.js';
import { rateStats, accruedInterest, downsample, rateKey, HOUR, DAY } from '../../lib/history.js';
import { kvGet, kvPutStmt, json, rpcsFor } from './util.js';
import { sessionUser } from './auth.js';
import { entitlementsOf } from './plans.js';

export const KEEP_DAYS = 90;
const MAX_KEYS = 40;

const missingTable = (e) => /no such table/i.test(String(e?.message || e));
const bucketOf = (now) => Math.floor(now / HOUR) * HOUR;

/**
 * Once per hour: borrow and supply APY of every Aave V3 and Spark reserve. Runs whether or not anyone is on Pro.
 * @param {Map<string, Array>} [loaded] market id -> reserves the monitor already read this run (others are read here)
 */
export async function recordRatesIfDue(env, now = Date.now(), loaded = new Map()) {
  const db = env.DB;
  const at = bucketOf(now);
  const last = await kvGet(db, 'hist:rates');
  if (last?.v?.at === at) return null;
  const rows = [];
  const failed = [];
  await Promise.all(
    aaveStyleMarkets({ chainsEnabled: {} }).map(async (m) => {
      try {
        for (const r of loaded.get(m.id) || (await loadReserves(m, rpcsFor(env, m.chain)))) {
          if (r.borrowApy === undefined) continue;
          rows.push(db.prepare('INSERT OR REPLACE INTO rate_samples (market, asset, at, symbol, borrow_apy, supply_apy) VALUES (?, ?, ?, ?, ?, ?)').bind(m.id, r.asset.toLowerCase(), at, r.symbol, r.borrowApy, r.supplyApy));
        }
      } catch (e) {
        failed.push(m.id);
        console.log('rate sample failed', m.id, e.message);
      }
    }),
  );
  try {
    for (let i = 0; i < rows.length; i += 90) await db.batch(rows.slice(i, i + 90));
  } catch (e) {
    if (missingTable(e)) return { skipped: 'tables missing' };
    throw e;
  }
  await kvPutStmt(db, 'hist:rates', { at, rows: rows.length, failed }, now).run();
  return { at, rows: rows.length, failed };
}

/**
 * Once per hour, after the monitor has read positions: one sample per Pro position (health factor, collateral,
 * debt, interest per day), and the borrow rate of each Morpho market they use. Stale readings aren't sampled.
 * @param {Map<string, Array>} positionsByAddress address -> positions, as the monitor built them
 */
export async function recordPositionsIfDue(env, now, walletRows, positionsByAddress) {
  const db = env.DB;
  const at = bucketOf(now);
  const last = await kvGet(db, 'hist:pos');
  if (last?.v?.at === at) return null;
  const stmts = [];
  const morphoSeen = new Set();
  for (const w of walletRows) {
    const a = w.address.toLowerCase();
    for (const p of positionsByAddress.get(a) || []) {
      if (p.stale) continue;
      const i = positionInterest(p);
      stmts.push(
        db.prepare('INSERT OR REPLACE INTO position_samples (user_id, position_key, at, health_factor, collateral_usd, debt_usd, interest_per_day_usd) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(w.user_id, `${a}|${p.chain}`, at, p.healthFactor ?? null, p.collateralUsd ?? null, p.debtUsd ?? null, i ? i.perDay : null),
      );
      if (p.protocol === 'Morpho') {
        for (const x of p.details?.assets || []) {
          const k = rateKey(p.chain, x.asset);
          if (x.borrowedUsd > 0 && !morphoSeen.has(k)) {
            morphoSeen.add(k);
            stmts.push(db.prepare('INSERT OR REPLACE INTO rate_samples (market, asset, at, symbol, borrow_apy, supply_apy) VALUES (?, ?, ?, ?, ?, NULL)').bind(p.chain, x.asset.toLowerCase(), at, x.symbol, x.borrowApy));
          }
        }
      }
    }
  }
  try {
    for (let i = 0; i < stmts.length; i += 90) await db.batch(stmts.slice(i, i + 90));
  } catch (e) {
    if (missingTable(e)) return { skipped: 'tables missing' };
    throw e;
  }
  await kvPutStmt(db, 'hist:pos', { at, rows: stmts.length }, now).run();
  return { at, rows: stmts.length };
}

/** Delete samples older than 90 days (part of the daily cleanup). */
export async function pruneHistory(env, now = Date.now()) {
  const cutoff = now - KEEP_DAYS * DAY;
  try {
    const r = await env.DB.batch([
      env.DB.prepare('DELETE FROM rate_samples WHERE at < ?').bind(cutoff),
      env.DB.prepare('DELETE FROM position_samples WHERE at < ?').bind(cutoff),
    ]);
    return { rates: r[0].meta.changes, positions: r[1].meta.changes };
  } catch (e) {
    if (missingTable(e)) return null;
    throw e;
  }
}

/** Remove a user's position history: all of it, or only for addresses no longer on the account. */
export async function forgetPositions(env, userId, addresses = null) {
  try {
    if (!addresses) await env.DB.prepare('DELETE FROM position_samples WHERE user_id = ?').bind(userId).run();
    else for (const a of addresses) await env.DB.prepare('DELETE FROM position_samples WHERE user_id = ? AND position_key LIKE ?').bind(userId, `${a.toLowerCase()}|%`).run();
  } catch (e) {
    if (!missingTable(e)) console.log('forget history failed', e.message);
  }
}

const daysParam = (url, max) => Math.max(1, Math.min(max, Math.round(Number(url.searchParams.get('days')) || 30)));
const r3 = (n) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 1000) / 1000);

/** GET /api/rates?keys=ethereum:0xasset,morpho-base-ab12cd34:0xasset&days=30 (any signed-in user) */
export async function ratesApi(request, env, url) {
  const s = await sessionUser(env, request);
  if (!s) return json(env, { error: 'Log in again to continue.', code: 'auth' }, 401);
  const keys = [...new Set(String(url.searchParams.get('keys') || '').split(',').map((k) => k.trim().toLowerCase()).filter(Boolean))];
  if (!keys.length) return json(env, { error: 'Add keys=market:asset.' }, 400);
  if (keys.length > MAX_KEYS) return json(env, { error: `At most ${MAX_KEYS} keys.` }, 400);
  const bad = keys.find((k) => !/^[a-z0-9-]{2,40}:0x[0-9a-f]{40}$/.test(k));
  if (bad) return json(env, { error: `Bad key ${bad.slice(0, 60)}.` }, 400);
  const days = daysParam(url, KEEP_DAYS);
  const now = Date.now();
  const since = now - Math.max(days, 30) * DAY; // stats always look at 30 days
  const out = {};
  try {
    const res = await env.DB.batch(
      keys.map((k) => {
        const [market, asset] = k.split(':');
        return env.DB.prepare('SELECT at, borrow_apy FROM rate_samples WHERE market = ? AND asset = ? AND at >= ? ORDER BY at').bind(market, asset, since);
      }),
    );
    keys.forEach((k, i) => {
      const pts = res[i].results.filter((r) => r.borrow_apy !== null).map((r) => [r.at, r.borrow_apy]);
      out[k] = pts.length ? { stats: rateStats(pts, now), points: downsample(pts.filter(([t]) => t >= now - days * DAY), 120).map(([t, v]) => [t, r3(v)]) } : null;
    });
  } catch (e) {
    if (missingTable(e)) return json(env, { error: 'Rate history isn’t set up yet.', code: 'history_off' }, 503);
    throw e;
  }
  return json(env, { days, rates: out });
}

/** GET /api/history?days=30: the account's position samples (plans with history). */
export async function historyApi(request, env, url) {
  const s = await sessionUser(env, request);
  if (!s) return json(env, { error: 'Log in again to continue.', code: 'auth' }, 401);
  const keepDays = entitlementsOf(s.user).historyDays;
  if (!(keepDays > 0)) return json(env, { error: 'Position history is part of Veynt Pro.', code: 'history_plan' }, 403);
  const days = daysParam(url, keepDays);
  const since = Date.now() - days * DAY;
  let rows;
  try {
    rows = (await env.DB.prepare('SELECT position_key, at, health_factor, collateral_usd, debt_usd, interest_per_day_usd FROM position_samples WHERE user_id = ? AND at >= ? ORDER BY at').bind(s.user.id, since).all()).results;
  } catch (e) {
    if (missingTable(e)) return json(env, { error: 'Position history isn’t set up yet.', code: 'history_off' }, 503);
    throw e;
  }
  const byKey = new Map();
  for (const r of rows) (byKey.get(r.position_key) || byKey.set(r.position_key, []).get(r.position_key)).push(r);
  const positions = [...byKey.entries()].map(([key, rs]) => ({
    key,
    since: rs[0].at,
    samples: rs.length,
    interestPaidUsd: r3(accruedInterest(rs.map((r) => [r.at, r.interest_per_day_usd]))),
    points: downsample(rs.map((r) => [r.at, r.health_factor, r.collateral_usd, r.debt_usd]), 180).map(([t, hf, c, d]) => [t, r3(hf), r3(c), r3(d)]),
  }));
  return json(env, { days, positions, note: 'Sampled hourly by the 24/7 monitor. Interest paid is an estimate from those samples.' });
}
