#!/usr/bin/env node
// Trend-following candidates for Smart Auto (spot, long only) vs the current bot's result.
//   node scripts/backtest/smart-trend.mjs [--days 730] [--end 2026-11-26]
// Each variant also runs on the two halves of the window, to see whether it holds up
// in both or only in one (a strategy tuned on one period often fails in the next).
// Results are NOT a promise of future returns.
import { loadCandles, aggregate, MS } from './data.mjs';
import { simulateTrend, buyAndHold, metrics } from './strategies.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const DAYS = parseInt(arg('days', '730'), 10);
const SYMBOLS = arg('symbols', 'BTCUSDT,ETHUSDT,SOLUSDT,BNBUSDT,XRPUSDT').split(',');
const DAY = 86_400_000;
const end = arg('end') ? Date.parse(arg('end')) : Math.floor(Date.now() / DAY) * DAY;
const start = end - DAYS * DAY;
const warm = start - 260 * DAY;          // daily EMA200 needs ~200 days before the first trade

const s4h = {};
for (const sym of SYMBOLS) s4h[sym] = await loadCandles(sym, '4h', warm, end);
const s1d = Object.fromEntries(SYMBOLS.map(s => [s, aggregate(s4h[s], DAY)]));
const btc4h = s4h.BTCUSDT, btc1d = s1d.BTCUSDT;

const V = [
  { key: 'T1', name: 'Trend 4h (as tested before)', series: s4h, o: {} },
  { key: 'T2', name: 'Trend 4h + BTC above 4h EMA200', series: s4h, o: { regime: { series: btc4h, ema: 200 } } },
  { key: 'T3', name: 'Trend 4h + BTC filter, 0.5% risk', series: s4h, o: { regime: { series: btc4h, ema: 200 }, riskPct: 0.5 } },
  { key: 'T4', name: 'Trend 4h, 55-bar breakout + BTC filter', series: s4h, o: { regime: { series: btc4h, ema: 200 }, donchian: 55 } },
  { key: 'T5', name: 'Trend daily + BTC above daily EMA100', series: s1d, o: { regime: { series: btc1d, ema: 100 }, emaFast: 20, emaSlow: 50 } },
  { key: 'T6', name: 'Trend daily + BTC filter, 0.5% risk', series: s1d, o: { regime: { series: btc1d, ema: 100 }, emaFast: 20, emaSlow: 50, riskPct: 0.5 } },
  { key: 'T7', name: 'Trend daily + BTC filter, 1.5% risk', series: s1d, o: { regime: { series: btc1d, ema: 100 }, emaFast: 20, emaSlow: 50, riskPct: 1.5 } },
];

const fmt = (n) => (n == null || !Number.isFinite(n) ? '—' : n.toFixed(2));
function run(v, from, to) {
  const r = simulateTrend(v.series, SYMBOLS, {}, { mode: 'spot', tradeFrom: from, name: v.name, ...v.o });
  r.equity = r.equity.filter(e => e.t < to);
  r.trades = r.trades.filter(t => t.entryT >= from && t.entryT < to);
  return metrics(r);
}
const mid = start + Math.floor(DAYS / 2) * DAY;
const bh = metrics(buyAndHold(Object.fromEntries(SYMBOLS.map(s => [s, s4h[s].filter(x => x.t >= start)])), SYMBOLS));
console.log(`Spot, long only | ${new Date(start).toISOString().slice(0, 10)} → ${new Date(end).toISOString().slice(0, 10)} | ${SYMBOLS.join(',')} | fee 0.1%/side + 0.05% slippage`);
console.log(`Buy & hold (same coins): ${fmt(bh.returnPct)}%  maxDD ${fmt(bh.maxDrawdownPct)}%\n`);
const rows = [];
for (const v of V) {
  const all = run(v, start, end), h1 = run(v, start, mid), h2 = run(v, mid, end);
  rows.push({ id: v.key, variant: v.name, 'return%': fmt(all.returnPct), 'maxDD%': fmt(all.maxDrawdownPct), trades: all.trades,
    'win%': fmt(all.winRatePct), PF: fmt(all.profitFactor), fees: Math.round(all.fees), '1st half%': fmt(h1.returnPct), '2nd half%': fmt(h2.returnPct) });
}
console.table(rows);
