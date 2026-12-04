/**
 * Smart Auto engine — daily trend following (rules in lib/smartAuto.js).
 *
 *   manageSmartTrades  every tick, for every open 'smart-trend' trade (even after the
 *                      user switches Smart Auto off): raise the trailing stop from closed
 *                      daily candles, sell when the price falls to the stop.
 *   runSmartEntries    every tick while Smart Auto is on: check each coin's last closed
 *                      daily candle, buy breakouts, and save a readable status per coin
 *                      to settings.smart.plan for the Settings page.
 *
 * Signals always use Binance public daily candles (same prices as the backtest);
 * orders go through the user's own venue (demo / wallet / live key).
 */
import Trade from '../../lib/models/Trade.js';
import User from '../../lib/models/User.js';
import BotSettings from '../../lib/models/BotSettings.js';
import { getCandles as binanceCandles } from '../services/binance.js';
import { parseVirtualKey } from '../services/demo.js';
import { recordTrade } from './risk.js';
import { closePosition } from './executor.js';
import { sendTradeEmail } from '../../lib/mail.js';
import {
  SMART_SYMBOLS, SMART_RULES, SMART_RISKS, MIN_ORDER_USDT, DAY_MS, smartProfile,
  closedDaily, atrSeries, btcRegimeUp, dailySignal, entryPlan, trailStop,
} from '../../lib/smartAuto.js';

const r2 = (n) => Math.round(n * 100) / 100;
const px = (n) => (n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4) : n.toPrecision(4));
const dayStart = (d) => Math.floor(new Date(d).getTime() / DAY_MS) * DAY_MS;

// Every Smart Auto user reads the same coins' daily candles — share them for a minute.
const cache = new Map();
async function daily(symbol) {
  const hit = cache.get(symbol);
  if (hit && Date.now() - hit.at < 60_000) return hit.closed;
  const closed = closedDaily(await binanceCandles(symbol, '1d', 300));
  cache.set(symbol, { at: Date.now(), closed });
  return closed;
}

/** Trailing stop + exit for open Smart Auto trades. */
export async function manageSmartTrades({ userId, apiKey, apiSecret, isTestnet, exchangeName, scope, svc, log }) {
  const trades = await Trade.find({ userId, status: 'open', side: 'BUY', strategy: 'smart-trend', ...scope });
  for (const t of trades) {
    try {
      const closed = await daily(t.symbol);
      const atr = atrSeries(closed, SMART_RULES.atrPeriod).at(-1);
      const since = closed.filter(c => c.t >= dayStart(t.createdAt));
      const best = Math.max(t.trailingHighPrice || t.price, ...since.map(c => c.high));
      const stop = atr ? trailStop(t.stopLoss, best, atr) : t.stopLoss;
      if (stop > t.stopLoss + 1e-12 || best > (t.trailingHighPrice || 0)) {
        await Trade.updateOne({ _id: t._id }, { $set: { stopLoss: stop, trailingHighPrice: best } });
        if (stop > t.stopLoss + 1e-12)
          await log(userId, 'info', `🤖 [${t.symbol}] Smart Auto trailing stop raised $${px(t.stopLoss)} → $${px(stop)} (high since entry $${px(best)})`);
        t.stopLoss = stop; t.trailingHighPrice = best;
      }
      const price = await svc.getCurrentPrice(t.symbol);
      if (!price || price <= 0) continue;
      if (price <= t.stopLoss) {
        await closePosition(userId, apiKey, apiSecret, t,
          `Smart Auto stop @ $${px(price)} (stop $${px(t.stopLoss)})`, isTestnet, exchangeName);
      }
    } catch (e) {
      await log(userId, 'error', `🤖 [${t.symbol}] Smart Auto management error: ${e.message}`);
    }
  }
}

/**
 * Entries + per-coin status. `block` (string) = entries not allowed (subscription / balance);
 * the status is still computed so the user sees what the bot would do.
 */
export async function runSmartEntries({ user, userId, settings, apiKey, apiSecret, isTestnet, scope, svc, log, demo, block }) {
  const sm = settings.smart || {};
  const risk = SMART_RISKS.includes(sm.risk) ? sm.risk : 'balanced';
  const { riskPct } = smartProfile(settings);
  const capital = Number(sm.capital) || 0;

  const btc = await daily('BTCUSDT');
  const regimeUp = btcRegimeUp(btc);
  const open = await Trade.find({ userId, status: 'open', side: 'BUY', strategy: 'smart-trend', ...scope }).lean();
  let free = capital - open.reduce((s, t) => s + (t.total || 0), 0);
  let balance = null;
  let placed = 0;
  const items = [];

  for (const symbol of SMART_SYMBOLS) {
    const coin = symbol.replace('USDT', '');
    try {
      const held = open.find(t => t.symbol === symbol);
      if (held) {
        items.push({ symbol, state: 'holding', why: `${coin}: holding — bought $${px(held.price)}, stop $${px(held.stopLoss)} (moves up with the price)` });
        continue;
      }
      const closed = symbol === 'BTCUSDT' ? btc : await daily(symbol);
      const sig = dailySignal(closed, regimeUp);
      if (!sig.buy) { items.push({ symbol, state: 'waiting', why: `${coin}: ${sig.reason}` }); continue; }

      // One entry per signal day: a stop-out today does not re-buy the same breakout.
      const used = await Trade.exists({ userId, symbol, strategy: 'smart-trend', createdAt: { $gte: new Date(sig.day + DAY_MS) }, ...scope });
      if (used) { items.push({ symbol, state: 'waiting', why: `${coin}: today's breakout already traded — next check after today's daily close` }); continue; }
      if (open.length + placed >= SMART_RULES.maxOpen) { items.push({ symbol, state: 'waiting', why: `${coin}: breakout, but ${SMART_RULES.maxOpen} coins are already open` }); continue; }
      if (block) { items.push({ symbol, state: 'blocked', why: `${coin}: breakout — not buying: ${block}` }); continue; }

      const price = await svc.getCurrentPrice(symbol);
      if (!price || price <= 0) { items.push({ symbol, state: 'waiting', why: `${coin}: price unavailable` }); continue; }
      if (price > sig.close + SMART_RULES.chaseAtr * sig.atr) {
        items.push({ symbol, state: 'waiting', why: `${coin}: breakout, but price $${px(price)} already ran too far above it — not chasing` }); continue;
      }
      if (balance == null) balance = await svc.getUSDTBalance(apiKey, apiSecret, isTestnet);
      const plan = entryPlan(price, sig.atr, riskPct, capital, Math.min(free, balance * 0.99));
      if (plan.usdt < MIN_ORDER_USDT) {
        items.push({ symbol, state: 'waiting', why: `${coin}: breakout, but the trade would be $${plan.usdt} (< $${MIN_ORDER_USDT}) — free amount or balance too low` }); continue;
      }

      const fresh = await User.findById(userId).select('botActive').lean();
      if (!fresh?.botActive) { items.push({ symbol, state: 'blocked', why: `${coin}: breakout — bot is stopped` }); continue; }

      await log(userId, 'info', `🤖 [${symbol}] Smart Auto BUY $${plan.usdt} — ${sig.reason} | stop ~${plan.stopPct}% below, risk ~$${plan.riskUSDT}`);
      const order = await svc.placeMarketBuy(apiKey, apiSecret, symbol, plan.usdt, isTestnet);
      const stopLoss = order.price - SMART_RULES.atrStop * sig.atr;
      await Trade.create({
        userId, symbol, side: 'BUY', price: order.price, qty: order.qty, total: order.total,
        stopLoss, takeProfit: null, trailingHighPrice: order.price, orderId: order.orderId,
        status: 'open', source: 'bot', strategy: 'smart-trend',
        demo: !!demo, virtualAccount: demo ? parseVirtualKey(apiKey).kind : null,
        reason: `Smart Auto (${risk}): ${sig.reason}`,
      });
      await recordTrade(userId);
      free -= order.total; placed++;
      items.push({ symbol, state: 'bought', why: `${coin}: bought $${r2(order.total)} at $${px(order.price)} — stop $${px(stopLoss)}` });
      await log(userId, 'info', `${demo ? '[DEMO] ' : ''}✅ Smart Auto BUY ${symbol} @ $${order.price} | stop $${px(stopLoss)} (trailing, no fixed take-profit)`);
      if (!demo && user?.email) sendTradeEmail(user.email, user.name, 'BUY', {
        symbol, price: order.price, qty: order.qty, total: order.total, stopLoss, takeProfit: null, reason: `Smart Auto (${risk})`,
      }).catch(() => {});
    } catch (e) {
      items.push({ symbol, state: 'error', why: `${coin}: error — ${e.message}` });
      await log(userId, 'error', `🤖 [${symbol}] Smart Auto entry error: ${e.message}`);
    }
  }

  const plan = { at: new Date(), risk, capital, btcUp: regimeUp, open: open.length + placed, items };
  await BotSettings.updateOne({ userId }, { $set: { 'smart.plan': plan } }).catch(() => {});
  await log(userId, 'info', `🤖 Smart Auto (${risk}, $${capital}) — BTC ${regimeUp ? 'uptrend' : 'downtrend'} | ` +
    `${items.map(i => `${i.symbol.replace('USDT', '')}:${i.state}`).join(' ')}${block ? ` | entries blocked: ${block}` : ''}`);
  return plan;
}
