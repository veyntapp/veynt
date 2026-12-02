// Veynt Pro (beta): API for veynt.app/pro and the 24/7 monitor (cron).

import { isAddress, isEmail, randomHex, sha256hex, manageToken, userFromToken, allow, kvGet, json, cors, htmlPage, esc } from './util.js';
import { sendEmail, verifyEmail, magicLinkEmail, welcomeEmail, testEmail } from './email.js';
import { runMonitor, siteLinks, userSettings, DEFAULT_SETTINGS } from './monitor.js';

const MAX_WALLETS = 5;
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

function cleanWallets(list) {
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
  if (!out.length) throw new Error('Add at least one wallet');
  if (out.length > MAX_WALLETS) throw new Error(`The beta watches up to ${MAX_WALLETS} wallets`);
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

async function signup(request, env) {
  const body = await readBody(request);
  const email = String(body.email || '').trim().toLowerCase();
  if (!isEmail(email)) return json(env, { error: 'Enter a valid email address' }, 400);
  if (!body.agree) return json(env, { error: 'Please accept the beta terms' }, 400);
  let wallets;
  let settings;
  try {
    wallets = cleanWallets(body.wallets);
    settings = cleanSettings(body.settings);
  } catch (e) {
    return json(env, { error: e.message }, 400);
  }
  const now = Date.now();
  if (!(await allow(env.DB, `ip:${await ipKey(request)}`, 10, 3600e3, now))) return json(env, { error: 'Too many requests. Try again later.' }, 429);
  if (!(await allow(env.DB, `email:${await sha256hex(email)}`, 3, 3600e3, now))) return json(env, { ok: true }); // quiet: don't reveal anything

  const existing = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  if (existing && existing.status !== 'pending') {
    // Already signed up: email them their manage link instead of changing anything
    await sendEmail(env, { to: email, ...magicLinkEmail((await siteLinks(env, existing)).manage) });
    return json(env, { ok: true });
  }
  const token = randomHex(32);
  const verifyHash = await sha256hex(token);
  let userId;
  if (existing) {
    userId = existing.id;
    await env.DB.prepare('UPDATE users SET settings = ?, verify_hash = ?, verify_expires = ? WHERE id = ?')
      .bind(JSON.stringify(settings), verifyHash, now + DAY, userId)
      .run();
  } else {
    const r = await env.DB.prepare(
      "INSERT INTO users (email, status, settings, verify_hash, verify_expires, manage_nonce, created_at) VALUES (?, 'pending', ?, ?, ?, ?, ?)",
    )
      .bind(email, JSON.stringify(settings), verifyHash, now + DAY, randomHex(16), now)
      .run();
    userId = r.meta.last_row_id;
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM wallets WHERE user_id = ?').bind(userId),
    ...wallets.map((w) => env.DB.prepare('INSERT INTO wallets (user_id, address, label) VALUES (?, ?, ?)').bind(userId, w.address, w.label)),
  ]);
  const api = env.API_ORIGIN || 'https://api.veynt.app';
  await sendEmail(env, { to: email, ...verifyEmail(`${api}/api/verify?t=${token}`) });
  return json(env, { ok: true });
}

async function verify(url, env) {
  const token = url.searchParams.get('t') || '';
  if (!/^[0-9a-f]{64}$/.test(token)) return htmlPage('Link not valid', '<h1>That link isn’t valid</h1><p>Sign up again at <a href="https://veynt.app/pro/">veynt.app/pro</a>.</p>');
  const user = await env.DB.prepare('SELECT * FROM users WHERE verify_hash = ?').bind(await sha256hex(token)).first();
  if (!user || user.verify_expires < Date.now()) {
    return htmlPage('Link expired', '<h1>That link has expired</h1><p>Confirmation links work for 24 hours. Sign up again at <a href="https://veynt.app/pro/">veynt.app/pro</a>.</p>');
  }
  const now = Date.now();
  const max = Number(env.BETA_MAX_USERS || 100);
  const active = (await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE status IN ('active','paused')").first()).n;
  const status = active < max ? 'active' : 'waitlist';
  await env.DB.prepare('UPDATE users SET status = ?, verified_at = ?, verify_hash = NULL, verify_expires = NULL WHERE id = ?').bind(status, now, user.id).run();
  const updated = { ...user, status, verified_at: now };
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
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE status = 'waitlist' AND verified_at <= ?").bind(user.verified_at).first()).n;
}

async function me(request, env) {
  const auth = request.headers.get('authorization') || '';
  const user = await userFromToken(env, auth.replace(/^Bearer\s+/i, ''));
  if (!user || user.status === 'pending') return json(env, { error: 'This link is no longer valid. Sign up again to get a new one.' }, 401);

  if (request.method === 'DELETE') {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM wallets WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM user_state WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id),
    ]);
    return json(env, { ok: true, deleted: true });
  }

  if (request.method === 'PUT') {
    let body;
    try {
      body = await readBody(request);
      const settings = cleanSettings(body.settings || {}, userSettings(user));
      const stmts = [env.DB.prepare('UPDATE users SET settings = ? WHERE id = ?').bind(JSON.stringify(settings), user.id)];
      if (body.wallets) {
        const wallets = cleanWallets(body.wallets);
        stmts.push(env.DB.prepare('DELETE FROM wallets WHERE user_id = ?').bind(user.id));
        for (const w of wallets) stmts.push(env.DB.prepare('INSERT INTO wallets (user_id, address, label) VALUES (?, ?, ?)').bind(user.id, w.address, w.label));
      }
      if (body.status === 'paused' && user.status === 'active') stmts.push(env.DB.prepare("UPDATE users SET status = 'paused' WHERE id = ?").bind(user.id));
      if (body.status === 'active' && user.status === 'paused') stmts.push(env.DB.prepare("UPDATE users SET status = 'active' WHERE id = ?").bind(user.id));
      await env.DB.batch(stmts);
    } catch (e) {
      return json(env, { error: e.message }, 400);
    }
  }

  const fresh = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
  const wallets = (await env.DB.prepare('SELECT address, label FROM wallets WHERE user_id = ?').bind(user.id).all()).results;
  const stats = (await kvGet(env.DB, 'stats'))?.v;
  return json(env, {
    email: fresh.email,
    status: fresh.status,
    waitlistPosition: fresh.status === 'waitlist' ? await waitlistPosition(env, fresh) : null,
    wallets,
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

export default {
  async fetch(request, env) {
    installFetchRewrite(env);
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
    try {
      if (url.pathname === '/api/signup' && request.method === 'POST') return await signup(request, env);
      if (url.pathname === '/api/verify' && request.method === 'GET') return await verify(url, env);
      if (url.pathname === '/api/me' && ['GET', 'PUT', 'DELETE'].includes(request.method)) return await me(request, env);
      if (url.pathname === '/api/me/test' && request.method === 'POST') return await sendTest(request, env);
      if (url.pathname === '/api/pause') return await pause(request, url, env);
      if (url.pathname === '/api/health') {
        const s = (await kvGet(env.DB, 'stats'))?.v;
        return json(env, { ok: true, lastCheck: s?.at || null, users: s?.users ?? 0, failed: s?.failed || [] });
      }
      if (url.pathname === '/api/run' && env.ALLOW_MANUAL_RUN === 'yes') return json(env, await runMonitor(env, Number(url.searchParams.get('now')) || Date.now()));
      return json(env, { error: 'not found' }, 404);
    } catch (e) {
      console.log('error', url.pathname, e.stack || e.message);
      return json(env, { error: 'Something went wrong. Please try again.' }, 500);
    }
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

