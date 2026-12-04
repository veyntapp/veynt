// Veynt calculator: reads Aave V3 and Spark positions straight from public blockchain nodes, in the browser.
// Uses the same tested code as the Veynt extension (js/veynt/*). No server, no tracking.

import { CHAINS, aaveStyleMarkets } from './veynt/chains.js';

const MARKETS = aaveStyleMarkets({ chainsEnabled: {} }); // Aave V3 on 5 chains + Spark on Ethereum
import { getPosition, isAddress } from './veynt/aave.js';
import { loadReserves, loadUserAssets } from './veynt/reserves.js';
import { buildModel, withLiquidationPrices, hfAfterMove, toReachTarget } from './veynt/risk.js';
import { session, updateNav, requireAccount } from './account.js';

const WARN_HF = 1.5;
const DANGER_HF = 1.2;
const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== '') node.append(c);
  return node;
}

const level = (hf) => (hf === null ? 'ok' : hf < DANGER_HF ? 'danger' : hf < WARN_HF ? 'warning' : 'ok');
const hfText = (hf) => (hf === null || hf === undefined ? '∞' : hf >= 100 ? '99+' : hf.toFixed(2));
const usd = (n) => (n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e4 ? `$${(n / 1e3).toFixed(1)}K` : `$${Math.round(n).toLocaleString('en-US')}`);
const price = (p) => (p >= 100 ? `$${Math.round(p).toLocaleString('en-US')}` : `$${p.toFixed(p >= 1 ? 2 : 4)}`);
const amt = (n) => (n >= 1000 ? Math.round(n).toLocaleString('en-US') : n >= 1 ? n.toLocaleString('en-US', { maximumFractionDigits: 3 }) : n.toPrecision(3));
const pct = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)}%`;

// ---------- Check a wallet ----------
const reserveCache = new Map();
const reservesFor = (c) => { // c is a market: { id, chain, pool, oracle }
  if (!reserveCache.has(c.id)) reserveCache.set(c.id, loadReserves(c, c.chain.rpcs).catch((e) => (reserveCache.delete(c.id), Promise.reject(e))));
  return reserveCache.get(c.id);
};

/** Checking a wallet needs a free Veynt account. The address stays in the link (#…), never sent to Veynt. */
function needsLogin(address) {
  if (session()) return false;
  const next = encodeURIComponent(`/calculator/#${address}`);
  const status = $('status');
  status.className = 'status gate';
  status.replaceChildren(
    'Checking a wallet needs a free Veynt account. ',
    el('a', { href: `/signup/?next=${next}`, text: 'Create one' }),
    ' or ',
    el('a', { href: `/login/?next=${next}`, text: 'log in' }),
    ', and you’ll come straight back here.',
  );
  $('results').replaceChildren();
  return true;
}

async function check(address) {
  if (needsLogin(address)) return;
  $('cta-dash').href = `/app/#w=${address}`;
  const btn = $('check-btn');
  const status = $('status');
  const results = $('results');
  btn.disabled = true;
  status.className = 'status';
  status.textContent = `Reading Aave and Spark on ${CHAINS.length} chains…`;
  results.replaceChildren();
  try {
    const settled = await Promise.allSettled(MARKETS.map((m) => getPosition(m, address, m.chain.rpcs)));
    const positions = [];
    const errors = [];
    await Promise.all(
      settled.map(async (r, i) => {
        const m = MARKETS[i];
        const c = m.chain;
        if (r.status === 'rejected') return errors.push(m.protocol === 'Aave V3' ? c.name : `${m.protocol} (${c.name})`);
        const { endpoint, ...data } = r.value;
        if (!(data.collateralUsd > 0.01 || data.debtUsd > 0.01)) return;
        const pos = { chain: c, market: m, ...data };
        try {
          const assets = await loadUserAssets(m, c.rpcs, address, await reservesFor(m));
          const model = buildModel(assets, data);
          pos.details = { assets: withLiquidationPrices(model, assets), model };
        } catch {
          pos.detailsError = true;
        }
        positions.push(pos);
      }),
    );
    positions.sort((a, b) => (a.healthFactor ?? Infinity) - (b.healthFactor ?? Infinity));
    errors.sort();
    status.textContent = positions.length
      ? `Found ${positions.length} position${positions.length > 1 ? 's' : ''}. Live data, read just now.`
      : errors.length === MARKETS.length
        ? ''
        : `No Aave or Spark positions found for this address${errors.length ? ' where we could check' : ''}.`;
    if (errors.length === MARKETS.length) {
      status.className = 'status err';
      status.textContent = 'Couldn’t reach the blockchain nodes right now. Please try again in a moment.';
    }
    for (const p of positions) results.append(positionCard(p));
    if (errors.length && errors.length < MARKETS.length) {
      results.append(el('p', { class: 'errs', text: `Couldn't reach ${errors.join(', ')} just now, so ${errors.length > 1 ? 'they weren’t' : 'it wasn’t'} checked. Try again in a moment.` }));
    }
    if (positions.length) {
      const share = el('p', { class: 'share' },
        el('button', {
          type: 'button',
          text: 'Copy a link to this check',
          onclick: async (e) => {
            try {
              await navigator.clipboard.writeText(location.href);
              e.target.textContent = 'Link copied';
            } catch {
              e.target.textContent = 'Copy the address bar to share';
            }
          },
        }),
      );
      results.append(share);
    }
  } finally {
    btn.disabled = false;
  }
}

function positionCard(p) {
  const hasDebt = p.healthFactor !== null;
  const lvl = level(p.healthFactor);
  const card = el('article', { class: 'pos', 'aria-label': `${p.chain.name} ${p.market.protocol} position` },
    el('div', { class: 'pos-top' },
      el('div', {},
        el('h2', { text: `${p.chain.name} · ${p.market.protocol}` }),
        el('p', { class: 'pos-sub', text: `Collateral ${usd(p.collateralUsd)} · Debt ${usd(p.debtUsd)}` }),
        el('p', { class: 'pos-sub' }, el('a', { href: p.market.app, target: '_blank', rel: 'noopener', text: `Open in ${p.market.protocol === 'Aave V3' ? 'Aave' : p.market.protocol} ↗` })),
      ),
      hasDebt
        ? el('div', { class: `hf ${lvl}`, title: 'Health factor: liquidation below 1.00' }, hfText(p.healthFactor), el('small', { text: lvl === 'ok' ? 'SAFE' : lvl === 'warning' ? 'WATCH' : 'DANGER' }))
        : el('div', { class: 'hf none', text: 'No debt' }),
    ),
  );
  if (!p.details) {
    card.append(el('p', { class: 'hint', text: 'Asset details are unavailable right now. The health factor above is live.' }));
    return card;
  }
  const { assets, model } = p.details;

  card.append(el('p', { class: 'sec-title', text: 'Assets' }));
  card.append(
    el('div', { class: 'assets' },
      assets.map((a) =>
        el('div', { class: 'asset' },
          el('div', { class: 'asset-head' }, el('span', { text: a.symbol }), el('span', { text: price(a.price) })),
          a.suppliedUsd > 0.01 ? el('div', { class: 'a-line', text: `Supplied ${amt(a.supplied)} · ${usd(a.suppliedUsd)}${a.collateral ? '' : ' · not collateral'}` }) : '',
          a.borrowedUsd > 0.01
            ? el('div', { class: 'a-line' }, `Borrowed ${amt(a.borrowed)} · ${usd(a.borrowedUsd)} · `, el('span', { class: a.borrowApy >= 15 ? 'rate-hot' : '', text: `${a.borrowApy.toFixed(1)}% APY` }))
            : '',
          a.liq
            ? el('div', { class: 'a-liq' }, `Liquidated if ${a.symbol} ${a.liq.direction === 'down' ? 'falls' : 'rises'} to `, el('strong', { text: price(a.liq.price) }), ` (${pct(a.liq.changePct)})${a.liq.othersMove ? ', if other prices hold' : ''}`)
            : '',
        ),
      ),
    ),
  );
  if (!(model.D > 0)) return card;

  // What-if
  const now = hfAfterMove(model, assets, 0);
  const label = el('span', { class: 'wi-val' });
  const out = el('p', { class: 'wi-result' });
  const slider = el('input', { type: 'range', min: '-70', max: '30', step: '5', value: '-20', 'aria-label': 'Crypto price change in percent' });
  const update = () => {
    const m = Number(slider.value);
    label.textContent = `${m > 0 ? '+' : m < 0 ? '−' : ''}${Math.abs(m)}%`;
    const hf = hfAfterMove(model, assets, m);
    const l = hf < 1 ? 'danger' : level(hf);
    out.replaceChildren('Health factor ', el('strong', { text: hfText(now) }), ' → ', el('strong', { class: `lvl-${l}`, text: hfText(hf) }), hf < 1 ? el('span', { class: 'lvl-danger', text: ' · liquidatable' }) : '');
  };
  slider.addEventListener('input', update);
  update();
  card.append(
    el('div', { class: 'whatif' },
      el('p', { class: 'sec-title' }, 'If crypto prices move ', label),
      slider,
      out,
      el('p', { class: 'hint', text: 'Moves every asset except stablecoins, which stay at $1.' }),
    ),
  );

  // Repay / add to reach a target
  const target = el('input', { type: 'number', min: '1.05', max: '10', step: '0.05', value: '1.5', 'aria-label': 'Target health factor' });
  const res = el('div', { class: 'target-out' });
  const updateTarget = () => {
    const t = Number(target.value);
    if (!(t > 1)) return res.replaceChildren(el('p', { class: 'hint', text: 'Enter a target above 1.00.' }));
    const r = toReachTarget(model, assets, t);
    if (!r) return res.replaceChildren();
    if (r.alreadyAbove) return res.replaceChildren(el('p', { class: 'a-line', text: `Already above ${t.toFixed(2)}.` }));
    res.replaceChildren(
      el('p', { class: 'a-line', text: r.repayCoveredByMainDebt ? `Repay ~${amt(r.repayAmount)} ${r.repaySymbol} (${usd(r.repayUsd)})` : `Repay ~${usd(r.repayUsd)} of debt` }),
      r.addAmount !== null ? el('p', { class: 'a-line', text: `or add ~${amt(r.addAmount)} ${r.addSymbol} (${usd(r.addUsd)})` }) : '',
    );
  };
  target.addEventListener('input', updateTarget);
  updateTarget();
  card.append(
    el('p', { class: 'sec-title target-row' }, 'To reach a health factor of ', target),
    res,
    el('p', { class: 'hint', text: 'Estimates at current prices. Not financial advice.' }),
  );
  return card;
}

// ---------- Plan a position ----------
const DEFAULT_LT = { ETH: 83, BTC: 78 };
const LLAMA_ID = { ETH: 'coingecko:ethereum', BTC: 'coingecko:bitcoin' };
const livePrice = {};

async function loadPrices() {
  try {
    const r = await fetch(`https://coins.llama.fi/prices/current/${Object.values(LLAMA_ID).join(',')}`);
    const j = await r.json();
    for (const [k, id] of Object.entries(LLAMA_ID)) if (typeof j.coins?.[id]?.price === 'number') livePrice[k] = j.coins[id].price;
  } catch {
    /* keep defaults */
  }
}

function plan() {
  const amount = Number($('p-amount').value);
  const p = Number($('p-price').value);
  const lt = Number($('p-lt').value) / 100;
  const debt = Number($('p-debt').value);
  const out = $('plan-out');
  const stat = (k, v, cls = '') => el('div', { class: 'stat' }, el('div', { class: 'k', text: k }), el('div', { class: `v ${cls}`, text: v }));
  if (!(amount > 0 && p > 0 && lt > 0)) return out.replaceChildren(el('p', { class: 'hint', text: 'Enter an amount, price and threshold above 0.' }));
  const weighted = amount * p * lt;
  if (!(debt > 0)) {
    return out.replaceChildren(
      stat('Health factor', '∞', 'lvl-ok'),
      stat('Borrow limit before liquidation', usd(weighted)),
      stat(`Borrow to stay at ${WARN_HF}`, usd(weighted / WARN_HF)),
    );
  }
  const hf = weighted / debt;
  const liq = debt / (amount * lt);
  const l = hf < 1 ? 'danger' : level(hf);
  out.replaceChildren(
    stat('Health factor', hfText(hf), `lvl-${l}`),
    stat('Liquidation price', hf < 1 ? 'Already liquidatable' : price(liq), `lvl-${l}`),
    stat('Price drop to liquidation', hf < 1 ? '—' : `${((1 - liq / p) * 100).toFixed(1)}%`),
    stat(`Max borrow to stay at ${WARN_HF}`, usd(weighted / WARN_HF)),
  );
}

function setAsset() {
  const a = $('p-asset').value;
  if (DEFAULT_LT[a]) $('p-lt').value = DEFAULT_LT[a];
  if (livePrice[a]) $('p-price').value = Math.round(livePrice[a]);
  $('p-price-note').textContent = livePrice[a]
    ? 'Price filled in from DefiLlama. Thresholds differ by asset and market, so check the exact value on app.aave.com.'
    : 'Thresholds differ by asset and market, so check the exact value on app.aave.com.';
  plan();
}

// ---------- Wire up ----------
$('check-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const address = $('addr').value.trim();
  if (!isAddress(address)) {
    $('status').className = 'status err';
    $('status').textContent = 'That doesn’t look like a wallet address (0x followed by 40 characters).';
    return;
  }
  // The address goes in the URL fragment (#), which browsers never send to the server.
  history.replaceState(null, '', `#${address}`);
  check(address);
});
for (const id of ['p-amount', 'p-price', 'p-lt', 'p-debt']) $(id).addEventListener('input', plan);
$('p-asset').addEventListener('change', setAsset);

// The page is for signed-in users: an expired or revoked session goes back to the login page.
requireAccount().catch(() => {});
updateNav();
plan();
loadPrices().then(setAsset);
const fromHash = decodeURIComponent(location.hash.slice(1));
if (isAddress(fromHash)) {
  $('addr').value = fromHash;
  check(fromHash);
}
