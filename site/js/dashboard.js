// Veynt web dashboard: the extension's checks, running in a web page, for a signed-in Veynt account.
// Same code as the extension (js/veynt/*, synced from the extension's lib/). Positions are read from the browser:
// addresses go to blockchain RPCs (plus Morpho's API if Morpho is on). The wallet list and shared settings are saved
// to the account at api.veynt.app so they match the extension; RPC links and results stay in this browser.

import { runChecks } from './veynt/check.js';
import { DEFAULT_SETTINGS, MAX_WALLETS } from './veynt/store.js';
import { CHAINS } from './veynt/chains.js';
import { isAddress } from './veynt/aave.js';
import { isAllowedRpcUrl, hostOf } from './veynt/rpc.js';
import { shortAddr, usd, hfText, ago, placeName } from './veynt/format.js';
import { hfAfterMove, toReachTarget } from './veynt/risk.js';
import { hfLevel } from './veynt/alerts.js';
import { api, requireAccount, logout, clearSession } from './account.js';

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
    setMsg(`Couldn't save to your account: ${e.message}`, true);
    await refreshAccount();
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
  }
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
  renderSummary();
  renderWallets();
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
            `Health factor ${hfText(p.healthFactor)} on ${placeName(p)} (${p.wallet.label || shortAddr(p.wallet.address)}). `,
            el('a', { href: p.app, target: '_blank', rel: 'noopener', text: PROTOCOL_LINK[p.protocol] || 'Open ↗' }),
          ),
        ),
        depeg.map((p) => el('li', { text: `${p.symbol} is off its peg at $${p.price.toFixed(4)}.` })),
      ),
    ),
  );
}

function renderSummary() {
  const box = $('summary');
  box.replaceChildren();
  if (!state.wallets.length || !state.results) return;
  const pos = allPositions();
  const sum = (k) => pos.reduce((s, p) => s + (p[k] > 0 ? p[k] : 0), 0);
  const coll = sum('collateralUsd');
  const debt = sum('debtUsd');
  const withDebt = pos.filter((p) => p.healthFactor !== null && p.healthFactor !== undefined);
  const worst = withDebt.sort((a, b) => a.healthFactor - b.healthFactor)[0];
  const tile = (k, v, s, cls = '') => el('div', { class: `tile ${cls}` }, el('div', { class: 'k', text: k }), el('div', { class: 'v', text: v }), s ? el('div', { class: 's', text: s }) : '');
  box.append(
    worst
      ? tile('Lowest health factor', hfText(worst.healthFactor), positionTitle(worst), worst.level)
      : tile('Lowest health factor', '—', pos.length ? 'No debt anywhere' : 'No positions'),
    tile('Collateral', usd(coll)),
    tile('Debt', usd(debt)),
    tile('Net', usd(Math.max(0, coll - debt)), 'Collateral minus debt'),
    tile('Positions', String(pos.length), `${state.wallets.length} wallet${state.wallets.length === 1 ? '' : 's'}`),
  );
}

function renderWallets() {
  const box = $('wallets');
  box.replaceChildren();
  if (!state.wallets.length) {
    box.append(
      el('div', { class: 'empty' },
        el('h2', { text: 'All your loans in one place' }),
        el('p', { text: `Add a wallet address to see its Aave V3 and Spark positions on ${CHAINS.length} chains, with health factors, liquidation prices and borrow rates. Turn on Morpho in Settings.` }),
        el('button', { type: 'button', class: 'btn btn-primary empty-cta', text: 'Add a wallet', onclick: () => { $('addr').scrollIntoView({ behavior: 'smooth', block: 'center' }); $('addr').focus({ preventScroll: true }); } }),
        el('div', { class: 'points' }, el('span', { text: 'Read-only' }), el('span', { text: 'No wallet connection' }), el('span', { text: 'Nothing leaves your browser except to blockchain nodes' })),
      ),
    );
    return;
  }
  const res = state.results?.wallets || [];
  for (const w of state.wallets) box.append(walletCard(w, res.find((x) => x.address.toLowerCase() === w.address.toLowerCase())));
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
  const pos = r?.positions || [];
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
  for (const p of pos) body.append(positionCard(p, `${w.address.toLowerCase()}|${p.chain}`));
  if (!pos.length) {
    const what = state.results?.morphoOn ? 'Aave, Spark or Morpho' : 'Aave or Spark';
    body.append(el('div', { class: 'note', text: r.errors.length ? `No ${what} positions found where Veynt could check.` : `No ${what} positions found.` }));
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

function positionCard(p, key) {
  const hasDebt = p.healthFactor !== null && p.healthFactor !== undefined;
  const pill = hasDebt
    ? el('div', { class: `hf ${p.level}`, title: 'Health factor: liquidation below 1.00' }, hfText(p.healthFactor), el('small', { text: LEVEL_WORD[p.level] }))
    : el('div', { class: 'hf none', text: 'No debt' });
  const borrowed = (p.details?.assets || []).filter((a) => a.borrowedUsd > 1);
  const apy = borrowed.length
    ? borrowed.reduce((s, a) => s + a.borrowApy * a.borrowedUsd, 0) / borrowed.reduce((s, a) => s + a.borrowedUsd, 0)
    : null;
  const card = el('article', { class: `pos ${hasDebt ? p.level : ''}` },
    el('div', { class: 'pos-top' },
      el('div', {},
        el('div', { class: 'pos-title' }, positionTitle(p), el('a', { href: p.app, target: '_blank', rel: 'noopener', text: PROTOCOL_LINK[p.protocol] || 'Open ↗' })),
        el('div', { class: 'pos-figs' },
          el('span', {}, el('b', { text: 'Collateral ' }), p.collateralUsd == null ? p.collateralLabel || '—' : usd(p.collateralUsd)),
          el('span', {}, el('b', { text: 'Debt ' }), p.debtUsd == null ? p.debtLabel || '—' : usd(p.debtUsd)),
          apy !== null ? el('span', {}, el('b', { text: 'Borrow APY ' }), el('span', { class: borrowed.some((a) => a.rateWarning) ? 'rate hot' : '', text: `${apy.toFixed(1)}%` })) : '',
          p.protocol === 'Morpho' ? el('span', {}, el('b', { text: 'LLTV ' }), `${Math.round(p.lltvPct * 10) / 10}%`) : '',
        ),
      ),
      pill,
    ),
  );

  if (hasDebt) {
    const buffer = p.dropToLiquidationPct ?? 0;
    const mainLiq = (p.details?.assets || [])
      .filter((a) => a.liq && a.collateral && a.liq.direction === 'down')
      .sort((a, b) => b.suppliedUsd - a.suppliedUsd)[0];
    const line = mainLiq
      ? [`Liquidated if ${mainLiq.symbol} falls to `, el('strong', { text: fmtPrice(mainLiq.liq.price) }), ` (${signed(mainLiq.liq.changePct)})`]
      : p.protocol === 'Morpho'
        ? [`Liquidated if ${p.market.split('/')[0]} falls `, el('strong', { text: `${buffer.toFixed(1)}%` }), ` against ${p.market.split('/')[1]}`]
        : ['Liquidated if all collateral falls ', el('strong', { text: `${buffer.toFixed(1)}%` })];
    card.append(
      el('div', { class: 'meter' },
        el('div', { class: 'meter-bar', role: 'img', 'aria-label': `${buffer.toFixed(1)}% buffer before liquidation` },
          el('div', { class: `meter-fill ${p.level}`, style: `width:${Math.min(100, (buffer / 50) * 100)}%` })),
        el('div', { class: 'meter-text' }, el('span', {}, ...line), el('span', { text: `${buffer.toFixed(1)}% buffer` })),
      ),
    );
  }

  if (p.details || p.detailsError) {
    const isOpen = openPanels.has(key);
    card.append(
      el('button', {
        type: 'button', class: 'details-btn', 'aria-expanded': String(isOpen),
        text: isOpen ? 'Hide details ▴' : hasDebt ? 'Assets, liquidation prices & what-if ▾' : 'Assets ▾',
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
        a.liq
          ? el('div', { class: 'a-liq' }, `Liquidated if ${a.symbol} ${a.liq.direction === 'down' ? 'falls' : 'rises'} to `, el('strong', { text: fmtPrice(a.liq.price) }), ` (${signed(a.liq.changePct)})`)
          : '',
      ),
    );
  }
  panel.append(el('div', {}, el('div', { class: 'p-title', text: 'Assets' }), list));
  if (!(model.D > 0)) return panel;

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

function renderForm() {
  const full = state.wallets.length >= MAX_WALLETS;
  $('addr').disabled = full;
  $('label').disabled = full;
  $('add-form').querySelector('button').disabled = full;
  if (full) setMsg(`Your account watches up to ${MAX_WALLETS} wallets.`);
  else if (!storageOk) setMsg("This browser isn't saving data for veynt.app, so you'll need to log in again next time.", true);
}

setInterval(renderUpdated, 30_000);

// ---------- Wallets ----------

function setMsg(text, isErr = false) {
  const m = $('form-msg');
  m.textContent = text;
  m.className = `form-msg${isErr ? ' err' : ''}`;
}

function addWallets(list) {
  let added = 0;
  for (const { address, label = '' } of list) {
    if (state.wallets.length >= MAX_WALLETS) break;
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
  if (state.wallets.length >= MAX_WALLETS) return setMsg(`Your account watches up to ${MAX_WALLETS} wallets.`, true);
  addWallets([{ address, label }]);
  $('addr').value = '';
  $('label').value = '';
  setMsg('Saving…');
  render();
  if (!(await syncWallets())) return render();
  setMsg('Added. Checking positions…');
  render();
  await check({ discover: true });
  setMsg('');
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
  if (added) setMsg(`Added ${added} wallet${added > 1 ? 's' : ''} from the link.${skipped ? ` ${skipped} ${skipped > 1 ? 'were' : 'was'} already here or over the limit.` : ''}`);
  return added;
}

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
