// History math (pure, unit-tested): borrow-rate statistics, interest paid so far, downsampling and sparklines.
// The server stores hourly samples (pro/src/history.js); the dashboard draws them. Shared so both agree.

export const HOUR = 3600e3;
export const DAY = 24 * HOUR;

const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

/**
 * Statistics for a borrow-rate series.
 * @param {Array<[number, number]>} points [time ms, APY %], any order
 * @param {number} now
 * Averages are over the samples inside each window. When the series is younger than a window, that average
 * covers only the time available and `partial` lists it, so the UI can say "since Dec 4".
 */
export function rateStats(points, now = Date.now()) {
  const pts = (points || []).filter((p) => Number.isFinite(p?.[0]) && Number.isFinite(p?.[1])).sort((a, b) => a[0] - b[0]);
  if (!pts.length) return null;
  const since = pts[0][0];
  const latest = pts[pts.length - 1][1];
  const within = (ms) => pts.filter(([t]) => t >= now - ms).map(([, v]) => v);
  const w30 = within(30 * DAY);
  const before24h = pts.filter(([t]) => t <= now - DAY).pop(); // last sample at least a day old
  const partial = [];
  for (const [k, ms] of [['avg24h', DAY], ['avg7d', 7 * DAY], ['avg30d', 30 * DAY]]) if (since > now - ms + HOUR) partial.push(k);
  return {
    latest,
    avg24h: mean(within(DAY)),
    avg7d: mean(within(7 * DAY)),
    avg30d: mean(w30),
    min30d: w30.length ? Math.min(...w30) : null,
    max30d: w30.length ? Math.max(...w30) : null,
    change24h: before24h ? latest - before24h[1] : null,
    since,
    samples: pts.length,
    partial,
  };
}

/**
 * Interest paid so far, estimated from hourly samples of a position's interest per day (USD/day).
 * Trapezoid sum over consecutive samples; a gap longer than `maxGapMs` (position closed, or no checks) adds nothing.
 * @param {Array<[number, number]>} points [time ms, USD per day]
 */
export function accruedInterest(points, maxGapMs = 3 * HOUR) {
  const pts = (points || []).filter((p) => Number.isFinite(p?.[0]) && Number.isFinite(p?.[1])).sort((a, b) => a[0] - b[0]);
  let usd = 0;
  for (let i = 1; i < pts.length; i++) {
    const dt = pts[i][0] - pts[i - 1][0];
    if (dt <= 0 || dt > maxGapMs) continue;
    usd += ((pts[i - 1][1] + pts[i][1]) / 2) * (dt / DAY);
  }
  return usd;
}

/**
 * Average consecutive points into at most `max` buckets of equal time, so a chart never ships thousands of points.
 * Each point is [time, ...values]; the bucket keeps its last time and the mean of each value (nulls skipped).
 */
export function downsample(points, max = 180) {
  const pts = (points || []).slice().sort((a, b) => a[0] - b[0]);
  if (pts.length <= max) return pts;
  const t0 = pts[0][0];
  const span = pts[pts.length - 1][0] - t0 || 1;
  const buckets = new Map();
  for (const p of pts) {
    const b = Math.min(max - 1, Math.floor(((p[0] - t0) / span) * max));
    (buckets.get(b) || buckets.set(b, []).get(b)).push(p);
  }
  return [...buckets.values()].map((g) => {
    const out = [g[g.length - 1][0]];
    for (let i = 1; i < g[0].length; i++) {
      const vs = g.map((p) => p[i]).filter((v) => v !== null && v !== undefined && Number.isFinite(v));
      out.push(vs.length ? mean(vs) : null);
    }
    return out;
  });
}

/**
 * SVG path for a sparkline of [time, value] points in a width x height box (y grows downward).
 * `floor`/`ceil` fix the vertical range (e.g. include 1.0 for health factors); otherwise it fits the data.
 */
export function sparkPath(points, width, height, { floor = null, ceil = null, pad = 2 } = {}) {
  const pts = (points || []).filter((p) => Number.isFinite(p?.[0]) && Number.isFinite(p?.[1]));
  if (pts.length < 2) return '';
  const t0 = pts[0][0];
  const t1 = pts[pts.length - 1][0];
  let lo = Math.min(...pts.map((p) => p[1]));
  let hi = Math.max(...pts.map((p) => p[1]));
  if (floor !== null) lo = Math.min(lo, floor);
  if (ceil !== null) hi = Math.max(hi, ceil);
  if (hi - lo < 1e-9) {
    hi += 0.5;
    lo -= 0.5;
  }
  const x = (t) => pad + ((t - t0) / (t1 - t0 || 1)) * (width - 2 * pad);
  const y = (v) => pad + (1 - (v - lo) / (hi - lo)) * (height - 2 * pad);
  return pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)} ${y(p[1]).toFixed(1)}`).join(' ');
}

/** Key for one borrowed asset's rate series: market id + asset address. */
export const rateKey = (marketId, asset) => `${marketId}:${String(asset).toLowerCase()}`;
