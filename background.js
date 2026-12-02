// Background service worker: wakes on an alarm, reads positions, sends alerts.
// Read-only: it only makes eth_call requests to public RPCs and GETs prices.

import { CHAINS, aaveStyleMarkets, chainByNumber } from './lib/chains.js';
import { getPosition } from './lib/aave.js';
import { loadReserves, loadUserAssets } from './lib/reserves.js';
import { buildModel, withLiquidationPrices } from './lib/risk.js';
import { getStablePrices, getTokenUsdPrices } from './lib/prices.js';
import { fetchMorphoMarkets, loadMorphoPositions } from './lib/morpho.js';
import { hfLevel, depegLevel, decideAlerts, recordRate, rateLevel, RATE_REPEAT_MS } from './lib/alerts.js';
import { getAll, save, DEFAULT_SETTINGS } from './lib/store.js';
import { shortAddr, hfText, usd, placeName, debtText } from './lib/format.js';
import { rpcPlan, hostOf } from './lib/rpc.js';

const ALARM = 'watchdog-check';
const RESERVE_TTL_MS = 6 * 60 * 60 * 1000; // reserve lists rarely change
const RPC_DOWN_REPEAT_MS = 6 * 60 * 60 * 1000; // own-RPC-down alerts repeat at most every 6 hours
const MORPHO_TTL_MS = 3 * 60 * 60 * 1000; // ask Morpho's API which markets a wallet uses at most every 3 hours
let running = null;
let forceDiscovery = false; // set by a manual refresh, so new Morpho markets show up right away

async function scheduleAlarm() {
  const { settings } = await getAll();
  const period = Math.max(1, Number(settings.intervalMin) || DEFAULT_SETTINGS.intervalMin);
  await chrome.alarms.create(ALARM, { periodInMinutes: period, delayInMinutes: 0.1 });
}

chrome.runtime.onInstalled.addListener(async () => {
  const data = await chrome.storage.local.get('settings');
  if (!data.settings) await save({ settings: DEFAULT_SETTINGS, wallets: [] });
  await scheduleAlarm();
});

chrome.runtime.onStartup.addListener(scheduleAlarm);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) runCheck();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'refresh') {
    if (msg.discover) forceDiscovery = true;
    runCheck().then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: e.message }));
    return true; // async response
  }
  if (msg?.type === 'reschedule') {
    scheduleAlarm().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === 'testNotification') {
    notify({
      key: 'test',
      level: 'warning',
      title: 'Veynt test alert',
      message: 'Alerts are working. You will see one like this if a position gets risky.',
    });
    sendResponse({ ok: true });
  }
  return false;
});

chrome.notifications.onClicked.addListener((id) => {
  const url = id.split('|')[1];
  if (url) chrome.tabs.create({ url: decodeURIComponent(url) });
  chrome.notifications.clear(id);
});

function notify(alert) {
  const id = `wd|${encodeURIComponent(alert.url || '')}|${alert.key}|${Date.now()}`;
  chrome.notifications.create(id, {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: alert.title,
    message: alert.message,
    priority: alert.level === 'danger' ? 2 : 1,
    requireInteraction: alert.level === 'danger',
  });
}

/** Run one full check. Concurrent calls share the same run. */
export function runCheck() {
  if (!running) running = doCheck().finally(() => (running = null));
  return running;
}

const fmtPrice = (p) => (p >= 100 ? `$${Math.round(p).toLocaleString('en-US')}` : `$${p.toFixed(p >= 1 ? 2 : 4)}`);

async function doCheck() {
  const { settings, wallets, alertLog, rateHistory, reserveCache, morphoCache } = await getAll();
  const chains = CHAINS.filter((c) => settings.chainsEnabled[c.id] !== false);
  // Own RPC only: each chain uses exactly the user's RPC and never a public fallback (fails closed)
  const plans = Object.fromEntries(chains.map((c) => [c.id, rpcPlan(c, settings)]));
  const rpcsFor = (c) => plans[c.id].rpcs;
  const markets = aaveStyleMarkets(settings); // Aave V3 on each enabled chain, plus Spark on Ethereum
  // Morpho market discovery uses Morpho's API, so it's opt-in and always off with Own RPC only
  const morphoOn = !!settings.morphoEnabled && !settings.ownRpcOnly;
  const discover = forceDiscovery;
  forceDiscovery = false;

  // Reserve lists, loaded at most once per market per run and cached for 6 hours
  const reservePromises = {};
  const reservesFor = (m) => {
    if (!reservePromises[m.id]) {
      const cached = reserveCache[m.id];
      reservePromises[m.id] =
        cached && Date.now() - cached.at < RESERVE_TTL_MS
          ? Promise.resolve(cached.reserves)
          : loadReserves(m, rpcsFor(m.chain)).then(
              (reserves) => ((reserveCache[m.id] = { at: Date.now(), reserves }), reserves),
              (err) => {
                if (cached) return cached.reserves; // stale is better than nothing
                throw err;
              },
            );
    }
    return reservePromises[m.id];
  };

  // Token prices for Morpho loan assets, shared across wallets in this run
  const priceMemo = new Map();
  const usdPrices = async (keys) => {
    const missing = keys.map((k) => k.toLowerCase()).filter((k) => !priceMemo.has(k));
    if (missing.length) {
      const got = await getTokenUsdPrices(missing).catch(() => new Map());
      for (const k of missing) priceMemo.set(k, got.get(k) ?? null);
    }
    return new Map(keys.map((k) => [k.toLowerCase(), priceMemo.get(k.toLowerCase())]).filter(([, v]) => v !== null));
  };

  // 1) Positions: every wallet x every market, in parallel
  const answered = {}; // chain id -> host of the RPC that answered
  const walletResults = await Promise.all(
    wallets.map(async (w) => {
      const positions = [];
      const errors = [];
      // `chain` is the key prefix this error covers in alert keys; `rpcChain` is the network it happened on
      const fail = (key, c, chainName, err) =>
        errors.push({ chain: key, rpcChain: c?.id ?? null, chainName, message: err?.message || 'failed', ownRpc: c ? plans[c.id].mode === 'own' : false });

      await Promise.all(
        markets.map(async (m) => {
          const c = m.chain;
          const label = m.protocol === 'Aave V3' ? c.name : `${m.protocol} (${c.name})`;
          if (plans[c.id].missing) return fail(m.id, c, label, new Error('no RPC set for this chain'));
          let r;
          try {
            r = await getPosition(m, w.address, rpcsFor(c));
          } catch (e) {
            return fail(m.id, c, label, e);
          }
          const { endpoint, ...data } = r;
          answered[c.id] = hostOf(endpoint); // host only: never store or show API keys in RPC paths
          if (!(data.collateralUsd > 0.01 || data.debtUsd > 0.01)) return;
          const pos = { chain: m.id, chainName: c.name, protocol: m.protocol, app: m.app, ...data, level: hfLevel(data.healthFactor, settings) };
          // 2) Asset-level details. A failure here never blocks the health factor alert.
          try {
            const assets = await loadUserAssets(m, rpcsFor(c), w.address, await reservesFor(m));
            const model = buildModel(assets, data);
            pos.details = { assets: withLiquidationPrices(model, assets), model };
          } catch (e) {
            pos.detailsError = e.message || 'unavailable';
          }
          positions.push(pos);
        }),
      );

      if (morphoOn) {
        const key = w.address.toLowerCase();
        let known = morphoCache[key];
        try {
          if (discover || !known || Date.now() - known.at > MORPHO_TTL_MS) {
            try {
              known = { at: Date.now(), markets: await fetchMorphoMarkets(w.address) };
              morphoCache[key] = known;
            } catch (e) {
              if (!known) throw e; // keep watching the markets we already know about
            }
          }
          const byChain = new Map();
          for (const mk of known.markets) {
            const c = chainByNumber(mk.chainId);
            if (!c || !plans[c.id]) continue; // chain not supported or turned off
            if (!byChain.has(c)) byChain.set(c, []);
            byChain.get(c).push(mk.id);
          }
          await Promise.all(
            [...byChain].map(async ([c, ids]) => {
              try {
                const found = await loadMorphoPositions(c, rpcsFor(c), w.address, ids, usdPrices);
                for (const p of found) positions.push({ ...p, level: hfLevel(p.healthFactor, settings) });
              } catch (e) {
                fail(`morpho-${c.id}`, c, `Morpho (${c.name})`, e);
              }
            }),
          );
        } catch (e) {
          fail('morpho', null, 'Morpho', e);
        }
      }

      positions.sort((a, b) => (a.healthFactor ?? Infinity) - (b.healthFactor ?? Infinity));
      errors.sort((a, b) => a.chainName.localeCompare(b.chainName));
      return { address: w.address, label: w.label || '', positions, errors };
    }),
  );
  // Forget Morpho lookups for wallets no longer watched, or all of them when Morpho is off
  for (const k of Object.keys(morphoCache)) {
    if (!morphoOn || !wallets.some((w) => w.address.toLowerCase() === k)) delete morphoCache[k];
  }

  // RPC status per chain, for the popup's status bar
  const rpcStatus = {};
  for (const c of chains) {
    const plan = plans[c.id];
    const failed = walletResults.some((w) => w.errors.some((e) => e.rpcChain === c.id));
    rpcStatus[c.id] = {
      chainName: c.name,
      mode: plan.mode,
      configured: plan.mode === 'public' ? hostOf(c.rpcs[0]) : plan.missing ? null : hostOf(plan.rpcs[0]),
      active: answered[c.id] || null,
      state: !wallets.length ? 'idle' : plan.missing ? 'missing' : failed && !answered[c.id] ? 'down' : 'ok',
    };
  }

  // 3) Stablecoin prices
  let prices = [];
  let pricesError = null;
  if (settings.depegEnabled) {
    try {
      prices = (await getStablePrices()).map((p) => ({ ...p, level: depegLevel(p.price, settings) }));
    } catch (e) {
      pricesError = e.message;
    }
  }

  // 4) Alerts
  const checks = [];
  for (const w of walletResults) {
    const name = w.label || shortAddr(w.address);
    for (const p of w.positions) {
      // Health factor, with the liquidation price of the largest volatile collateral when known
      const mainLiq = p.details?.assets
        .filter((a) => a.liq && a.collateral && a.liq.direction === 'down')
        .sort((a, b) => b.suppliedUsd - a.suppliedUsd)[0];
      const extra = mainLiq
        ? ` Liquidated if ${mainLiq.symbol} falls to ${fmtPrice(mainLiq.liq.price)} (${mainLiq.liq.changePct.toFixed(1)}%).`
        : p.dropToLiquidationPct !== null
          ? ` Collateral can fall ${p.dropToLiquidationPct.toFixed(1)}% before liquidation.`
          : '';
      checks.push({
        key: `hf|${w.address.toLowerCase()}|${p.chain}`,
        level: p.level,
        url: p.app,
        title: `${p.level === 'danger' ? 'DANGER' : 'Warning'}: health factor ${hfText(p.healthFactor)} on ${placeName(p)}`,
        message: `${name} · ${p.protocol === 'Morpho' ? `Morpho ${p.market}` : p.protocol} · debt ${debtText(p)}.${extra}`,
      });

      // Borrow rates for each borrowed asset
      for (const a of p.details?.assets || []) {
        if (!(a.borrowedUsd > 1)) continue;
        const key = `rate|${w.address.toLowerCase()}|${p.chain}|${a.symbol}`;
        const min24h = recordRate(rateHistory, key, a.borrowApy);
        const r = rateLevel(a.borrowApy, min24h, settings);
        a.rateWarning = r.level !== 'ok';
        checks.push({
          key,
          level: r.level,
          url: p.app,
          repeatMs: RATE_REPEAT_MS,
          title: `Borrow rate up: ${a.symbol} at ${a.borrowApy.toFixed(1)}% on ${placeName(p)}`,
          message:
            r.reason === 'jump'
              ? `${name} · you borrow ${usd(a.borrowedUsd)} of ${a.symbol}. It was ${r.from.toFixed(1)}% within the last 24 hours.`
              : `${name} · you borrow ${usd(a.borrowedUsd)} of ${a.symbol}, now above your ${settings.rateMaxPct}% alert level.`,
        });
      }
    }
  }
  // Own RPC down: say so loudly. Veynt does not switch to a public provider.
  for (const c of chains) {
    const st = rpcStatus[c.id];
    if (st.mode !== 'own' || st.state === 'idle') continue;
    checks.push({
      key: `rpcdown|${c.id}`,
      level: st.state === 'down' || st.state === 'missing' ? 'warning' : 'ok',
      url: chrome.runtime.getURL('options/options.html'),
      repeatMs: RPC_DOWN_REPEAT_MS,
      title: `Your RPC for ${c.name} isn't responding`,
      message: `Veynt isn't checking your ${c.name} positions right now and won't switch to a public provider (Own RPC only is on). Check your node or Veynt's settings.`,
    });
  }
  for (const p of prices) {
    checks.push({
      key: `depeg|${p.symbol}`,
      level: p.level,
      url: 'https://defillama.com/stablecoins',
      title: `${p.symbol} is off its peg: $${p.price?.toFixed(4)}`,
      message: `${p.symbol} is ${(Math.abs(p.price - 1) * 100).toFixed(2)}% away from $1. Check positions that use it.`,
    });
  }
  // Keep alert history for anything we couldn't check this round (unreachable chains, missing details)
  const { toSend, log } = decideAlerts(checks, alertLog);
  const checked = new Set(checks.map((c) => c.key));
  const couldNotCheck = (k) => {
    const [kind, addr, chain] = k.split('|');
    if (kind === 'rpcdown' || kind === 'depeg') return false;
    const w = walletResults.find((x) => x.address.toLowerCase() === addr);
    // market unreachable this round (an error on "morpho-base" covers every Morpho market on Base)
    if (w?.errors.some((e) => chain === e.chain || chain.startsWith(`${e.chain}-`))) return true;
    return kind === 'rate' && !!w?.positions.some((p) => p.chain === chain && !p.details); // details failed
  };
  for (const [k, v] of Object.entries(alertLog)) if (!checked.has(k) && couldNotCheck(k)) log[k] = v;
  // Forget rate history for assets no longer borrowed
  for (const k of Object.keys(rateHistory)) if (!checked.has(k) && !couldNotCheck(k)) delete rateHistory[k];
  if (settings.notifyEnabled) toSend.forEach(notify);

  // 5) Save + badge
  const results = {
    updatedAt: Date.now(),
    wallets: walletResults,
    prices,
    pricesError,
    rpcStatus,
    ownRpcOnly: !!settings.ownRpcOnly,
    morphoOn,
    marketsChecked: markets.length,
  };
  await save({ results, alertLog: log, rateHistory, reserveCache, morphoCache });
  await updateBadge(results);
  return results;
}

async function updateBadge(results) {
  const all = results.wallets.flatMap((w) => w.positions);
  const risky = all.filter((p) => p.level !== 'ok');
  if (risky.length) {
    const worst = risky.reduce((a, b) => ((a.healthFactor ?? 1e9) < (b.healthFactor ?? 1e9) ? a : b));
    await chrome.action.setBadgeText({ text: hfText(worst.healthFactor) });
    await chrome.action.setBadgeBackgroundColor({ color: worst.level === 'danger' ? '#E5484D' : '#F5A524' });
    return;
  }
  if (Object.values(results.rpcStatus || {}).some((s) => s.mode === 'own' && (s.state === 'down' || s.state === 'missing'))) {
    await chrome.action.setBadgeText({ text: 'RPC' });
    await chrome.action.setBadgeBackgroundColor({ color: '#F5A524' });
    return;
  }
  if (results.prices.some((p) => p.level !== 'ok')) {
    await chrome.action.setBadgeText({ text: '$!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#E5484D' });
    return;
  }
  await chrome.action.setBadgeText({ text: '' });
}

