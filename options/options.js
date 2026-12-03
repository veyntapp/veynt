import { getAll, save, DEFAULT_SETTINGS } from '../lib/store.js';
import { CHAINS } from '../lib/chains.js';
import { isAllowedRpcUrl } from '../lib/rpc.js';
import { apiCall, applyAccount, sharedSettings, signOut } from '../lib/account.js';

const $ = (id) => document.getElementById(id);

function fill(s) {
  $('warnHF').value = s.warnHF;
  $('dangerHF').value = s.dangerHF;
  $('intervalMin').value = String(s.intervalMin);
  $('notifyEnabled').checked = s.notifyEnabled;
  $('depegEnabled').checked = s.depegEnabled;
  $('depegPct').value = s.depegPct;
  $('ownRpcOnly').checked = !!s.ownRpcOnly;
  $('sparkEnabled').checked = s.sparkEnabled !== false;
  $('morphoEnabled').checked = !!s.morphoEnabled;
  $('rateAlertsEnabled').checked = s.rateAlertsEnabled !== false;
  $('rateMaxPct').value = s.rateMaxPct ?? DEFAULT_SETTINGS.rateMaxPct;
  $('rateJumpPts').value = s.rateJumpPts ?? DEFAULT_SETTINGS.rateJumpPts;

  const box = $('chains');
  box.replaceChildren();
  for (const c of CHAINS) {
    const row = document.createElement('div');
    row.className = 'chain-row';

    const lab = document.createElement('label');
    lab.className = 'check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.id = `chain-${c.id}`;
    cb.checked = s.chainsEnabled[c.id] !== false;
    lab.append(cb, ` ${c.name}`);

    const rpc = document.createElement('input');
    rpc.id = `rpc-${c.id}`;
    rpc.dataset.publicHost = new URL(c.rpcs[0]).host;
    rpc.placeholder = `Default: ${new URL(c.rpcs[0]).host}`;
    rpc.value = s.rpcOverrides?.[c.id] || '';
    rpc.spellcheck = false;

    row.append(lab, rpc);
    box.append(row);
    cb.addEventListener('change', syncOwnMode);
    rpc.addEventListener('input', syncOwnMode);
  }
  syncOwnMode();
}

/** Placeholders and highlights change with Own RPC only, so it's clear which fields are required. */
function syncOwnMode() {
  const own = $('ownRpcOnly').checked;
  // Morpho needs its API to find markets, so Own RPC only turns it off
  $('morphoEnabled').disabled = own;
  $('morpho-own').hidden = !own;
  for (const c of CHAINS) {
    const input = $(`rpc-${c.id}`);
    const on = $(`chain-${c.id}`).checked;
    input.placeholder = own ? (on ? 'Required: your RPC URL' : 'Chain is off') : `Default: ${input.dataset.publicHost}`;
    input.classList.toggle('need', own && on && !input.value.trim());
  }
}

function msg(text, kind = '') {
  const m = $('msg');
  m.textContent = text;
  m.className = `msg ${kind}`;
}

function read() {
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
    warnHF,
    dangerHF,
    intervalMin: Number($('intervalMin').value),
    notifyEnabled: $('notifyEnabled').checked,
    depegEnabled: $('depegEnabled').checked,
    depegPct,
    rateAlertsEnabled: $('rateAlertsEnabled').checked,
    rateMaxPct,
    rateJumpPts,
    chainsEnabled,
    rpcOverrides,
    ownRpcOnly,
    sparkEnabled: $('sparkEnabled').checked,
    morphoEnabled: $('morphoEnabled').checked,
  };
}

async function persist(settings) {
  // Shared settings go to the account first (so the web dashboard matches); RPC links and notifications stay here
  const { session } = await chrome.storage.local.get('session');
  if (!session?.token) throw new Error('Log in first: click the Veynt icon in your toolbar.');
  await applyAccount(await apiCall('/api/account', { method: 'PUT', body: { appSettings: sharedSettings(settings) } }));
  const { settings: merged } = await chrome.storage.local.get('settings');
  await save({ settings: { ...merged, notifyEnabled: settings.notifyEnabled, rpcOverrides: settings.rpcOverrides, ownRpcOnly: settings.ownRpcOnly } });
  await chrome.runtime.sendMessage({ type: 'reschedule' });
  chrome.runtime.sendMessage({ type: 'refresh', discover: true });
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await persist(read());
    msg('Saved.', 'ok');
  } catch (err) {
    msg(err.message, 'err');
  }
});

$('test').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'testNotification' });
  msg('Test alert sent. If nothing appeared, check your system notification settings for Chrome.');
});

$('reset').addEventListener('click', async () => {
  fill(DEFAULT_SETTINGS);
  try {
    await persist(DEFAULT_SETTINGS);
    msg('Reset to defaults.', 'ok');
  } catch (err) {
    msg(err.message, 'err');
  }
});

async function showAccount() {
  const { session, accountInfo } = await chrome.storage.local.get(['session', 'accountInfo']);
  const signedIn = !!session?.token;
  $('acct-signed-in').hidden = !signedIn;
  $('acct-actions').hidden = !signedIn;
  $('acct-signed-out').hidden = signedIn;
  $('acct-email').textContent = session?.email || '';
  $('acct-verified').textContent = accountInfo && !accountInfo.emailVerified ? '· email not confirmed yet' : '';
  for (const el of $('form').querySelectorAll('input, select, button')) el.disabled = !signedIn;
}
$('logout').addEventListener('click', async () => {
  await signOut();
  await chrome.runtime.sendMessage({ type: 'refresh' });
  showAccount();
  msg('Logged out. Veynt has stopped checking until you log in again.', 'ok');
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.session || changes.accountInfo) showAccount();
  if (changes.settings && !document.activeElement?.closest('#form')) getAll().then(({ settings }) => fill(settings));
});
showAccount();

$('ownRpcOnly').addEventListener('change', syncOwnMode);
$('ext-origin').textContent = `chrome-extension://${chrome.runtime.id}`;
getAll().then(({ settings }) => fill(settings));
