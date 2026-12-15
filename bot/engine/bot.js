/**
 * Bot decision loop — runs once per user per cron tick
 *
 * 1. Load API keys
 * 2. Check open position → SL/TP exit?
 * 3. Fetch candles → calculate indicators
 * 4. Detect signal
 * 5. Risk checks
 * 6. Groq sentiment filter (BUY only)
 * 7. Execute
 */
import { getExchange, requiresClientSignature } from '../services/exchange.js';
import { get24hChange, getCandles as binanceCandles } from '../services/binance.js';
import { checkMacroTrend } from '../services/indicators.js';
import { calculateIndicators, detectSignal } from '../services/indicators.js';
import { getSentiment, shouldBlock, shouldSellOnSentiment } from '../services/sentiment.js';
import { canTrade, calcTradeAmount, checkExitConditions } from './risk.js';
import { openPosition, closePosition } from './executor.js';
import { manageFuturesPositions, runFuturesEntries } from './futures.js';
import { spotEnabled, futuresConfig, futuresView, riskRewardError, STOP_OFF_ERROR } from '../../lib/marketSettings.js';
import { smartOn, closedDaily, btcRegimeUp } from '../../lib/smartAuto.js';
import { manageSmartTrades, runSmartEntries } from './smartTrend.js';
import { runChecklist, checklistIndicators, checklistSummary } from './checklist.js';
import { demoFuturesVenue, tradeScope, virtualKindOf, virtualKey } from '../services/demo.js';
import { liveFuturesVenue } from '../services/binanceFutures.js';
import { decrypt } from '../../lib/encryption.js';
import ApiKey from '../../lib/models/ApiKey.js';
import BotSettings from '../../lib/models/BotSettings.js';
import Trade from '../../lib/models/Trade.js';
import BotLog from '../../lib/models/BotLog.js';
import User from '../../lib/models/User.js';

const sc0 = (settings, sym) => symCfg(settings, sym).takeProfitPercent;

/** Market context shared by every symbol in one tick (BTC 1h trend + 24h move). */
let btcCtxCache = { at: 0, closes: null, ch24: null };
async function btcContext(getCandles) {
  if (Date.now() - btcCtxCache.at < 60_000) return btcCtxCache;
  const [h1, ch24] = await Promise.all([
    getCandles('BTCUSDT', '1h', 220).catch(() => []),
    get24hChange('BTCUSDT').catch(() => null),
  ]);
  btcCtxCache = { at: Date.now(), closes: h1.map(c => c.close), ch24 };
  return btcCtxCache;
}

/** Runs the 10 checks for a spot entry. */
async function preTradeChecklist(sym, direction, signal, candles, takeProfitPercent, settings, getCandles) {
  const [h1, btc] = await Promise.all([getCandles(sym, '1h', 220).catch(() => []), btcContext(getCandles)]);
  const sentiment = settings.useGroqFilter ? await getSentiment(sym, null).catch(() => null) : null;
  return runChecklist({
    direction, signal, ind: checklistIndicators(candles),
    h1Closes: h1.map(c => c.close),
    btcH1Closes: sym === 'BTCUSDT' ? null : btc.closes,
    btc24h: btc.ch24,
    takeProfitPercent, sentiment, minPass: settings.checklistMinPass ?? 10,
  });
}

function symCfg(settings, sym) {
  const over = settings.symbolConfigs?.find(c => c.symbol === sym);
  return {
    tradeUSDT:           over?.tradeUSDT           ?? settings.tradeUSDT           ?? 50,
    stopLossPercent:     over?.stopLossPercent     ?? settings.stopLossPercent     ?? 2,
    takeProfitPercent:   over?.takeProfitPercent   ?? settings.takeProfitPercent   ?? 4,
    trailingStopPercent: over?.trailingStopPercent ?? settings.trailingStopPercent ?? 0,
  };
}

/**
 * Did price reach the take profit since the last tick? The bot runs every 5 minutes and only
 * sees the price at that moment, so a short spike to TP was missed. Checked only when price is
 * already within 2% of TP and the trade is in profit (keeps API calls low, never sells at a loss).
 */
async function tpTouched(trade, price, getCandles) {
  if (!(trade.takeProfit > 0) || price >= trade.takeProfit) return null;
  if (price <= trade.price || price < trade.takeProfit * 0.98) return null;
  const c = await getCandles(trade.symbol, '1m', 7).catch(() => []);
  const high = Math.max(0, ...c.map(k => k.high || 0));
  return high >= trade.takeProfit ? high : null;
}

/**
 * Bitcoin's daily trend — the same regime rule Smart Auto uses (close above its 100-day EMA).
 * In a falling market the RSI bot kept buying short bounces that ran into the stop loss
 * (Dec 2026: BTC 78k → 45k). Shared by every user for an hour; null when it cannot be read.
 */
let regimeCache = { at: 0, up: null };
async function btcDailyUp() {
  if (Date.now() - regimeCache.at < 3_600_000) return regimeCache.up;
  try {
    regimeCache = { at: Date.now(), up: btcRegimeUp(closedDaily(await binanceCandles('BTCUSDT', '1d', 300))) };
  } catch {
    regimeCache = { at: Date.now() - 3_300_000, up: regimeCache.up };   // retry in 5 minutes, keep the last answer
  }
  return regimeCache.up;
}

async function log(userId, level, message, data = null) {
  console.log(`[Bot:${String(userId).slice(-4)}] [${level.toUpperCase()}] ${message}`);
  await BotLog.create({ userId, level, message, data }).catch(() => {});
}

/**
 * opts.exitsOnly — bot is stopped: only enforce protection stops (lib/positionHealth.js) and
 * take profits that are reached, change nothing else.
 */
export async function runBotForUser(user, opts = {}) {
  const userId = user._id;

  // Stamp heartbeat first so bot monitor knows the process is alive
  // regardless of subscription status or early exits below
  await BotSettings.findOneAndUpdate(
    { userId },
    { lastTickAt: new Date() },
    { upsert: true }
  ).catch(() => {});

  try {
    // 1. Account: virtual (demo / admin-funded wallet — no key) or live (API key).
    const vkind = virtualKindOf(user);           // 'demo' | 'wallet' | null
    const demo  = vkind !== null;
    const scope = tradeScope(user);
    let keyDoc = null;
    if (!demo) {
      keyDoc = await ApiKey.findOne({ userId, isActive: true });
      // Stopped bots are checked only for exits — do not fill their log with this every 5 minutes.
      if (!keyDoc) return opts.exitsOnly ? undefined : await log(userId, 'warn', 'No active API key — skipped');
    }

    const isTestnet = !demo && keyDoc.accountType === 'testnet';
    const exchangeName = demo ? 'demo' : (keyDoc.exchange || 'binance');

    // On-chain venues cannot be traded from the server — the signing key lives
    // in the user's wallet. Skip cleanly rather than failing mid-tick.
    if (requiresClientSignature(exchangeName)) {
      return await log(
        userId, 'warn',
        '⛔ MetaMask is connected — the bot cannot place on-chain trades on your behalf. ' +
        'Swaps must be signed in your wallet. Connect Binance or BingX for automated trading.'
      );
    }

    let apiKey, apiSecret;
    if (demo) {
      apiKey = virtualKey(userId, vkind); apiSecret = '';   // the virtual exchange is keyed by userId (+kind)
    } else {
      try {
        apiKey    = decrypt(keyDoc.encryptedKey);
        apiSecret = decrypt(keyDoc.encryptedSecret);
      } catch {
        return await log(userId, 'error', 'Failed to decrypt API keys');
      }
    }

    const svc = getExchange(exchangeName);
    const { getCandles, getCurrentPrice, getUSDTBalance } = svc;

    // 2. Settings (auto-create defaults)
    let settings = await BotSettings.findOne({ userId });
    if (!settings) settings = await BotSettings.create({ userId });

    const { timeframe, aggressiveMode } = settings;
    // Resolve which symbols to trade — multi-symbol list takes priority over legacy single field
    const tradingSymbols = settings.symbols?.length ? settings.symbols : [settings.symbol || 'BTCUSDT'];

    // 3. Check bot-opened trades only — manual trades are managed by the user,
    //    never auto-closed by the bot. SL/TP/force-exit runs unconditionally
    //    regardless of subscription or balance status.
    // Use $ne:'manual' (not source:'bot') so legacy trades without the source field
    // are still managed — $ne matches missing fields, strict equality does not.
    const openTrades = await Trade.find({ userId, status: 'open', side: 'BUY', source: { $ne: 'manual' }, market: { $ne: 'futures' }, strategy: { $ne: 'smart-trend' }, ...scope });

    for (const openTrade of openTrades) {
      try {
        // Ghost trade guard — order was never filled (qty=0 or price=0)
        // Auto-close in DB so it stops appearing in Active Trades
        if (!openTrade.qty || !openTrade.price) {
          await Trade.findByIdAndUpdate(openTrade._id, {
            status: 'closed', closedAt: new Date(), profit: 0,
            reason: 'Ghost trade — order was not filled on exchange (qty/price=0)',
          });
          await log(userId, 'warn', `[${openTrade.symbol}] Ghost trade auto-closed (qty=${openTrade.qty} price=${openTrade.price})`);
          continue;
        }

        // Repair missing SL/TP on old trades — only set SL if useStopLoss is on
        if (!opts.exitsOnly && (!openTrade.takeProfit || (!openTrade.stopLoss && settings.useStopLoss !== false))) {
          const { stopLossPercent, takeProfitPercent } = symCfg(settings, openTrade.symbol);
          const sl = settings.useStopLoss !== false
            ? parseFloat((openTrade.price * (1 - stopLossPercent / 100)).toFixed(6))
            : null;
          const tp = parseFloat((openTrade.price * (1 + takeProfitPercent / 100)).toFixed(6));
          await Trade.findByIdAndUpdate(openTrade._id, { stopLoss: sl, takeProfit: tp });
          openTrade.stopLoss   = sl;
          openTrade.takeProfit = tp;
        }

        const tradePrice = await getCurrentPrice(openTrade.symbol);

        // Guard: price fetch returned 0 — network/parse failure on exchange.
        // Never use $0 for exit decisions; it would false-trigger every stop loss.
        if (!tradePrice || tradePrice <= 0) {
          await log(userId, 'warn', `[${openTrade.symbol}] Price fetch returned $0 — skipping exit checks this tick`);
          continue;
        }

        // Protection stop the user chose on the dashboard: enforced even when the account's
        // stop-loss setting is OFF, and even when the bot is stopped (opts.exitsOnly).
        if (openTrade.forceStop && openTrade.stopLoss && tradePrice <= openTrade.stopLoss) {
          await log(userId, 'warn', `🛡️ [${openTrade.symbol}] Protection stop hit @ $${tradePrice} (stop $${openTrade.stopLoss}) — selling`);
          await closePosition(userId, apiKey, apiSecret, openTrade, `Protection stop @ $${tradePrice}`, isTestnet, exchangeName);
          continue;
        }
        if (opts.exitsOnly) {
          if (openTrade.takeProfit && tradePrice >= openTrade.takeProfit)
            await closePosition(userId, apiKey, apiSecret, openTrade, `Take-profit hit @ $${tradePrice} (bot stopped)`, isTestnet, exchangeName);
          continue;
        }

        /* ── Hard max-loss circuit breaker ───────────────────────────────────
           Runs BEFORE every other exit rule and ignores useStopLoss.
           Turning off the stop loss was meant to avoid being shaken out by
           noise — not to hold a position down 25-35% indefinitely, which is
           exactly what happened through this downtrend. 0 disables it. */
        const maxLossPct = settings.maxLossPercent ?? 0;   // off unless explicitly set
        if (maxLossPct > 0) {
          const lossPct = ((openTrade.price - tradePrice) / openTrade.price) * 100;
          if (lossPct >= maxLossPct) {
            await log(userId, 'error',
              `🛑 [${openTrade.symbol}] MAX LOSS ${lossPct.toFixed(1)}% (limit ${maxLossPct}%) — closing to stop further bleed. ` +
              `Entry $${openTrade.price} → now $${tradePrice}`
            );
            await closePosition(userId, apiKey, apiSecret, openTrade,
              `Max loss ${lossPct.toFixed(1)}% breached (limit ${maxLossPct}%)`, isTestnet, exchangeName);
            continue;
          }
        }

        // Trailing stop takes priority over fixed SL when enabled
        const trailPct = symCfg(settings, openTrade.symbol).trailingStopPercent;
        if (trailPct > 0) {
          const prevHigh    = openTrade.trailingHighPrice || openTrade.price;
          const newHigh     = Math.max(prevHigh, tradePrice);
          const trailPrice  = parseFloat((newHigh * (1 - trailPct / 100)).toFixed(6));

          if (newHigh !== prevHigh) {
            await Trade.findByIdAndUpdate(openTrade._id, { trailingHighPrice: newHigh });
            openTrade.trailingHighPrice = newHigh;
          }

          // Only log when something changed or the stop is close. Logging this
          // every tick for every open trade produced ~290k rows/day and filled
          // the 512 MB cluster, which blocks writes for the whole app.
          const nearStop = tradePrice <= trailPrice * 1.01;
          if (newHigh !== prevHigh || nearStop) {
            await log(userId, 'info',
              `[Trailing] ${openTrade.symbol} | High: $${newHigh} | Stop: $${trailPrice} | Now: $${tradePrice}`
            );
          }

          if (tradePrice <= trailPrice) {
            if (settings.useStopLoss === false && tradePrice < openTrade.price) {
              // Repeats every tick while underwater — throttle to once an hour.
              const lastNote = openTrade.trailHoldLoggedAt ? new Date(openTrade.trailHoldLoggedAt).getTime() : 0;
              if (Date.now() - lastNote > 3600000) {
                await log(userId, 'info', `[Trailing] ${openTrade.symbol} trail hit but SL is OFF and trade is at a loss — holding`);
                await Trade.findByIdAndUpdate(openTrade._id, { trailHoldLoggedAt: new Date() });
              }
            } else {
              await closePosition(userId, apiKey, apiSecret, openTrade,
                `Trailing stop hit — peak $${newHigh} → dropped ${trailPct}% → stop $${trailPrice}`, isTestnet, exchangeName);
              continue;
            }
          }

          // Still check TP even in trailing mode
          if (openTrade.takeProfit && (tradePrice >= openTrade.takeProfit || await tpTouched(openTrade, tradePrice, getCandles))) {
            await closePosition(userId, apiKey, apiSecret, openTrade,
              `Take-profit hit @ $${tradePrice}`, isTestnet, exchangeName);
            continue;
          }
        } else {
          // Pass useStopLoss so existing trades with SL set aren't auto-exited when user disabled SL
          let exitReason = checkExitConditions(openTrade, tradePrice, settings.useStopLoss !== false);
          if (!exitReason) {
            const high = await tpTouched(openTrade, tradePrice, getCandles);
            if (high) exitReason = `Take-profit touched (high $${high}, TP $${openTrade.takeProfit}) — sold @ $${tradePrice}`;
          }
          if (exitReason) {
            await closePosition(userId, apiKey, apiSecret, openTrade, exitReason, isTestnet, exchangeName);
            continue;
          }
        }

        const holdMins = (Date.now() - new Date(openTrade.createdAt).getTime()) / 60000;

        // Sentiment-driven exit: if Groq says strongly bearish on an open position, close it
        if (settings.useGroqFilter && holdMins >= 15) {
          try {
            const sCan  = await getCandles(openTrade.symbol, timeframe, 120);
            const sInd  = calculateIndicators(sCan);
            const sSent = await getSentiment(openTrade.symbol, sInd);
            // Neutral/bullish readings repeat every tick and say nothing —
            // only record a reading that is at least leaning bearish.
            if (sSent.sentiment === 'bearish' || sSent.confidence >= 70) {
              await log(userId, 'info',
                `[${openTrade.symbol}] Exit-sentiment: ${sSent.sentiment} (${sSent.confidence}%) — ${sSent.reason}`
              );
            }
            if (shouldSellOnSentiment(sSent)) {
              // When SL is off, don't exit on sentiment if trade is at a loss
              if (settings.useStopLoss === false && tradePrice < openTrade.price) {
                await log(userId, 'info', `[${openTrade.symbol}] Bearish sentiment exit skipped — SL is OFF and trade is at a loss`);
              } else {
                await closePosition(userId, apiKey, apiSecret, openTrade,
                  `Bearish sentiment: ${sSent.reason} (${sSent.confidence}%)`, isTestnet, exchangeName);
                continue;
              }
            }
          } catch { /* sentiment failure is non-fatal */ }
        }


        await log(userId, 'info',
          `Holding ${openTrade.symbol} @ $${openTrade.price} for ${holdMins.toFixed(0)}m | Now: $${tradePrice} | SL:$${openTrade.stopLoss} TP:$${openTrade.takeProfit}`
        );
      } catch (tradeErr) {
        // Before: one bad trade threw out of the whole tick, so no later trade ever reached its TP/SL check.
        await log(userId, 'error', `[${openTrade.symbol}] ❌ Exit check failed: ${tradeErr.message} — other trades continue`);
      }
    }

    // 2b. Manual trades: only the stop loss / take profit the user set in Quick Trade.
    //     Runs whether or not the bot is started (opts.exitsOnly too).
    const manualStops = await Trade.find({ userId, status: 'open', side: 'BUY', source: 'manual', market: { $ne: 'futures' }, enforceStops: true, ...scope });
    for (const t of manualStops) {
      try {
        const p = await getCurrentPrice(t.symbol);
        if (!(p > 0)) continue;
        const why = t.stopLoss && p <= t.stopLoss ? `Your stop loss @ $${p} (stop $${t.stopLoss})`
          : t.takeProfit && p >= t.takeProfit ? `Your take profit @ $${p} (TP $${t.takeProfit})` : null;
        if (!why) continue;
        await log(userId, 'info', `[${t.symbol}] Manual trade — ${why} — selling`);
        await closePosition(userId, apiKey, apiSecret, t, why, isTestnet, exchangeName);
      } catch (e) {
        await log(userId, 'error', `[${t.symbol}] ❌ Manual SL/TP check failed: ${e.message}`);
      }
    }

    if (opts.exitsOnly) return;

    // 3a. Smart Auto positions — trailing stop, every tick, even after Smart Auto is switched off.
    const sctx = { user, userId, settings, apiKey, apiSecret, isTestnet, exchangeName, scope, svc, log, demo };
    try { await manageSmartTrades(sctx); }
    catch (e) { await log(userId, 'error', `Smart Auto management failed: ${e.message}`); }

    // 3b. Futures positions — managed every tick whatever the current mode.
    const fut  = demo ? demoFuturesVenue(userId, vkind) : liveFuturesVenue(apiKey, apiSecret, isTestnet);
    // Futures runs on its own config (lib/marketSettings.js), alongside spot.
    const fctx = { user, userId, settings: futuresView(settings), exchangeName, log, symCfg, demo, kind: vkind, scope, fut };
    try {
      await manageFuturesPositions(fctx);
    } catch (e) {
      await log(userId, 'error', `Futures position management failed: ${e.message}`);
    }

    // Smart Auto replaces the manual spot + futures entries while it is on.
    if (smartOn(settings)) {
      const subOk = demo || (user.subscriptionExpiry && new Date(user.subscriptionExpiry) > new Date());
      const block = !subOk ? 'no active subscription'
        : (!demo && (user.assetBalance ?? 0) < 10) ? `asset balance $${(user.assetBalance ?? 0).toFixed(2)} is below $10` : null;
      try { await runSmartEntries({ ...sctx, block }); }
      catch (e) { await log(userId, 'error', `Smart Auto entries failed: ${e.message}`); }
      return;
    }

    // 4. Gate new entries — subscription and balance checks only block opening new trades,
    //    never the exit loop above.
    // Virtual accounts (demo / wallet credits) need no subscription or asset balance.
    const subActive = demo || (user.subscriptionExpiry && new Date(user.subscriptionExpiry) > new Date());
    if (!subActive) {
      await log(userId, 'warn', 'No active subscription — skipping new entries');
      return;
    }
    if (!demo && (user.assetBalance ?? 0) < 10) {
      await log(userId, 'warn', `Low asset balance $${(user.assetBalance ?? 0).toFixed(2)} — skipping new entries`);
      return;
    }

    if (futuresConfig(settings).enabled) {
      try { await runFuturesEntries(fctx); }
      catch (e) { await log(userId, 'error', `Futures entries failed: ${e.message}`); }
    }
    if (!spotEnabled(settings)) return;

    // 5. Fetch USDT balance once — shared across all symbol iterations
    const usdtBalance = await getUSDTBalance(apiKey, apiSecret, isTestnet, exchangeName);
    await log(userId, 'info',
      `💰 USDT balance: $${usdtBalance.toFixed(2)} | Checking ${tradingSymbols.length} symbol(s): ${tradingSymbols.join(', ')} | Mode: ${aggressiveMode ? 'AGGRESSIVE' : 'normal'}`
    );

    // 6. Run new-entry logic for each configured symbol independently
    const maxConcurrent = settings.maxConcurrentTrades ?? 1;
    const tickResults = { checked: 0, blocked: [], skipped: [], signals: [], trades: 0 };

    for (const sym of tradingSymbols) {
      // Per-symbol try/catch — one bad symbol never kills other symbols
      try {
      tickResults.checked++;
      const openOnSym = openTrades.filter(t => t.symbol === sym);

      // At concurrent limit for this symbol — check SELL signal to close
      if (openOnSym.length >= maxConcurrent) {
        const candles = await getCandles(sym, timeframe, 120);
        if (candles.length < 100) {
          await log(userId, 'warn', `[${sym}] Only ${candles.length} candles returned — symbol may not be listed on ${exchangeName.toUpperCase()} or is restricted in this region. Remove it from Settings to stop this warning.`);
          continue;
        }
        const indicators = calculateIndicators(candles);
        const signal     = detectSignal(indicators, aggressiveMode, settings.respectMacroInAggressive !== false);
        if (signal === 'SELL') {
          for (const t of openOnSym) {
            const heldMins = (Date.now() - new Date(t.createdAt).getTime()) / 60000;
            if (heldMins < 15) {
              await log(userId, 'info', `[${sym}] SELL signal ignored — held only ${heldMins.toFixed(0)}m (min 15m required)`);
              continue;
            }
            // When SL is off, only exit on SELL signal if trade is in profit.
            // Closing at a loss defeats the purpose of disabling SL.
            const nowPrice = await getCurrentPrice(sym).catch(() => 0);
            if (settings.useStopLoss === false && nowPrice > 0 && nowPrice < t.price) {
              await log(userId, 'info', `[${sym}] SELL signal ignored — SL is OFF and trade is at a loss (now:$${nowPrice} < entry:$${t.price})`);
              continue;
            }
            await closePosition(userId, apiKey, apiSecret, t, `SELL signal — RSI:${indicators.rsi}`, isTestnet, exchangeName);
          }
        }
        continue;
      }

      // ── Bear market guards — also in aggressive mode (aggressive only loosens the signal) ──
      let change24h = 0;
      let h1uptrend = true;

      {
        // Guard 0: Bitcoin daily downtrend — no new spot BUYs (exits keep working).
        if (await btcDailyUp() === false) {
          tickResults.blocked.push(`${sym}(BTC daily down)`);
          await log(userId, 'warn', `[${sym}] ⛔ BLOCKED — Bitcoin's daily trend is down (below its 100-day average). No new BUYs until it turns up — Smart Auto uses the same rule.`);
          continue;
        }

        // Guard 1: 24h market change — block if coin dropped > 2% in last 24h
        change24h = await get24hChange(sym);
        if (change24h < -2) {
          tickResults.blocked.push(`${sym}(24h:${change24h.toFixed(1)}%)`);
          await log(userId, 'warn',
            `[${sym}] ⛔ BLOCKED — 24h change ${change24h.toFixed(2)}% exceeds -2% threshold. Coin in downtrend, protecting capital. Will retry next tick.`
          );
          continue;
        }

        // Guard 2: 1h macro trend — only enter if EMA20 > EMA50 on 1h
        const h1candles = await getCandles(sym, '1h', 60);
        h1uptrend = checkMacroTrend(h1candles);
        if (!h1uptrend) {
          tickResults.blocked.push(`${sym}(1h-bear)`);
          await log(userId, 'warn', `[${sym}] ⛔ BLOCKED — 1h trend bearish (EMA20 < EMA50 on 1h). Macro downtrend, waiting for recovery.`);
          continue;
        }

        // Guard 3: Consecutive loss circuit breaker — 2 losses → 6h cooldown
        const lastSells = await Trade.find({ userId, symbol: sym, status: 'closed', side: 'SELL', market: { $ne: 'futures' }, ...scope })
          .sort({ createdAt: -1 }).limit(2);
        if (lastSells.length >= 2 && lastSells.every(t => (t.profit || 0) < 0)) {
          const lastLossAt     = new Date(lastSells[0].closedAt || lastSells[0].createdAt);
          const hoursSinceLoss = (Date.now() - lastLossAt.getTime()) / 3_600_000;
          if (hoursSinceLoss < 6) {
            // If user manually exited a trade in profit AFTER the last bot loss,
            // treat it as a streak reset and allow re-entry
            const manualProfit = await Trade.findOne({
              userId, symbol: sym, status: 'closed', ...scope,
              reason: 'Manual exit', profit: { $gt: 0 },
              closedAt: { $gte: lastLossAt },
            });
            if (manualProfit) {
              await log(userId, 'info', `[${sym}] Loss streak reset by profitable manual exit — allowing re-entry`);
            } else {
              tickResults.blocked.push(`${sym}(loss-cooldown)`);
              await log(userId, 'warn',
                `[${sym}] BLOCKED — 2 consecutive losses, cooling down for ${(6 - hoursSinceLoss).toFixed(1)}h more`);
              continue;
            }
          }
        }
      }

      // Fetch candles + indicators for this symbol
      const currentPrice = await getCurrentPrice(sym);

      // Guard: if positions already open on this symbol, only add another if price
      // has dropped at least minEntryGapPct% below the lowest existing entry (DCA on dips only)
      if (openOnSym.length > 0) {
        // Cap how deep DCA can go. Without this the bot kept averaging down
        // through the whole downtrend — one symbol reached 25 open lots, all
        // underwater, turning a small loss into the largest on the book.
        const maxPerSym = settings.maxPositionsPerSymbol ?? 5;
        if (maxPerSym > 0 && openOnSym.length >= maxPerSym) {
          tickResults.skipped.push(`${sym}(maxPos:${openOnSym.length}/${maxPerSym})`);
          await log(userId, 'warn',
            `[${sym}] ⛔ DCA CAPPED — ${openOnSym.length} positions already open (limit ${maxPerSym}). ` +
            `Not adding more until some close.`
          );
          continue;
        }

        const minGapPct   = settings.minEntryGapPct ?? 1.5;
        const lowestEntry = Math.min(...openOnSym.map(t => t.price));
        const dropPct     = ((lowestEntry - currentPrice) / lowestEntry) * 100;
        if (dropPct < minGapPct) {
          tickResults.skipped.push(`${sym}(DCA:${dropPct.toFixed(1)}%<${minGapPct}%)`);
          await log(userId, 'info',
            `[${sym}] ⏸ WAITING DCA — price $${currentPrice} is only ${dropPct.toFixed(2)}% below open entry $${lowestEntry}. Need ${minGapPct}% drop to add. Open positions: ${openOnSym.length}`
          );
          continue;
        }
      }

      const candles = await getCandles(sym, timeframe, 120);
      if (candles.length < 100) {
        await log(userId, 'warn', `[${sym}] Only ${candles.length} candles — symbol not available on ${exchangeName.toUpperCase()} or region-restricted. Remove from Settings.`);
        continue;
      }
      const indicators = calculateIndicators(candles);

      await log(userId, 'info',
        aggressiveMode
          ? `[${sym}] 📊 AGGRESSIVE | RSI:${indicators.rsi} | Macro:${indicators.macroUptrend ? '🟢Bull' : '🔴Bear'} | Trend:${indicators.uptrend ? '↑' : '↓'} | Vol:${indicators.volumeIncreasing ? '↑HIGH' : '→avg'} | Price:$${currentPrice}`
          : `[${sym}] 📊 RSI:${indicators.rsi} | 24h:${change24h.toFixed(2)}% | Macro:${indicators.macroUptrend ? '🟢Bull' : '🔴Bear'} | 1h:${h1uptrend ? '↑' : '↓'} | Trend:${indicators.uptrend ? '↑' : '→'} | Vol:${indicators.volumeIncreasing ? '↑HIGH' : '→avg'} | Price:$${currentPrice}`
      );

      const signal = detectSignal(indicators, aggressiveMode, settings.respectMacroInAggressive !== false);
      const signalIcon = signal === 'BUY' ? '🟢' : signal === 'SELL' ? '🔴' : '⚪';
      await log(userId, 'info', `[${sym}] ${signalIcon} Signal: ${signal}${aggressiveMode ? ' [AGGRESSIVE]' : ''} | RSI threshold: ${indicators.uptrend ? 48 : 40}${aggressiveMode ? '→60' : ''}`);
      tickResults.signals.push(`${sym}:${signal}`);

      if (signal === 'HOLD') { await log(userId, 'info', `[${sym}] ⚪ HOLD — RSI ${indicators.rsi} not in buy/sell zone. No action.`); continue; }
      if (signal === 'SELL') {
        await log(userId, 'info', `[${sym}] 🔴 SELL signal but no open position to close. Will watch for BUY next tick.`);
        continue;
      }

      // Unsafe stop loss / take profit (e.g. SL 10% with TP 4%, or SL switched off) — no new entries until fixed.
      {
        const sc1 = symCfg(settings, sym);
        const rr = settings.useStopLoss === false ? STOP_OFF_ERROR
          : riskRewardError(sc1.stopLossPercent, sc1.takeProfitPercent, 'Spot stop loss');
        if (rr) {
          tickResults.blocked.push(`${sym}(SL/TP)`);
          await log(userId, 'error', `[${sym}] ⛔ BUY skipped — ${rr} (fix it in Settings → Spot)`);
          continue;
        }
      }

      // 10-point pre-trade checklist
      if (settings.entryChecklist === true) {
        const ck = await preTradeChecklist(sym, 'LONG', signal, candles, sc0(settings, sym), settings, getCandles, getCurrentPrice);
        if (!ck.ok) {
          tickResults.skipped.push(`${sym}(checklist ${ck.passed}/${ck.total})`);
          await log(userId, 'info', `[${sym}] 🔍 Checklist ${checklistSummary(ck)} — need ${settings.checklistMinPass ?? 10}, BUY skipped`);
          continue;
        }
        await log(userId, 'info', `[${sym}] 🔍 Checklist ${checklistSummary(ck)} — cleared`);
      }

      // Risk checks
      const risk = await canTrade(userId, settings, usdtBalance, aggressiveMode, scope);
      if (!risk.allowed) {
        tickResults.skipped.push(`${sym}(risk:${risk.reason})`);
        await log(userId, 'info', `[${sym}] ⚠️ BUY skipped — risk check: ${risk.reason}`);
        continue;
      }

      // Groq sentiment filter
      let sentiment = { sentiment: 'neutral', confidence: 50, reason: 'Filter off' };
      if (settings.useGroqFilter) {
        sentiment = await getSentiment(sym, indicators);
        await log(userId, 'info', `[${sym}] 🧠 Sentiment: ${sentiment.sentiment} (${sentiment.confidence}%) — ${sentiment.reason}`);
        if (shouldBlock(signal, sentiment)) {
          tickResults.blocked.push(`${sym}(sentiment-bearish)`);
          await log(userId, 'warn', `[${sym}] ⛔ BUY BLOCKED — Groq says bearish (${sentiment.confidence}% confidence)`);
          continue;
        }
      }

      // The bot may have been stopped (by the user or the admin) after this tick began.
      const fresh = await User.findById(userId).select('botActive').lean();
      if (!fresh?.botActive) {
        await log(userId, 'warn', `[${sym}] ⏹ Bot stopped mid-tick — BUY cancelled`);
        break;
      }

      // Execute BUY
      const sc = symCfg(settings, sym);
      const tradeSettings = { ...settings.toObject(), symbol: sym, ...sc };
      const amount = Math.min(sc.tradeUSDT, usdtBalance * 0.99);
      await log(userId, 'info', `[${sym}] 🚀 EXECUTING BUY — $${amount.toFixed(2)} USDT | SL:${sc.stopLossPercent}% TP:${sc.takeProfitPercent}%`);
      await openPosition(userId, apiKey, apiSecret, tradeSettings, amount, indicators, sentiment, isTestnet, exchangeName);
      tickResults.trades++;

      } catch (symErr) {
        const level = symErr.message.includes('candles') ? 'warn' : 'error';
        await log(userId, level, `[${sym}] ❌ Symbol error: ${symErr.message}`);
      }
    }

    // Tick summary
    const blockedStr = tickResults.blocked.length ? `⛔ Blocked: ${tickResults.blocked.join(', ')}` : '';
    const skippedStr = tickResults.skipped.length ? `⏸ Skipped: ${tickResults.skipped.join(', ')}` : '';
    const tradesStr  = tickResults.trades > 0 ? `✅ Trades placed: ${tickResults.trades}` : '💤 No new trades';
    await log(userId, 'info',
      `📋 TICK DONE — ${tickResults.checked} symbol(s) | ${tradesStr} | ${blockedStr} ${skippedStr}`.trim()
    );

  } catch (err) {
    await log(userId, 'error', `Bot error: ${err.message}`);
  }
}
