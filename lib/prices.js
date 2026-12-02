// Stablecoin prices from DefiLlama's free coins API (no key needed).

export const STABLES = [
  { key: 'coingecko:tether', symbol: 'USDT' },
  { key: 'coingecko:usd-coin', symbol: 'USDC' },
  { key: 'coingecko:dai', symbol: 'DAI' },
  { key: 'coingecko:ethena-usde', symbol: 'USDe' },
  { key: 'coingecko:usds', symbol: 'USDS' },
];

export async function getStablePrices(timeoutMs = 10000) {
  const url = `https://coins.llama.fi/prices/current/${STABLES.map((s) => s.key).join(',')}?searchWidth=4h`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    return STABLES.map((s) => {
      const c = json.coins?.[s.key];
      return { symbol: s.symbol, price: typeof c?.price === 'number' ? c.price : null };
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * USD prices for tokens by chain and contract address, e.g. "base:0x8335…".
 * Only token addresses are sent, never a wallet address. Returns a Map of lowercase key -> price.
 */
export async function getTokenUsdPrices(keys, timeoutMs = 10000) {
  const uniq = [...new Set(keys.map((k) => k.toLowerCase()))];
  const out = new Map();
  if (!uniq.length) return out;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`https://coins.llama.fi/prices/current/${uniq.join(',')}?searchWidth=4h`, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    for (const [k, v] of Object.entries(json.coins || {})) if (typeof v?.price === 'number') out.set(k.toLowerCase(), v.price);
    return out;
  } finally {
    clearTimeout(timer);
  }
}
