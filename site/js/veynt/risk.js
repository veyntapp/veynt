// Pure risk math on a position's assets (no Chrome APIs, unit-tested).
// Asset shape: { symbol, price, supplied, borrowed, suppliedUsd, borrowedUsd, collateral, ltPct, borrowApy }

const SECONDS_PER_YEAR = 31536000;

/** Aave rates are yearly rates in ray (1e27), compounded per second; this matches the APY the Aave app shows. */
export function apyFromRay(rateRay) {
  const r = Number(rateRay) / 1e27;
  return (Math.pow(1 + r / SECONDS_PER_YEAR, SECONDS_PER_YEAR) - 1) * 100;
}

/** Dollar- and euro-pegged assets, which "crypto prices move X%" scenarios leave unchanged. */
export const isStable = (symbol) => /USD|DAI|GHO|FRAX|EUR/i.test(symbol || '');

/**
 * Build the position's risk model.
 * k scales each asset's own liquidation threshold so the total matches Aave's weighted figure
 * from getUserAccountData. That keeps E-Mode positions (higher thresholds) accurate.
 */
export function buildModel(assets, account) {
  const raw = assets.reduce((s, a) => s + (a.collateral ? (a.suppliedUsd * a.ltPct) / 100 : 0), 0);
  const D = assets.reduce((s, a) => s + a.borrowedUsd, 0);
  const target = (account.collateralUsd * account.liquidationThresholdPct) / 100;
  const k = raw > 0 && target > 0 ? target / raw : 1;
  return { k, W: raw * k, D };
}

const effLt = (model, a) => (a.collateral ? (a.ltPct / 100) * model.k : 0);

/**
 * Price of one asset at which the position hits health factor 1.00, if only that asset's price moves.
 * Handles assets that are both supplied and borrowed. Returns null when that price alone can't liquidate.
 */
export function liquidationPrice(model, x) {
  if (!(model.D > 0)) return null;
  const lt = effLt(model, x);
  const wOther = model.W - x.supplied * x.price * lt;
  const dOther = model.D - x.borrowed * x.price;
  const denom = x.supplied * lt - x.borrowed;
  if (Math.abs(denom) < 1e-12) return null;
  const p = (dOther - wOther) / denom;
  if (!(p > 0) || !Number.isFinite(p)) return null;
  const direction = denom > 0 ? 'down' : 'up';
  if ((direction === 'down' && p >= x.price) || (direction === 'up' && p <= x.price)) return null;
  return { price: p, direction, changePct: (p / x.price - 1) * 100 };
}

/** Health factor if every non-stable asset moves by movePct (e.g. -20). */
export function hfAfterMove(model, assets, movePct) {
  const m = 1 + movePct / 100;
  let W = 0;
  let D = 0;
  for (const a of assets) {
    const f = isStable(a.symbol) ? 1 : m;
    W += a.suppliedUsd * f * effLt(model, a);
    D += a.borrowedUsd * f;
  }
  return D > 0 ? W / D : null;
}

/** How much to repay (of the largest debt) or add (of the largest collateral) to reach a target health factor. */
export function toReachTarget(model, assets, target) {
  if (!(model.D > 0) || !(target > 1)) return null;
  const mainDebt = [...assets].filter((a) => a.borrowedUsd > 0).sort((a, b) => b.borrowedUsd - a.borrowedUsd)[0];
  const mainColl = [...assets].filter((a) => a.collateral && a.suppliedUsd > 0).sort((a, b) => b.suppliedUsd - a.suppliedUsd)[0];
  const repayUsd = Math.max(0, model.D - model.W / target);
  const collLt = mainColl ? effLt(model, mainColl) : 0;
  const addUsd = collLt > 0 ? Math.max(0, (target * model.D - model.W) / collLt) : null;
  return {
    alreadyAbove: repayUsd === 0,
    repayUsd,
    repaySymbol: mainDebt?.symbol,
    repayAmount: mainDebt ? repayUsd / mainDebt.price : null,
    repayCoveredByMainDebt: mainDebt ? repayUsd <= mainDebt.borrowedUsd + 0.01 : false,
    addUsd,
    addSymbol: mainColl?.symbol,
    addAmount: addUsd !== null && mainColl ? addUsd / mainColl.price : null,
  };
}

/**
 * Add liquidation prices to each non-stable asset of a position.
 * Each price assumes every other price stays where it is. `othersMove` says when that matters: the position
 * holds another volatile collateral asset or volatile debt, so the real liquidation price depends on those too.
 */
export function withLiquidationPrices(model, assets) {
  const volatile = (a) => !isStable(a.symbol) && ((a.collateral && a.suppliedUsd > 0.01) || a.borrowedUsd > 0.01);
  return assets.map((a) => {
    if (isStable(a.symbol)) return { ...a, liq: null };
    const liq = liquidationPrice(model, a);
    return { ...a, liq: liq && { ...liq, othersMove: assets.some((o) => o !== a && volatile(o)) } };
  });
}

/** True when the per-asset thresholds were scaled to match the protocol's total (eMode and similar). */
export const thresholdsEstimated = (model) => !!model && Math.abs(model.k - 1) > 0.005;
