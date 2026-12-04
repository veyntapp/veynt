// Home page preview: check one public address without an account. Runs entirely in this browser with the same
// code as the dashboard (js/veynt/). The address goes to public blockchain nodes only, never to Veynt, and
// nothing is saved. Aave V3 and Spark only: Morpho needs Morpho's API, which stays opt-in for account holders.

import { runChecks } from './veynt/check.js';
import { DEFAULT_SETTINGS, FREE_WALLETS } from './veynt/store.js';
import { isAddress } from './veynt/aave.js';
import { portfolioSummary } from './veynt/portfolio.js';
import { usd, hfText } from './veynt/format.js';
import { session } from './account.js';

const $ = (id) => document.getElementById(id);
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== '' && c !== false) node.append(c);
  return node;
}

const SETTINGS = { ...DEFAULT_SETTINGS, depegEnabled: false, rateAlertsEnabled: false, morphoEnabled: false, ownRpcOnly: false, rpcOverrides: {} };
const LEVEL = { ok: 'Safe', warning: 'Watch', danger: 'Danger' };
const form = $('preview-form');
const out = $('preview-out');
const btn = form.querySelector('button');
let busy = false;

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy) return;
  const address = $('pv-addr').value.trim();
  if (!isAddress(address)) return show(el('p', { class: 'pv-msg err', text: 'That doesn’t look like a wallet address (0x followed by 40 characters).' }));
  busy = true;
  btn.disabled = true;
  btn.textContent = 'Checking…';
  show(el('p', { class: 'pv-msg', text: 'Reading Aave and Spark on 5 chains…' }));
  try {
    const { results } = await runChecks({ settings: SETTINGS, wallets: [{ address }] });
    render(address, results);
  } catch {
    show(el('p', { class: 'pv-msg err', text: 'Couldn’t check this wallet right now. Try again in a moment.' }));
  } finally {
    busy = false;
    btn.disabled = false;
    btn.textContent = 'Preview';
  }
});

function show(node) {
  out.replaceChildren(node);
}

function render(address, results) {
  const w = results.wallets[0];
  const positions = w.positions.map((p) => ({ ...p, wallet: { address } }));
  const s = portfolioSummary(positions);
  const signedIn = !!session();
  const next = `/app/#w=${address}`;
  const cta = signedIn
    ? el('a', { class: 'btn btn-primary', href: next, text: 'Add it to my dashboard' })
    : el('a', { class: 'btn btn-primary', href: `/signup/?next=${encodeURIComponent(next)}`, text: 'Create a free account to keep watching it' });
  const failed = w.errors.length ? el('p', { class: 'pv-msg warn', text: `Couldn’t reach ${w.errors.map((e) => e.chainName).join(', ')}, so ${w.errors.length > 1 ? 'they’re' : 'it’s'} not included.` }) : '';
  if (!positions.length) {
    return show(
      el('div', { class: 'pv-card' },
        el('p', { class: 'pv-msg', text: 'No Aave V3 or Spark positions found for this address.' }),
        el('p', { class: 'pv-small', text: 'Borrowing on Morpho? Veynt reads Morpho for account holders who turn it on, since finding your markets uses Morpho’s API.' }),
        failed,
        el('div', { class: 'pv-cta' }, cta),
      ),
    );
  }
  const chains = [...new Set(positions.map((p) => p.chainName))];
  const low = s.lowest;
  const stat = (k, v, cls = '', sub = '') => el('div', { class: `pv-stat ${cls}` }, el('div', { class: 'k', text: k }), el('div', { class: 'v', text: v }), sub ? el('div', { class: 's', text: sub }) : '');
  show(
    el('div', { class: 'pv-card' },
      el('div', { class: 'pv-stats' },
        stat('Collateral', usd(s.collateralUsd)),
        stat('Debt', usd(s.debtUsd)),
        low ? stat('Lowest health factor', `${hfText(low.healthFactor)} · ${LEVEL[low.level]}`, `lvl-${low.level}`) : stat('Lowest health factor', 'No debt'),
        stat('Positions', String(positions.length), '', `on ${chains.join(', ')}`),
      ),
      failed,
      el('div', { class: 'pv-locked', 'aria-label': 'Included with a free account' },
        el('p', { class: 'pv-small strong', text: 'With a free account you also get:' }),
        el('ul', {},
          el('li', { text: 'Every position, with liquidation prices and borrowing cost' }),
          el('li', { text: 'Stress tests: what happens if ETH or BTC drops' }),
          el('li', { text: 'Alerts in Chrome, and 24/7 email alerts with Pro' }),
        ),
      ),
      el('div', { class: 'pv-cta' }, cta),
      el('p', { class: 'pv-small', text: `Preview only: nothing is saved. Free accounts watch ${FREE_WALLETS} wallets.` }),
    ),
  );
}
