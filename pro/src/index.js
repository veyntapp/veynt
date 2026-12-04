// Veynt API (api.veynt.app): accounts for veynt.app and the extension, Pro email alerts, and the 24/7 monitor (cron).

import { isAddress, isEmail, randomHex, sha256hex, userFromToken, allow, kvGet, json, cors, withCors, htmlPage, esc } from './util.js';
import { sendEmail, welcomeEmail, testEmail, accountVerifyEmail, resetPasswordEmail } from './email.js';
import { runMonitor, siteLinks, userSettings, DEFAULT_SETTINGS } from './monitor.js';
import { ENTITLEMENTS, PLAN_NAMES, planOf, MAX_WALLETS } from './plans.js';
import { ask } from './ai.js';
import { ratesApi, historyApi, forgetPositions } from './history.js';
import { optimizerApi } from './optimizer.js';
import { hashPassword, checkPassword, passwordProblem, createSession, sessionUser, appSettings, cleanAppSettings } from './auth.js';

const SIGNUP_CARRYOVER = 5; // wallets an extension from before accounts (up to 5, kept in the browser) may bring along at signup
const DAY = 24 * 3600e3;

// Tests can point outside calls (RPCs, Morpho, DefiLlama, Resend) at local mocks.
function installFetchRewrite(env) {
  if (!env.FETCH_REWRITE || globalThis.__rewritten) return;
  const rules = JSON.parse(env.FETCH_REWRITE);
  const real = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (input, init) => {
    let url = typeof input === 'string' ? input : input.url;
    for (const [from, to] of Object.entries(rules)) if (url.startsWith(from)) url = to + url.slice(from.length);
    return real(url, init);
  };
  globalThis.__rewritten = true;
}

class LimitError extends Error {
  constructor(message) {
    super(message);
    this.code = 'wallet_limit';
  }
}

/**
 * A plan's wallet limit. Wallets an account already has above it (from before limits, or from Pro) are kept,
 * but the list can't grow or take new addresses until it's back under the limit.
 */
function checkWalletLimit(next, current, plan) {
  const limit = ENTITLEMENTS[plan].wallets;
  if (next.length <= limit) return;
  const had = new Set(current.map((w) => w.address.toLowerCase()));
  if (next.length <= current.length && next.every((w) => had.has(w.address))) return;
  throw new LimitError(
    plan === 'pro'
      ? `Veynt ${PLAN_NAMES[plan]} watches up to ${limit} wallets.`
      : `The Free plan watches up to ${limit} wallets. Veynt Pro (free during the beta) watches up to ${ENTITLEMENTS.pro.wallets}.`,
  );
}

const removedAddresses = (before, after) => {
  const keep = new Set(after.map((w) => w.address.toLowerCase()));
  return before.map((w) => w.address.toLowerCase()).filter((a) => !keep.has(a));
};
const walletsOf = async (env, userId) => (await env.DB.prepare('SELECT address, label FROM wallets WHERE user_id = ? ORDER BY rowid').bind(userId).all()).results;

function cleanWallets(list, { allowEmpty = false, max = MAX_WALLETS } = {}) {
  if (!Array.isArray(list)) throw new Error('wallets must be a list');
  const seen = new Set();
  const out = [];
  for (const w of list) {
    const address = String(w?.address || '').trim();
    if (!isAddress(address)) throw new Error(`Not a wallet address: ${address.slice(0, 50)}`);
    const a = address.toLowerCase();
    if (seen.has(a)) continue;
    seen.add(a);
    out.push({ address: a, label: String(w?.label || '').trim().slice(0, 24) });
  }
  if (!out.length && !allowEmpty) throw new Error('Add at least one wallet');
  if (out.length > max) throw new LimitError(`Veynt watches up to ${max} wallets.`);
  return out;
}

function cleanSettings(input, current = DEFAULT_SETTINGS) {
  const s = { ...DEFAULT_SETTINGS, ...current };
  const num = (k, min, max) => {
    if (input?.[k] === undefined) return;
    const v = Number(input[k]);
    if (!(v >= min && v <= max)) throw new Error(`${k} must be between ${min} and ${max}`);
    s[k] = v;
  };
  num('warnHF', 1.01, 5);
  num('dangerHF', 1.01, 5);
  num('rateMaxPct', 1, 200);
  num('rateJumpPts', 0.5, 100);
  num('ttlHours', 1, 72);
  num('driftDays', 1, 90);
  num('gapPct', 0.5, 20);
  for (const k of ['morpho', 'predictive', 'riskEvents', 'rateAlerts']) if (input?.[k] !== undefined) s[k] = !!input[k];
  if (!(s.dangerHF < s.warnHF)) throw new Error('Danger level must be below the warning level');
  return s;
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > 10000) throw new Error('request too large');
  return text ? JSON.parse(text) : {};
}

const ipKey = async (request) => (await sha256hex(request.headers.get('CF-Connecting-IP') || 'local')).slice(0, 24);

// The old Pro signup form (email + wallets, no password) is replaced by accounts.
async function legacySignup(env) {
  return json(env, { error: 'Veynt Pro is now part of your Veynt account. Create a free account at veynt.app/signup/ and turn on email alerts in the dashboard.' }, 410);
}

async function verify(url, env) {
  const token = url.searchParams.get('t') || '';
  if (!/^[0-9a-f]{64}$/.test(token)) return htmlPage('Link not valid', '<h1>That link isn’t valid</h1><p>Sign up again at <a href="https://veynt.app/pro/">veynt.app/pro</a>.</p>');
  const user = await env.DB.prepare('SELECT * FROM users WHERE verify_hash = ?').bind(await sha256hex(token)).first();
  if (!user || user.verify_expires < Date.now()) {
    return htmlPage('Link expired', '<h1>That link has expired</h1><p>Confirmation links work for 24 hours. Sign up again at <a href="https://veynt.app/pro/">veynt.app/pro</a>.</p>');
  }
  const now = Date.now();
  const site = env.SITE_ORIGIN || 'https://veynt.app';
  if (user.password_hash || user.status !== 'pending') {
    // An account confirming its email
    await env.DB.prepare('UPDATE users SET verified_at = COALESCE(verified_at, ?), verify_hash = NULL, verify_expires = NULL WHERE id = ?').bind(now, user.id).run();
    return Response.redirect(`${site}/app/?verified=1`, 302);
  }
  // A Pro beta signup from before accounts: confirming also turns on email alerts
  const status = (await seatsLeft(env)) > 0 ? 'active' : 'waitlist';
  await env.DB.prepare('UPDATE users SET status = ?, verified_at = ?, pro_since = ?, verify_hash = NULL, verify_expires = NULL WHERE id = ?').bind(status, now, now, user.id).run();
  const updated = { ...user, status, verified_at: now, pro_since: now };
  const links = await siteLinks(env, updated);
  const wallets = (await env.DB.prepare('SELECT address, label FROM wallets WHERE user_id = ?').bind(user.id).all()).results;
  const waitlistPos = status === 'waitlist' ? await waitlistPosition(env, updated) : null;
  try {
    await sendEmail(env, { to: user.email, ...welcomeEmail({ status, wallets, links, waitlistPos }) });
  } catch (e) {
    console.log('welcome email failed', e.message);
  }
  return Response.redirect(links.manage, 302);
}

async function waitlistPosition(env, user) {
  const since = user.pro_since ?? user.verified_at;
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE status = 'waitlist' AND COALESCE(pro_since, verified_at) <= ?").bind(since).first()).n;
}

async function seatsLeft(env) {
  const max = Number(env.BETA_MAX_USERS || 100);
  const active = (await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE status IN ('active','paused')").first()).n;
  return max - active;
}

async function me(request, env) {
  const auth = request.headers.get('authorization') || '';
  const user = await userFromToken(env, auth.replace(/^Bearer\s+/i, ''));
  if (!user || user.status === 'pending') return json(env, { error: 'This link is no longer valid. Sign up again to get a new one.' }, 401);

  if (request.method === 'DELETE') {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM wallets WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM user_state WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id),
    ]);
    await forgetPositions(env, user.id);
    return json(env, { ok: true, deleted: true });
  }

  if (request.method === 'PUT') {
    let body;
    let removed = [];
    try {
      body = await readBody(request);
      const settings = cleanSettings(body.settings || {}, userSettings(user));
      const stmts = [env.DB.prepare('UPDATE users SET settings = ? WHERE id = ?').bind(JSON.stringify(settings), user.id)];
      if (body.wallets) {
        const wallets = cleanWallets(body.wallets);
        const before = await walletsOf(env, user.id);
        checkWalletLimit(wallets, before, planOf(user));
        removed = removedAddresses(before, wallets);
        stmts.push(env.DB.prepare('DELETE FROM wallets WHERE user_id = ?').bind(user.id));
        for (const w of wallets) stmts.push(env.DB.prepare('INSERT INTO wallets (user_id, address, label) VALUES (?, ?, ?)').bind(user.id, w.address, w.label));
      }
      if (body.status === 'paused' && user.status === 'active') stmts.push(env.DB.prepare("UPDATE users SET status = 'paused' WHERE id = ?").bind(user.id));
      if (body.status === 'active' && user.status === 'paused') stmts.push(env.DB.prepare("UPDATE users SET status = 'active' WHERE id = ?").bind(user.id));
      await env.DB.batch(stmts);
    } catch (e) {
      return json(env, { error: e.message, ...(e.code ? { code: e.code } : {}) }, 400);
    }
    if (removed.length) await forgetPositions(env, user.id, removed);
  }

  const fresh = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
  const wallets = (await env.DB.prepare('SELECT address, label FROM wallets WHERE user_id = ?').bind(user.id).all()).results;
  const stats = (await kvGet(env.DB, 'stats'))?.v;
  return json(env, {
    email: fresh.email,
    status: fresh.status,
    waitlistPosition: fresh.status === 'waitlist' ? await waitlistPosition(env, fresh) : null,
    wallets,
    walletLimit: ENTITLEMENTS[planOf(fresh)].wallets,
    settings: userSettings(fresh),
    lastCheck: stats?.at || null,
    lastEmailAt: fresh.last_email_at || null,
  });
}

async function sendTest(request, env) {
  const user = await userFromToken(env, (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, ''));
  if (!user || user.status === 'pending') return json(env, { error: 'Not signed in' }, 401);
  if (!(await allow(env.DB, `test:${user.id}`, 3, 3600e3))) return json(env, { error: 'You can send 3 test emails an hour.' }, 429);
  await sendEmail(env, { to: user.email, ...testEmail(await siteLinks(env, user)) });
  return json(env, { ok: true });
}

async function pause(request, url, env) {
  const t = url.searchParams.get('t');
  const user = await userFromToken(env, t);
  if (!user) return htmlPage('Link not valid', '<h1>That link isn’t valid</h1>');
  // GET only shows a button: mail security scanners open links automatically and must not pause anyone
  if (request.method !== 'POST') {
    return htmlPage(
      'Pause alerts',
      `<h1>Pause Veynt email alerts?</h1><p>Veynt will stop emailing ${esc(user.email)} until you turn alerts back on.</p>
<form method="post"><button style="background:#3ddc97;border:0;border-radius:8px;padding:10px 18px;font-weight:600;cursor:pointer">Pause alerts</button></form>`,
    );
  }
  if (user.status === 'active') await env.DB.prepare("UPDATE users SET status = 'paused' WHERE id = ?").bind(user.id).run();
  const links = await siteLinks(env, user);
  return htmlPage(
    'Alerts paused',
    `<h1>Email alerts paused</h1><p>Veynt won't email ${esc(user.email)} until you turn alerts back on.</p><p><a href="${esc(links.manage)}">Turn alerts back on or delete your data</a></p>`,
  );
}


// ---------------- Accounts (veynt.app and the extension) ----------------

const HOUR = 3600e3;
const site = (env) => env.SITE_ORIGIN || 'https://veynt.app';
const apiOrigin = (env) => env.API_ORIGIN || 'https://api.veynt.app';
const normEmail = (e) => String(e || '').trim().toLowerCase();
const tooMany = (env) => json(env, { error: 'Too many attempts. Wait a few minutes and try again.' }, 429);
const unauth = (env) => json(env, { error: 'Please log in again.', code: 'auth' }, 401);

async function sendVerify(env, user) {
  const token = randomHex(32);
  await env.DB.prepare('UPDATE users SET verify_hash = ?, verify_expires = ? WHERE id = ?').bind(await sha256hex(token), Date.now() + DAY, user.id).run();
  await sendEmail(env, { to: user.email, ...accountVerifyEmail(`${apiOrigin(env)}/api/verify?t=${token}`) });
}

async function sendReset(env, user) {
  const token = randomHex(32);
  await env.DB.prepare('UPDATE users SET reset_hash = ?, reset_expires = ? WHERE id = ?').bind(await sha256hex(token), Date.now() + HOUR, user.id).run();
  await sendEmail(env, { to: user.email, ...resetPasswordEmail(`${site(env)}/reset/#t=${token}`, !user.password_hash) });
}

async function accountView(env, userId) {
  const u = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
  const wallets = (await env.DB.prepare('SELECT address, label FROM wallets WHERE user_id = ? ORDER BY rowid').bind(userId).all()).results;
  const stats = (await kvGet(env.DB, 'stats'))?.v;
  const status = u.status === 'pending' ? 'off' : u.status;
  return {
    email: u.email,
    emailVerified: !!u.verified_at,
    plan: planOf(u),
    walletLimit: ENTITLEMENTS[planOf(u)].wallets, // kept for clients that read it directly
    entitlements: ENTITLEMENTS[planOf(u)],
    wallets,
    appSettings: appSettings(u),
    pro: {
      status, // off | active | waitlist | paused
      waitlistPosition: status === 'waitlist' ? await waitlistPosition(env, u) : null,
      settings: userSettings(u),
      lastEmailAt: u.last_email_at || null,
      lastCheck: stats?.at || null,
      manageUrl: (await siteLinks(env, u)).manage,
    },
  };
}

async function authSignup(request, env) {
  const body = await readBody(request);
  const email = normEmail(body.email);
  const password = String(body.password ?? '');
  if (!isEmail(email)) return json(env, { error: 'Enter a valid email address.' }, 400);
  const problem = passwordProblem(password, email);
  if (problem) return json(env, { error: problem }, 400);
  if (!body.agree) return json(env, { error: 'Please accept the terms and privacy policy.' }, 400);
  const now = Date.now();
  if (!(await allow(env.DB, `signup:${await ipKey(request)}`, 10, HOUR, now))) return tooMany(env);

  let wallets = [];
  try {
    if (body.wallets) wallets = cleanWallets(body.wallets, { allowEmpty: true, max: SIGNUP_CARRYOVER });
  } catch (e) {
    return json(env, { error: e.message, ...(e.code ? { code: e.code } : {}) }, 400);
  }
  const existing = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  if (existing?.password_hash) return json(env, { error: 'There is already an account for this email. Log in instead.', code: 'exists' }, 409);
  if (existing && existing.status !== 'pending') {
    // A Pro beta user from before accounts: prove the inbox before setting a password
    if (await allow(env.DB, `reset:${await sha256hex(email)}`, 3, HOUR, now)) await sendReset(env, existing);
    return json(env, { error: 'You already get Veynt Pro emails at this address. We sent you a link to set your password.', code: 'set_password' }, 409);
  }
  const passwordHash = await hashPassword(password);
  let userId;
  if (existing) {
    // An unconfirmed Pro beta signup: this account takes it over (the email still has to be confirmed)
    userId = existing.id;
    await env.DB.prepare("UPDATE users SET password_hash = ?, status = 'off' WHERE id = ?").bind(passwordHash, userId).run();
  } else {
    const r = await env.DB.prepare("INSERT INTO users (email, status, settings, manage_nonce, created_at, password_hash) VALUES (?, 'off', '{}', ?, ?, ?)")
      .bind(email, randomHex(16), now, passwordHash)
      .run();
    userId = r.meta.last_row_id;
  }
  if (wallets.length) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM wallets WHERE user_id = ?').bind(userId),
      ...wallets.map((w) => env.DB.prepare('INSERT INTO wallets (user_id, address, label) VALUES (?, ?, ?)').bind(userId, w.address, w.label)),
    ]);
  }
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
  try {
    await sendVerify(env, user);
  } catch (e) {
    console.log('verify email failed', e.message); // the account works; they can resend from the dashboard
  }
  const token = await createSession(env, userId, body.client, now);
  return json(env, { token, account: await accountView(env, userId) });
}

async function authLogin(request, env) {
  const body = await readBody(request);
  const email = normEmail(body.email);
  const password = String(body.password ?? '');
  const now = Date.now();
  if (!(await allow(env.DB, `login:${await ipKey(request)}`, 20, 15 * 60e3, now))) return tooMany(env);
  if (!(await allow(env.DB, `login-email:${await sha256hex(email)}`, 10, HOUR, now))) return tooMany(env);
  const user = isEmail(email) ? await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first() : null;
  const ok = await checkPassword(password, user?.password_hash); // always runs, so timing doesn't reveal accounts
  if (user && !user.password_hash && user.status !== 'pending') {
    return json(env, { error: "This email gets Veynt Pro alerts but has no password yet. Use 'Forgot password' to set one.", code: 'no_password' }, 401);
  }
  if (!user || !ok) return json(env, { error: 'Wrong email or password.' }, 401);
  const token = await createSession(env, user.id, body.client, now);
  return json(env, { token, account: await accountView(env, user.id) });
}

async function authForgot(request, env) {
  const body = await readBody(request);
  const email = normEmail(body.email);
  const now = Date.now();
  if (!isEmail(email)) return json(env, { error: 'Enter a valid email address.' }, 400);
  if (!(await allow(env.DB, `forgot:${await ipKey(request)}`, 10, HOUR, now))) return tooMany(env);
  const user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  if (user && (await allow(env.DB, `reset:${await sha256hex(email)}`, 3, HOUR, now))) await sendReset(env, user);
  return json(env, { ok: true }); // same answer either way
}

async function authReset(request, env) {
  const body = await readBody(request);
  const token = String(body.token || '');
  const now = Date.now();
  if (!(await allow(env.DB, `reset-try:${await ipKey(request)}`, 20, HOUR, now))) return tooMany(env);
  const user = /^[0-9a-f]{64}$/.test(token) ? await env.DB.prepare('SELECT * FROM users WHERE reset_hash = ?').bind(await sha256hex(token)).first() : null;
  if (!user || !(user.reset_expires > now)) return json(env, { error: 'This link has expired or was already used. Ask for a new one.', code: 'expired' }, 400);
  const problem = passwordProblem(body.password, user.email);
  if (problem) return json(env, { error: problem }, 400);
  // Opening the emailed link proves the inbox, so the email counts as confirmed. Every other sign-in ends.
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash = ?, reset_hash = NULL, reset_expires = NULL, verified_at = COALESCE(verified_at, ?), status = CASE WHEN status = 'pending' THEN 'off' ELSE status END WHERE id = ?")
      .bind(await hashPassword(String(body.password)), now, user.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
  ]);
  const session = await createSession(env, user.id, body.client, now);
  return json(env, { token: session, account: await accountView(env, user.id) });
}

async function authLogout(request, env) {
  const s = await sessionUser(env, request);
  if (s) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(s.tokenHash).run();
  return json(env, { ok: true });
}

async function account(request, env) {
  const s = await sessionUser(env, request);
  if (!s) return unauth(env);
  const { user } = s;

  if (request.method === 'DELETE') {
    const body = await readBody(request);
    if (!(await allow(env.DB, `delete:${user.id}`, 10, HOUR))) return tooMany(env);
    if (!(await checkPassword(String(body.password ?? ''), user.password_hash))) return json(env, { error: 'Wrong password.' }, 400);
    await env.DB.batch(
      ['wallets', 'user_state', 'sessions'].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(user.id)).concat(env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id)),
    );
    await forgetPositions(env, user.id);
    return json(env, { ok: true, deleted: true });
  }

  if (request.method === 'PUT') {
    let body;
    const stmts = [];
    let welcome = null;
    let removed = [];
    try {
      body = await readBody(request);
      if (body.wallets !== undefined) {
        const wallets = cleanWallets(body.wallets, { allowEmpty: true });
        const before = await walletsOf(env, user.id);
        checkWalletLimit(wallets, before, planOf(user));
        removed = removedAddresses(before, wallets);
        stmts.push(env.DB.prepare('DELETE FROM wallets WHERE user_id = ?').bind(user.id));
        for (const w of wallets) stmts.push(env.DB.prepare('INSERT INTO wallets (user_id, address, label) VALUES (?, ?, ?)').bind(user.id, w.address, w.label));
      }
      if (body.appSettings !== undefined) {
        stmts.push(env.DB.prepare('UPDATE users SET app_settings = ? WHERE id = ?').bind(JSON.stringify(cleanAppSettings(body.appSettings, appSettings(user))), user.id));
      }
      if (body.pro?.settings) {
        stmts.push(env.DB.prepare('UPDATE users SET settings = ? WHERE id = ?').bind(JSON.stringify(cleanSettings(body.pro.settings, userSettings(user))), user.id));
      }
      if (body.pro?.enabled === true && !['active', 'waitlist'].includes(user.status)) {
        if (!user.verified_at) return json(env, { error: 'Confirm your email first. We can send the link again.', code: 'unverified' }, 400);
        if (user.status === 'paused') {
          stmts.push(env.DB.prepare("UPDATE users SET status = 'active' WHERE id = ?").bind(user.id));
        } else {
          const status = (await seatsLeft(env)) > 0 ? 'active' : 'waitlist';
          stmts.push(env.DB.prepare('UPDATE users SET status = ?, pro_since = ? WHERE id = ?').bind(status, Date.now(), user.id));
          welcome = status;
        }
      }
      if (body.pro?.enabled === false && user.status !== 'off') stmts.push(env.DB.prepare("UPDATE users SET status = 'off' WHERE id = ?").bind(user.id));
      if (stmts.length) await env.DB.batch(stmts);
    } catch (e) {
      return json(env, { error: e.message, ...(e.code ? { code: e.code } : {}) }, 400);
    }
    if (removed.length) await forgetPositions(env, user.id, removed);
    if (welcome) {
      const fresh = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
      const wallets = (await env.DB.prepare('SELECT address, label FROM wallets WHERE user_id = ?').bind(user.id).all()).results;
      try {
        await sendEmail(env, { to: fresh.email, ...welcomeEmail({ status: welcome, wallets, links: await siteLinks(env, fresh), waitlistPos: welcome === 'waitlist' ? await waitlistPosition(env, fresh) : null }) });
      } catch (e) {
        console.log('welcome email failed', e.message);
      }
    }
  }
  return json(env, await accountView(env, user.id));
}

async function changePassword(request, env) {
  const s = await sessionUser(env, request);
  if (!s) return unauth(env);
  const body = await readBody(request);
  if (!(await allow(env.DB, `pw:${s.user.id}`, 10, HOUR))) return tooMany(env);
  if (!(await checkPassword(String(body.current ?? ''), s.user.password_hash))) return json(env, { error: 'Your current password is wrong.' }, 400);
  const problem = passwordProblem(body.password, s.user.email);
  if (problem) return json(env, { error: problem }, 400);
  // New password: every other device is signed out
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(await hashPassword(String(body.password)), s.user.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').bind(s.user.id, s.tokenHash),
  ]);
  return json(env, { ok: true });
}

async function resendVerify(request, env) {
  const s = await sessionUser(env, request);
  if (!s) return unauth(env);
  if (s.user.verified_at) return json(env, { ok: true, already: true });
  if (!(await allow(env.DB, `verify:${s.user.id}`, 3, HOUR))) return json(env, { error: 'We sent a few already. Check your spam folder, or try again in an hour.' }, 429);
  await sendVerify(env, s.user);
  return json(env, { ok: true });
}

async function accountTestEmail(request, env) {
  const s = await sessionUser(env, request);
  if (!s) return unauth(env);
  if (!s.user.verified_at) return json(env, { error: 'Confirm your email first.', code: 'unverified' }, 400);
  if (!(await allow(env.DB, `test:${s.user.id}`, 3, HOUR))) return json(env, { error: 'You can send 3 test emails an hour.' }, 429);
  await sendEmail(env, { to: s.user.email, ...testEmail(await siteLinks(env, s.user)) });
  return json(env, { ok: true });
}

async function route(request, env) {
  const url = new URL(request.url);
  const p = url.pathname;
  const m = request.method;
  try {
    if (p === '/api/auth/signup' && m === 'POST') return await authSignup(request, env);
    if (p === '/api/auth/login' && m === 'POST') return await authLogin(request, env);
    if (p === '/api/auth/logout' && m === 'POST') return await authLogout(request, env);
    if (p === '/api/auth/forgot' && m === 'POST') return await authForgot(request, env);
    if (p === '/api/auth/reset' && m === 'POST') return await authReset(request, env);
    if (p === '/api/account' && ['GET', 'PUT', 'DELETE'].includes(m)) return await account(request, env);
    if (p === '/api/account/password' && m === 'POST') return await changePassword(request, env);
    if (p === '/api/account/verify' && m === 'POST') return await resendVerify(request, env);
    if (p === '/api/account/test-email' && m === 'POST') return await accountTestEmail(request, env);
    if (p === '/api/ask' && m === 'POST') return await ask(request, env);
    if (p === '/api/rates' && m === 'GET') return await ratesApi(request, env, url);
    if (p === '/api/history' && m === 'GET') return await historyApi(request, env, url);
    if (p === '/api/optimizer' && m === 'POST') return await optimizerApi(request, env);
    if (p === '/api/signup' && m === 'POST') return await legacySignup(env);
    if (p === '/api/verify' && m === 'GET') return await verify(url, env);
    if (p === '/api/me' && ['GET', 'PUT', 'DELETE'].includes(m)) return await me(request, env);
    if (p === '/api/me/test' && m === 'POST') return await sendTest(request, env);
    if (p === '/api/pause') return await pause(request, url, env);
    if (p === '/api/health') {
      const s = (await kvGet(env.DB, 'stats'))?.v;
      return json(env, { ok: true, lastCheck: s?.at || null, users: s?.users ?? 0, failed: s?.failed || [] });
    }
    if (p === '/api/run' && env.ALLOW_MANUAL_RUN === 'yes') return json(env, await runMonitor(env, Number(url.searchParams.get('now')) || Date.now()));
    return json(env, { error: 'not found' }, 404);
  } catch (e) {
    if (e instanceof SyntaxError) return json(env, { error: 'Bad request.' }, 400);
    console.log('error', p, e.stack || e.message);
    return json(env, { error: 'Something went wrong. Please try again.' }, 500);
  }
}

export default {
  async fetch(request, env) {
    installFetchRewrite(env);
    const origin = request.headers.get('Origin') || '';
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env, origin) });
    return withCors(await route(request, env), env, origin);
  },

  async scheduled(_event, env, ctx) {
    installFetchRewrite(env);
    ctx.waitUntil(
      runMonitor(env).then(
        (s) => console.log('run', JSON.stringify(s)),
        (e) => console.log('run failed', e.stack || e.message),
      ),
    );
  },
};

