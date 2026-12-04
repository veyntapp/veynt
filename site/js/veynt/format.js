export const shortAddr = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function usd(n) {
  if (n === null || n === undefined) return '—';
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e4) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

export const hfText = (hf) => (hf === null || hf === undefined ? '∞' : hf >= 100 ? '99+' : hf.toFixed(2));

export function ago(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return `${Math.floor(s / 3600)} h ago`;
}

/** Where a position lives, e.g. "Base", "Spark · Ethereum", "Morpho cbBTC/USDC · Base". */
export function placeName(p) {
  if (!p.protocol || p.protocol === 'Aave V3') return p.chainName;
  if (p.protocol === 'Morpho') return `Morpho ${p.market} · ${p.chainName}`;
  return `${p.protocol} · ${p.chainName}`;
}

/** Debt as dollars, or in tokens when no dollar price is known. */
export const debtText = (p) => (p.debtUsd === null || p.debtUsd === undefined ? p.debtLabel || '—' : usd(p.debtUsd));

/** "Liquidated if WETH falls to $2,550 (−15.0%)", plus "if other prices hold" when other volatile assets matter. */
export function liqSentence(a, fmtPrice) {
  const move = `${a.liq.changePct > 0 ? '+' : '−'}${Math.abs(a.liq.changePct).toFixed(1)}%`;
  return `Liquidated if ${a.symbol} ${a.liq.direction === 'down' ? 'falls' : 'rises'} to ${fmtPrice(a.liq.price)} (${move})${a.liq.othersMove ? ', if other prices hold' : ''}`;
}
