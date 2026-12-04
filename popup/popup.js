import { getAll, walletLimitOf, PRO_WALLETS, PLANS_URL } from '../lib/store.js';
import { isAddress } from '../lib/aave.js';
import { CHAINS } from '../lib/chains.js';
import { shortAddr, usd, hfText, ago } from '../lib/format.js';
import { hfAfterMove, toReachTarget, isStable } from '../lib/risk.js';
import { hfLevel } from '../lib/alerts.js';
import { apiCall, applyAccount, authenticate, signOut } from '../lib/account.js';

const $ = (id) => document.getElementById(id);

// Tiny DOM helper. Text is always set via textContent (never innerHTML) so labels can't inject HTML.
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c) node.append(c);
  return node;
}

let state = null;
let lastEmail = ''; // the account that was signed in, to pre-fill the log-in form after a sign-out
// UI state kept across re-renders: which panels are open, slider and target values
const openPanels = new Set();
const moveByKey = {};
const targetByKey = {};

const fmtAmt = (n) =>
  n >= 1000 ? Math.round(n).toLocaleString('en-US') : n >= 1 ? n.toLocaleString('en-US', { maximumFractionDigits: 3 }) : n.toPrecision(3);
const fmtPrice = (p) => (p >= 100 ? `$${Math.round(p).toLocaleString('en-US')}` : `$${p.toFixed(p >= 1 ? 2 : 4)}`);
const usd0 = (n) => (n >= 1e4 ? usd(n) : `$${Math.round(n).toLocaleString('en-US')}`);
const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)}%`;

async function load() {
  state = await getAll();
  state.rpcCollapsed = (await chrome.storage.local.get('uiRpcCollapsed')).uiRpcCollapsed !== false; // collapsed by default
  const signedIn = !!state.session?.token;
  $('auth').hidden = signedIn;
  for (const id of ['main', 'rpc-status', 'refresh', 'settings']) $(id).hidden = !signedIn;
  $('acct-line').hidden = !signedIn;
  if (!signedIn) {
    $('updated').textContent = 'Not signed in';
    // Signed out after being signed in (logout, password changed elsewhere): offer log in with the email filled in
    if (lastEmail) {
      setAuthMode('login');
      if (!$('auth-email').value) $('auth-email').value = lastEmail;
      lastEmail = '';
    }
    return;
  }
  lastEmail = state.session.email;
  $('acct-email').textContent = state.session.email;
  render();
}

// ---------- Log in / sign up ----------

let authMode = 'login';
function setAuthMode(mode) {
  authMode = mode;
  const signup = mode === 'signup';
  $('auth-title').textContent = signup ? 'Create your Veynt account' : 'Log in to Veynt';
  $('auth-sub').textContent = signup
    ? 'Free. Watch 2 wallets here and on veynt.app, or up to 10 with Veynt Pro and its 24/7 email alerts.'
    : 'Use your Veynt account. The same wallets show here, on veynt.app and in email alerts.';
  $('auth-submit').textContent = signup ? 'Create account' : 'Log in';
  $('auth-switch-text').textContent = signup ? 'Already have an account?' : 'New to Veynt?';
  $('auth-switch').textContent = signup ? 'Log in' : 'Create a free account';
  $('auth-agree-row').hidden = !signup;
  $('auth-password').autocomplete = signup ? 'new-password' : 'current-password';
  $('auth-msg').textContent = '';
}

function authMsg(text, isErr = true) {
  $('auth-msg').textContent = text;
  $('auth-msg').className = `form-msg${isErr ? ' err' : ''}`;
}

$('auth-switch').addEventListener('click', () => setAuthMode(authMode === 'login' ? 'signup' : 'login'));
$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('auth-email').value.trim();
  const password = $('auth-password').value;
  if (!email || !password) return authMsg('Enter your email and password.');
  if (authMode === 'signup' && password.length < 8) return authMsg('Use at least 8 characters for your password.');
  if (authMode === 'signup' && !$('auth-agree').checked) return authMsg('Please tick the box to continue.');
  $('auth-submit').disabled = true;
  authMsg(authMode === 'signup' ? 'Creating your account…' : 'Logging in…', false);
  try {
    await authenticate(authMode, email, password);
  } catch (err) {
    authMsg(err.code === 'no_password' ? "This email gets Veynt Pro alerts but has no password yet. Use 'Forgot password?' below to set one." : err.message);
    return;
  } finally {
    $('auth-submit').disabled = false;
  }
  $('auth-password').value = '';
  authMsg('', false);
  await load();
  refresh();
});
$('logout').addEventListener('click', async () => {
  await signOut();
  await chrome.runtime.sendMessage({ type: 'refresh' }); // clears the badge and stops checks
  setAuthMode('login');
  load();
});

function render() {
  const { wallets, results, settings } = state;
  $('updated').textContent = results?.updatedAt
    ? `Checked ${ago(results.updatedAt)} · every ${settings.intervalMin} min`
    : 'Not checked yet';

  renderRpcStatus();

  // Wallets
  const box = $('wallets');
  box.replaceChildren();
  if (!wallets.length) {
    box.append(
      el('div', { class: 'empty' },
        el('strong', { text: 'No wallets yet' }),
        'Add a wallet address below to watch its Aave V3 and Spark positions ' +
          `on ${CHAINS.length} chains${settings.morphoEnabled && !settings.ownRpcOnly ? ', plus Morpho' : ''}. Read-only — nothing to sign.`),
    );
  }
  for (const w of wallets) {
    const r = results?.wallets?.find((x) => x.address.toLowerCase() === w.address.toLowerCase());
    box.append(walletCard(w, r));
  }

  // Stablecoins
  const sec = $('stables-section');
  sec.hidden = !settings.depegEnabled;
  const chips = $('stables');
  chips.replaceChildren();
  if (results?.pricesError) chips.append(el('span', { class: 'note err', text: 'Prices unavailable right now' }));
  for (const p of results?.prices || []) {
    chips.append(
      el('span', { class: `chip ${p.level === 'danger' ? 'danger' : ''}`, title: `${p.symbol} price` },
        el('b', { text: p.symbol }), p.price === null ? '—' : `$${p.price.toFixed(4)}`),
    );
  }
  if (!results?.prices?.length && !results?.pricesError) chips.append(el('span', { class: 'note', text: 'Waiting for first check…' }));

  // Couldn't reach Veynt on the last sync: say so, the saved list keeps being checked
  const sync = document.getElementById('sync-note');
  if (state.syncError && !sync) {
    $('rpc-status').before(el('div', { class: 'sync-note', id: 'sync-note', text: "Couldn't reach Veynt to sync your account. Still checking your saved wallets." }));
  } else if (!state.syncError && sync) sync.remove();

  // Form state
  const full = wallets.length >= walletLimitOf(state.accountInfo);
  $('addr').disabled = full;
  $('label').disabled = full;
  if (full) limitMsg();
  else if ($('form-msg').dataset.limit) setMsg('');
}

const LOCK = () => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12v9H6z');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
};

/** Persistent bar showing which RPCs Veynt uses, and whether "Own RPC only" is being respected. */
function renderRpcStatus() {
  const bar = $('rpc-status');
  const { settings, results } = state;
  const enabled = CHAINS.filter((c) => settings.chainsEnabled[c.id] !== false);
  const openSettings = el('button', { class: 'link-btn', text: 'Settings', onclick: () => chrome.runtime.openOptionsPage() });

  if (!settings.ownRpcOnly) {
    const custom = enabled.filter((c) => (settings.rpcOverrides?.[c.id] || '').trim()).length;
    bar.className = 'rpc-status public';
    bar.replaceChildren(
      el('span', {
        text: custom
          ? `Your RPC on ${custom} of ${enabled.length} chains, public RPCs as backup`
          : 'Public RPCs (PublicNode, with backups)',
      }),
      openSettings,
    );
    return;
  }

  // Own RPC only. Trust per-chain states only if the last check ran with this setting on.
  const fresh = results?.ownRpcOnly === true ? results.rpcStatus || {} : {};
  const rows = enabled.map((c) => {
    const own = (settings.rpcOverrides?.[c.id] || '').trim();
    const st = fresh[c.id];
    const state = !own ? 'missing' : st?.state === 'down' ? 'down' : st?.state === 'ok' ? 'ok' : 'pending';
    const host = own ? (() => { try { return new URL(own).host; } catch { return 'invalid'; } })() : 'no RPC set';
    const label = { ok: 'connected', down: 'down, not checked', missing: 'not checked', pending: 'waiting for check' }[state];
    return { name: c.name, host, state, label };
  });
  const problems = rows.filter((r) => r.state === 'down' || r.state === 'missing');
  const connected = rows.filter((r) => r.state === 'ok').length;
  // Collapsible, but never while something is wrong: a down RPC always shows in full
  const collapsed = state.rpcCollapsed && !problems.length;
  const toggle = problems.length
    ? ''
    : el('button', {
        class: 'link-btn rpc-toggle',
        'aria-expanded': String(!collapsed),
        'aria-controls': 'rpc-list',
        text: collapsed ? 'Show ▾' : 'Hide ▴',
        onclick: () => chrome.storage.local.set({ uiRpcCollapsed: !collapsed }),
      });
  bar.className = `rpc-status own${problems.length ? ' warn' : ''}${collapsed ? ' collapsed' : ''}`;
  const summary = rows.some((r) => r.state === 'pending') && !connected
    ? 'waiting for check'
    : `${connected} of ${rows.length} connected`;
  bar.replaceChildren(
    el('div', { class: 'rpc-head' },
      el('span', { class: 'rpc-title' }, LOCK(), 'Own RPC only'),
      el('span', { class: 'rpc-sub', text: collapsed ? summary : 'no public providers' }),
      toggle,
      openSettings,
    ),
    collapsed ? '' : el('ul', { class: 'rpc-list', id: 'rpc-list' },
      rows.map((r) =>
        el('li', { class: `rpc-row ${r.state}`, title: `${r.name}: ${r.label}` },
          el('span', { class: 'dot', 'aria-hidden': 'true' }),
          el('span', { class: 'rpc-chain', text: r.name }),
          el('span', { class: 'rpc-host', text: r.host }),
          el('span', { class: 'rpc-state', text: r.label }),
        ),
      ),
    ),
    problems.length
      ? el('p', {
          class: 'rpc-warn',
          text: `${problems.map((r) => r.name).join(', ')} ${problems.length > 1 ? 'aren\u2019t' : 'isn\u2019t'} being checked. Veynt won\u2019t switch to a public provider. Fix the RPC in Settings, or turn that chain off.`,
        })
      : '',
  );
}

function walletCard(w, r) {
  const head = el('div', { class: 'wallet-head' },
    w.label ? el('span', { class: 'label', text: w.label }) : null,
    el('span', { class: 'addr', text: shortAddr(w.address), title: w.address }),
    el('span', { class: 'spacer' }),
    el('button', { class: 'remove', title: 'Stop watching', 'aria-label': 'Remove wallet', text: '×', onclick: () => removeWallet(w.address) }),
  );
  const card = el('div', { class: 'wallet' }, head);

  if (!r) {
    card.append(el('div', { class: 'note', text: 'Checking…' }));
    return card;
  }
  for (const p of r.positions) card.append(positionRow(p, `${w.address.toLowerCase()}|${p.chain}`));
  if (!r.positions.length) {
    const what = state.results?.morphoOn ? 'Aave, Spark or Morpho' : 'Aave or Spark';
    card.append(el('div', {
      class: 'note',
      text: r.errors.length ? `No ${what} positions found where Veynt could check.` : `No ${what} positions found.`,
    }));
  }
  const ownErrs = r.errors.filter((e) => e.ownRpc);
  const otherErrs = r.errors.filter((e) => !e.ownRpc);
  if (ownErrs.length) {
    card.append(el('div', {
      class: 'note err',
      title: ownErrs.map((e) => `${e.chainName}: ${e.message}`).join('\n'),
      text: `Your RPC for ${ownErrs.map((e) => e.chainName).join(', ')} isn't responding, so ${ownErrs.length > 1 ? 'they weren\u2019t' : 'it wasn\u2019t'} checked. No public provider was used.`,
    }));
  }
  if (otherErrs.length) {
    card.append(el('div', {
      class: 'note err',
      title: otherErrs.map((e) => `${e.chainName}: ${e.message}`).join('\n'),
      text: `Couldn't reach ${otherErrs.map((e) => e.chainName).join(', ')} — will retry.`,
    }));
  }
  return card;
}

const PROTOCOL_LINK = { 'Aave V3': 'Aave ↗', Spark: 'Spark ↗', Morpho: 'Morpho ↗' };

/** "Base · Aave V3", "Ethereum · Spark", "Base · Morpho cbBTC/USDC". */
function positionTitle(p) {
  const protocol = p.protocol || 'Aave V3';
  if (protocol === 'Morpho') return `${p.chainName} · Morpho ${p.market}`;
  return `${p.chainName} · ${protocol}`;
}

function positionRow(p, key) {
  const hasDebt = p.healthFactor !== null;
  const pill = hasDebt
    ? el('div', { class: `hf ${p.level}`, title: 'Health factor — liquidation below 1.00' },
        hfText(p.healthFactor), el('small', { text: p.level === 'ok' ? 'SAFE' : p.level === 'warning' ? 'WATCH' : 'DANGER' }))
    : el('div', { class: 'hf none', text: 'No debt' });

  const row = el('div', { class: 'pos' },
    el('div', { class: 'pos-top' },
      el('div', { class: 'pos-info' },
        el('div', { class: 'pos-chain', text: positionTitle(p) }),
        el('div', {
          class: 'pos-amounts',
          text: `Collateral ${p.collateralUsd == null ? p.collateralLabel : usd(p.collateralUsd)} · Debt ${p.debtUsd == null ? p.debtLabel : usd(p.debtUsd)}` +
            (p.protocol === 'Morpho' ? ` · LLTV ${Math.round(p.lltvPct * 10) / 10}%` : ''),
        }),
        p.stale ? el('div', { class: 'pos-stale', text: `Last read ${ago(p.asOf)}: couldn’t reach ${p.chainName} on this check` }) : '',
      ),
      pill,
    ),
  );

  if (hasDebt) {
    const buffer = p.dropToLiquidationPct ?? 0;
    const width = Math.min(100, (buffer / 50) * 100); // full bar = 50%+ buffer
    row.append(
      el('div', { class: 'meter' },
        el('div', { class: 'meter-bar' }, el('div', { class: `meter-fill ${p.level}`, style: `width:${width}%` })),
        el('div', { class: 'meter-text' },
          el('span', {
            text: p.protocol === 'Morpho'
              ? `Liquidated if ${p.market.split('/')[0]} falls ${buffer.toFixed(1)}% vs ${p.market.split('/')[1]}`
              : `Liquidated if all collateral falls ${buffer.toFixed(1)}%${(p.details?.assets || []).some((a) => a.borrowedUsd > 0.01 && !isStable(a.symbol)) ? ' and debt prices hold' : ''}`,
          }),
          el('a', { href: p.app, target: '_blank', rel: 'noopener', text: PROTOCOL_LINK[p.protocol] || 'Aave ↗' }),
        ),
      ),
    );
  }
  if (p.details || p.detailsError) {
    const isOpen = openPanels.has(key);
    const btn = el('button', {
      class: 'details-btn',
      'aria-expanded': String(isOpen),
      text: isOpen ? 'Hide details ▴' : p.healthFactor !== null ? 'Details & what-if ▾' : 'Details ▾',
      onclick: () => {
        if (openPanels.has(key)) openPanels.delete(key);
        else openPanels.add(key);
        render();
      },
    });
    row.append(btn);
    if (isOpen) row.append(detailsPanel(p, key));
  }
  return row;
}

function detailsPanel(p, key) {
  const panel = el('div', { class: 'panel' });
  if (!p.details) {
    panel.append(el('div', { class: 'note err', text: 'Asset details are unavailable right now. Veynt will retry on the next check.' }));
    return panel;
  }
  const { assets, model } = p.details;

  // Assets, with liquidation prices
  const list = el('div', { class: 'assets' });
  for (const a of assets) {
    const lines = [];
    if (a.suppliedUsd > 0.01) {
      lines.push(el('div', { class: 'a-line', text: `${p.protocol === 'Morpho' ? 'Collateral' : 'Supplied'} ${fmtAmt(a.supplied)} · ${usd(a.suppliedUsd)}${a.collateral ? '' : ' · not collateral'}` }));
    }
    if (a.borrowedUsd > 0.01) {
      lines.push(
        el('div', { class: 'a-line' },
          `Borrowed ${fmtAmt(a.borrowed)} · ${usd(a.borrowedUsd)} · `,
          el('span', { class: a.rateWarning ? 'rate hot' : 'rate', text: `${a.borrowApy.toFixed(1)}% APY` }),
        ),
      );
    }
    if (a.liq) {
      lines.push(
        el('div', { class: `a-liq ${a.liq.direction}` },
          `Liquidated if ${a.symbol} ${a.liq.direction === 'down' ? 'falls' : 'rises'} to `,
          el('strong', { text: fmtPrice(a.liq.price) }),
          ` (${signed(a.liq.changePct)})${a.liq.othersMove ? ', if other prices hold' : ''}`,
        ),
      );
    }
    list.append(
      el('div', { class: 'asset' },
        el('div', { class: 'a-head' }, el('span', { class: 'a-sym', text: a.symbol }), el('span', { class: 'a-price', text: fmtPrice(a.price) })),
        lines,
      ),
    );
  }
  panel.append(el('div', { class: 'p-title', text: 'Assets' }), list);

  if (!(model.D > 0)) return panel; // nothing borrowed: no liquidation risk to simulate

  // What-if: move all non-stable prices
  const move = moveByKey[key] ?? -20;
  const now = hfAfterMove(model, assets, 0);
  const label = el('span', { class: 'wi-val' });
  const result = el('div', { class: 'wi-result' });
  const slider = el('input', {
    type: 'range', min: '-70', max: '30', step: '5', value: String(move),
    'aria-label': 'Crypto price change in percent',
  });
  const update = () => {
    const m = Number(slider.value);
    moveByKey[key] = m;
    label.textContent = `${m > 0 ? '+' : m < 0 ? '−' : ''}${Math.abs(m)}%`;
    const hf = hfAfterMove(model, assets, m);
    const lvl = hf < 1 ? 'danger' : hfLevel(hf, state.settings);
    result.replaceChildren(
      'Health factor ', el('strong', { text: hfText(now) }), ' → ',
      el('strong', { class: `lvl-${lvl}`, text: hfText(hf) }),
      hf < 1 ? el('span', { class: 'lvl-danger', text: ' · liquidatable' }) : '',
    );
  };
  slider.addEventListener('input', update);
  update();
  panel.append(
    el('div', { class: 'p-title' }, 'If crypto prices move ', label),
    slider,
    result,
    el('div', { class: 'hint', text: 'Moves every asset except stablecoins, which stay at $1.' }),
  );

  // Repay or add to reach a target health factor
  const targetInput = el('input', {
    type: 'number', min: '1.05', max: '10', step: '0.05', value: String(targetByKey[key] ?? state.settings.warnHF ?? 1.5),
    class: 'target', 'aria-label': 'Target health factor',
  });
  const out = el('div', { class: 'target-out' });
  const updateTarget = () => {
    const t = Number(targetInput.value);
    if (!(t > 1)) return out.replaceChildren(el('div', { class: 'hint', text: 'Enter a target above 1.00.' }));
    targetByKey[key] = t;
    const r = toReachTarget(model, assets, t);
    if (!r) return out.replaceChildren();
    if (r.alreadyAbove) return out.replaceChildren(el('div', { class: 'a-line', text: `You're already above ${t.toFixed(2)}.` }));
    const repay = r.repayCoveredByMainDebt
      ? `Repay ~${fmtAmt(r.repayAmount)} ${r.repaySymbol} (${usd0(r.repayUsd)})`
      : `Repay ~${usd0(r.repayUsd)} of debt`;
    out.replaceChildren(
      el('div', { class: 'a-line', text: repay }),
      r.addAmount !== null ? el('div', { class: 'a-line', text: `or add ~${fmtAmt(r.addAmount)} ${r.addSymbol} (${usd0(r.addUsd)})` }) : '',
    );
  };
  targetInput.addEventListener('input', updateTarget);
  updateTarget();
  panel.append(
    el('div', { class: 'p-title target-row' }, 'To reach a health factor of ', targetInput),
    out,
    el('div', { class: 'hint', text: 'Estimates at current prices. Not financial advice.' }),
  );
  return panel;
}

function setMsg(text, isErr = false, link = null) {
  const m = $('form-msg');
  m.textContent = text;
  if (link) m.append(' ', el('a', { href: link.href, target: '_blank', rel: 'noopener', text: link.text }));
  m.className = `form-msg${isErr ? ' err' : ''}`;
  delete m.dataset.limit;
}

/** The wallet list is at the plan's limit: say so, and on Free point to Pro. */
function limitMsg(isErr = false) {
  const limit = walletLimitOf(state.accountInfo);
  if (state.accountInfo?.plan === 'pro') setMsg(`Veynt Pro watches up to ${limit} wallets.`, isErr);
  else setMsg(`The Free plan watches ${limit} wallets.`, isErr, { href: PLANS_URL, text: `Get Pro for up to ${PRO_WALLETS} (free in beta)` });
  $('form-msg').dataset.limit = '1';
}

async function refresh() {
  const btn = $('refresh');
  btn.classList.add('spinning');
  try {
    await chrome.runtime.sendMessage({ type: 'refresh', discover: true });
  } finally {
    btn.classList.remove('spinning');
  }
}

async function addWallet(e) {
  e.preventDefault();
  const address = $('addr').value.trim();
  const label = $('label').value.trim();
  if (!isAddress(address)) return setMsg('That doesn’t look like a wallet address (0x + 40 characters).', true);
  if (state.wallets.some((w) => w.address.toLowerCase() === address.toLowerCase())) return setMsg('Already watching that wallet.', true);
  if (state.wallets.length >= walletLimitOf(state.accountInfo)) return limitMsg(true);
  setMsg('Saving to your account…');
  try {
    await saveWallets([...state.wallets, { address, label }]);
  } catch (err) {
    if (err.code === 'wallet_limit') {
      await refresh(); // the plan may have changed elsewhere; show the current limit
      return limitMsg(true);
    }
    return setMsg(err.message, true);
  }
  $('addr').value = '';
  $('label').value = '';
  setMsg('Added. Checking positions…');
  await refresh();
  if (state.wallets.length >= walletLimitOf(state.accountInfo)) limitMsg();
  else setMsg('');
}

/** Wallet changes go to the account first, so the web dashboard and email alerts see them too. */
async function saveWallets(wallets) {
  const account = await apiCall('/api/account', { method: 'PUT', body: { wallets } });
  await applyAccount(account);
}

async function removeWallet(address) {
  try {
    await saveWallets(state.wallets.filter((w) => w.address.toLowerCase() !== address.toLowerCase()));
  } catch (err) {
    return setMsg(err.message, true);
  }
  refresh();
}

// "Rate Veynt" goes to the store this copy came from (Edge Add-ons or the Chrome Web Store)
{
  const isEdge = /\bEdg\//.test(navigator.userAgent) || navigator.userAgentData?.brands?.some((b) => /Edge/i.test(b.brand));
  if (isEdge) $('rate').href = `https://microsoftedge.microsoft.com/addons/detail/${chrome.runtime.id}`;
}

// Feedback email prefilled with the version, so reports say which build they're about
{
  const v = chrome.runtime.getManifest().version;
  const body = `Veynt version: ${v}\nBrowser: ${navigator.userAgent}\n\nWhat happened, or what would you like Veynt to do?\n\n`;
  $('feedback').href = `mailto:veyntapp@gmail.com?subject=${encodeURIComponent(`Veynt feedback (v${v})`)}&body=${encodeURIComponent(body)}`;
}

$('add-form').addEventListener('submit', addWallet);
$('refresh').addEventListener('click', refresh);
$('settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
chrome.storage.onChanged.addListener((_changes, area) => area === 'local' && load());
setInterval(() => state && render(), 30000);

load();
