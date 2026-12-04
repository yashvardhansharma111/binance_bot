/**
 * Smart Auto — "let the AI handle it".
 *
 * The user picks only a risk level and how much money the bot may use. The
 * bot then runs a daily trend-following strategy on large, liquid coins:
 *
 *   BUY  when, on the last CLOSED daily candle,
 *          close > highest high of the 20 days before it   (breakout)
 *          EMA20 > EMA50                                     (coin in an uptrend)
 *          BTC close > BTC EMA100                            (whole market in an uptrend)
 *   STOP entry − 2 × ATR(14), then a trailing stop: highest high since entry − 3 × ATR.
 *        It only moves up. No fixed take-profit — the trail lets winners run.
 *   SIZE a stop-out loses at most riskPct% of the amount given to the bot.
 *   Max 4 coins open. Spot only. In a falling market it stays out.
 *
 * Backtest (scripts/backtest/smart-trend.mjs, spot, fees + slippage):
 *   Nov 2024–Nov 2026 (coins −41%):  safe +2.4% / balanced +4.3% / aggressive +3.1%, max drawdown 5–14%
 *   Nov 2020–Nov 2024 (coins +3039%): safe +58% / balanced +137% / aggressive +240%, max drawdown 8–23%
 * Past results — not a promise.
 *
 * Pure functions only: no I/O and no `@/` imports (the bot process uses this file).
 */

export const SMART_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT'];

export const SMART_RULES = Object.freeze({
  breakout: 20, emaFast: 20, emaSlow: 50, regimeEma: 100, atrPeriod: 14,
  atrStop: 2, atrTrail: 3, maxOpen: 4,
  chaseAtr: 0.5,          // skip if price already ran > 0.5 × ATR above the signal close
});

export const SMART_PROFILES = Object.freeze({
  safe:       { riskPct: 0.5 },
  balanced:   { riskPct: 1 },
  aggressive: { riskPct: 1.5 },
});
export const SMART_RISKS = Object.keys(SMART_PROFILES);
export const SMART_MIN_CAPITAL = 200;   // below this most positions would be under Binance's $10 minimum
export const MIN_ORDER_USDT = 10;
export const DAY_MS = 86_400_000;

const plain = (s) => (s && typeof s.toObject === 'function' ? s.toObject() : (s || {}));
const r2 = (n) => Math.round(n * 100) / 100;

export function smartOn(settings) {
  return plain(settings).smart?.enabled === true;
}

export function smartProfile(settings) {
  return SMART_PROFILES[plain(settings).smart?.risk] || SMART_PROFILES.balanced;
}

/** Candles whose day has finished (Binance returns the forming candle last). */
export function closedDaily(candles, now = Date.now()) {
  return candles.filter(c => c.t + DAY_MS <= now);
}

/** EMA seeded with the SMA of the first `p` values (same as the backtester). */
export function emaSeries(values, p) {
  const k = 2 / (p + 1), out = new Array(values.length).fill(null);
  let e = null;
  for (let i = 0; i < values.length; i++) {
    if (i === p - 1) e = values.slice(0, p).reduce((a, b) => a + b, 0) / p;
    else if (i >= p) e = values[i] * k + e * (1 - k);
    out[i] = e;
  }
  return out;
}

/** Wilder ATR (same as the backtester). */
export function atrSeries(c, p) {
  const out = new Array(c.length).fill(null);
  let a = null;
  for (let i = 1; i < c.length; i++) {
    const tr = Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close));
    if (i < p) { a = (a ?? 0) + tr; if (i === p - 1) a /= p; continue; }
    a = (a * (p - 1) + tr) / p;
    out[i] = a;
  }
  return out;
}

/** Is BTC (closed daily candles) above its EMA100? null if not enough data. */
export function btcRegimeUp(btcClosed) {
  const e = emaSeries(btcClosed.map(c => c.close), SMART_RULES.regimeEma).at(-1);
  return e == null ? null : btcClosed.at(-1).close > e;
}

/**
 * Entry check on the last closed daily candle of one coin.
 * Returns { buy, atr, close, high20, reason } — reason is a short human sentence.
 */
export function dailySignal(closed, regimeUp) {
  const R = SMART_RULES;
  if (closed.length < R.emaSlow + R.breakout + 1) return { buy: false, reason: 'not enough daily history yet' };
  const i = closed.length - 1, bar = closed[i];
  const high20 = Math.max(...closed.slice(i - R.breakout, i).map(c => c.high));
  const closes = closed.map(c => c.close);
  const ef = emaSeries(closes, R.emaFast)[i], es = emaSeries(closes, R.emaSlow)[i];
  const atr = atrSeries(closed, R.atrPeriod)[i];
  const base = { atr, close: bar.close, high20, day: bar.t };
  if (regimeUp === false) return { ...base, buy: false, reason: 'waiting — BTC is in a downtrend (below its 100-day average)' };
  if (regimeUp == null) return { ...base, buy: false, reason: 'waiting — BTC trend unknown' };
  if (!(ef > es)) return { ...base, buy: false, reason: 'waiting — coin is not in an uptrend (20-day avg below 50-day avg)' };
  if (!(bar.close > high20)) return { ...base, buy: false, reason: `waiting — needs a daily close above the 20-day high $${r2(high20)} (last close $${r2(bar.close)})` };
  return { ...base, buy: true, reason: `breakout — closed $${r2(bar.close)} above the 20-day high $${r2(high20)}` };
}

/** Entry stop and USDT size for one position. */
export function entryPlan(price, atr, riskPct, capital, freeCapital) {
  const stop = price - SMART_RULES.atrStop * atr;
  const stopPct = (price - stop) / price * 100;
  const riskUSDT = capital * riskPct / 100;
  const usdt = Math.min(riskUSDT / (stopPct / 100), freeCapital);
  return { stop, stopPct: r2(stopPct), usdt: r2(usdt), riskUSDT: r2(usdt * stopPct / 100) };
}

/** Trailing stop after the latest closed day: only ever moves up. */
export function trailStop(prevStop, bestHigh, atr) {
  return Math.max(prevStop, bestHigh - SMART_RULES.atrTrail * atr);
}
