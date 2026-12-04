// Veynt account: sign-in session and API calls for veynt.app pages.
// The session token lives in this browser's localStorage and is sent as "Authorization: Bearer …" to api.veynt.app.

export const API = 'https://api.veynt.app';
const KEY = 'veynt.session';

export function session() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    return s && /^vs_[0-9a-f]{64}$/.test(s.token) ? s : null;
  } catch {
    return null;
  }
}

export function saveSession(token, email) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ token, email }));
  } catch {
    /* storage blocked: the session lasts for this page only */
  }
}

export function clearSession() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* nothing saved */
  }
}

/** Call the Veynt API. Throws an Error with .status and .code on failure; a 401 also ends the local session. */
export async function api(path, { method = 'GET', body, auth = true } = {}) {
  const s = session();
  let res;
  try {
    res = await fetch(API + path, {
      method,
      headers: { 'content-type': 'application/json', ...(auth && s ? { authorization: `Bearer ${s.token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    const e = new Error("Can't reach Veynt right now. Check your connection and try again.");
    e.status = 0;
    throw e;
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    if (res.status === 401 && auth && data?.code === 'auth') clearSession();
    const e = new Error(data?.error || `Something went wrong (HTTP ${res.status}).`);
    e.status = res.status;
    e.code = data?.code;
    throw e;
  }
  return data;
}

/** A same-site path to go to after signing in (never another site). */
export function nextPath(fallback = '/app/') {
  const n = new URLSearchParams(location.search).get('next') || '';
  return /^\/(?!\/)[\w\-./?=&#%,:]*$/.test(n) ? n : fallback;
}

export function loginUrl(next = location.pathname + location.search + location.hash) {
  return `/login/?next=${encodeURIComponent(next)}`;
}

/** The signed-in account, or a redirect to the login page. Network errors are thrown so the page can show them. */
export async function requireAccount() {
  if (!session()) {
    location.replace(loginUrl());
    return new Promise(() => {}); // the page is leaving
  }
  try {
    return await api('/api/account');
  } catch (e) {
    if (e.status === 401) {
      location.replace(loginUrl());
      return new Promise(() => {});
    }
    throw e;
  }
}

export async function logout(to = '/') {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    /* the local session is ended either way */
  }
  clearSession();
  location.href = to;
}

/** Point every "Log in" link in the page header at the dashboard once signed in. */
export function updateNav() {
  const s = session();
  for (const a of document.querySelectorAll('[data-nav-login]')) {
    if (s) {
      a.textContent = 'My account';
      a.href = '/app/#account';
    }
  }
}
