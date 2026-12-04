// Borrow Optimizer data (POST /api/optimizer). The client sends the assets it borrows and the collateral behind
// them (markets and token contracts, never a wallet address). The server answers with the matching public market
// data: Aave V3 and Spark reserves on every chain (read on-chain, cached 15 minutes), Morpho markets from Morpho's
// public registry on the same chain (list cached 6 hours, live state read on-chain), and 7-day rate averages from
// the stored history. The comparison itself runs in lib/optimizer.js, in the browser and for Ask Veynt.

import { aaveStyleMarkets, CHAINS, chainById } from '../../lib/chains.js';
import { loadMarketCatalogue } from '../../lib/reserves.js';
import { fetchListedMorphoMarkets, loadMorphoMarketStates } from '../../lib/morpho.js';
import { getTokenUsdPrices } from '../../lib/prices.js';
import { assetFamily } from '../../lib/optimizer.js';
import { DAY, rateKey } from '../../lib/history.js';
import { kvGet, kvPutStmt, json, rpcsFor, allow, isAddress } from './util.js';
import { sessionUser } from './auth.js';

const AAVE_TTL = 15 * 60e3;
const MORPHO_LIST_TTL = 6 * 3600e3;
const MORPHO_STATE_TTL = 15 * 60e3;
const MAX_MORPHO_PER_CHAIN = 30;

/** Every Aave V3 and Spark reserve, borrow side. Cached 15 minutes; a market that can't be read keeps its last copy. */
export async function aaveCatalogue(env, now = Date.now()) {
  const cached = await kvGet(env.DB, 'opt:aave');
  if (cached && now - cached.at < AAVE_TTL) return cached.v;
  const old = cached?.v || { rows: [], failed: [] };
  const rows = [];
  const failed = [];
  await Promise.all(
    aaveStyleMarkets({ chainsEnabled: {} }).map(async (m) => {
      try {
        rows.push(...(await loadMarketCatalogue(m, rpcsFor(env, m.chain))));
      } catch (e) {
        console.log('catalogue failed', m.id, e.message);
        failed.push(m.id);
        rows.push(...old.rows.filter((r) => r.market === m.id));
      }
    }),
  );
  const v = { rows, failed, at: now };
  if (rows.length) await kvPutStmt(env.DB, 'opt:aave', v, now).run();
  return v;
}

async function morphoListed(env, chain, now) {
  const k = `opt:morl:${chain.id}`;
  const cached = await kvGet(env.DB, k);
  if (cached && now - cached.at < MORPHO_LIST_TTL) return cached.v;
  try {
    const list = (await fetchListedMorphoMarkets(chain.chainId)).map((m) => [m.id, m.loanToken, m.collateralToken]);
    await kvPutStmt(env.DB, k, list, now).run();
    return list;
  } catch (e) {
    console.log('morpho list failed', chain.id, e.message);
    if (cached) return cached.v;
    throw e;
  }
}

async function morphoStates(env, chain, ids, now) {
  const k = `opt:mors:${chain.id}`;
  const cache = (await kvGet(env.DB, k))?.v || {};
  const stale = ids.filter((id) => !(cache[id] && now - cache[id].at < MORPHO_STATE_TTL));
  if (stale.length) {
    const rows = await loadMorphoMarketStates(chain, rpcsFor(env, chain), stale, getTokenUsdPrices);
    for (const r of rows) cache[r.marketId] = { at: now, r };
    for (const id of Object.keys(cache)) if (now - cache[id].at > DAY) delete cache[id];
    await kvPutStmt(env.DB, k, cache, now).run();
  }
  return ids.map((id) => cache[id]?.r).filter(Boolean);
}

/** 7-day average borrow APY per market:asset from the stored hourly samples ({} before the migration). */
async function averages(env, keys, now) {
  const out = {};
  const list = [...new Set(keys)];
  try {
    for (let i = 0; i < list.length; i += 90) {
      const part = list.slice(i, i + 90);
      const q = `SELECT market || ':' || asset AS k, avg(borrow_apy) AS a, count(*) AS n FROM rate_samples WHERE at >= ? AND market || ':' || asset IN (${part.map(() => '?').join(',')}) GROUP BY market, asset`;
      for (const r of (await env.DB.prepare(q).bind(now - 7 * DAY, ...part).all()).results) if (r.n >= 24 && r.a !== null) out[r.k] = r.a;
    }
  } catch (e) {
    if (!/no such table/i.test(e.message)) console.log('averages failed', e.message);
  }
  return out;
}

/** Check and normalise the request body (optimizerRequest() output). Throws with a message for the user. */
export function cleanPairs(body) {
  const pairs = Array.isArray(body?.pairs) ? body.pairs : null;
  if (!pairs || !pairs.length) throw new Error('Nothing to compare: add pairs.');
  if (pairs.length > 20) throw new Error('At most 20 borrowed assets at a time.');
  const sym = (s) => String(s || '').slice(0, 20);
  return pairs.map((p) => {
    const market = String(p.market || '').toLowerCase();
    const chain = String(p.chain || '').toLowerCase();
    if (!/^[a-z0-9-]{2,40}$/.test(market) || !chainById(chain)) throw new Error('Unknown market or chain.');
    if (!isAddress(p.loan)) throw new Error('Bad loan token.');
    const collateral = (Array.isArray(p.collateral) ? p.collateral : []).slice(0, 8);
    if (collateral.some((c) => !isAddress(c?.asset))) throw new Error('Bad collateral token.');
    return { market, chain, loan: p.loan.toLowerCase(), loanSymbol: sym(p.loanSymbol), collateral: collateral.map((c) => ({ asset: c.asset.toLowerCase(), symbol: sym(c.symbol) })) };
  });
}

/** The catalogue for some pairs: the rows lib/optimizer.js compareBorrows() needs, and nothing else. */
export async function catalogueFor(env, pairs, now = Date.now()) {
  const families = new Set();
  const addrs = new Set();
  for (const p of pairs) {
    families.add(assetFamily(p.loanSymbol));
    addrs.add(p.loan);
    for (const c of p.collateral) {
      families.add(assetFamily(c.symbol));
      addrs.add(c.asset);
    }
  }
  const aave = await aaveCatalogue(env, now);
  const aaveRows = aave.rows.filter((r) => families.has(assetFamily(r.symbol)) || addrs.has(r.asset));

  const morpho = [];
  const failed = [...aave.failed];
  const byChain = new Map();
  for (const p of pairs) (byChain.get(p.chain) || byChain.set(p.chain, []).get(p.chain)).push(p);
  await Promise.all(
    [...byChain].map(async ([chainId, ps]) => {
      const chain = CHAINS.find((c) => c.id === chainId);
      if (!chain?.morpho) return;
      try {
        const listed = await morphoListed(env, chain, now);
        const ids = new Set();
        for (const p of ps) {
          const colls = new Set(p.collateral.map((c) => c.asset));
          for (const [id, loan, coll] of listed) if (loan === p.loan && colls.has(coll)) ids.add(id);
        }
        morpho.push(...(await morphoStates(env, chain, [...ids].slice(0, MAX_MORPHO_PER_CHAIN), now)));
      } catch (e) {
        console.log('morpho candidates failed', chainId, e.message);
        failed.push(`morpho-${chainId}`);
      }
    }),
  );
  const keys = [...aaveRows.filter((r) => r.canBorrow), ...morpho].map((r) => rateKey(r.market, r.asset)).concat(pairs.map((p) => rateKey(p.market, p.loan)));
  return { at: now, aaveAt: aave.at, aave: aaveRows, morpho, averages: await averages(env, keys, now), failed };
}

/** POST /api/optimizer (any signed-in user; the Free plan shows a summary, Pro the full comparison). */
export async function optimizerApi(request, env) {
  const s = await sessionUser(env, request);
  if (!s) return json(env, { error: 'Log in again to continue.', code: 'auth' }, 401);
  if (!(await allow(env.DB, `opt:${s.user.id}`, 60, 3600e3))) return json(env, { error: 'Too many comparisons. Try again in a few minutes.', code: 'rate_limited' }, 429);
  let pairs;
  try {
    pairs = cleanPairs(await request.json().catch(() => null));
  } catch (e) {
    return json(env, { error: e.message }, 400);
  }
  return json(env, await catalogueFor(env, pairs));
}
