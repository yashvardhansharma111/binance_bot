#!/usr/bin/env node
// FIRST Smart Auto design, kept for the record: the RSI bot with ATR-based SL/TP and
// risk sizing. It lost 52–75% over 2 years (the RSI signal itself has no edge), so
// Smart Auto now uses the daily trend strategy instead — see smart-trend.mjs.
//   node scripts/backtest/smart.mjs --variant current|sized|safe|balanced|aggressive [--days 730] [--end YYYY-MM-DD]
// One variant per process (run several in parallel). Uses the cached 5m data from run.mjs.
// Results are NOT a promise of future returns.
import fs from 'fs';
import path from 'path';
import { loadCandles, aggregate, MS } from './data.mjs';
import { simulateRsiBot, metrics } from './strategies.mjs';

const SMART_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT'];
const SMART_PROFILES = {
  safe:       { timeframe: '1h',  atrMult: 2,   rr: 2, slMin: 1,   slMax: 5, riskPct: 0.5, maxOpen: 2, dailyLossPct: 2, cooldownMinutes: 60, maxDailyTrades: 4 },
  balanced:   { timeframe: '15m', atrMult: 2,   rr: 2, slMin: 0.8, slMax: 5, riskPct: 1,   maxOpen: 3, dailyLossPct: 3, cooldownMinutes: 30, maxDailyTrades: 8 },
  aggressive: { timeframe: '15m', atrMult: 1.5, rr: 2, slMin: 0.8, slMax: 5, riskPct: 1.5, maxOpen: 4, dailyLossPct: 4, cooldownMinutes: 15, maxDailyTrades: 12 },
};

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const VARIANT = arg('variant', 'balanced');
const DAYS = parseInt(arg('days', '730'), 10);
const SYMBOLS = arg('symbols', 'BTCUSDT,ETHUSDT,SOLUSDT,XRPUSDT,DOGEUSDT,BNBUSDT').split(',');
const DAY = 86_400_000;
// --end YYYY-MM-DD reuses an existing cache instead of downloading 2 years of 5m data again.
const end = arg('end') ? Date.parse(arg('end')) : Math.floor(Date.now() / DAY) * DAY, start = end - DAYS * DAY;

const s5m = {};
for (const sym of SYMBOLS) s5m[sym] = await loadCandles(sym, '5m', start - 2 * DAY, end);

const profileOpts = (p) => {
  const ms = MS[p.timeframe];
  const signalSeries = Object.fromEntries(SYMBOLS.map(s => [s, aggregate(s5m[s], ms)]));
  return { signalSeries, signalMs: ms, atrMult: p.atrMult, rr: p.rr, slMin: p.slMin, slMax: p.slMax, riskPct: p.riskPct,
    maxOpenTotal: p.maxOpen, maxConcurrentTrades: 1, maxPositionsPerSymbol: 1, dailyLossPct: p.dailyLossPct,
    cooldownMinutes: p.cooldownMinutes, maxDailyTrades: p.maxDailyTrades };
};

const opts = {
  current: { name: 'Current bot ($50, SL2/TP4, 5m)' },
  sized:   { name: 'Current signals, 1% risk sizing', riskPct: 1, maxOpenTotal: 3 },
  ...Object.fromEntries(Object.entries(SMART_PROFILES).map(([k, p]) => [k, { name: `Smart Auto — ${k}`, ...profileOpts(p) }])),
}[VARIANT];
if (!opts) throw new Error(`unknown variant ${VARIANT}`);

const r = simulateRsiBot(s5m, SYMBOLS, opts);
r.equity = r.equity.filter(e => e.t >= start);
r.trades = r.trades.filter(t => t.entryT >= start);
const m = metrics(r);
const R = r.trades.map(t => t.pnl);
const out = { variant: m.name, symbols: SYMBOLS.length, smartSymbols: SMART_SYMBOLS.join(','), days: DAYS,
  return: m.returnPct.toFixed(2) + '%', maxDD: m.maxDrawdownPct.toFixed(2) + '%', trades: m.trades, winRate: m.winRatePct?.toFixed(1),
  profitFactor: m.profitFactor?.toFixed(2), net: (m.finalEquity - 10000).toFixed(2), fees: m.fees.toFixed(2),
  avgTrade: R.length ? (R.reduce((a, b) => a + b, 0) / R.length).toFixed(2) : '0',
  byYear: Object.fromEntries(Object.entries(m.byYear).map(([k, v]) => [k, +v.toFixed(0)])),
  bySymbol: Object.fromEntries(Object.entries(m.bySymbol).map(([k, v]) => [k, +v.toFixed(0)])) };
fs.writeFileSync(path.resolve('.cache/backtest', `smart-${VARIANT}-${DAYS}d.json`), JSON.stringify(out, null, 1));
console.log(JSON.stringify(out));
