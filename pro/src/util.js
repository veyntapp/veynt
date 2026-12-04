// Small helpers: tokens, hashing, rate limits, D1 key-value cache, HTTP responses.

const enc = new TextEncoder();

export const isAddress = (s) => /^0x[0-9a-fA-F]{40}$/.test(String(s || '').trim());
export const isEmail = (s) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/.test(String(s || '').trim()) && String(s).length <= 254;

export function randomHex(bytes = 32) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function hmac(secret, msg) {
  if (!secret || secret.length < 32) throw new Error('TOKEN_SECRET is not set (needs 32+ characters)');
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/** Manage links are signed, not stored: "<userId>.<hmac(userId.nonce)>". Rotating the nonce revokes them all. */
export async function manageToken(env, user) {
  return `${user.id}.${await hmac(env.TOKEN_SECRET, `${user.id}.${user.manage_nonce}`)}`;
}

export async function userFromToken(env, token) {
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]{20,})$/.exec(String(token || ''));
  if (!m) return null;
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(Number(m[1])).first();
  if (!user) return null;
  const expected = await hmac(env.TOKEN_SECRET, `${user.id}.${user.manage_nonce}`);
  return safeEqual(expected, m[2]) ? user : null;
}

/** Fixed-window rate limit. Returns true if allowed. */
export async function allow(db, key, limit, windowMs, now = Date.now()) {
  const row = await db.prepare('SELECT n, reset_at FROM rate_limit WHERE k = ?').bind(key).first();
  if (!row || row.reset_at <= now) {
    await db.prepare('INSERT OR REPLACE INTO rate_limit (k, n, reset_at) VALUES (?, 1, ?)').bind(key, now + windowMs).run();
    return true;
  }
  if (row.n >= limit) return false;
  await db.prepare('UPDATE rate_limit SET n = n + 1 WHERE k = ?').bind(key).run();
  return true;
}

export async function kvGet(db, k) {
  const row = await db.prepare('SELECT v, at FROM kv WHERE k = ?').bind(k).first();
  return row ? { v: JSON.parse(row.v), at: row.at } : null;
}

export const kvPutStmt = (db, k, v, at = Date.now()) =>
  db.prepare('INSERT OR REPLACE INTO kv (k, v, at) VALUES (?, ?, ?)').bind(k, JSON.stringify(v), at);

/** CORS for veynt.app, the browser extension (Chrome/Edge/Firefox) and any extra origins set for tests. */
export function cors(env, origin = '') {
  const site = env.SITE_ORIGIN || 'https://veynt.app';
  const extra = String(env.ALLOW_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ok = origin === site || extra.includes(origin) || /^(chrome|moz)-extension:\/\/[a-z0-9-]{8,64}$/.test(origin);
  return {
    'Access-Control-Allow-Origin': ok ? origin : site,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, content-type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/** Adds CORS headers for the caller's origin to any response. */
export function withCors(res, env, origin) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(cors(env, origin))) out.headers.set(k, v);
  return out;
}

export const json = (_env, data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function htmlPage(title, body) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;background:#0b0f14;color:#e7edf5;font:16px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;display:grid;place-items:center;min-height:100vh}
main{max-width:520px;padding:32px;background:#121821;border:1px solid #222c39;border-radius:16px;margin:24px}h1{font-size:22px;margin:0 0 12px}a{color:#3ddc97}p{color:#c4cfdb}</style></head>
<body><main>${body}</main></body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  );
}

/** Your own RPC first (optional secret like RPC_ETHEREUM), then the public ones. */
export const rpcsFor = (env, chain) => [env[`RPC_${chain.id.toUpperCase()}`], ...chain.rpcs].filter(Boolean);
