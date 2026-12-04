// The 24/7 check, run by a cron trigger every few minutes.
// Reads every watched wallet in a handful of batched calls per chain, then decides alerts per user.

import { aaveStyleMarkets, chainByNumber } from '../../lib/chains.js';
import { decodeAccountData, encodeCall } from '../../lib/aave.js';
import { loadReserves, multicall, flaggedReserves, userAssetCalls, parseUserAssets, getUserConfigurationCall } from '../../lib/reserves.js';
import { words } from '../../lib/abi.js';
import { buildModel, withLiquidationPrices } from '../../lib/risk.js';
import { fetchMorphoMarkets, loadMorphoPositions } from '../../lib/morpho.js';
import { getTokenUsdPrices } from '../../lib/prices.js';
import { hfLevel, decideAlerts, recordRate, rateLevel, RATE_REPEAT_MS } from '../../lib/alerts.js';
import { oracleGap, trendPerHour, hoursToLiquidation, driftDays, reserveChanges } from '../../lib/predict.js';
import { placeName, debtText, usd, hfText, shortAddr, liqSentence } from '../../lib/format.js';
import { kvGet, kvPutStmt, manageToken, rpcsFor } from './util.js';
import { recordRatesIfDue, recordPositionsIfDue, pruneHistory } from './history.js';
import { can } from './plans.js';
import { sendEmail, alertEmail, welcomeEmail } from './email.js';

export const DEFAULT_SETTINGS = {
  warnHF: 1.5,
  dangerHF: 1.2,
  morpho: false,
  predictive: true, // time-to-liquidation, market-vs-oracle, interest drift
  riskEvents: true, // protocol setting changes, pauses
  rateAlerts: true,
  rateMaxPct: 15,
  rateJumpPts: 5,
  ttlHours: 12, // warn when the price trend reaches the liquidation price within this many hours
  driftDays: 14, // warn when interest alone crosses the warning level within this many days
  gapPct: 2, // warn when collateral trades this % below the price the protocol uses
};

const HOUR = 3600e3;
const MORPHO_TTL_MS = 3 * HOUR;
const SAMPLE_EVERY_MS = 4 * 60e3;
const SAMPLE_KEEP_MS = 2 * HOUR;
const MAX_CALLS_PER_MULTICALL = 400;

const fmtPrice = (p) => (p >= 100 ? `$${Math.round(p).toLocaleString('en-US')}` : `$${p.toFixed(p >= 1 ? 2 : 4)}`);
const linkLabel = (p) => (p.protocol === 'Morpho' ? 'Open in Morpho' : p.protocol === 'Spark' ? 'Open in Spark' : 'Open in Aave');

export const userSettings = (row) => ({ ...DEFAULT_SETTINGS, ...JSON.parse(row.settings || '{}') });


async function mc(rpcs, calls) {
  const out = [];
  for (let i = 0; i < calls.length; i += MAX_CALLS_PER_MULTICALL) out.push(...(await multicall(rpcs, calls.slice(i, i + MAX_CALLS_PER_MULTICALL))));
  return out;
}

export async function siteLinks(env, user) {
  const t = await manageToken(env, user);
  const api = env.API_ORIGIN || 'https://api.veynt.app';
  const site = env.SITE_ORIGIN || 'https://veynt.app';
  return { manage: `${site}/pro/manage/#t=${t}`, pause: `${api}/api/pause?t=${encodeURIComponent(t)}` };
}

/** Fill open beta seats from the waitlist, oldest first. */
export async function promoteWaitlist(env, now = Date.now()) {
  const max = Number(env.BETA_MAX_USERS || 100);
  const active = (await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE status IN ('active','paused')").first()).n;
  if (active >= max) return 0;
  const { results } = await env.DB.prepare("SELECT * FROM users WHERE status = 'waitlist' ORDER BY COALESCE(pro_since, verified_at) LIMIT ?").bind(max - active).all();
  for (const u of results) {
    await env.DB.prepare("UPDATE users SET status = 'active' WHERE id = ?").bind(u.id).run();
    const wallets = (await env.DB.prepare('SELECT address, label FROM wallets WHERE user_id = ?').bind(u.id).all()).results;
    try {
      await sendEmail(env, { to: u.email, ...welcomeEmail({ status: 'active', wallets, links: await siteLinks(env, u) }) });
    } catch (e) {
      console.log('welcome email failed', e.message);
    }
  }
  return results.length;
}

const DAY = 24 * HOUR;

/**
 * Once a day: delete expired sessions and rate-limit counters, and cached Morpho market lists for addresses
 * no account is watching with email alerts (so an address doesn't outlive the wallet or account it came from).
 */
export async function cleanupIfDue(env, now = Date.now()) {
  const db = env.DB;
  const last = await kvGet(db, 'cleanup');
  if (last && now - last.at < DAY) return null;
  const r = await db.batch([
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
    db.prepare('DELETE FROM rate_limit WHERE reset_at <= ?').bind(now),
    db.prepare(
      "DELETE FROM kv WHERE k LIKE 'mor:%' AND (at < ? OR substr(k, 5) NOT IN (SELECT w.address FROM wallets w JOIN users u ON u.id = w.user_id WHERE u.status = 'active'))",
    ).bind(now - DAY),
    kvPutStmt(db, 'cleanup', { sessions: 0 }, now),
  ]);
  let history = null;
  try {
    history = await pruneHistory(env, now);
  } catch (e) {
    console.log('history prune failed', e.message);
  }
  return { sessions: r[0].meta.changes, rateLimits: r[1].meta.changes, morphoCache: r[2].meta.changes, history };
}

export async function runMonitor(env, now = Date.now()) {
  const db = env.DB;
  try {
    const c = await cleanupIfDue(env, now);
    if (c) console.log('cleanup', JSON.stringify(c));
  } catch (e) {
    console.log('cleanup failed', e.message);
  }
  const stats = { at: now, users: 0, wallets: 0, positions: 0, emails: 0, failed: [] };
  await promoteWaitlist(env, now);

  const users = (await db.prepare("SELECT * FROM users WHERE status = 'active'").all()).results;
  if (!users.length) {
    await sampleRates(env, now);
    await kvPutStmt(db, 'stats', stats, now).run();
    return stats;
  }
  const walletRows = (await db.prepare("SELECT w.user_id, w.address, w.label FROM wallets w JOIN users u ON u.id = w.user_id WHERE u.status = 'active'").all()).results;
  const settingsById = new Map(users.map((u) => [u.id, userSettings(u)]));
  const addrs = [...new Set(walletRows.map((w) => w.address.toLowerCase()))];
  stats.users = users.length;
  stats.wallets = addrs.length;

  const positions = new Map(); // address -> positions
  const push = (a, p) => (positions.get(a) || positions.set(a, []).get(a)).push(p);
  const failed = new Set(); // market ids, 'morpho-<chain>', 'morpho:<address>'
  const changesByMarket = {}; // market id -> Map(asset -> changes)
  const reservesByMarket = new Map(); // market id -> reserves, reused for the hourly rate samples
  const writes = [];

  // 1) Aave V3 + Spark: reserve settings (for risk events), then every wallet's account data and assets
  const markets = aaveStyleMarkets({ chainsEnabled: {} });
  await Promise.all(
    markets.map(async (m) => {
      const rpcs = rpcsFor(env, m.chain);
      try {
        const reserves = await loadReserves(m, rpcs);
        reservesByMarket.set(m.id, reserves);
        const prev = (await kvGet(db, `res:${m.id}`))?.v || {};
        const cur = {};
        const ch = new Map();
        for (const r of reserves) {
          const a = r.asset.toLowerCase();
          cur[a] = { ltBps: r.ltBps, ltvBps: r.ltvBps, paused: r.paused, frozen: r.frozen, symbol: r.symbol };
          const c = reserveChanges(prev[a], cur[a]);
          if (c.length) ch.set(a, c);
        }
        changesByMarket[m.id] = ch;
        writes.push(kvPutStmt(db, `res:${m.id}`, cur, now));

        const res = await mc(rpcs, addrs.flatMap((a) => [{ target: m.pool, data: encodeCall(a) }, getUserConfigurationCall(m, a)]));
        const pending = [];
        const detailCalls = [];
        addrs.forEach((a, i) => {
          const acc = res[2 * i];
          const cfgRes = res[2 * i + 1];
          if (!acc?.success) throw new Error('account read failed');
          const data = decodeAccountData(acc.data);
          if (!(data.collateralUsd > 0.01 || data.debtUsd > 0.01)) return;
          const cfg = cfgRes?.success ? (words(cfgRes.data)[0] ?? 0n) : 0n;
          const flagged = flaggedReserves(reserves, cfg);
          const pos = { chain: m.id, chainId: m.chain.id, chainName: m.chain.name, protocol: m.protocol, app: m.app, ...data };
          pending.push({ a, pos, flagged, cfg, start: detailCalls.length });
          detailCalls.push(...userAssetCalls(m, a, flagged));
        });
        let dres = [];
        try {
          if (detailCalls.length) dres = await mc(rpcs, detailCalls);
        } catch (e) {
          console.log('details failed', m.id, e.message);
        }
        for (const p of pending) {
          try {
            const slice = dres.slice(p.start, p.start + p.flagged.length * 4);
            if (slice.length !== p.flagged.length * 4) throw new Error('details unavailable');
            const assets = parseUserAssets(p.flagged, slice, p.cfg);
            const model = buildModel(assets, p.pos);
            p.pos.details = { assets: withLiquidationPrices(model, assets), model };
          } catch (e) {
            p.pos.detailsError = e.message;
          }
          push(p.a, p.pos);
        }
      } catch (e) {
        failed.add(m.id);
        console.log('market failed', m.id, e.message);
      }
    }),
  );

  // 2) Morpho, for users who turned it on (market list from Morpho's API, cached 3 hours; positions on-chain)
  const morphoAddrs = [...new Set(walletRows.filter((w) => settingsById.get(w.user_id)?.morpho).map((w) => w.address.toLowerCase()))];
  await Promise.all(
    morphoAddrs.map(async (a) => {
      let known = await kvGet(db, `mor:${a}`);
      try {
        if (!known || now - known.at > MORPHO_TTL_MS) {
          try {
            const list = await fetchMorphoMarkets(a);
            known = { v: list, at: now };
            writes.push(kvPutStmt(db, `mor:${a}`, list, now));
          } catch (e) {
            if (!known) throw e;
          }
        }
        const byChain = new Map();
        for (const mk of known.v) {
          const c = chainByNumber(mk.chainId);
          if (!c) continue;
          if (!byChain.has(c)) byChain.set(c, []);
          byChain.get(c).push(mk.id);
        }
        await Promise.all(
          [...byChain].map(([c, ids]) =>
            loadMorphoPositions(c, rpcsFor(env, c), a, ids, getTokenUsdPrices).then(
              (ps) => ps.forEach((p) => push(a, { ...p, chainId: c.id })),
              (e) => {
                failed.add(`morpho-${c.id}`);
                console.log('morpho failed', c.id, e.message);
              },
            ),
          ),
        );
      } catch (e) {
        failed.add(`morpho:${a}`);
      }
    }),
  );

  // 3) Market prices (by token address only) and oracle price history for trends
  const assetKeys = new Set();
  for (const ps of positions.values()) for (const p of ps) for (const x of p.details?.assets || []) assetKeys.add(`${p.chainId}:${x.asset}`.toLowerCase());
  let market = new Map();
  try {
    const keys = [...assetKeys];
    for (let i = 0; i < keys.length; i += 80) for (const [k, v] of await getTokenUsdPrices(keys.slice(i, i + 80))) market.set(k, v);
  } catch (e) {
    console.log('market prices failed', e.message);
  }
  const samples = (await kvGet(db, 'px'))?.v || {};
  for (const ps of positions.values())
    for (const p of ps)
      for (const x of p.details?.assets || []) {
        const k = `${p.chainId}:${x.asset}`.toLowerCase();
        const arr = (samples[k] || []).filter(([t]) => now - t < SAMPLE_KEEP_MS);
        if (!arr.length || now - arr[arr.length - 1][0] >= SAMPLE_EVERY_MS) arr.push([now, x.price]);
        samples[k] = arr;
      }
  for (const k of Object.keys(samples)) if (!samples[k].some(([t]) => now - t < SAMPLE_KEEP_MS)) delete samples[k];
  writes.push(kvPutStmt(db, 'px', samples, now));

  // 4) Per user: build checks, decide, email
  const states = new Map(((await db.prepare('SELECT * FROM user_state').all()).results || []).map((r) => [r.user_id, r]));
  const couldNotCheck = (chain, addr) =>
    failed.has(chain) ||
    (chain.startsWith('morpho-') && (failed.has(`morpho:${addr}`) || failed.has(`morpho-${chain.split('-')[1]}`)));

  for (const u of users) {
    // The plan decides which alert kinds run; the user's settings can only turn them off
    const s = { ...settingsById.get(u.id) };
    s.predictive = !!s.predictive && can(u, 'predictiveAlerts');
    s.riskEvents = !!s.riskEvents && can(u, 'riskEventAlerts');
    const st = states.get(u.id);
    const log = JSON.parse(st?.alert_log || '{}');
    const rateHistory = JSON.parse(st?.rate_history || '{}');
    const checks = [];
    const mine = walletRows.filter((w) => w.user_id === u.id);
    for (const w of mine) {
      const addr = w.address.toLowerCase();
      const name = w.label || shortAddr(w.address);
      for (const p of positions.get(addr) || []) {
        stats.positions++;
        checks.push(...positionChecks({ p, addr, name, s, now, market, samples, rateHistory, changes: changesByMarket[p.chain] }));
      }
    }
    const { toSend, log: next } = decideAlerts(checks, log, now);
    // Keep history for anything we couldn't check this round, so a flaky RPC doesn't re-send old alerts
    const checked = new Set(checks.map((c) => c.key));
    for (const [k, v] of Object.entries(log)) {
      if (checked.has(k)) continue;
      const [, addr, chain] = k.split('|');
      if (chain && couldNotCheck(chain, addr)) next[k] = v;
    }
    for (const k of Object.keys(rateHistory)) if (!checked.has(k)) delete rateHistory[k];

    if (toSend.length) {
      try {
        await sendEmail(env, { to: u.email, ...alertEmail(toSend, await siteLinks(env, u), { checkedAt: now }) });
        stats.emails++;
        writes.push(db.prepare('UPDATE users SET last_email_at = ? WHERE id = ?').bind(now, u.id));
      } catch (e) {
        console.log('alert email failed', u.id, e.message);
        // Not sent: don't record it, so the next run tries again
        for (const c of toSend) {
          if (log[c.key]) next[c.key] = log[c.key];
          else delete next[c.key];
        }
      }
    }
    writes.push(
      db.prepare('INSERT OR REPLACE INTO user_state (user_id, alert_log, rate_history) VALUES (?, ?, ?)').bind(u.id, JSON.stringify(next), JSON.stringify(rateHistory)),
    );
  }

  stats.failed = [...failed];
  writes.push(kvPutStmt(db, 'stats', stats, now));
  for (let i = 0; i < writes.length; i += 50) await db.batch(writes.slice(i, i + 50));

  // 5) Hourly history samples (rates for everyone, positions for accounts with email alerts). Never blocks alerts.
  await sampleRates(env, now, reservesByMarket);
  try {
    const h = await recordPositionsIfDue(env, now, walletRows, positions);
    if (h) console.log('position samples', JSON.stringify(h));
  } catch (e) {
    console.log('position samples failed', e.message);
  }
  return stats;
}

async function sampleRates(env, now, loaded) {
  try {
    const h = await recordRatesIfDue(env, now, loaded);
    if (h) console.log('rate samples', JSON.stringify(h));
  } catch (e) {
    console.log('rate samples failed', e.message);
  }
}

/** Every alert check for one position. Pure apart from rateHistory updates. */
export function positionChecks({ p, addr, name, s, now, market, samples, rateHistory, changes }) {
  const out = [];
  const where = placeName(p);
  const proto = p.protocol === 'Morpho' ? `Morpho ${p.market}` : p.protocol;
  const base = `${addr}|${p.chain}`;
  const level = hfLevel(p.healthFactor, s);
  const assets = p.details?.assets || [];
  const model = p.details?.model;

  // Health factor, 24/7
  const mainLiq = assets.filter((a) => a.liq && a.collateral && a.liq.direction === 'down').sort((a, b) => b.suppliedUsd - a.suppliedUsd)[0];
  const extra = mainLiq
    ? ` ${liqSentence(mainLiq, fmtPrice)}.`
    : p.dropToLiquidationPct !== null && p.dropToLiquidationPct !== undefined
      ? ` Collateral can fall ${p.dropToLiquidationPct.toFixed(1)}% before liquidation.`
      : '';
  out.push({
    key: `hf|${base}`,
    level,
    url: p.app,
    linkLabel: linkLabel(p),
    title:
      p.healthFactor !== null && p.healthFactor < 1
        ? `LIQUIDATABLE: health factor below 1.00 on ${where}`
        : `${level === 'danger' ? 'DANGER' : 'Warning'}: health factor ${hfText(p.healthFactor)} on ${where}`,
    message: `${name} · ${proto} · debt ${debtText(p)}.${extra}`,
  });
  if (!model || !(model.D > 0)) return out;

  if (s.predictive) {
    // Time to liquidation at the last hour's price trend
    const candidates = [
      ...assets.filter((a) => a.liq?.direction === 'down').sort((a, b) => b.suppliedUsd - a.suppliedUsd).slice(0, 1),
      ...assets.filter((a) => a.liq?.direction === 'up').sort((a, b) => b.borrowedUsd - a.borrowedUsd).slice(0, 1),
    ];
    let best = null;
    for (const a of candidates) {
      const slope = trendPerHour(samples[`${p.chainId}:${a.asset}`.toLowerCase()] || [], now);
      const h = hoursToLiquidation(a.liq, a.price, slope);
      if (h !== null && (!best || h < best.h)) best = { a, h, slope };
    }
    const ttlLevel = !best ? 'ok' : best.h < 3 ? 'danger' : best.h < s.ttlHours ? 'warning' : 'ok';
    out.push({
      key: `ttl|${base}`,
      level: ttlLevel,
      repeatMs: 2 * HOUR,
      url: p.app,
      linkLabel: linkLabel(p),
      title: best ? `${best.a.symbol} is heading for your liquidation price on ${where}` : '',
      message: best
        ? `${name} · ${proto}: at the last hour's pace (${(best.slope * 100).toFixed(1)}% an hour), ${best.a.symbol} reaches ${fmtPrice(best.a.liq.price)} in about ${best.h < 1 ? Math.max(1, Math.round(best.h * 60)) + ' minutes' : best.h.toFixed(1) + ' hours'}. Health factor now ${hfText(p.healthFactor)}.`
        : '',
    });

    // Market prices vs the protocol's oracle
    const prices = new Map(assets.map((a) => [String(a.asset).toLowerCase(), market.get(`${p.chainId}:${a.asset}`.toLowerCase())]).filter(([, v]) => v > 0));
    const g = oracleGap(model, assets, prices);
    const worstColl = g.gaps.filter((x) => x.collateral).sort((a, b) => a.gapPct - b.gapPct)[0];
    const hfDrop = g.hfMarket !== null && p.healthFactor !== null && g.hfMarket < s.dangerHF && g.hfMarket < p.healthFactor - 0.02;
    const collGap = worstColl && worstColl.gapPct <= -s.gapPct;
    out.push({
      key: `gap|${base}`,
      level: hfDrop || collGap ? 'warning' : 'ok',
      repeatMs: 6 * HOUR,
      url: p.app,
      linkLabel: linkLabel(p),
      title: hfDrop ? `Market prices put you at health factor ${hfText(g.hfMarket)} on ${where}` : collGap ? `${worstColl.symbol} trades ${Math.abs(worstColl.gapPct).toFixed(1)}% below ${p.protocol}'s price` : '',
      message: hfDrop
        ? `${name} · ${proto}: the protocol still shows ${hfText(p.healthFactor)}, but at current market prices it would be ${hfText(g.hfMarket)}. When the price feed catches up, your health factor follows.`
        : collGap
          ? `${name} · ${proto}: ${worstColl.symbol} is ${fmtPrice(worstColl.market)} on the market vs ${fmtPrice(worstColl.oracle)} in the protocol's price feed. If the feed moves toward the market, your health factor drops.`
          : '',
    });

    // Interest slowly eating the margin
    const days = p.healthFactor !== null && p.healthFactor >= s.warnHF ? driftDays(model, assets, s.warnHF) : null;
    const debt = assets.filter((a) => a.borrowedUsd > 0).sort((a, b) => b.borrowedUsd - a.borrowedUsd)[0];
    out.push({
      key: `drift|${base}`,
      level: days !== null && days < s.driftDays ? 'warning' : 'ok',
      repeatMs: 72 * HOUR,
      url: p.app,
      linkLabel: linkLabel(p),
      title: days !== null ? `Interest takes ${where} below ${s.warnHF} in about ${Math.max(1, Math.round(days))} days` : '',
      message:
        days !== null && debt
          ? `${name} · ${proto}: with no price change, interest (${debt.borrowApy.toFixed(1)}% on ${debt.symbol}) lowers your health factor from ${hfText(p.healthFactor)} to ${s.warnHF} in about ${Math.max(1, Math.round(days))} days.`
          : '',
    });
  }

  // Borrow rates
  if (s.rateAlerts) {
    for (const a of assets) {
      if (!(a.borrowedUsd > 1)) continue;
      const key = `rate|${base}|${a.symbol}`;
      const min24h = recordRate(rateHistory, key, a.borrowApy, now);
      const r = rateLevel(a.borrowApy, min24h, { rateAlertsEnabled: true, rateMaxPct: s.rateMaxPct, rateJumpPts: s.rateJumpPts });
      out.push({
        key,
        level: r.level,
        repeatMs: RATE_REPEAT_MS,
        url: p.app,
        linkLabel: linkLabel(p),
        title: `Borrow rate up: ${a.symbol} at ${a.borrowApy.toFixed(1)}% on ${where}`,
        message:
          r.reason === 'jump'
            ? `${name} · you borrow ${usd(a.borrowedUsd)} of ${a.symbol}. It was ${r.from.toFixed(1)}% within the last 24 hours.`
            : `${name} · you borrow ${usd(a.borrowedUsd)} of ${a.symbol}, now above your ${s.rateMaxPct}% alert level.`,
      });
    }
  }

  // Protocol changed the rules on something you hold
  if (s.riskEvents && changes?.size) {
    for (const a of assets) {
      const ch = changes.get(String(a.asset).toLowerCase());
      if (!ch) continue;
      for (const c of ch) {
        const relevant =
          (c.kind === 'lt' && a.collateral && a.suppliedUsd > 0) ||
          (c.kind === 'ltv' && a.collateral && a.suppliedUsd > 0) ||
          c.kind === 'paused' ||
          (c.kind === 'frozen' && (a.suppliedUsd > 0 || a.borrowedUsd > 0));
        if (!relevant) continue;
        const text = {
          lt: [`${p.protocol} lowered ${a.symbol}'s liquidation threshold to ${c.to}%`, `It was ${c.from}%. Your health factor on ${where} is now ${hfText(p.healthFactor)}.`],
          ltv: [`${p.protocol} lowered how much you can borrow against ${a.symbol}`, `Max LTV went from ${c.from}% to ${c.to}%. Existing loans stay open, but you can borrow less against ${a.symbol}.`],
          paused: [`${p.protocol} paused ${a.symbol} on ${p.chainName}`, `While paused you can't repay, withdraw or add ${a.symbol} on ${where}. Pauses usually follow a security issue or an emergency vote. Watch for updates.`],
          frozen: [`${p.protocol} froze ${a.symbol} on ${p.chainName}`, `No new supply or borrowing of ${a.symbol}. You can still repay and withdraw. Freezes often come before a market is wound down.`],
        }[c.kind];
        out.push({
          key: `risk|${base}|${a.symbol}|${c.kind}|${c.to ?? ''}`,
          level: c.kind === 'paused' ? 'danger' : 'warning',
          repeatMs: 30 * 24 * HOUR,
          url: p.app,
          linkLabel: linkLabel(p),
          title: text[0],
          message: `${name} · ${text[1]}`,
        });
      }
    }
  }
  return out;
}
