// Veynt web dashboard: the extension's checks, running in a web page, for a signed-in Veynt account.
// Same code as the extension (js/veynt/*, synced from the extension's lib/). Positions are read from the browser:
// addresses go to blockchain RPCs (plus Morpho's API if Morpho is on). The wallet list and shared settings are saved
// to the account at api.veynt.app so they match the extension; RPC links and results stay in this browser.

import { runChecks } from './veynt/check.js';
import { DEFAULT_SETTINGS, walletLimitOf, PRO_WALLETS, PLANS_URL } from './veynt/store.js';
import { CHAINS } from './veynt/chains.js';
import { isAddress } from './veynt/aave.js';
import { isAllowedRpcUrl, hostOf } from './veynt/rpc.js';
import { shortAddr, usd, hfText, ago, placeName } from './veynt/format.js';
import { hfAfterMove, toReachTarget, isStable, thresholdsEstimated } from './veynt/risk.js';
import { portfolioSummary, exposure, concentration, positionInterest, assetsText, GROUP_NAMES } from './veynt/portfolio.js';
import { PRESETS, runScenario, breakOrder } from './veynt/stress.js';
import { hfLevel } from './veynt/alerts.js';
import { api, requireAccount, logout, clearSession } from './account.js';
import { sparkPath, rateKey } from './veynt/history.js';
import { compareBorrows, optimizerRequest, OPTIMIZER_NOTES } from './veynt/optimizer.js';

const OLD_KEY = 'veynt.dashboard.v1'; // before accounts: everything lived in this browser
let KEY = 'veynt.dash';
const MAX_EVENTS = 30;
// Saved to the account (shared with the extension). Everything else is per device.
const SHARED = ['warnHF', 'dangerHF', 'intervalMin', 'depegEnabled', 'depegPct', 'rateAlertsEnabled', 'rateMaxPct', 'rateJumpPts', 'chainsEnabled', 'sparkEnabled', 'morphoEnabled'];
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
// Browser notifications need a permission prompt, so they start off on the web
const WEB_DEFAULTS = { ...DEFAULT_SETTINGS, notifyEnabled: false };

const $ = (id) => document.getElementById(id);

// Text is always set with textContent, never innerHTML, so labels can't inject HTML.
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== '' && c !== false) node.append(c);
  return node;
}

const fmtAmt = (n) =>
  n >= 1000 ? Math.round(n).toLocaleString('en-US') : n >= 1 ? n.toLocaleString('en-US', { maximumFractionDigits: 3 }) : n.toPrecision(3);
const fmtPrice = (p) => (p >= 100 ? `$${Math.round(p).toLocaleString('en-US')}` : `$${p.toFixed(p >= 1 ? 2 : 4)}`);
// Small dollar amounts (interest) always show cents: $1.60, not $1.6
const usdc = (n) => (n >= 1e4 ? usd(n) : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const usd0 = (n) => (n >= 1e4 ? usd(n) : `$${Math.round(n).toLocaleString('en-US')}`);
const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)}%`;
const LEVEL_WORD = { ok: 'SAFE', warning: 'WATCH', danger: 'DANGER' };
const PROTOCOL_LINK = { 'Aave V3': 'Open in Aave ↗', Spark: 'Open in Spark ↗', Morpho: 'Open in Morpho ↗' };

// ---------- State (localStorage, with an in-memory fallback when storage is blocked) ----------

function loadState(acct = account) {
  let raw = {};
  try {
    raw = JSON.parse(localStorage.getItem(KEY) || '{}') || {};
  } catch {
    raw = {};
  }
  const s = { ...(raw.settings || {}), ...(acct?.appSettings || {}) };
  return {
    settings: { ...WEB_DEFAULTS, ...s, chainsEnabled: { ...WEB_DEFAULTS.chainsEnabled, ...(s.chainsEnabled || {}) }, rpcOverrides: { ...(s.rpcOverrides || {}) } },
    wallets: (acct?.wallets || []).filter((w) => isAddress(w?.address)),
    results: raw.results || null,
    alertLog: raw.alertLog || {},
    rateHistory: raw.rateHistory || {},
    reserveCache: raw.reserveCache || {},
    morphoCache: raw.morphoCache || {},
    events: Array.isArray(raw.events) ? raw.events : [],
  };
}

let account = null; // the signed-in account, from api.veynt.app
let state = loadState();
let storageOk = true;

function persist() {
  const { settings, results, alertLog, rateHistory, reserveCache, morphoCache, events } = state;
  try {
    localStorage.setItem(KEY, JSON.stringify({ settings, results, alertLog, rateHistory, reserveCache, morphoCache, events }));
    storageOk = true;
  } catch {
    // Storage full or blocked: drop the bulky caches and try once more, then carry on in memory
    try {
      localStorage.setItem(KEY, JSON.stringify({ settings, results, alertLog, rateHistory, events }));
    } catch {
      storageOk = false;
    }
  }
}

/** Save the wallet list to the account; the server's answer becomes the truth. */
async function syncWallets() {
  try {
    account = await api('/api/account', { method: 'PUT', body: { wallets: state.wallets.map(({ address, label }) => ({ address, label })) } });
    state.wallets = account.wallets;
    return true;
  } catch (e) {
    if (e.status === 401) return location.replace('/login/?next=/app/');
    await refreshAccount();
    if (e.code === 'wallet_limit') limitMsg(true);
    else setMsg(`Couldn't save to your account: ${e.message}`, true);
    return false;
  }
}

/** Pick up changes made elsewhere (the extension, another browser). Keeps the cached list if Veynt can't be reached. */
async function refreshAccount() {
  try {
    account = await api('/api/account');
    state.wallets = account.wallets;
    state.settings = { ...state.settings, ...account.appSettings, chainsEnabled: { ...state.settings.chainsEnabled, ...account.appSettings.chainsEnabled } };
  } catch (e) {
    if (e.status === 401) location.replace('/login/?next=/app/');
  }
}

// Another tab changed the dashboard: pick up its wallets, settings and results
window.addEventListener('storage', (e) => {
  if (e.key === 'veynt.session' && !e.newValue) return location.replace('/login/'); // logged out in another tab
  if (e.key !== KEY) return;
  state = loadState();
  render();
  schedule();
});

// UI state kept across re-renders
const openPanels = new Set();
const moveByKey = {};
const targetByKey = {};
let editing = null; // address being renamed
let checking = false;

// ---------- Checks ----------

let running = null;
let timer = null;

function check({ discover = false } = {}) {
  if (!running) running = doCheck(discover).finally(() => (running = null));
  return running;
}

async function doCheck(discover) {
  checking = true;
  $('refresh').classList.add('spinning');
  $('refresh').disabled = true;
  renderUpdated();
  try {
    await refreshAccount();
    render();
    const out = await runChecks({
      settings: state.settings,
      wallets: state.wallets,
      alertLog: state.alertLog,
      rateHistory: state.rateHistory,
      reserveCache: state.reserveCache,
      morphoCache: state.morphoCache,
      discover,
      optionsUrl: '#settings',
      previous: state.results,
    });
    // Wallets may have been removed while the check ran: keep only results for wallets still watched
    const watched = new Set(state.wallets.map((w) => w.address.toLowerCase()));
    out.results.wallets = out.results.wallets.filter((w) => watched.has(w.address.toLowerCase()));
    state.results = out.results;
    state.alertLog = out.alertLog;
    state.rateHistory = out.rateHistory;
    state.reserveCache = out.reserveCache;
    state.morphoCache = out.morphoCache;
    for (const a of out.toSend) {
      state.events.unshift({ at: Date.now(), level: a.level, title: a.title, message: a.message, url: a.url?.startsWith('http') ? a.url : null });
      notify(a);
    }
    state.events = state.events.slice(0, MAX_EVENTS);
    persist();
  } catch (e) {
    console.error('Veynt check failed', e);
  } finally {
    checking = false;
    $('refresh').classList.remove('spinning');
    $('refresh').disabled = false;
    render();
    schedule();
    loadHistory().catch((e) => console.warn('Veynt history unavailable', e.message));
  }
}

// ---------- Stored history (rates for everyone, health factor and interest for plans with history) ----------

const HISTORY_EVERY_MS = 15 * 60_000; // the server samples hourly, so there's no point asking more often
const hist = { rates: {}, ratesKeys: '', ratesAt: 0, positions: new Map(), posAt: 0, off: false };
const historyDays = () => account?.entitlements?.historyDays || 0;

/** Rate series for the assets you borrow (the first 40). */
function borrowedKeys() {
  const keys = new Set();
  for (const p of allPositions()) for (const a of p.details?.assets || []) if (a.borrowedUsd > 0.01 && a.asset) keys.add(rateKey(p.chain, a.asset));
  return [...keys].sort().slice(0, 40);
}

async function loadHistory() {
  if (hist.off) return;
  const now = Date.now();
  const keys = borrowedKeys();
  const jobs = [];
  if (keys.length && (keys.join(',') !== hist.ratesKeys || now - hist.ratesAt > HISTORY_EVERY_MS)) {
    jobs.push(
      api(`/api/rates?days=30&keys=${encodeURIComponent(keys.join(','))}`).then((r) => {
        hist.rates = r.rates || {};
        hist.ratesKeys = keys.join(',');
        hist.ratesAt = now;
      }),
    );
  }
  if (historyDays() > 0 && now - hist.posAt > HISTORY_EVERY_MS) {
    jobs.push(
      api('/api/history?days=30').then((r) => {
        hist.positions = new Map((r.positions || []).map((x) => [x.key, x]));
        hist.posAt = now;
      }),
    );
  }
  if (!jobs.length) return;
  const res = await Promise.allSettled(jobs);
  // Not set up on the server yet (migration not run): stop asking until the page reloads
  if (res.some((r) => r.status === 'rejected' && r.reason?.code === 'history_off')) hist.off = true;
  if (res.some((r) => r.status === 'fulfilled')) render();
}

const SVG = 'http://www.w3.org/2000/svg';
/** A small line chart. Points are [time, value]; `floor` keeps a reference level (like 1.0) in view. */
function sparkline(points, { width = 120, height = 28, floor = null, cls = '', label = '' } = {}) {
  const d = sparkPath(points, width, height, { floor, pad: 2 });
  if (!d) return '';
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('class', `spark ${cls}`.trim());
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  // A floor the data never goes below sits on the bottom edge: draw it (health factor 1.0 = liquidation)
  if (floor !== null && points.every(([, v]) => v >= floor)) {
    const base = document.createElementNS(SVG, 'line');
    for (const [k, v] of Object.entries({ x1: 2, x2: width - 2, y1: height - 2, y2: height - 2, class: 'floor' })) base.setAttribute(k, String(v));
    svg.append(base);
  }
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

const pct = (n) => `${n.toFixed(n >= 10 ? 1 : 2)}%`;
const dayText = (t) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

/** "7d avg 4.81% · 30d avg 5.02%" and a 30-day sparkline for one borrowed asset. */
function rateHistoryLine(p, a) {
  const h = hist.rates[rateKey(p.chain, a.asset)];
  if (!h?.stats) return '';
  const st = h.stats;
  const parts = [];
  const since = ` since ${dayText(st.since)}`;
  if (st.partial.includes('avg7d')) parts.push(`avg ${pct(st.avg7d)}${since}`);
  else {
    parts.push(`7d avg ${pct(st.avg7d)}`);
    parts.push(`30d avg ${pct(st.avg30d)}${st.partial.includes('avg30d') ? ` (${since.trim()})` : ''}`);
  }
  if (st.change24h !== null && Math.abs(st.change24h) >= 0.05) parts.push(`${st.change24h > 0 ? '+' : '−'}${Math.abs(st.change24h).toFixed(2)} pts in 24h`);
  return el('div', { class: 'a-hist' },
    sparkline(h.points, { width: 96, height: 22, cls: 'rate-spark', label: `${a.symbol} borrow rate history` }),
    el('span', { text: parts.join(' · ') }),
  );
}

/** Health factor over time and interest paid so far, for plans with history. */
function positionHistory(p, key) {
  if (historyDays() <= 0) {
    return el('div', { class: 'tool hist-box' },
      el('div', { class: 'p-title', text: 'History' }),
      el('div', { class: 'hint' }, 'Health factor over time and interest paid so far come with Veynt Pro. ', el('a', { href: PLANS_URL, text: 'See plans' })),
    );
  }
  const h = hist.positions.get(key);
  if (!h || h.samples < 2) {
    return el('div', { class: 'tool hist-box' },
      el('div', { class: 'p-title', text: 'History' }),
      el('div', { class: 'hint', text: account?.pro?.status === 'active' ? 'Veynt records this position every hour. The chart appears after a couple of hours.' : 'Veynt records history every hour while email alerts are on.' }),
    );
  }
  const hf = h.points.filter(([, v]) => v !== null).map(([t, v]) => [t, Math.min(v, 5)]);
  if (hf.length < 2) return '';
  const lo = Math.min(...hf.map(([, v]) => v));
  const hi = Math.max(...hf.map(([, v]) => v));
  return el('div', { class: 'tool hist-box' },
    el('div', { class: 'p-title', text: `Health factor since ${dayText(h.since)}` }),
    el('div', { class: 'hist-row' },
      sparkline(hf, { width: 260, height: 48, floor: 1, cls: 'hf-spark', label: 'Health factor history' }),
      el('div', { class: 'hist-figs' },
        el('div', {}, el('b', { text: 'Low ' }), hfText(lo)),
        el('div', {}, el('b', { text: 'High ' }), hi >= 5 ? '5+' : hfText(hi)),
        el('div', { class: 'muted', text: 'Bottom line: 1.00, liquidation' }),
      ),
    ),
    h.interestPaidUsd > 0
      ? el('div', { class: 'a-line' }, `Interest paid since ${dayText(h.since)}: `, el('strong', { text: `~${usdc(h.interestPaidUsd)}` }), el('span', { class: 'muted', text: ' (estimate from hourly samples)' }))
      : '',
  );
}

/** Check again after the user's interval. Browsers slow timers in background tabs, so we also check on return. */
function schedule() {
  clearTimeout(timer);
  const ms = Math.max(1, Number(state.settings.intervalMin) || 5) * 60_000;
  const since = state.results?.updatedAt ? Date.now() - state.results.updatedAt : Infinity;
  timer = setTimeout(() => check(), Math.max(5_000, ms - since));
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  const ms = Math.max(1, Number(state.settings.intervalMin) || 5) * 60_000;
  if (!state.results || Date.now() - state.results.updatedAt >= ms) check();
});

// ---------- Browser notifications ----------

const notifySupported = () => typeof Notification !== 'undefined';
const notifyOn = () => notifySupported() && state.settings.notifyEnabled && Notification.permission === 'granted';

function notify(a) {
  if (!notifyOn()) return;
  try {
    const n = new Notification(a.title, { body: a.message, tag: a.key, icon: '/assets/icon128.png', requireInteraction: a.level === 'danger' });
    n.onclick = () => {
      window.focus();
      if (a.url?.startsWith('http')) window.open(a.url, '_blank', 'noopener');
      n.close();
    };
  } catch {
    // Some mobile browsers only allow notifications from a service worker; the alert list still shows it
  }
}

async function enableNotifications() {
  if (!notifySupported()) return false;
  let perm = Notification.permission;
  if (perm === 'default') perm = await Notification.requestPermission();
  state.settings.notifyEnabled = perm === 'granted';
  persist();
  return perm === 'granted';
}

// ---------- Rendering ----------

function render() {
  renderUpdated();
  renderBanner();
  renderTabs();
  renderOverview();
  renderToolbar();
  renderWallets();
  renderRisk();
  if (view === 'optimizer') {
    renderOptimizer();
    loadOptimizer().catch((e) => console.warn('Veynt optimizer unavailable', e.message));
  }
  renderAsk();
  renderStables();
  renderAlerts();
  renderRpc();
  renderForm();
  renderEmailAlerts();
  $('account-email').textContent = account?.email || '';
}

function allPositions() {
  const res = state.results?.wallets || [];
  return state.wallets.flatMap((w) => {
    const r = res.find((x) => x.address.toLowerCase() === w.address.toLowerCase());
    return (r?.positions || []).map((p) => ({ ...p, wallet: w }));
  });
}

const timeText = (ts) => (ts ? new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '—');
const walletName = (w) => w.label || shortAddr(w.address);
const hasDebt = (p) => p.healthFactor !== null && p.healthFactor !== undefined;
const volatileDebt = (p) => (p.details?.assets || []).some((a) => a.borrowedUsd > 0.01 && !isStable(a.symbol));
const thresholdText = (p) =>
  p.protocol === 'Morpho' ? `LLTV ${Math.round(p.lltvPct * 10) / 10}%` : p.liquidationThresholdPct ? `Liq. threshold ${Math.round(p.liquidationThresholdPct * 100) / 100}%` : '';

function renderUpdated() {
  const { results, settings } = state;
  const every = `checks every ${settings.intervalMin} min while this page is open`;
  $('updated').textContent = checking
    ? 'Checking positions…'
    : results?.updatedAt
      ? `Checked ${ago(results.updatedAt)} · ${every}`
      : state.wallets.length ? 'Not checked yet' : 'Add a wallet to start';
  // Risky positions show in the tab title, like the extension's badge
  const risky = allPositions().filter((p) => p.level !== 'ok');
  const worst = risky.sort((a, b) => (a.healthFactor ?? 1e9) - (b.healthFactor ?? 1e9))[0];
  document.title = worst ? `${worst.level === 'danger' ? '🔴' : '🟠'} ${hfText(worst.healthFactor)} ${placeName(worst)} · Veynt` : 'Veynt Dashboard — Aave, Spark & Morpho positions in one place';
}

function renderBanner() {
  const box = $('banner');
  box.replaceChildren();
  const risky = allPositions()
    .filter((p) => p.level !== 'ok')
    .sort((a, b) => (a.healthFactor ?? 1e9) - (b.healthFactor ?? 1e9));
  const depeg = (state.results?.prices || []).filter((p) => p.level !== 'ok');
  if (!risky.length && !depeg.length) return;
  const level = risky.some((p) => p.level === 'danger') || depeg.length ? 'danger' : 'warning';
  const count = risky.length + depeg.length;
  box.append(
    el('div', { class: `banner ${level}`, role: 'alert' },
      el('strong', { text: `${count} ${count === 1 ? 'thing needs' : 'things need'} attention` }),
      el('ul', {},
        risky.map((p) =>
          el('li', {},
            `Health factor ${hfText(p.healthFactor)} on ${placeName(p)} (${walletName(p.wallet)})${p.stale ? `, last read ${ago(p.asOf)}` : ''}. `,
            el('a', { href: p.app, target: '_blank', rel: 'noopener', text: PROTOCOL_LINK[p.protocol] || 'Open ↗' }),
          ),
        ),
        depeg.map((p) => el('li', { text: `${p.symbol} is off its peg at $${p.price.toFixed(4)}.` })),
      ),
    ),
  );
}

// ---------- Views: Overview, Positions, Risk Center ----------

// Positions: filters and sorting
const SORTS = {
  risk: { label: 'Lowest health factor', key: (p) => (hasDebt(p) ? p.healthFactor : Infinity), asc: true },
  debt: { label: 'Highest debt', key: (p) => p.debtUsd ?? -1 },
  collateral: { label: 'Highest collateral', key: (p) => p.collateralUsd ?? -1 },
  apy: { label: 'Highest borrow APY', key: (p) => positionInterest(p)?.apy ?? -1 },
  interest: { label: 'Highest daily interest', key: (p) => positionInterest(p)?.perDay ?? -1 },
};
const FILTERS = [
  { id: 'protocol', label: 'Protocol', values: (ps) => [...new Set(ps.map((p) => p.protocol))].sort(), match: (p, v) => p.protocol === v },
  { id: 'chain', label: 'Network', values: (ps) => [...new Set(ps.map((p) => p.chainName))].sort(), match: (p, v) => p.chainName === v },
  { id: 'wallet', label: 'Wallet', values: () => state.wallets.map((w) => w.address.toLowerCase()), text: (v) => walletName(state.wallets.find((w) => w.address.toLowerCase() === v) || { address: v }), match: (p, v) => p.wallet.address.toLowerCase() === v },
  { id: 'coll', label: 'Collateral', values: (ps) => symbols(ps, (a) => a.collateral && a.suppliedUsd > 0.01), match: (p, v) => (p.details?.assets || []).some((a) => a.symbol === v && a.collateral && a.suppliedUsd > 0.01) },
  { id: 'debt', label: 'Borrowed', values: (ps) => symbols(ps, (a) => a.borrowedUsd > 0.01), match: (p, v) => (p.details?.assets || []).some((a) => a.symbol === v && a.borrowedUsd > 0.01) },
  { id: 'risk', label: 'Risk', values: () => ['danger', 'warning', 'ok', 'nodebt'], text: (v) => ({ danger: 'Danger', warning: 'Watch', ok: 'Safe', nodebt: 'No debt' })[v], match: (p, v) => (v === 'nodebt' ? !hasDebt(p) : hasDebt(p) && p.level === v) },
];
function symbols(ps, pred) {
  return [...new Set(ps.flatMap((p) => (p.details?.assets || []).filter(pred).map((a) => a.symbol)))].sort();
}
const activeFilters = () => FILTERS.filter((f) => ui.filters[f.id]);

function visiblePositions(list) {
  const sort = SORTS[ui.sort] || SORTS.risk;
  const out = list.filter((p) => activeFilters().every((f) => f.match(p, ui.filters[f.id])));
  const dir = sort.asc ? 1 : -1;
  return out.sort((a, b) => dir * (sort.key(a) - sort.key(b)) || (a.healthFactor ?? 1e9) - (b.healthFactor ?? 1e9));
}

const VIEWS = ['overview', 'positions', 'risk', 'optimizer', 'ask'];
const UI_KEY = 'veynt.ui';
const DEFAULT_COMPARE = ['eth-10', 'eth-20', 'eth-30', 'crypto-20'].map((id) => PRESETS.find((p) => p.id === id));
const ui = (() => {
  let s = {};
  try {
    s = JSON.parse(localStorage.getItem(UI_KEY) || '{}') || {};
  } catch {
    s = {};
  }
  const moves = { eth: -20, btc: -20, other: -20, stable: 0, ...(s.moves || {}) };
  return {
    mode: s.mode === 'list' ? 'list' : 'wallet',
    sort: SORTS[s.sort] ? s.sort : 'risk',
    filters: s.filters && typeof s.filters === 'object' ? s.filters : {},
    moves,
    target: Number(s.target) > 1 ? Number(s.target) : 1.5,
    compare: Array.isArray(s.compare) && s.compare.every((c) => c?.moves) ? s.compare.slice(0, 4) : DEFAULT_COMPARE,
  };
})();
let view = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'overview';

function saveUi() {
  try {
    localStorage.setItem(UI_KEY, JSON.stringify({ mode: ui.mode, sort: ui.sort, filters: ui.filters, moves: ui.moves, target: ui.target, compare: ui.compare }));
  } catch {
    /* preferences last for this page only */
  }
}

function setView(v) {
  if (!VIEWS.includes(v) || v === view) return;
  view = v;
  history.replaceState(null, '', v === 'overview' ? location.pathname : `#${v}`);
  render();
  window.scrollTo({ top: 0 });
}

function renderTabs() {
  for (const v of VIEWS) {
    const tab = $(`tab-${v}`);
    tab.setAttribute('aria-selected', String(v === view));
    tab.tabIndex = v === view ? 0 : -1;
    $(`view-${v}`).hidden = v !== view;
  }
}

function emptyState() {
  return el('div', { class: 'empty' },
    el('h2', { text: 'All your loans in one place' }),
    el('p', { text: `Add a wallet address to see its Aave V3 and Spark positions on ${CHAINS.length} chains, with health factors, liquidation prices and borrow rates. Turn on Morpho in Settings.` }),
    el('button', { type: 'button', class: 'btn btn-primary empty-cta', text: 'Add a wallet', onclick: () => { $('addr').scrollIntoView({ behavior: 'smooth', block: 'center' }); $('addr').focus({ preventScroll: true }); } }),
    el('div', { class: 'points' }, el('span', { text: 'Read-only' }), el('span', { text: 'No wallet connection' }), el('span', { text: 'Nothing leaves your browser except to blockchain nodes' })),
  );
}

const tile = (k, v, s, cls = '') => el('div', { class: `tile ${cls}` }, el('div', { class: 'k', text: k }), el('div', { class: 'v', text: v }), s ? el('div', { class: 's', text: s }) : '');

function renderOverview() {
  const box = $('overview');
  const tiles = $('summary');
  const asOf = $('as-of');
  box.replaceChildren();
  tiles.replaceChildren();
  asOf.replaceChildren();
  if (!state.wallets.length) return box.append(emptyState());
  if (!state.results) return box.append(el('div', { class: 'note', text: checking ? 'Checking your wallets…' : 'Not checked yet.' }));

  const pos = allPositions();
  const s = portfolioSummary(pos);
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  tiles.append(
    tile('Collateral', usd(s.collateralUsd)),
    tile('Debt', usd(s.debtUsd)),
    tile('Net', `${s.netUsd < 0 ? '−' : ''}${usd(Math.abs(s.netUsd))}`, 'Collateral minus debt'),
    tile('Interest per day', s.debtUsd > 0 ? usdc(s.interest.perDay) : '$0', s.debtUsd > 0 ? `${usdc(s.interest.per30d)} per 30 days` : 'No debt'),
    tile('Avg borrow APY', s.avgBorrowApy === null ? '—' : `${s.avgBorrowApy.toFixed(2)}%`, s.avgBorrowApy === null ? '' : 'Weighted by debt'),
    s.lowest
      ? tile('Lowest health factor', hfText(s.lowest.healthFactor), positionTitle(s.lowest), s.lowest.level)
      : tile('Lowest health factor', '—', pos.length ? 'No debt anywhere' : 'No positions'),
  );
  const notes = [];
  if (s.unpriced) notes.push(`${plural(s.unpriced, 'position')} without a USD price ${s.unpriced === 1 ? 'is' : 'are'} not in the totals`);
  if (s.stale) notes.push(`${plural(s.stale, 'position')} from an earlier reading (network unreachable now)`);
  if (s.unknownCost) notes.push(`interest unknown for ${plural(s.unknownCost, 'position')}`);
  asOf.append(
    `Values as of ${timeText(state.results.updatedAt)} · ${plural(s.positions, 'position')} · ${plural(s.protocols, 'protocol')} · ${plural(s.chains, 'chain')} · ${plural(s.wallets || state.wallets.length, 'wallet')}`,
    notes.length ? el('span', { class: 'warn-text', text: ` · ${notes.join(' · ')}` }) : '',
  );
  if (!pos.length) {
    const what = state.results?.morphoOn ? 'Aave, Spark or Morpho' : 'Aave or Spark';
    box.append(el('div', { class: 'card' }, el('p', { class: 'note', text: `No ${what} positions found in your wallets yet.` })));
    return;
  }

  // Borrowing cost at current rates
  const cost = el('section', { class: 'card', 'aria-labelledby': 'cost-title' },
    el('h2', { class: 'card-title', id: 'cost-title', text: 'Borrowing cost at current rates' }),
    el('div', { class: 'cost-grid' },
      [['Per day', s.interest.perDay], ['7 days', s.interest.per7d], ['30 days', s.interest.per30d], ['Per year', s.interest.perYear]].map(([k, v]) =>
        el('div', {}, el('div', { class: 'k', text: k }), el('div', { class: 'v', text: usdc(v) })),
      ),
    ),
    el('p', { class: 'hint', text: 'Estimates from each borrowed asset at its current APY, compounded the way the protocols quote it. Rates move constantly. Interest already paid since you opened a position isn’t tracked yet.' }),
  );

  // Exposure by asset
  const exp = exposure(pos);
  const bars = (rows, unattributed, label) =>
    el('div', { class: 'exp-col' },
      el('div', { class: 'p-title', text: label }),
      rows.length || unattributed > 0
        ? el('div', { class: 'bars' },
            rows.slice(0, 6).map((r) =>
              el('div', { class: 'bar-row', title: `${r.symbol}: ${usd(r.usd)} (${r.pct.toFixed(1)}%)` },
                el('span', { class: 'bar-k', text: r.symbol }),
                el('span', { class: 'bar' }, el('span', { class: `bar-fill g-${r.group}`, style: `width:${Math.max(2, r.pct)}%` })),
                el('span', { class: 'bar-v', text: `${r.pct.toFixed(0)}% · ${usd(r.usd)}` }),
              ),
            ),
            rows.length > 6 ? el('div', { class: 'hint', text: `+ ${rows.length - 6} more` }) : '',
            unattributed > 0 ? el('div', { class: 'hint', text: `${usd(unattributed)} in positions whose assets couldn’t be read` }) : '',
          )
        : el('div', { class: 'hint', text: 'None' }),
    );
  const conc = concentration(exp);
  const expCard = el('section', { class: 'card', 'aria-labelledby': 'exp-title' },
    el('h2', { class: 'card-title', id: 'exp-title', text: 'Exposure' }),
    el('div', { class: 'exp' }, bars(exp.collateral, exp.unattributed.collateralUsd, 'Collateral'), bars(exp.debt, exp.unattributed.debtUsd, 'Debt')),
    conc && conc.pct >= 70 && conc.group !== 'stable'
      ? el('p', { class: 'hint warn-text' },
          `${conc.pct.toFixed(0)}% of your collateral is ${GROUP_NAMES[conc.group].toLowerCase()}. A drop there hits most of your positions at once. `,
          el('a', { href: '#risk', text: 'Stress-test it', onclick: (e) => { e.preventDefault(); setView('risk'); } }),
        )
      : '',
  );

  // Most at risk
  const ranked = pos.filter(hasDebt).sort((a, b) => a.healthFactor - b.healthFactor).slice(0, 5);
  const riskCard = el('section', { class: 'card', 'aria-labelledby': 'top-title' },
    el('div', { class: 'card-head' },
      el('h2', { class: 'card-title', id: 'top-title', text: 'Most at risk' }),
      el('button', { type: 'button', class: 'link-btn', text: 'All positions →', onclick: () => setView('positions') }),
    ),
    ranked.length
      ? el('div', { class: 'rows' },
          ranked.map((p) => {
            const i = positionInterest(p);
            return el('div', { class: 'row' },
              el('div', { class: 'row-main' },
                el('div', { class: 'row-title', text: positionTitle(p) }),
                el('div', { class: 'row-sub', text: `${walletName(p.wallet)} · debt ${p.debtUsd == null ? p.debtLabel || '—' : usd(p.debtUsd)}${i?.apy != null ? ` at ${i.apy.toFixed(1)}%` : ''} · ${(p.dropToLiquidationPct ?? 0).toFixed(1)}% buffer${p.stale ? ` · read ${ago(p.asOf)}` : ''}` }),
              ),
              el('div', { class: `hf small ${p.level}`, text: hfText(p.healthFactor) }),
            );
          }),
        )
      : el('p', { class: 'note', text: 'No debt in any position, so nothing can be liquidated.' }),
  );
  box.append(riskCard, cost, expCard);
}

function renderToolbar() {
  const box = $('toolbar');
  box.replaceChildren();
  const all = allPositions();
  if (!state.wallets.length || !all.length) return;
  const select = (id, label, options, value, onchange) =>
    el('label', { class: 'tb-field' },
      el('span', { text: label }),
      el('select', { id, onchange },
        options.map(([v, t]) => {
          const o = el('option', { value: v, text: t });
          if (v === value) o.selected = true;
          return o;
        }),
      ),
    );
  const shown = visiblePositions(all).length;
  box.append(
    el('div', { class: 'toolbar' },
      el('div', { class: 'seg', role: 'group', 'aria-label': 'Group positions' },
        ['wallet', 'list'].map((m) =>
          el('button', { type: 'button', 'aria-pressed': String(ui.mode === m), text: m === 'wallet' ? 'By wallet' : 'All positions', onclick: () => { ui.mode = m; saveUi(); render(); } }),
        ),
      ),
      select('tb-sort', 'Sort', Object.entries(SORTS).map(([k, s]) => [k, s.label]), ui.sort, (e) => { ui.sort = e.target.value; saveUi(); render(); }),
      FILTERS.map((f) => {
        const values = f.values(all);
        if (values.length < 2 && !ui.filters[f.id]) return '';
        return select(`tb-${f.id}`, f.label, [['', 'All'], ...values.map((v) => [v, f.text ? f.text(v) : v])], ui.filters[f.id] || '', (e) => {
          if (e.target.value) ui.filters[f.id] = e.target.value;
          else delete ui.filters[f.id];
          saveUi();
          render();
        });
      }),
    ),
    activeFilters().length
      ? el('p', { class: 'tb-note' }, `Showing ${shown} of ${all.length} positions. `, el('button', { type: 'button', class: 'link-btn', text: 'Clear filters', onclick: () => { ui.filters = {}; saveUi(); render(); } }))
      : '',
  );
}

function renderWallets() {
  const box = $('wallets');
  box.replaceChildren();
  if (!state.wallets.length) return box.append(emptyState());
  const res = state.results?.wallets || [];
  if (ui.mode === 'list' && state.results) {
    const list = visiblePositions(allPositions());
    if (!list.length) return box.append(el('div', { class: 'note', text: allPositions().length ? 'No positions match these filters.' : 'No positions found.' }));
    const wrap = el('div', { class: 'flat' });
    for (const p of list) wrap.append(positionCard(p, `${p.wallet.address.toLowerCase()}|${p.chain}`, { showWallet: true }));
    return box.append(wrap);
  }
  for (const w of state.wallets) {
    if (ui.filters.wallet && ui.filters.wallet !== w.address.toLowerCase()) continue;
    box.append(walletCard(w, res.find((x) => x.address.toLowerCase() === w.address.toLowerCase())));
  }
}

function walletCard(w, r) {
  const isEditing = editing === w.address;
  const labelNode = isEditing
    ? el('input', {
        class: 'rename', value: w.label || '', maxlength: '24', placeholder: 'Label', 'aria-label': 'Wallet label',
        onkeydown: (e) => {
          if (e.key === 'Enter') saveLabel(w.address, e.target.value);
          if (e.key === 'Escape') { editing = null; render(); }
        },
        onblur: (e) => saveLabel(w.address, e.target.value),
      })
    : w.label ? el('span', { class: 'label', text: w.label }) : null;
  const pos = (r?.positions || []).map((p) => ({ ...p, wallet: w }));
  const coll = pos.reduce((s, p) => s + (p.collateralUsd > 0 ? p.collateralUsd : 0), 0);
  const debt = pos.reduce((s, p) => s + (p.debtUsd > 0 ? p.debtUsd : 0), 0);
  const card = el('section', { class: 'wallet', 'aria-label': `Wallet ${w.label || w.address}` },
    el('div', { class: 'wallet-head' },
      labelNode,
      el('span', { class: 'addr', title: w.address, text: shortAddr(w.address) }),
      pos.length ? el('span', { class: 'totals', text: `· ${usd(coll)} collateral · ${usd(debt)} debt` }) : '',
      el('span', { class: 'spacer' }),
      el('div', { class: 'w-actions' },
        el('button', { type: 'button', text: 'Copy address', onclick: (e) => copy(w.address, e.target, 'Copied') }),
        el('button', { type: 'button', text: w.label ? 'Rename' : 'Add label', onclick: () => { editing = w.address; render(); } }),
        el('button', { type: 'button', text: 'Remove', onclick: () => removeWallet(w.address) }),
      ),
    ),
  );
  const body = el('div', { class: 'wallet-body' });
  card.append(body);
  if (isEditing) queueMicrotask(() => card.querySelector('input.rename')?.focus());

  if (!r) {
    body.append(el('div', { class: 'note', text: checking ? 'Checking…' : 'Not checked yet.' }));
    return card;
  }
  const shown = visiblePositions(pos);
  for (const p of shown) body.append(positionCard(p, `${w.address.toLowerCase()}|${p.chain}`));
  if (!pos.length) {
    const what = state.results?.morphoOn ? 'Aave, Spark or Morpho' : 'Aave or Spark';
    body.append(el('div', { class: 'note', text: r.errors.length ? `No ${what} positions found where Veynt could check.` : `No ${what} positions found.` }));
  } else if (!shown.length) {
    body.append(el('div', { class: 'note', text: `No positions in this wallet match the filters (${pos.length} hidden).` }));
  }
  const ownErrs = r.errors.filter((e) => e.ownRpc);
  const otherErrs = r.errors.filter((e) => !e.ownRpc);
  if (ownErrs.length) {
    body.append(el('div', {
      class: 'note err',
      title: ownErrs.map((e) => `${e.chainName}: ${e.message}`).join('\n'),
      text: `Your RPC for ${ownErrs.map((e) => e.chainName).join(', ')} isn't responding, so ${ownErrs.length > 1 ? 'they weren’t' : 'it wasn’t'} checked. No public provider was used.`,
    }));
  }
  if (otherErrs.length) {
    body.append(el('div', {
      class: 'note err',
      title: otherErrs.map((e) => `${e.chainName}: ${e.message}`).join('\n'),
      text: `Couldn't reach ${otherErrs.map((e) => e.chainName).join(', ')}. Will retry on the next check.`,
    }));
  }
  return card;
}

function positionTitle(p) {
  const protocol = p.protocol || 'Aave V3';
  return protocol === 'Morpho' ? `${p.chainName} · Morpho ${p.market}` : `${p.chainName} · ${protocol}`;
}

function positionCard(p, key, { showWallet = false } = {}) {
  const debtOn = hasDebt(p);
  const pill = debtOn
    ? el('div', { class: `hf ${p.level}`, title: p.protocol === 'Morpho' ? 'Health: LLTV × collateral value ÷ debt. Liquidation below 1.00' : 'Health factor: liquidation below 1.00' }, hfText(p.healthFactor), el('small', { text: LEVEL_WORD[p.level] }))
    : el('div', { class: 'hf none', text: 'No debt' });
  const i = positionInterest(p);
  const assets = p.details?.assets || [];
  const collText = assetsText(assets, 'collateral');
  const debtText_ = assetsText(assets, 'debt');
  const card = el('article', { class: `pos ${debtOn ? p.level : ''}${p.stale ? ' stale' : ''}` },
    el('div', { class: 'pos-top' },
      el('div', { class: 'pos-main' },
        el('div', { class: 'pos-title' },
          positionTitle(p),
          showWallet ? el('span', { class: 'wtag', title: p.wallet.address, text: walletName(p.wallet) }) : '',
          el('a', { href: p.app, target: '_blank', rel: 'noopener', text: PROTOCOL_LINK[p.protocol] || 'Open ↗' }),
        ),
        p.stale ? el('div', { class: 'stale-note', text: `Last read ${ago(p.asOf)} at ${timeText(p.asOf)}. Couldn’t reach ${p.chainName} on this check, so this is the previous reading.` }) : '',
        el('div', { class: 'pos-figs' },
          el('span', {}, el('b', { text: 'Collateral ' }), p.collateralUsd == null ? p.collateralLabel || '—' : usd(p.collateralUsd)),
          el('span', {}, el('b', { text: 'Debt ' }), p.debtUsd == null ? p.debtLabel || '—' : usd(p.debtUsd)),
          i?.apy != null ? el('span', {}, el('b', { text: 'Borrow APY ' }), el('span', { class: assets.some((a) => a.rateWarning) ? 'rate hot' : '', text: `${i.apy.toFixed(1)}%` })) : '',
          i && i.perDay > 0 ? el('span', {}, el('b', { text: 'Interest ' }), `${usdc(i.perDay)}/day`) : '',
          thresholdText(p) ? el('span', { class: 'th', text: thresholdText(p) }) : '',
        ),
        collText || debtText_
          ? el('div', { class: 'pos-assets' },
              collText ? el('span', {}, el('b', { text: 'Supplied ' }), collText) : '',
              debtText_ ? el('span', {}, el('b', { text: 'Borrowed ' }), debtText_) : '',
            )
          : '',
      ),
      pill,
    ),
  );

  if (debtOn) {
    const buffer = p.dropToLiquidationPct ?? 0;
    const mainLiq = assets
      .filter((a) => a.liq && a.collateral && a.liq.direction === 'down')
      .sort((a, b) => b.suppliedUsd - a.suppliedUsd)[0];
    const line = mainLiq
      ? [`Liquidated if ${mainLiq.symbol} falls to `, el('strong', { text: fmtPrice(mainLiq.liq.price) }), ` (${signed(mainLiq.liq.changePct)})${mainLiq.liq.othersMove ? ', if other prices hold' : ''}`]
      : p.protocol === 'Morpho'
        ? [`Liquidated if ${p.market.split('/')[0]} falls `, el('strong', { text: `${buffer.toFixed(1)}%` }), ` against ${p.market.split('/')[1]}`]
        : ['Liquidated if all collateral falls ', el('strong', { text: `${buffer.toFixed(1)}%` }), volatileDebt(p) ? ' and debt prices hold' : ''];
    card.append(
      el('div', { class: 'meter' },
        el('div', { class: 'meter-bar', role: 'img', 'aria-label': `${buffer.toFixed(1)}% buffer before liquidation` },
          el('div', { class: `meter-fill ${p.level}`, style: `width:${Math.min(100, (buffer / 50) * 100)}%` })),
        el('div', { class: 'meter-text' }, el('span', {}, ...line), el('span', { text: `${buffer.toFixed(1)}% buffer · read ${timeText(p.asOf || state.results?.updatedAt)}` })),
      ),
    );
  }

  if (p.details || p.detailsError) {
    const isOpen = openPanels.has(key);
    card.append(
      el('button', {
        type: 'button', class: 'details-btn', 'aria-expanded': String(isOpen),
        text: isOpen ? 'Hide details ▴' : debtOn ? 'Assets, liquidation prices & what-if ▾' : 'Assets ▾',
        onclick: () => { isOpen ? openPanels.delete(key) : openPanels.add(key); render(); },
      }),
    );
    if (isOpen) card.append(detailsPanel(p, key));
  }
  return card;
}

function detailsPanel(p, key) {
  const panel = el('div', { class: 'panel' });
  if (!p.details) {
    panel.append(el('div', { class: 'note err', text: 'Asset details are unavailable right now. Veynt will retry on the next check.' }));
    return panel;
  }
  const { assets, model } = p.details;
  const list = el('div', { class: 'assets' });
  for (const a of assets) {
    list.append(
      el('div', { class: 'asset' },
        el('div', { class: 'a-head' }, el('span', { text: a.symbol }), el('span', { class: 'a-price', text: fmtPrice(a.price) })),
        a.suppliedUsd > 0.01
          ? el('div', { class: 'a-line', text: `${p.protocol === 'Morpho' ? 'Collateral' : 'Supplied'} ${fmtAmt(a.supplied)} · ${usd(a.suppliedUsd)}${a.collateral ? '' : ' · not collateral'}` })
          : '',
        a.borrowedUsd > 0.01
          ? el('div', { class: 'a-line' }, `Borrowed ${fmtAmt(a.borrowed)} · ${usd(a.borrowedUsd)} · `, el('span', { class: a.rateWarning ? 'rate hot' : 'rate', text: `${a.borrowApy.toFixed(1)}% APY` }))
          : '',
        a.borrowedUsd > 0.01 ? rateHistoryLine(p, a) : '',
        a.liq
          ? el('div', { class: 'a-liq' }, `Liquidated if ${a.symbol} ${a.liq.direction === 'down' ? 'falls' : 'rises'} to `, el('strong', { text: fmtPrice(a.liq.price) }), ` (${signed(a.liq.changePct)})${a.liq.othersMove ? ', if other prices hold' : ''}`)
          : '',
      ),
    );
  }
  panel.append(el('div', {},
    el('div', { class: 'p-title', text: 'Assets' }),
    list,
    thresholdsEstimated(model) ? el('div', { class: 'hint', text: `${p.protocol} reports a combined liquidation threshold that differs from the assets’ own (for example in eMode), so the per-asset thresholds and liquidation prices here are scaled to match it: estimates.` }) : '',
  ));
  if (!(model.D > 0)) return panel;
  panel.append(positionHistory(p, key));

  // What-if: move every non-stable price
  const now = hfAfterMove(model, assets, 0);
  const label = el('span', { class: 'wi-val' });
  const result = el('div', { class: 'wi-result' });
  const slider = el('input', { type: 'range', min: '-70', max: '30', step: '5', value: String(moveByKey[key] ?? -20), 'aria-label': 'Crypto price change in percent' });
  const update = () => {
    const m = Number(slider.value);
    moveByKey[key] = m;
    label.textContent = `${m > 0 ? '+' : m < 0 ? '−' : ''}${Math.abs(m)}%`;
    const hf = hfAfterMove(model, assets, m);
    const lvl = hf < 1 ? 'danger' : hfLevel(hf, state.settings);
    result.replaceChildren('Health factor ', el('strong', { text: hfText(now) }), ' → ', el('strong', { class: `lvl-${lvl}`, text: hfText(hf) }), hf < 1 ? el('span', { class: 'lvl-danger', text: ' · liquidatable' }) : '');
  };
  slider.addEventListener('input', update);
  update();

  // Repay or add to reach a target health factor
  const targetInput = el('input', { type: 'number', min: '1.05', max: '10', step: '0.05', value: String(targetByKey[key] ?? state.settings.warnHF ?? 1.5), 'aria-label': 'Target health factor' });
  const out = el('div', {});
  const updateTarget = () => {
    const t = Number(targetInput.value);
    if (!(t > 1)) return out.replaceChildren(el('div', { class: 'hint', text: 'Enter a target above 1.00.' }));
    targetByKey[key] = t;
    const r = toReachTarget(model, assets, t);
    if (!r) return out.replaceChildren();
    if (r.alreadyAbove) return out.replaceChildren(el('div', { class: 'a-line', text: `You're already above ${t.toFixed(2)}.` }));
    out.replaceChildren(
      el('div', { class: 'a-line', text: r.repayCoveredByMainDebt ? `Repay ~${fmtAmt(r.repayAmount)} ${r.repaySymbol} (${usd0(r.repayUsd)})` : `Repay ~${usd0(r.repayUsd)} of debt` }),
      r.addAmount !== null ? el('div', { class: 'a-line', text: `or add ~${fmtAmt(r.addAmount)} ${r.addSymbol} (${usd0(r.addUsd)})` }) : '',
    );
  };
  targetInput.addEventListener('input', updateTarget);
  updateTarget();

  panel.append(
    el('div', { class: 'tools' },
      el('div', { class: 'tool' },
        el('div', { class: 'p-title' }, 'If crypto prices move ', label),
        slider, result,
        el('div', { class: 'hint', text: 'Moves every asset except stablecoins, which stay at $1.' }),
      ),
      el('div', { class: 'tool' },
        el('label', { class: 'p-title target-row' }, 'To reach a health factor of ', targetInput),
        out,
        el('div', { class: 'hint', text: 'Estimates at current prices. Not financial advice.' }),
      ),
    ),
  );
  return panel;
}

// ---------- Borrow Optimizer: other markets for what you borrow (read-only) ----------

const OPT_EVERY_MS = 15 * 60_000; // the server caches market data for 15 minutes
const opt = { reqKey: '', at: 0, cat: null, loading: false, error: '' };
const canOptimize = () => !!account?.entitlements?.borrowOptimizer;
const chainName = (id) => CHAINS.find((c) => c.id === id)?.name || id;
const pctText = (n) => (n === null || n === undefined ? '—' : `${n.toFixed(2)}%`);
const perYear = (n) => `${usd0(Math.abs(n))}/yr`;

async function loadOptimizer(force = false) {
  const positions = allPositions().filter(hasDebt);
  if (!positions.length) return;
  const req = optimizerRequest(positions);
  if (!req.pairs.length) return;
  const reqKey = JSON.stringify(req);
  if (opt.loading || (!force && reqKey === opt.reqKey && Date.now() - opt.at < OPT_EVERY_MS)) return;
  opt.loading = true;
  opt.error = '';
  renderOptimizer();
  try {
    opt.cat = await api('/api/optimizer', { method: 'POST', body: req });
    opt.reqKey = reqKey;
    opt.at = Date.now();
  } catch (e) {
    if (e.status === 401) return location.replace('/login/?next=/app/%23optimizer');
    opt.error = e.message;
  } finally {
    opt.loading = false;
    renderOptimizer();
  }
}

function marketLabel(r) {
  if (r.kind === 'morpho') return `Morpho ${r.collateralSymbol}/${r.symbol} · ${pctText(r.lltvPct).replace('.00', '')} LLTV · ${chainName(r.chain)}`;
  return `${r.protocol} · ${chainName(r.chain)}`;
}

/** Why a cheaper market can't take this loan as it is, or null. */
function blocker(r) {
  if (r.enoughLiquidity === false) return `only ${usd0(r.borrowableUsd)} available`;
  if (r.overLtv) return 'over the max LTV there';
  if (r.healthFactor < 1.1) return `health factor ${hfText(r.healthFactor)} there`;
  return null;
}

function optRows(rows) {
  return rows.map((r) => {
    const why = blocker(r);
    const lvl = r.healthFactor < 1 ? 'danger' : hfLevel(r.healthFactor, state.settings);
    return el('tr', { class: why ? 'blocked' : '' },
      el('th', { scope: 'row' },
        r.app ? el('a', { href: r.app, target: '_blank', rel: 'noopener noreferrer', text: marketLabel(r) }) : marketLabel(r),
        r.notes.length ? el('div', { class: 'opt-notes', text: r.notes.join(' · ') }) : '',
      ),
      el('td', {}, pctText(r.apy), r.avg7d !== null ? el('div', { class: 'muted', text: `7d avg ${pctText(r.avg7d)}` }) : ''),
      el('td', { class: r.savingPerYearUsd > 0 ? 'save' : '' }, r.savingPerYearUsd > 0 ? `−${perYear(r.savingPerYearUsd)}` : `+${perYear(r.savingPerYearUsd)}`,
        r.savingPerYearAvgUsd !== null ? el('div', { class: 'muted', text: `${r.savingPerYearAvgUsd >= 0 ? '−' : '+'}${perYear(r.savingPerYearAvgUsd)} on 7d avg` }) : ''),
      el('td', {}, el('span', { class: `lvl-${lvl}`, text: hfText(r.healthFactor) })),
      el('td', {}, r.borrowableUsd === null ? '—' : usd(r.borrowableUsd), why ? el('div', { class: 'why', text: why }) : ''),
    );
  });
}

function optTable(title, rows) {
  if (!rows.length) return '';
  return el('div', { class: 'opt-group' },
    el('div', { class: 'p-title', text: title }),
    el('div', { class: 'cmp-wrap' },
      el('table', { class: 'cmp opt' },
        el('thead', {}, el('tr', {}, ...['Market', 'Borrow APY', 'Per year vs now', 'Health factor there', 'Available'].map((t) => el('th', { scope: 'col', text: t })))),
        el('tbody', {}, ...optRows(rows)),
      ),
    ),
  );
}

function optEntry(e) {
  const p = e.position;
  const wallet = p.wallet?.label || shortAddr(p.wallet?.address || '');
  const head = el('div', { class: 'opt-head' },
    el('h3', { text: `${e.asset.symbol} on ${placeName(p)}` }),
    el('span', { class: 'muted', text: wallet }),
  );
  const now = el('div', { class: 'opt-now' },
    `${usd0(e.asset.debtUsd)} at `, el('strong', { text: pctText(e.current.apy) }),
    e.current.avg7d !== null ? ` (7d avg ${pctText(e.current.avg7d)})` : '',
    ` · about ${perYear(e.current.perYearUsd)} in interest`,
  );
  if (!canOptimize()) {
    return el('div', { class: 'card opt-card' }, head, now,
      el('div', { class: 'opt-teaser' },
        e.best
          ? el('span', {}, el('strong', { text: `Up to ${perYear(e.best.savingPerYearUsd)} less` }), ` on ${e.usableCount} other market${e.usableCount > 1 ? 's' : ''} that accept${e.usableCount > 1 ? '' : 's'} your collateral.`)
          : e.count
            ? `${e.count} cheaper market${e.count > 1 ? 's' : ''}, but none could take this loan as it is.`
            : 'No cheaper market for this asset and collateral right now.',
        e.count ? el('a', { href: PLANS_URL, class: 'btn btn-small', text: 'See which with Pro' }) : '',
      ),
    );
  }
  return el('div', { class: 'card opt-card' }, head, now,
    e.count ? '' : el('p', { class: 'note', text: 'No cheaper market for this asset and collateral right now.' }),
    optTable('Same chain', e.sameChain),
    optTable('Other chains (needs a bridge)', e.otherChains),
    e.multiDebt ? el('div', { class: 'hint', text: 'This position borrows more than one asset. Figures look at this debt alone, with all of the position’s collateral.' }) : '',
  );
}

function renderOptimizer() {
  const box = $('optimizer');
  if (!box) return;
  if (!state.wallets.length) return box.replaceChildren(emptyState());
  const positions = allPositions().filter(hasDebt);
  const intro = el('div', { class: 'card' },
    el('h2', { class: 'card-title', text: 'Borrow Optimizer' }),
    el('p', { class: 'card-sub', text: 'Other Aave V3, Spark and Morpho markets that lend what you borrow, against collateral you already have, with the rate, the yearly difference at your current debt, and your health factor there. A comparison of public data: Veynt never moves funds.' }),
    opt.cat ? el('div', { class: 'muted', text: `Market data ${ago(opt.cat.at)}${opt.cat.failed?.length ? ` · couldn’t read ${opt.cat.failed.join(', ')}` : ''}` }) : '',
  );
  if (!state.results) return box.replaceChildren(intro, el('p', { class: 'note', text: 'Waiting for the first check of your wallets.' }));
  if (!positions.length) return box.replaceChildren(intro, el('p', { class: 'note', text: 'You don’t borrow anything right now, so there is nothing to compare.' }));
  if (opt.error && !opt.cat) return box.replaceChildren(intro, el('p', { class: 'note err', text: `Couldn’t load market data: ${opt.error}` }), el('button', { type: 'button', class: 'btn', text: 'Try again', onclick: () => loadOptimizer(true) }));
  if (!opt.cat) return box.replaceChildren(intro, el('p', { class: 'note', text: 'Reading markets…' }));
  const entries = compareBorrows(positions, opt.cat);
  box.replaceChildren(
    intro,
    ...entries.map(optEntry),
    el('ul', { class: 'opt-caveats' }, ...OPTIMIZER_NOTES.map((t) => el('li', { text: t }))),
  );
}

// ---------- Risk Center: portfolio stress test ----------

const MOVE_FIELDS = [
  ['eth', 'ETH and staked ETH'],
  ['btc', 'BTC'],
  ['other', 'Other crypto'],
  ['stable', 'Stablecoins'],
];
const moveText = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n)}%`;
const scenarioName = (moves) => {
  const parts = MOVE_FIELDS.filter(([k]) => Number(moves[k])).map(([k, name]) => `${name.split(' ')[0]} ${moveText(Number(moves[k]))}`);
  return parts.length ? parts.join(', ') : 'No change';
};
const levelOf = (hf) => (hf === null ? 'none' : hf < 1 ? 'danger' : hfLevel(hf, state.settings));
const hfCell = (hf) => el('span', { class: `lvl-${levelOf(hf)}`, text: hf === null ? '—' : hf < 1 ? `${hfText(hf)} · liquidatable` : hfText(hf) });

function renderRisk() {
  const box = $('risk');
  if (!state.wallets.length) return box.replaceChildren(emptyState());
  const pos = allPositions().filter(hasDebt);
  if (!state.results || !pos.length) {
    return box.replaceChildren(
      el('div', { class: 'card' },
        el('h2', { class: 'card-title', text: 'Stress test' }),
        el('p', { class: 'note', text: !state.results ? 'Waiting for the first check of your wallets.' : 'None of your positions has debt, so a market move can’t liquidate them.' }),
      ),
    );
  }
  if (!$('risk-controls')) box.replaceChildren(riskControls(), el('div', { id: 'risk-results' }), el('div', { id: 'risk-compare' }), el('div', { id: 'risk-break' }));
  renderRiskResults();
}

function riskControls() {
  const inputs = MOVE_FIELDS.map(([k, name]) => {
    const input = el('input', { type: 'number', id: `mv-${k}`, min: '-99', max: '300', step: '1', value: String(ui.moves[k] ?? 0), inputmode: 'numeric' });
    input.addEventListener('input', () => {
      const v = Number(input.value);
      if (!Number.isFinite(v) || v < -99 || v > 300) return input.classList.add('need');
      input.classList.remove('need');
      ui.moves[k] = v;
      saveUi();
      renderRiskResults();
    });
    return el('label', { class: 'mv' }, el('span', { text: name }), el('span', { class: 'mv-in' }, input, el('span', { text: '%' })));
  });
  const target = el('input', { type: 'number', id: 'mv-target', min: '1.05', max: '10', step: '0.05', value: String(ui.target) });
  target.addEventListener('input', () => {
    const v = Number(target.value);
    if (!(v > 1 && v <= 10)) return target.classList.add('need');
    target.classList.remove('need');
    ui.target = v;
    saveUi();
    renderRiskResults();
  });
  const setMoves = (moves) => {
    ui.moves = { eth: 0, btc: 0, other: 0, stable: 0, ...moves };
    for (const [k] of MOVE_FIELDS) $(`mv-${k}`).value = String(ui.moves[k]);
    saveUi();
    renderRiskResults();
  };
  return el('section', { class: 'card', id: 'risk-controls', 'aria-labelledby': 'risk-title' },
    el('h2', { class: 'card-title', id: 'risk-title', text: 'Stress test your portfolio' }),
    el('p', { class: 'card-sub', text: 'Move prices by asset group and see every position recalculated with its own protocol’s rules: each Aave and Spark collateral asset with its own liquidation threshold, each Morpho market with its LLTV. Borrowed assets move too.' }),
    el('div', { class: 'presets', role: 'group', 'aria-label': 'Preset scenarios' },
      PRESETS.map((p) => el('button', { type: 'button', class: 'chip-btn', text: p.name, onclick: () => setMoves(p.moves) })),
    ),
    el('div', { class: 'moves' }, inputs, el('label', { class: 'mv' }, el('span', { text: 'Target health factor' }), el('span', { class: 'mv-in' }, target))),
  );
}

function renderRiskResults() {
  const resBox = $('risk-results');
  if (!resBox) return;
  const all = allPositions();
  const pos = all.filter(hasDebt);
  const scenario = { moves: ui.moves };
  const r = runScenario(all, scenario, { target: ui.target }); // totals include positions without debt; the table lists those with debt
  r.rows = r.rows.filter((x) => hasDebt(x.position));
  const delta = (a, b) => {
    const d = b - a;
    return Math.abs(d) < 0.5 ? 'no change' : `${d > 0 ? '+' : '−'}${usd(Math.abs(d))}`;
  };
  const t = r.totals;
  resBox.replaceChildren(
    el('section', { class: 'card', 'aria-labelledby': 'res-title' },
      el('h2', { class: 'card-title', id: 'res-title', text: `If ${scenarioName(ui.moves)}` }),
      el('div', { class: 'summary mini' },
        tile('Collateral after', usd(t.after.collateralUsd), delta(t.before.collateralUsd, t.after.collateralUsd)),
        tile('Debt after', usd(t.after.debtUsd), delta(t.before.debtUsd, t.after.debtUsd)),
        tile('Net after', `${t.after.netUsd < 0 ? '−' : ''}${usd(Math.abs(t.after.netUsd))}`, delta(t.before.netUsd, t.after.netUsd)),
        tile('Liquidatable', `${r.liquidatable} of ${pos.length - r.rows.filter((x) => !x.after.known).length}`, r.liquidatable ? 'positions below 1.00' : 'none below 1.00', r.liquidatable ? 'danger' : 'ok'),
      ),
      el('div', { class: 'st-table', role: 'table', 'aria-label': 'Positions under this scenario' },
        el('div', { class: 'st-row st-head', role: 'row' },
          ['Position', 'Now', 'After', `To get back to ${ui.target.toFixed(2)}`].map((h) => el('span', { role: 'columnheader', text: h })),
        ),
        r.rows.map(({ position: p, after: a }) =>
          el('div', { class: 'st-row', role: 'row' },
            el('span', { role: 'cell', class: 'st-pos' }, el('strong', { text: positionTitle(p) }), el('small', { text: `${walletName(p.wallet)}${p.stale ? ` · read ${ago(p.asOf)}` : ''}` })),
            el('span', { role: 'cell', 'data-k': 'Now' }, hfCell(p.healthFactor)),
            el('span', { role: 'cell', 'data-k': 'After' }, a.known ? hfCell(a.healthFactor) : el('span', { class: 'muted', text: 'Assets unavailable' })),
            el('span', { role: 'cell', 'data-k': 'Fix', class: 'st-fix' },
              !a.known ? '—' : !a.toTarget ? el('span', { class: 'muted', text: 'Already above' }) : fixText(a.toTarget),
            ),
          ),
        ),
      ),
      r.unknown ? el('p', { class: 'hint', text: `${r.unknown} position${r.unknown > 1 ? 's' : ''} left out of the totals: ${r.unknown > 1 ? 'their' : 'its'} assets couldn’t be read on this check.` }) : '',
      el('p', { class: 'hint', text: 'Estimates at current protocol oracle prices, one move at a time, with interest and rates unchanged. Liquidations follow the protocols’ price feeds, which can lag or differ from market prices. Not financial advice.' }),
    ),
  );
  renderCompare(pos, all);
  renderBreakOrder(pos);
}

function fixText(f) {
  const repay = f.repayCoveredByMainDebt ? `Repay ~${fmtAmt(f.repayAmount)} ${f.repaySymbol} (${usd0(f.repayUsd)})` : `Repay ~${usd0(f.repayUsd)}`;
  return el('span', {}, repay, f.addAmount !== null ? el('small', { text: `or add ~${fmtAmt(f.addAmount)} ${f.addSymbol} (${usd0(f.addUsd)})` }) : '');
}

function renderCompare(pos, all) {
  const box = $('risk-compare');
  const cols = ui.compare;
  const runs = cols.map((c) => runScenario(all, { moves: c.moves }, { target: ui.target }));
  const hfFor = (run, p) => run.rows.find((x) => x.position === p)?.after;
  const addCurrent = () => {
    const name = scenarioName(ui.moves);
    ui.compare = [...ui.compare.filter((c) => c.name !== name), { name, moves: { ...ui.moves } }].slice(-4);
    saveUi();
    renderRiskResults();
  };
  box.replaceChildren(
    el('section', { class: 'card', 'aria-labelledby': 'cmp-title' },
      el('div', { class: 'card-head' },
        el('h2', { class: 'card-title', id: 'cmp-title', text: 'Compare scenarios' }),
        el('button', { type: 'button', class: 'link-btn', text: '+ Add the scenario above', onclick: addCurrent }),
      ),
      el('div', { class: 'cmp-wrap' },
        el('table', { class: 'cmp' },
          el('thead', {},
            el('tr', {},
              el('th', { scope: 'col', text: 'Position' }),
              el('th', { scope: 'col', text: 'Now' }),
              cols.map((c, i) =>
                el('th', { scope: 'col' },
                  c.name,
                  el('button', { type: 'button', class: 'x', 'aria-label': `Remove ${c.name}`, text: '×', onclick: () => { ui.compare = cols.filter((_, j) => j !== i); saveUi(); renderRiskResults(); } }),
                ),
              ),
            ),
          ),
          el('tbody', {},
            pos.map((p) =>
              el('tr', {},
                el('th', { scope: 'row' }, positionTitle(p), el('small', { text: walletName(p.wallet) })),
                el('td', {}, hfCell(p.healthFactor)),
                runs.map((run) => {
                  const a = hfFor(run, p);
                  return el('td', {}, a?.known ? hfCell(a.healthFactor) : el('span', { class: 'muted', text: '—' }));
                }),
              ),
            ),
            el('tr', { class: 'cmp-total' },
              el('th', { scope: 'row', text: 'Liquidatable' }),
              el('td', { text: String(pos.filter((p) => p.healthFactor < 1).length) }),
              runs.map((run) => el('td', { class: run.liquidatable ? 'lvl-danger' : '', text: String(run.liquidatable) })),
            ),
            el('tr', { class: 'cmp-total' },
              el('th', { scope: 'row', text: 'Net (collateral − debt)' }),
              el('td', { text: usd(runs[0]?.totals.before.netUsd ?? 0) }),
              runs.map((run) => el('td', { text: `${run.totals.after.netUsd < 0 ? '−' : ''}${usd(Math.abs(run.totals.after.netUsd))}` })),
            ),
          ),
        ),
      ),
      !cols.length ? el('p', { class: 'hint', text: 'Add scenarios to compare them side by side (up to 4).' }) : '',
    ),
  );
}

function renderBreakOrder(pos) {
  const box = $('risk-break');
  const order = breakOrder(pos, { eth: 1, btc: 1, other: 1, stable: 0 });
  const noBreak = pos.filter((p) => p.details && !order.some((o) => o.position === p));
  box.replaceChildren(
    el('section', { class: 'card', 'aria-labelledby': 'brk-title' },
      el('h2', { class: 'card-title', id: 'brk-title', text: 'What breaks first' }),
      el('p', { class: 'card-sub', text: 'How far all crypto prices would have to move together, with stablecoins at $1, before each position reaches a health factor of 1.00.' }),
      order.length
        ? el('ol', { class: 'brk' },
            order.map(({ position: p, point }) =>
              el('li', {},
                el('span', {}, el('strong', { text: positionTitle(p) }), el('small', { text: walletName(p.wallet) })),
                el('span', {
                  class: point.direction === 'now' || Math.abs(point.movePct) < 10 ? 'lvl-danger' : Math.abs(point.movePct) < 25 ? 'lvl-warning' : '',
                  text: point.direction === 'now' ? 'Liquidatable now' : point.direction === 'down' ? `crypto ${moveText(Math.round(point.movePct * 10) / 10)}` : `crypto ${moveText(Math.round(point.movePct * 10) / 10)} (its debt rises)`,
                }),
              ),
            ),
          )
        : '',
      noBreak.length ? el('p', { class: 'hint', text: `${noBreak.map(positionTitle).join(', ')}: collateral and debt move together, so a market-wide move alone doesn’t liquidate ${noBreak.length > 1 ? 'them' : 'it'}. Their relative price still matters.` }) : '',
    ),
  );
}

// ---------- Ask Veynt (Veynt Intelligence) ----------
// Questions go to api.veynt.app, which reads the account's positions on-chain, runs Veynt's own calculations and
// has an AI model explain them. The conversation lives in this page only.

const ASK_EXAMPLES = [
  'Which of my positions is closest to liquidation?',
  'How much interest am I paying per month?',
  'What happens if ETH drops 25%?',
  'How much collateral should I add to reach a health factor of 2?',
  'Am I overexposed to ETH?',
  'How much would I save if I repaid $10,000?',
];
const TOOL_WORDS = { stress_test: 'stress test', reach_health_factor: 'target health factor calculation', repay_debt: 'repayment calculation', add_collateral: 'added-collateral calculation', break_points: 'break-point calculation' };
const chat = []; // { role, text, meta? }
let asking = false;

function renderAsk() {
  const box = $('ask');
  if (!$('ask-form')) {
    const input = el('textarea', { id: 'ask-input', rows: '2', maxlength: '500', placeholder: 'Ask about your positions…', 'aria-label': 'Your question' });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        $('ask-form').requestSubmit();
      }
    });
    box.replaceChildren(
      el('section', { class: 'card ask-card', 'aria-labelledby': 'ask-title' },
        el('h2', { class: 'card-title', id: 'ask-title' }, 'Ask Veynt ', el('span', { class: 'beta', text: 'Beta' })),
        el('p', { class: 'card-sub', text: 'Ask about your own positions. Veynt reads them on-chain when you ask, runs its own calculations, and an AI explains the result. Every figure comes from Veynt, not from the AI.' }),
        el('div', { class: 'ask-log', id: 'ask-log', role: 'log', 'aria-live': 'polite' }),
        el('div', { class: 'presets', id: 'ask-examples' }, ASK_EXAMPLES.map((q) => el('button', { type: 'button', class: 'chip-btn', text: q, onclick: () => sendQuestion(q) }))),
        el('form', { id: 'ask-form', class: 'ask-form', onsubmit: (e) => { e.preventDefault(); sendQuestion($('ask-input').value); } },
          input,
          el('button', { type: 'submit', class: 'btn btn-primary', id: 'ask-send', text: 'Ask' }),
        ),
        el('p', { class: 'hint', id: 'ask-note' }),
      ),
    );
    renderChat();
  }
  const limit = account?.entitlements?.aiQuestionsPerDay;
  $('ask-note').replaceChildren(
    limit ? `${limit} questions a day on your plan. ` : '',
    'AI-written explanations of Veynt’s calculations, not financial advice. Veynt can’t move funds. ',
    el('a', { href: '/privacy/#ai', text: 'What’s shared' }),
  );
}

function answerBody(text) {
  // Plain text only: paragraphs, and lines starting with "- " as a list. Never HTML from the model.
  const out = [];
  let list = null;
  for (const line of String(text).split('\n')) {
    const t = line.trim();
    if (!t) { list = null; continue; }
    if (/^[-•*] /.test(t)) {
      if (!list) out.push((list = el('ul', {})));
      list.append(el('li', { text: t.replace(/^[-•*] /, '').replace(/\*\*/g, '') }));
    } else {
      list = null;
      out.push(el('p', { text: t.replace(/\*\*/g, '') }));
    }
  }
  return out;
}

function renderChat() {
  const log = $('ask-log');
  if (!log) return;
  log.replaceChildren(
    ...chat.map((m) =>
      el('div', { class: `msg-${m.role}${m.error ? ' msg-error' : ''}` },
        m.role === 'user' ? el('p', { text: m.text }) : answerBody(m.text),
        m.meta ? el('div', { class: 'msg-meta', text: m.meta }) : '',
        m.link ? el('a', { href: m.link.href, class: 'msg-link', text: m.link.text }) : '',
      ),
    ),
    asking ? el('div', { class: 'msg-assistant thinking', text: 'Reading your positions and calculating…' }) : '',
  );
  $('ask-examples').hidden = chat.length > 0;
  log.scrollTop = log.scrollHeight;
}

async function sendQuestion(raw) {
  const question = String(raw || '').trim().slice(0, 500);
  if (!question || asking) return;
  const history = chat.filter((m) => !m.error).slice(-6).map((m) => ({ role: m.role, text: m.text }));
  chat.push({ role: 'user', text: question });
  $('ask-input').value = '';
  asking = true;
  $('ask-send').disabled = true;
  renderChat();
  try {
    const r = await api('/api/ask', { method: 'POST', body: { question, history } });
    const used = [...new Set((r.trace || []).map((t) => TOOL_WORDS[t.tool] || t.tool))];
    const notes = [
      r.readAt ? `Positions read at ${timeText(Date.parse(r.readAt))}` : '',
      used.length ? `Calculated by Veynt: ${used.join(', ')}` : r.readAt ? 'Figures from Veynt’s snapshot' : '',
      r.stale ? `${r.stale} reading${r.stale > 1 ? 's' : ''} from earlier` : '',
      r.unreachable?.length ? `couldn’t reach ${r.unreachable.join(', ')}` : '',
    ].filter(Boolean);
    chat.push({ role: 'assistant', text: r.answer, meta: notes.join(' · ') });
  } catch (e) {
    if (e.status === 401) return location.replace('/login/?next=/app/%23ask');
    chat.push({ role: 'assistant', error: true, text: e.message, link: e.code === 'ai_limit' || e.code === 'ai_plan' ? { href: '/plans/', text: 'See plans' } : null });
  } finally {
    asking = false;
    $('ask-send').disabled = false;
    renderChat();
    $('ask-input').focus();
  }
}

function renderStables() {
  $('stables-section').hidden = !state.settings.depegEnabled;
  const chips = $('stables');
  chips.replaceChildren();
  const r = state.results;
  if (r?.pricesError) chips.append(el('span', { class: 'muted', text: 'Prices unavailable right now' }));
  for (const p of r?.prices || []) {
    chips.append(el('span', { class: `chip ${p.level === 'danger' ? 'danger' : ''}` }, el('b', { text: p.symbol }), p.price === null ? '—' : `$${p.price.toFixed(4)}`));
  }
  if (!r?.prices?.length && !r?.pricesError) chips.append(el('span', { class: 'muted', text: checking ? 'Loading…' : 'Shown after the first check' }));
}

function renderAlerts() {
  const box = $('alerts-state');
  box.replaceChildren();
  if (!notifySupported()) {
    box.append(el('p', { text: "This browser can't show notifications. Alerts appear below and in the tab title." }));
  } else if (Notification.permission === 'denied') {
    box.append(el('p', { text: 'Notifications are blocked for veynt.app in your browser settings. Alerts still appear below and in the tab title.' }));
  } else if (notifyOn()) {
    box.append(
      el('p', {}, 'Browser notifications are on while this page is open. ',
        el('button', { type: 'button', class: 'link-btn', text: 'Send a test', onclick: () => notify({ key: 'test', level: 'warning', title: 'Veynt test alert', message: 'Alerts are working. You will see one like this if a position gets risky.' }) })),
    );
  } else {
    box.append(
      el('p', { text: 'Get a browser notification when a position gets risky, while this page is open.' }),
      el('button', { type: 'button', class: 'btn', text: 'Turn on browser alerts', onclick: async () => { await enableNotifications(); render(); } }),
    );
  }
  const list = $('events');
  list.replaceChildren();
  for (const ev of state.events.slice(0, 8)) {
    list.append(
      el('li', { class: ev.level },
        el('time', { datetime: new Date(ev.at).toISOString(), text: new Date(ev.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }),
        ev.title,
      ),
    );
  }
}

function renderRpc() {
  const box = $('rpc-status');
  box.replaceChildren();
  const { settings, results } = state;
  const enabled = CHAINS.filter((c) => settings.chainsEnabled[c.id] !== false);
  const morpho = settings.morphoEnabled && !settings.ownRpcOnly;
  const extras = el('p', { class: 'muted', text: `Prices: DefiLlama (token addresses only).${morpho ? " Morpho markets: Morpho's API." : ''}` });
  if (!settings.ownRpcOnly) {
    const custom = enabled.filter((c) => (settings.rpcOverrides?.[c.id] || '').trim()).length;
    box.append(
      el('p', { text: custom ? `Your RPC on ${custom} of ${enabled.length} chains, public RPCs as backup.` : `Public RPCs (PublicNode, with backups) on ${enabled.length} chains.` }),
      extras,
    );
    return;
  }
  const fresh = results?.ownRpcOnly === true ? results.rpcStatus || {} : {};
  box.append(
    el('p', { text: 'Own RPC only: no public providers.' }),
    el('ul', { class: 'rpc-list' },
      enabled.map((c) => {
        const own = (settings.rpcOverrides?.[c.id] || '').trim();
        const st = !own ? 'missing' : fresh[c.id]?.state === 'down' ? 'down' : fresh[c.id]?.state === 'ok' ? 'ok' : 'pending';
        return el('li', { class: st, title: { ok: 'connected', down: 'not responding', missing: 'no RPC set', pending: 'waiting for check' }[st] },
          el('span', { class: 'dot', 'aria-hidden': 'true' }), c.name, el('span', { class: 'host', text: own ? hostOf(own) : 'no RPC set' }));
      }),
    ),
    extras,
  );
}

const walletLimit = () => walletLimitOf(account);

function renderForm() {
  const full = state.wallets.length >= walletLimit();
  $('addr').disabled = full;
  $('label').disabled = full;
  $('add-form').querySelector('button').disabled = full;
  if (full) limitMsg();
  else if ($('form-msg').dataset.limit) setMsg('');
  else if (!storageOk) setMsg("This browser isn't saving data for veynt.app, so you'll need to log in again next time.", true);
}

setInterval(renderUpdated, 30_000);

// ---------- Wallets ----------

function setMsg(text, isErr = false, link = null) {
  const m = $('form-msg');
  m.textContent = text;
  if (link) m.append(' ', el('a', { href: link.href, text: link.text }));
  m.className = `form-msg${isErr ? ' err' : ''}`;
  delete m.dataset.limit;
}

/** The wallet list is at the plan's limit: say so, and on Free point to Pro. */
function limitMsg(isErr = false) {
  if (account?.plan === 'pro') setMsg(`Veynt Pro watches up to ${walletLimit()} wallets.`, isErr);
  else setMsg(`The Free plan watches ${walletLimit()} wallets.`, isErr, { href: PLANS_URL, text: `Get Pro for up to ${PRO_WALLETS}, free during the beta.` });
  $('form-msg').dataset.limit = '1';
}

function addWallets(list) {
  let added = 0;
  for (const { address, label = '' } of list) {
    if (state.wallets.length >= walletLimit()) break;
    if (!isAddress(address) || state.wallets.some((w) => w.address.toLowerCase() === address.toLowerCase())) continue;
    state.wallets.push({ address, label: label.slice(0, 24) });
    added++;
  }
  return added;
}

$('add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const address = $('addr').value.trim();
  const label = $('label').value.trim();
  if (!isAddress(address)) return setMsg('That doesn’t look like a wallet address (0x + 40 characters).', true);
  if (state.wallets.some((w) => w.address.toLowerCase() === address.toLowerCase())) return setMsg('Already watching that wallet.', true);
  if (state.wallets.length >= walletLimit()) return limitMsg(true);
  addWallets([{ address, label }]);
  $('addr').value = '';
  $('label').value = '';
  setMsg('Saving…');
  render();
  if (!(await syncWallets())) return render();
  setMsg('Added. Checking positions…');
  render();
  await check({ discover: true });
  if (state.wallets.length >= walletLimit()) limitMsg();
  else setMsg('');
});

function removeWallet(address) {
  const w = state.wallets.find((x) => x.address === address);
  if (!confirm(`Stop watching ${w?.label || shortAddr(address)}?`)) return;
  state.wallets = state.wallets.filter((x) => x.address !== address);
  if (state.results) state.results.wallets = state.results.wallets.filter((x) => x.address.toLowerCase() !== address.toLowerCase());
  persist();
  setMsg('');
  render();
  syncWallets().then(render);
  schedule();
}

function saveLabel(address, value) {
  if (editing !== address) return;
  editing = null;
  const w = state.wallets.find((x) => x.address === address);
  const label = value.trim().slice(0, 24);
  const changed = w && w.label !== label;
  if (w) w.label = label;
  render();
  if (changed) syncWallets().then(render);
}

async function copy(text, btn, done) {
  try {
    await navigator.clipboard.writeText(text);
    if (btn) {
      const old = btn.textContent;
      btn.textContent = done;
      setTimeout(() => (btn.textContent = old), 1500);
    }
    return true;
  } catch {
    prompt('Copy this:', text);
    return false;
  }
}

$('refresh').addEventListener('click', () => check({ discover: true }));

// ---------- Settings dialog ----------

const dlg = $('settings-dialog');

function fill(s) {
  for (const k of ['warnHF', 'dangerHF', 'depegPct', 'rateMaxPct', 'rateJumpPts']) $(k).value = s[k];
  $('intervalMin').value = String(s.intervalMin);
  for (const k of ['notifyEnabled', 'depegEnabled', 'rateAlertsEnabled', 'morphoEnabled', 'ownRpcOnly']) $(k).checked = !!s[k];
  $('sparkEnabled').checked = s.sparkEnabled !== false;
  if ($('notifyEnabled').checked && notifySupported() && Notification.permission !== 'granted') $('notifyEnabled').checked = false;
  $('notifyEnabled').disabled = !notifySupported() || Notification.permission === 'denied';
  $('notify-help').textContent = !notifySupported()
    ? "This browser can't show notifications."
    : Notification.permission === 'denied'
      ? 'Notifications are blocked for veynt.app in your browser settings.'
      : 'For alerts when this page is closed, use the Chrome extension or Veynt Pro.';

  const box = $('chains');
  box.replaceChildren();
  for (const c of CHAINS) {
    box.append(
      el('div', { class: 'chain-row' },
        el('label', { class: 'check' }, el('input', { type: 'checkbox', id: `chain-${c.id}`, checked: s.chainsEnabled[c.id] !== false ? '' : undefined, onchange: syncOwnMode }), c.name),
        el('input', { type: 'text', id: `rpc-${c.id}`, value: s.rpcOverrides?.[c.id] || '', spellcheck: 'false', 'data-public-host': hostOf(c.rpcs[0]), 'aria-label': `${c.name} RPC URL`, oninput: syncOwnMode }),
      ),
    );
  }
  syncOwnMode();
  settingsMsg('');
}

function syncOwnMode() {
  const own = $('ownRpcOnly').checked;
  $('morphoEnabled').disabled = own;
  $('morpho-own').hidden = !own;
  for (const c of CHAINS) {
    const input = $(`rpc-${c.id}`);
    const on = $(`chain-${c.id}`).checked;
    input.placeholder = own ? (on ? 'Required: your RPC URL' : 'Chain is off') : `Default: ${input.dataset.publicHost}`;
    input.classList.toggle('need', own && on && !input.value.trim());
  }
}

function settingsMsg(text, kind = '') {
  const m = $('settings-msg');
  m.textContent = text;
  m.className = `msg ${kind}`;
}

function readSettings() {
  const warnHF = Number($('warnHF').value);
  const dangerHF = Number($('dangerHF').value);
  if (!(dangerHF > 1 && warnHF > dangerHF)) throw new Error('Danger level must be above 1.00 and below the warning level.');
  const depegPct = Number($('depegPct').value);
  if (!(depegPct > 0)) throw new Error('Depeg threshold must be above 0%.');
  const rateMaxPct = Number($('rateMaxPct').value);
  const rateJumpPts = Number($('rateJumpPts').value);
  if (!(rateMaxPct > 0) || !(rateJumpPts > 0)) throw new Error('Borrow rate levels must be above 0.');
  const chainsEnabled = {};
  const rpcOverrides = {};
  for (const c of CHAINS) {
    chainsEnabled[c.id] = $(`chain-${c.id}`).checked;
    const v = $(`rpc-${c.id}`).value.trim();
    if (v) {
      if (!isAllowedRpcUrl(v)) throw new Error(`${c.name} RPC must start with https://, or http://localhost for a node on this computer.`);
      rpcOverrides[c.id] = v;
    }
  }
  if (!Object.values(chainsEnabled).some(Boolean)) throw new Error('Turn on at least one chain.');
  const ownRpcOnly = $('ownRpcOnly').checked;
  if (ownRpcOnly) {
    const missing = CHAINS.filter((c) => chainsEnabled[c.id] && !rpcOverrides[c.id]).map((c) => c.name);
    if (missing.length) throw new Error(`Own RPC only: add your RPC for ${missing.join(', ')}, or turn ${missing.length > 1 ? 'those chains' : 'that chain'} off.`);
  }
  return {
    warnHF, dangerHF, depegPct, rateMaxPct, rateJumpPts, chainsEnabled, rpcOverrides, ownRpcOnly,
    intervalMin: Number($('intervalMin').value),
    notifyEnabled: $('notifyEnabled').checked,
    depegEnabled: $('depegEnabled').checked,
    rateAlertsEnabled: $('rateAlertsEnabled').checked,
    sparkEnabled: $('sparkEnabled').checked,
    morphoEnabled: $('morphoEnabled').checked,
  };
}

function openSettings() {
  fill(state.settings);
  fillAccount();
  if (!dlg.open) dlg.showModal();
}

$('open-settings').addEventListener('click', openSettings);
$('close-settings').addEventListener('click', () => dlg.close());
$('ownRpcOnly').addEventListener('change', syncOwnMode);
$('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  let next;
  try {
    next = readSettings();
  } catch (err) {
    return settingsMsg(err.message, 'err');
  }
  if (next.notifyEnabled && !notifyOn()) next.notifyEnabled = await enableNotifications();
  $('save-settings').disabled = true;
  try {
    account = await api('/api/account', { method: 'PUT', body: { appSettings: pick(next, SHARED) } });
  } catch (err) {
    if (err.status === 401) return location.replace('/login/?next=/app/');
    return settingsMsg(`Couldn't save: ${err.message}`, 'err');
  } finally {
    $('save-settings').disabled = false;
  }
  state.settings = { ...next, ...account.appSettings };
  persist();
  dlg.close();
  render();
  check({ discover: true });
});
$('reset').addEventListener('click', () => {
  fill(WEB_DEFAULTS);
  settingsMsg('Defaults filled in. Press Save to use them.');
});

// ---------- Account ----------

function acctMsg(text, kind = '') {
  const m = $('acct-msg');
  m.textContent = text;
  m.className = `msg ${kind}`;
}

function fillAccount() {
  $('acct-email').textContent = account?.email || '';
  $('acct-verified').textContent = account?.emailVerified ? 'Confirmed' : 'Not confirmed yet';
  $('acct-plan').replaceChildren(`${account?.plan === 'pro' ? 'Pro' : 'Free'} plan, up to ${walletLimit()} wallets · `, el('a', { href: '/plans/', text: 'See plans' }));
  $('acct-verified').className = account?.emailVerified ? 'lvl-ok' : 'lvl-warning';
  $('acct-resend').hidden = !!account?.emailVerified;
  for (const id of ['pw-current', 'pw-new', 'del-password']) $(id).value = '';
  acctMsg('');
}

$('acct-resend').addEventListener('click', async () => {
  try {
    await api('/api/account/verify', { method: 'POST' });
    acctMsg(`Sent. Check ${account.email} (and spam).`, 'ok');
  } catch (err) {
    acctMsg(err.message, 'err');
  }
});
$('pw-save').addEventListener('click', async () => {
  try {
    await api('/api/account/password', { method: 'POST', body: { current: $('pw-current').value, password: $('pw-new').value } });
    fillAccount();
    acctMsg('Password changed. Other devices have been signed out.', 'ok');
  } catch (err) {
    acctMsg(err.message, 'err');
  }
});
$('logout').addEventListener('click', () => logout('/login/'));
$('top-logout').addEventListener('click', () => logout('/login/'));
$('acct-delete').addEventListener('click', async () => {
  const password = $('del-password').value;
  if (!password) return acctMsg('Enter your password to delete your account.', 'err');
  if (!confirm('Delete your Veynt account, saved wallets, settings and email alerts? This cannot be undone.')) return;
  try {
    await api('/api/account', { method: 'DELETE', body: { password } });
  } catch (err) {
    return acctMsg(err.message, 'err');
  }
  try {
    localStorage.removeItem(KEY);
  } catch { /* nothing saved */ }
  clearSession();
  location.replace('/?deleted=1');
});
$('wipe').addEventListener('click', () => {
  if (!confirm('Clear the results, history and RPC settings saved in this browser? Your account and wallets stay.')) return;
  try {
    localStorage.removeItem(KEY);
  } catch { /* nothing saved */ }
  state = loadState();
  dlg.close();
  render();
  check();
});

// ---------- Email alerts (Veynt Pro) ----------

function renderEmailAlerts() {
  const box = $('email-alerts');
  if (!account) return box.replaceChildren();
  const pro = account.pro;
  const btn = (text, onclick, cls = 'btn') => el('button', { type: 'button', class: cls, text, onclick });
  const setPro = (enabled) => async (e) => {
    e.target.disabled = true;
    try {
      account = await api('/api/account', { method: 'PUT', body: { pro: { enabled } } });
    } catch (err) {
      e.target.disabled = false;
      return box.querySelector('.pro-msg').replaceChildren(err.message);
    }
    render();
  };
  const parts = [];
  if (!account.emailVerified) {
    parts.push(
      el('p', { text: `Veynt checks your wallets every 5 minutes and emails you, even when this tab is closed. First, confirm ${account.email}.` }),
      btn('Resend confirmation email', async (e) => {
        try {
          await api('/api/account/verify', { method: 'POST' });
          e.target.textContent = 'Sent. Check your inbox';
        } catch (err) {
          box.querySelector('.pro-msg').replaceChildren(err.message);
        }
      }),
    );
  } else if (pro.status === 'active') {
    parts.push(
      el('p', {}, el('strong', { class: 'lvl-ok', text: 'On. ' }), `Veynt emails ${account.email} about these wallets 24/7, with time-to-liquidation and risk-change warnings.`),
      el('div', { class: 'row-btns' },
        btn('Send test email', async (e) => {
          try {
            await api('/api/account/test-email', { method: 'POST' });
            e.target.textContent = 'Sent';
          } catch (err) {
            box.querySelector('.pro-msg').replaceChildren(err.message);
          }
        }),
        el('a', { class: 'btn', href: pro.manageUrl, text: 'Alert settings' }),
        btn('Turn off', setPro(false)),
      ),
    );
  } else if (pro.status === 'waitlist') {
    parts.push(
      el('p', { text: `The free beta is full. You're #${pro.waitlistPosition} on the waitlist; we'll email you when a spot opens.` }),
      btn('Leave the waitlist', setPro(false)),
    );
  } else {
    parts.push(
      el('p', { text: pro.status === 'paused' ? 'Paused from an email link. Turn them back on anytime.' : 'Get emailed 24/7, even when this tab and your browser are closed, with time-to-liquidation and risk-change warnings. Free during the beta.' }),
      btn('Turn on email alerts', setPro(true), 'btn btn-primary'),
    );
  }
  box.replaceChildren(...parts, el('p', { class: 'pro-msg err-text' }));
}

// ---------- Start ----------

/** veynt.app/app/#w=0x…,0x… adds those wallets (from the extension or a copied link). The hash never reaches a server. */
function importFromHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (location.hash === '#settings' || location.hash === '#account') {
    const which = location.hash;
    history.replaceState(null, '', location.pathname);
    openSettings();
    if (which === '#account') $('account-section').scrollIntoView();
    return 0;
  }
  const w = h.get('w');
  if (!w) return 0;
  history.replaceState(null, '', location.pathname);
  const list = w.split(',').map((a) => ({ address: a.trim() }));
  const added = addWallets(list);
  const skipped = list.filter((x) => isAddress(x.address)).length - added;
  const atLimit = skipped && state.wallets.length >= walletLimit() && account?.plan !== 'pro';
  if (added) setMsg(`Added ${added} wallet${added > 1 ? 's' : ''} from the link.${skipped ? ` ${skipped} ${skipped > 1 ? 'were' : 'was'} already here or over your plan's limit.` : ''}`, false, atLimit ? { href: PLANS_URL, text: `Get Pro for up to ${PRO_WALLETS}.` } : null);
  else if (atLimit) limitMsg(true);
  return added;
}

for (const v of VIEWS) $(`tab-${v}`).addEventListener('click', () => setView(v));
$('tab-overview').parentElement.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
  const next = VIEWS[(VIEWS.indexOf(view) + (e.key === 'ArrowRight' ? 1 : VIEWS.length - 1)) % VIEWS.length];
  setView(next);
  $(`tab-${next}`).focus();
});

window.addEventListener('hashchange', () => {
  const v = location.hash.slice(1);
  if (VIEWS.includes(v) && v !== view) {
    view = v;
    render();
  }
});

window.addEventListener('hashchange', async () => {
  if (importFromHash()) {
    render();
    await syncWallets();
    render();
    check({ discover: true });
  }
});

/** Wallets saved in this browser before accounts existed move into the account once, then the old copy is removed. */
async function importOldDashboard() {
  let old = null;
  try {
    old = JSON.parse(localStorage.getItem(OLD_KEY) || 'null');
  } catch {
    old = null;
  }
  if (!old) return 0;
  let added = 0;
  if (Array.isArray(old.wallets) && old.wallets.length) {
    added = addWallets(old.wallets.map((w) => ({ address: w.address, label: w.label || '' })));
    if (added && !(await syncWallets())) return 0; // keep the old copy and try again next time
  }
  try {
    localStorage.removeItem(OLD_KEY);
  } catch { /* nothing saved */ }
  return added;
}

function banner(text) {
  $('banner').prepend(el('div', { class: 'banner ok', role: 'status', text }));
}

async function start() {
  $('updated').textContent = 'Loading your account…';
  try {
    account = await requireAccount();
  } catch (e) {
    $('updated').textContent = e.message;
    $('wallets').replaceChildren(el('div', { class: 'empty' }, el('h2', { text: "Can't reach Veynt" }), el('p', { text: e.message }), el('button', { type: 'button', class: 'btn btn-primary empty-cta', text: 'Try again', onclick: () => location.reload() })));
    return;
  }
  KEY = `veynt.dash.${account.email}`;
  state = loadState(account);
  const q = new URLSearchParams(location.search);
  const fromOld = await importOldDashboard();
  const imported = importFromHash();
  if (imported) await syncWallets();
  render();
  if (q.get('verified')) banner(`Email confirmed. You can turn on email alerts now.`);
  if (q.get('reset')) banner('Password saved. You are logged in.');
  if (fromOld) banner(`Moved ${fromOld} wallet${fromOld > 1 ? 's' : ''} saved in this browser into your account.`);
  if (q.toString()) history.replaceState(null, '', location.pathname + location.hash);
  if (state.wallets.length || state.settings.depegEnabled) {
    const ms = Math.max(1, Number(state.settings.intervalMin) || 5) * 60_000;
    if (imported || fromOld || !state.results || Date.now() - state.results.updatedAt >= Math.min(ms, 60_000)) check({ discover: !!(imported || fromOld) });
    else schedule();
  }
}

start();
