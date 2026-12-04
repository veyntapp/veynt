// Plans and what each one includes (entitlements). The server is the source of truth: it enforces these limits,
// and the account it returns carries `plan` and `entitlements`, so the site and the extension never hard-code them.
//
// Today there are two plans. Pro is the email alerts seat (status active or paused), free while it's in beta.
// Prices, tiers and billing are not decided yet (see VEYNT_IMPLEMENTATION_ROADMAP.md): when they are, add the new
// plans here and change planOf() to read the subscription. Features that aren't built yet are listed as false,
// so the matrix is complete and each one can be switched on per plan when it ships.

const BASE = {
  wallets: 2,
  dashboard: true, // web dashboard: Overview, Positions, Risk Center
  calculator: true,
  stressTest: true,
  browserAlerts: true, // desktop alerts from the extension, browser notifications from the dashboard
  emailAlerts: false, // 24/7 server-side checks with email
  predictiveAlerts: false, // time to liquidation, oracle gap, interest drift (needs emailAlerts)
  riskEventAlerts: false, // liquidation threshold / LTV cuts, paused or frozen markets (needs emailAlerts)
  rateHistory: true, // stored hourly borrow-rate history (7 and 30 day averages, sparklines)
  historyDays: 0, // days of stored health-factor, debt and interest history for your positions (sampled by the monitor)
  borrowOptimizer: false, // full comparison of other markets for what you borrow (Free sees how much could be saved)
  aiQuestionsPerDay: 5, // Veynt Intelligence: questions per user per rolling 24 hours
  telegram: false, // not built yet
  discord: false, // not built yet
  webhooks: false, // not built yet
  apiAccess: false, // not built yet
};

export const ENTITLEMENTS = {
  free: { ...BASE },
  pro: { ...BASE, wallets: 10, emailAlerts: true, predictiveAlerts: true, riskEventAlerts: true, historyDays: 90, borrowOptimizer: true, aiQuestionsPerDay: 25 },
};

export const PLAN_NAMES = { free: 'Free', pro: 'Pro' };

/** Which plan a user is on. Pro = an email alerts seat, active or paused (free during the beta). */
export const planOf = (user) => (['active', 'paused'].includes(user?.status) ? 'pro' : 'free');

/** The plan's entitlements, for the account response. */
export const entitlementsOf = (user) => ENTITLEMENTS[planOf(user)];

/** True when the user's plan includes a feature (or has a non-zero limit for it). */
export function can(user, feature) {
  const v = entitlementsOf(user)[feature];
  return typeof v === 'number' ? v > 0 : !!v;
}

/** The most wallets any plan allows: requests above this are refused outright. */
export const MAX_WALLETS = Math.max(...Object.values(ENTITLEMENTS).map((e) => e.wallets));
