// Background service worker: wakes on an alarm, reads positions, sends alerts.
// Read-only: it only makes eth_call requests to public RPCs and GETs prices.
// The check itself lives in lib/check.js, shared with the veynt.app dashboard.

import { runChecks } from './lib/check.js';
import { getAll, save, DEFAULT_SETTINGS } from './lib/store.js';
import { apiCall, applyAccount } from './lib/account.js';
import { hfText } from './lib/format.js';

const ALARM = 'watchdog-check';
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


/**
 * Pull the account's wallets and shared settings (they may have changed on veynt.app).
 * Returns false when signed out. If Veynt can't be reached, the saved copy keeps being checked.
 */
async function syncAccount() {
  const { session } = await chrome.storage.local.get('session');
  if (!session?.token) return false;
  const before = (await getAll()).settings.intervalMin;
  try {
    await applyAccount(await apiCall('/api/account', { timeoutMs: 10000 }));
    await chrome.storage.local.set({ syncError: null });
  } catch (e) {
    if (e.status === 401) {
      await chrome.storage.local.remove(['wallets', 'results', 'alertLog', 'rateHistory', 'morphoCache', 'accountInfo']);
      notify({
        key: 'signed-out',
        level: 'warning',
        title: 'Log in to Veynt again',
        message: 'You were signed out (password changed or session expired), so Veynt has stopped checking your wallets.',
        url: chrome.runtime.getURL('popup/popup.html'),
      });
      return false;
    }
    await chrome.storage.local.set({ syncError: { at: Date.now(), message: e.message } });
  }
  if ((await getAll()).settings.intervalMin !== before) await scheduleAlarm();
  return true;
}

async function doCheck() {
  if (!(await syncAccount())) {
    // Signed out: nothing is checked. The badge points to the popup's log-in screen.
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#F5A524' });
    await chrome.action.setTitle({ title: 'Veynt: log in to start watching your wallets' });
    return null;
  }
  await chrome.action.setTitle({ title: 'Veynt' });
  const { settings, wallets, alertLog, rateHistory, reserveCache, morphoCache, results: previous } = await getAll();
  const discover = forceDiscovery;
  forceDiscovery = false;
  const out = await runChecks({
    settings, wallets, alertLog, rateHistory, reserveCache, morphoCache, discover, previous,
    optionsUrl: chrome.runtime.getURL('options/options.html'),
  });
  if (settings.notifyEnabled) out.toSend.forEach(notify);

  // Save + badge
  const { results } = out;
  await save({ results, alertLog: out.alertLog, rateHistory: out.rateHistory, reserveCache: out.reserveCache, morphoCache: out.morphoCache });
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

