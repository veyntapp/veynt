// Log in, sign up, forgot password and reset password pages.

import { api, session, saveSession, nextPath, updateNav } from './account.js';

const $ = (id) => document.getElementById(id);
const page = document.body.dataset.page;
const form = $('auth-form');
const btn = $('submit');

function msg(text, kind = 'err') {
  $('msg').textContent = text;
  $('msg').className = `msg ${kind}`;
}

function notice(text) {
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

// Show / hide password
for (const t of document.querySelectorAll('.pw-toggle')) {
  t.addEventListener('click', () => {
    const input = $(t.dataset.for);
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    t.textContent = show ? 'Hide' : 'Show';
    t.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  });
}

// Keep ?next= and the typed email when switching between log in, sign up and forgot
const q = new URLSearchParams(location.search);

// Sent here from a signed-in-only page: say what the account unlocks
const lede = document.querySelector('main .lede');
const goingTo = q.get('next') || '';
if (lede && (page === 'login' || page === 'signup')) {
  if (goingTo.startsWith('/calculator/')) lede.textContent = page === 'login' ? 'Log in to use the liquidation calculator.' : 'Create a free account to use the liquidation calculator.';
  else if (goingTo.startsWith('/app/') && page === 'login' && q.has('next')) lede.textContent = 'Log in to open your dashboard. Your wallets and settings are waiting.';
}
const carry = (href) => {
  const u = new URL(href, location.origin);
  if (q.get('next')) u.searchParams.set('next', q.get('next'));
  const email = $('email')?.value.trim();
  if (email) u.searchParams.set('email', email);
  return u.pathname + u.search;
};
for (const id of ['switch-link', 'forgot-link']) {
  const a = $(id);
  if (a) a.addEventListener('click', (e) => { e.preventDefault(); location.href = carry(a.getAttribute('href')); });
}
if ($('email') && q.get('email')) $('email').value = q.get('email');

/** Wallets saved by the dashboard before accounts existed, so a new account starts with them. */
function localWallets() {
  try {
    const raw = JSON.parse(localStorage.getItem('veynt.dashboard.v1') || '{}');
    return (raw.wallets || []).filter((w) => /^0x[0-9a-fA-F]{40}$/.test(w?.address)).slice(0, 5);
  } catch {
    return [];
  }
}

async function busy(fn) {
  btn.disabled = true;
  msg('');
  try {
    await fn();
  } catch (e) {
    msg(e.message);
    if (e.code === 'exists') $('msg').append(' ', Object.assign(document.createElement('a'), { href: carry('/login/'), textContent: 'Log in' }));
    if (e.code === 'no_password') $('msg').append(' ', Object.assign(document.createElement('a'), { href: carry('/forgot/'), textContent: 'Set a password' }));
  } finally {
    btn.disabled = false;
  }
}

const done = (r) => {
  saveSession(r.token, r.account.email);
  location.replace(nextPath());
};

if ((page === 'login' || page === 'signup') && session()) location.replace(nextPath());

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const email = $('email')?.value.trim();
  const password = $('password')?.value;
  if (page === 'login') {
    if (!email || !password) return msg('Enter your email and password.');
    busy(async () => done(await api('/api/auth/login', { method: 'POST', auth: false, body: { email, password, client: 'web' } })));
  }
  if (page === 'signup') {
    if (!email) return msg('Enter your email.');
    if (!password || password.length < 8) return msg('Use at least 8 characters for your password.');
    if (!$('agree').checked) return msg('Please tick the box to continue.');
    busy(async () => done(await api('/api/auth/signup', { method: 'POST', auth: false, body: { email, password, agree: true, client: 'web', wallets: localWallets() } })));
  }
  if (page === 'forgot') {
    if (!email) return msg('Enter your email.');
    busy(async () => {
      await api('/api/auth/forgot', { method: 'POST', auth: false, body: { email } });
      form.hidden = true;
      notice(`If there's a Veynt account for ${email}, we've sent it a link. It works for 1 hour. Check spam if it doesn't arrive.`);
    });
  }
  if (page === 'reset') {
    const token = new URLSearchParams(location.hash.slice(1)).get('t') || '';
    if (!password || password.length < 8) return msg('Use at least 8 characters.');
    busy(async () => {
      const r = await api('/api/auth/reset', { method: 'POST', auth: false, body: { token, password, client: 'web' } });
      history.replaceState(null, '', location.pathname); // the link is used up; don't leave it in history
      saveSession(r.token, r.account.email);
      location.replace('/app/?reset=1');
    });
  }
});

if (page === 'reset' && !/t=[0-9a-f]{64}/.test(location.hash)) {
  form.hidden = true;
  notice('This page needs the link from your email. Ask for a new one below.');
}

updateNav();
