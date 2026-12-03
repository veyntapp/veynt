// Minimal JSON-RPC client: read-only eth_call with timeout and RPC fallbacks.

let nextId = 1;

async function postJson(url, body, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('timed out');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run eth_call against each RPC in order until one answers.
 * @param {string[]} rpcs  RPC URLs, tried in order
 * @param {string} to      contract address
 * @param {string} data    0x-prefixed calldata
 * @returns {Promise<string>} 0x-prefixed return data
 */
export async function ethCall(rpcs, to, data, timeoutMs = 10000) {
  return (await ethCallFrom(rpcs, to, data, timeoutMs)).result;
}

/** Like ethCall, but also says which RPC answered. Never tries anything outside `rpcs`. */
export async function ethCallFrom(rpcs, to, data, timeoutMs = 10000) {
  if (!rpcs.length) throw new Error('no RPC configured');
  const errors = [];
  for (const url of rpcs) {
    try {
      const json = await postJson(
        url,
        { jsonrpc: '2.0', id: nextId++, method: 'eth_call', params: [{ to, data }, 'latest'] },
        timeoutMs,
      );
      if (json.error) throw new Error(json.error.message || 'RPC error');
      if (typeof json.result !== 'string') throw new Error('empty result');
      return { result: json.result, url };
    } catch (err) {
      errors.push(`${hostOf(url)}: ${err.message}`);
    }
  }
  throw new Error(errors.join('; '));
}

/** Host (and port) only: RPC links often carry a private API key in the path, which we never display. */
export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid URL';
  }
}

/** https anywhere, or plain http only for a node on this computer. */
export function isAllowedRpcUrl(url) {
  try {
    const u = new URL(String(url).trim());
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Which RPCs a chain may use.
 * - 'own':    Own RPC only is on. Only the user's RPC, never a public fallback (fails closed).
 * - 'custom': user's RPC first, public RPCs as backup.
 * - 'public': public RPCs only.
 */
export function rpcPlan(chain, settings) {
  const own = (settings.rpcOverrides?.[chain.id] || '').trim();
  if (settings.ownRpcOnly) return { mode: 'own', rpcs: own ? [own] : [], missing: !own };
  return own ? { mode: 'custom', rpcs: [own, ...chain.rpcs] } : { mode: 'public', rpcs: chain.rpcs };
}
