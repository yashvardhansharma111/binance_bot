/**
 * "Unprotected" open positions: spot positions the bot manages that have no working
 * stop-loss — either no stop price at all, or the account's stop-loss setting is OFF.
 * These are where the big unrealised losses sit (Dec 2026: 326 open, 315 without a stop).
 *
 * The user decides what to do on the dashboard: add a protection stop (sell if the price
 * falls X% more — enforced even with the stop-loss setting off or the bot stopped), or keep
 * holding. Nothing here sells or changes a position on its own.
 *
 * Relative imports only — the bot process may use this file.
 */
import Trade from './models/Trade.js';
import BotSettings from './models/BotSettings.js';

export const PROTECT_CHOICES = [5, 10, 15, 20];     // % below the current price
export const SNOOZE_DAYS = 7;

// All Binance spot prices in one request, shared for 30 s.
let priceCache = { at: 0, map: {} };
export async function spotPrices() {
  if (Date.now() - priceCache.at < 30_000) return priceCache.map;
  const res = await fetch('https://api.binance.com/api/v3/ticker/price', { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Binance prices HTTP ${res.status}`);
  const map = Object.fromEntries((await res.json()).map(p => [p.symbol, Number(p.price)]));
  priceCache = { at: Date.now(), map };
  return map;
}

/** Bot-managed open spot BUY positions (manual trades and Smart Auto trades excluded). */
export const managedOpenQuery = (userId, scope = {}) => ({
  userId, status: 'open', side: 'BUY', market: { $ne: 'futures' },
  source: { $ne: 'manual' }, strategy: { $ne: 'smart-trend' }, forceStop: { $ne: true }, ...scope,
});

/** Is this position without a working stop, given the account's stop-loss setting? */
export function isUnprotected(trade, useStopLoss) {
  if (trade.forceStop) return false;
  return useStopLoss === false || !(trade.stopLoss > 0);
}

/**
 * Unprotected positions of one user, valued at `prices` ({ SYMBOL: price }).
 * Returns { count, invested, value, unrealised, pct, items } — items sorted worst first.
 */
export async function unprotectedFor(userId, scope, prices) {
  const [settings, open] = await Promise.all([
    BotSettings.findOne({ userId }).select('useStopLoss protectSnoozeUntil').lean(),
    Trade.find(managedOpenQuery(userId, scope)).lean(),
  ]);
  const useSL = settings?.useStopLoss;
  const items = open.filter(t => isUnprotected(t, useSL)).map(t => {
    const now = prices[t.symbol] || null;
    const value = now ? now * t.qty : t.total;
    const invested = t.total || t.price * t.qty;
    return {
      id: String(t._id), symbol: t.symbol, entry: t.price, now, qty: t.qty, invested,
      unrealised: value - invested, pct: invested ? ((value - invested) / invested) * 100 : 0,
      ageDays: Math.round((Date.now() - new Date(t.createdAt).getTime()) / 86_400_000),
    };
  }).sort((a, b) => a.unrealised - b.unrealised);
  const invested = items.reduce((s, i) => s + i.invested, 0);
  const unrealised = items.reduce((s, i) => s + i.unrealised, 0);
  return {
    count: items.length, invested, unrealised, pct: invested ? (unrealised / invested) * 100 : 0,
    items, stopLossSettingOff: useSL === false, snoozedUntil: settings?.protectSnoozeUntil || null,
  };
}
