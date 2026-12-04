// Veynt Pro pages: signup (/pro/) and manage (/pro/manage/). Talks to the Veynt Pro API.
const API = 'https://api.veynt.app';
const MAX_WALLETS = 10; // Veynt Pro; the server applies each account's plan
const $ = (id) => document.getElementById(id);
const isAddress = (s) => /^0x[0-9a-fA-F]{40}$/.test((s || '').trim());

function msg(text, kind = '') {
  const m = $('msg');
  m.textContent = text;
  m.className = `msg ${kind}`;
}

// ---- Wallet rows (shared) ----
function walletRow(address = '', label = '') {
  const row = document.createElement('div');
  row.className = 'wallet-row';
  const a = document.createElement('input');
  a.className = 'mono addr';
  a.placeholder = '0x… wallet address';
  a.spellcheck = false;
  a.autocomplete = 'off';
  a.value = address;
  a.setAttribute('aria-label', 'Wallet address');
  const l = document.createElement('input');
  l.className = 'label-in';
  l.placeholder = 'Label (optional)';
  l.maxLength = 24;
  l.value = label;
  l.setAttribute('aria-label', 'Wallet label');
  const x = document.createElement('button');
  x.type = 'button';
  x.className = 'btn';
  x.textContent = '×';
  x.setAttribute('aria-label', 'Remove wallet');
  x.addEventListener('click', () => {
    if ($('wallets').children.length > 1) row.remove();
    else a.value = l.value = '';
    syncAdd();
  });
  row.append(a, l, x);
  return row;
}
const syncAdd = () => ($('add-wallet').hidden = $('wallets').children.length >= MAX_WALLETS);
function setWallets(list) {
  $('wallets').replaceChildren(...(list.length ? list : [{ address: '', label: '' }]).slice(0, MAX_WALLETS).map((w) => walletRow(w.address, w.label)));
  syncAdd();
}
function readWallets() {
  const rows = [...$('wallets').querySelectorAll('.wallet-row')];
  const out = [];
  for (const r of rows) {
    const address = r.querySelector('.addr').value.trim();
    const label = r.querySelector('.label-in').value.trim();
    if (!address && !label) continue;
    if (!isAddress(address)) throw new Error(`"${address.slice(0, 20) || 'Empty'}" isn't a wallet address (0x + 40 characters).`);
    out.push({ address, label });
  }
  if (!out.length) throw new Error('Add at least one wallet address.');
  return out;
}

async function api(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* empty */
  }
  if (!res.ok) throw new Error(data.error || `Something went wrong (${res.status}). Please try again.`);
  return data;
}

// ---- Signup page ----
function initSignup() {
  // The extension can prefill wallets: /pro/#w=0xabc,0xdef (the part after # never reaches a server)
  const pre = new URLSearchParams(location.hash.slice(1)).get('w');
  setWallets((pre || '').split(',').filter(isAddress).map((address) => ({ address, label: '' })));
  if (pre) history.replaceState(null, '', location.pathname);
  $('add-wallet').addEventListener('click', () => {
    $('wallets').append(walletRow());
    syncAdd();
  });
  $('again').addEventListener('click', () => {
    $('done').hidden = true;
    $('signup').hidden = false;
  });
  $('signup').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('email').value.trim();
    let wallets;
    try {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address.');
      wallets = readWallets();
      if (!$('agree').checked) throw new Error('Please tick the beta terms box.');
    } catch (err) {
      return msg(err.message, 'err');
    }
    $('submit').disabled = true;
    msg('Sending…');
    try {
      await api('/api/signup', { method: 'POST', body: { email, wallets, settings: { morpho: $('morpho').checked }, agree: true } });
      msg('');
      $('done-email').textContent = email;
      $('signup').hidden = true;
      $('done').hidden = false;
    } catch (err) {
      msg(err.message, 'err');
    } finally {
      $('submit').disabled = false;
    }
  });
}

// ---- Manage page ----
const NUMS = ['warnHF', 'dangerHF', 'ttlHours', 'driftDays', 'gapPct', 'rateMaxPct', 'rateJumpPts'];
const BOOLS = ['predictive', 'riskEvents', 'rateAlerts', 'morpho'];

function initManage() {
  // Opening a different manage link in this tab only changes the #, so reload to pick it up
  window.addEventListener('hashchange', () => location.reload());
  const token = new URLSearchParams(location.hash.slice(1)).get('t');
  let me = null;
  const fail = (text) => {
    $('loading').textContent = text;
    $('loading').className = 'msg err';
  };
  if (!token) return fail('This page needs the link from your Veynt email. Sign up at veynt.app/pro to get one.');

  const render = () => {
    $('loading').hidden = true;
    $('app').hidden = false;
    const b = $('banner');
    const when = me.lastCheck ? new Date(me.lastCheck).toLocaleString() : 'not yet';
    if (me.status === 'active') {
      b.className = 'banner ok';
      b.textContent = `Alerts are on. Last check: ${when}.`;
    } else if (me.status === 'paused') {
      b.className = 'banner warn';
      b.textContent = 'Email alerts are paused. Turn them back on below.';
    } else if (me.status === 'waitlist') {
      b.className = 'banner warn';
      b.textContent = `The beta is full right now. You're number ${me.waitlistPosition} on the waitlist. We'll email you when your spot opens; you can set things up now.`;
    }
    $('account').textContent = `Signed in as ${me.email}. Keep this link private: anyone with it can change your alerts.`;
    setWallets(me.wallets);
    for (const k of NUMS) $(k).value = me.settings[k];
    for (const k of BOOLS) $(k).checked = !!me.settings[k];
    $('toggle').textContent = me.status === 'paused' ? 'Turn alerts on' : 'Pause alerts';
    $('toggle').hidden = me.status === 'waitlist';
  };

  api('/api/me', { token }).then(
    (d) => ((me = d), render()),
    (e) => fail(e.message),
  );

  $('add-wallet').addEventListener('click', () => {
    $('wallets').append(walletRow());
    syncAdd();
  });
  $('manage').addEventListener('submit', async (e) => {
    e.preventDefault();
    let body;
    try {
      const settings = {};
      for (const k of NUMS) settings[k] = Number($(k).value);
      for (const k of BOOLS) settings[k] = $(k).checked;
      body = { wallets: readWallets(), settings };
    } catch (err) {
      return msg(err.message, 'err');
    }
    $('save').disabled = true;
    try {
      me = await api('/api/me', { method: 'PUT', token, body });
      render();
      msg('Saved.', 'ok');
    } catch (err) {
      msg(err.message, 'err');
    } finally {
      $('save').disabled = false;
    }
  });
  $('test').addEventListener('click', async () => {
    try {
      await api('/api/me/test', { method: 'POST', token });
      msg(`Test email sent to ${me.email}.`, 'ok');
    } catch (err) {
      msg(err.message, 'err');
    }
  });
  $('toggle').addEventListener('click', async () => {
    try {
      me = await api('/api/me', { method: 'PUT', token, body: { status: me.status === 'paused' ? 'active' : 'paused' } });
      render();
      msg(me.status === 'paused' ? 'Alerts paused.' : 'Alerts are back on.', 'ok');
    } catch (err) {
      msg(err.message, 'err');
    }
  });
  $('delete').addEventListener('click', async () => {
    if (!confirm('Delete your email, wallets, settings and alert history from Veynt Pro? This cannot be undone.')) return;
    try {
      await api('/api/me', { method: 'DELETE', token });
      $('app').hidden = true;
      $('gone').hidden = false;
      history.replaceState(null, '', location.pathname);
    } catch (err) {
      msg(err.message, 'err');
    }
  });
}

if ($('signup')) initSignup();
if ($('manage')) initManage();
