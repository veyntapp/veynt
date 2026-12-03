// Accounts: password hashing, sessions and settings validation for veynt.app and the extension.
// Passwords are hashed with PBKDF2-SHA256 (100,000 rounds, the most Cloudflare Workers allow) and a random salt.
// Sessions are random tokens; only their SHA-256 is stored, so a database leak can't be used to sign in.

import { randomHex, sha256hex } from './util.js';
import { CHAINS } from '../../lib/chains.js';

const enc = new TextEncoder();
const ITERATIONS = 100000;
export const SESSION_DAYS = 60;
const DAY = 24 * 3600e3;

const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2-sha256$${ITERATIONS}$${toB64(salt)}$${toB64(await pbkdf2(password, salt, ITERATIONS))}`;
}

// Used for unknown emails so a login takes the same time whether or not the account exists
const DUMMY = 'pbkdf2-sha256$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

export async function checkPassword(password, stored) {
  const [alg, iter, salt, hash] = String(stored || DUMMY).split('$');
  if (alg !== 'pbkdf2-sha256') return false;
  const got = new Uint8Array(await pbkdf2(password, fromB64(salt), Number(iter)));
  const want = fromB64(hash);
  if (got.length !== want.length) return false;
  let r = 0;
  for (let i = 0; i < got.length; i++) r |= got[i] ^ want[i];
  return r === 0 && !!stored;
}

const COMMON = new Set(['password', 'password1', 'password123', '12345678', '123456789', '1234567890', 'qwerty123', 'qwertyuiop', '11111111', '00000000', 'iloveyou', 'abc12345', 'letmein1', 'welcome1', 'veynt123', 'bitcoin1', 'ethereum']);

/** A reason the password can't be used, or null. */
export function passwordProblem(password, email = '') {
  const p = String(password ?? '');
  if (p.length < 8) return 'Use at least 8 characters.';
  if (p.length > 200) return 'That password is too long (200 characters at most).';
  if (COMMON.has(p.toLowerCase()) || /^(.)\1+$/.test(p)) return 'That password is too easy to guess. Try a longer phrase.';
  if (email && p.toLowerCase() === String(email).toLowerCase()) return "Don't use your email as your password.";
  return null;
}

export async function createSession(env, userId, client = 'web', now = Date.now()) {
  const token = `vs_${randomHex(32)}`;
  await env.DB.prepare('INSERT INTO sessions (token_hash, user_id, client, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(await sha256hex(token), userId, client === 'extension' ? 'extension' : 'web', now, now, now + SESSION_DAYS * DAY)
    .run();
  return token;
}

/** The signed-in user for a request ("Authorization: Bearer vs_…"), or null. Sessions slide: use keeps them alive. */
export async function sessionUser(env, request, now = Date.now()) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!/^vs_[0-9a-f]{64}$/.test(token)) return null;
  const tokenHash = await sha256hex(token);
  const s = await env.DB.prepare('SELECT * FROM sessions WHERE token_hash = ?').bind(tokenHash).first();
  if (!s || s.expires_at <= now) return null;
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(s.user_id).first();
  if (!user) return null;
  if (now - s.last_seen_at > 3600e3) {
    await env.DB.prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?').bind(now, now + SESSION_DAYS * DAY, tokenHash).run();
  }
  return { user, tokenHash };
}

// ---- Dashboard and extension settings, synced through the account ----
// RPC links stay on each device (they can contain private API keys), as do notification choices.

export const APP_DEFAULTS = {
  warnHF: 1.5,
  dangerHF: 1.2,
  intervalMin: 5,
  depegEnabled: true,
  depegPct: 0.5,
  rateAlertsEnabled: true,
  rateMaxPct: 15,
  rateJumpPts: 5,
  chainsEnabled: Object.fromEntries(CHAINS.map((c) => [c.id, true])),
  sparkEnabled: true,
  morphoEnabled: false,
};

export const appSettings = (row) => {
  const s = JSON.parse(row.app_settings || '{}');
  return { ...APP_DEFAULTS, ...s, chainsEnabled: { ...APP_DEFAULTS.chainsEnabled, ...(s.chainsEnabled || {}) } };
};

export function cleanAppSettings(input, current = APP_DEFAULTS) {
  const s = { ...APP_DEFAULTS, ...current, chainsEnabled: { ...APP_DEFAULTS.chainsEnabled, ...(current.chainsEnabled || {}) } };
  if (!input || typeof input !== 'object') return s;
  const num = (k, min, max) => {
    if (input[k] === undefined) return;
    const v = Number(input[k]);
    if (!(v >= min && v <= max)) throw new Error(`${k} must be between ${min} and ${max}`);
    s[k] = v;
  };
  num('warnHF', 1.01, 5);
  num('dangerHF', 1.01, 5);
  num('depegPct', 0.1, 10);
  num('rateMaxPct', 1, 200);
  num('rateJumpPts', 0.5, 100);
  if (input.intervalMin !== undefined) {
    const v = Number(input.intervalMin);
    if (![1, 5, 10, 15, 30].includes(v)) throw new Error('intervalMin must be 1, 5, 10, 15 or 30');
    s.intervalMin = v;
  }
  for (const k of ['depegEnabled', 'rateAlertsEnabled', 'sparkEnabled', 'morphoEnabled']) if (input[k] !== undefined) s[k] = !!input[k];
  if (input.chainsEnabled && typeof input.chainsEnabled === 'object') {
    for (const c of CHAINS) if (input.chainsEnabled[c.id] !== undefined) s.chainsEnabled[c.id] = !!input.chainsEnabled[c.id];
  }
  if (!(s.dangerHF < s.warnHF)) throw new Error('Danger level must be below the warning level');
  if (!Object.values(s.chainsEnabled).some(Boolean)) throw new Error('Turn on at least one chain');
  return s;
}
