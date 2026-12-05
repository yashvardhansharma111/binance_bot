'use client';
import { useEffect, useState, useRef } from 'react';
import {
  RefreshCw, CheckCircle2, ArrowUpCircle, ArrowDownCircle, Zap, AlertTriangle, LogOut,
} from 'lucide-react';
import SymbolSearch from '@/components/SymbolSearch';
import { motion } from 'motion/react';
import { fetchLivePrices, priceKey, unrealized, sideBadge, marketBadge } from '@/lib/tradeDisplay';

// Same ceiling as the bot (bot/services/binanceFutures.js MAX_FUTURES_LEVERAGE). At 125x a 0.8%
// move against the position liquidates it; /api/trade/futures enforces the same limit.
const LEVERAGES = [1, 2, 3, 5, 10, 20];

/** Manual spot BUY/SELL and futures LONG/SHORT, with the user's open positions. Used on Dashboard and Trade. */
export default function QuickTrade({ balances, onTradeComplete, showPositions = true }) {
  const [mode,        setMode]        = useState('spot');   // 'spot' | 'futures'
  const [symbol,      setSymbol]      = useState('BTCUSDT');
  const [side,        setSide]        = useState('BUY');
  const [amount,      setAmount]      = useState('');
  const [sl,          setSl]          = useState('');
  const [tp,          setTp]          = useState('');
  const [leverage,    setLeverage]    = useState(10);
  const [margin,      setMargin]      = useState('');
  const [price,       setPrice]       = useState(null);
  const [loading,     setLoading]     = useState(false);
  const [result,      setResult]      = useState(null);
  const [error,       setError]       = useState('');
  const [openTrades,  setOpenTrades]  = useState([]);
  const [livePrices,  setLivePrices]  = useState({});
  const [exitLoading, setExitLoading] = useState('');
  const [exitMsg,     setExitMsg]     = useState(null);
  const openRef = useRef([]);
  const ivlRef  = useRef(null);

  useEffect(() => {
    fetchPrice();
  }, [symbol]);

  useEffect(() => {
    fetchOpenTrades();
    ivlRef.current = setInterval(refreshPrices, 4000);
    return () => clearInterval(ivlRef.current);
  }, []);

  async function fetchPrice() {
    setPrice(null);
    try {
      const r = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${symbol}`);
      const d = await r.json();
      setPrice(parseFloat(d.price));
    } catch { /* ignore */ }
  }

  async function fetchOpenTrades() {
    const res  = await fetch('/api/trades?status=open&limit=50');
    const data = await res.json();
    const list = data.trades || [];
    setOpenTrades(list);
    openRef.current = list;
    refreshPricesFor(list);
  }

  async function refreshPrices() {
    refreshPricesFor(openRef.current);
  }

  async function refreshPricesFor(list) {
    if (!list.length) return;
    setLivePrices(await fetchLivePrices(list));
  }

  async function placeSpot() {
    setError(''); setResult(null);
    if (side === 'BUY' && (!amount || parseFloat(amount) < 10)) {
      setError('Enter USDT amount (min $10)'); return;
    }
    setLoading(true);
    try {
      const ctrl  = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      const res   = await fetch('/api/trade/manual', {
        method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol, side,
          usdtAmount:        side === 'BUY' ? parseFloat(amount) : undefined,
          stopLossPercent:   sl ? parseFloat(sl)   : undefined,
          takeProfitPercent: tp ? parseFloat(tp)   : undefined,
        }),
      });
      clearTimeout(timer);
      const data = await res.json();
      if (!res.ok) { setError(data.error || 'Order failed'); return; }
      setResult(`${data.trade.side} ${data.order.qty} ${symbol.replace('USDT','')} @ $${data.order.price?.toLocaleString()}`);
      setAmount(''); setSl(''); setTp('');
      onTradeComplete?.();
      fetchOpenTrades();
    } catch (err) {
      setError(err.name === 'AbortError' ? 'Request timed out — check History' : `Error: ${err.message}`);
    } finally { setLoading(false); }
  }

  async function placeFutures() {
    setError(''); setResult(null);
    if (!margin || parseFloat(margin) < 5) { setError('Minimum margin is $5'); return; }
    setLoading(true);
    try {
      const ctrl  = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      const res   = await fetch('/api/trade/futures', {
        method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol,
          side:              side === 'BUY' ? 'BUY' : 'SELL',
          usdtMargin:        parseFloat(margin),
          leverage,
          stopLossPercent:   sl ? parseFloat(sl) : undefined,
          takeProfitPercent: tp ? parseFloat(tp) : undefined,
        }),
      });
      clearTimeout(timer);
      const data = await res.json();
      if (!res.ok) { setError(data.error || 'Order failed'); return; }
      const s = data.trade;
      setResult(`${side === 'BUY' ? 'LONG' : 'SHORT'} ${s.qty} ${symbol.replace('USDT','')} @ $${s.price?.toLocaleString()} × ${leverage}x${s.stopLoss ? ` | SL:$${s.stopLoss}` : ''}${s.takeProfit ? ` | TP:$${s.takeProfit}` : ''}`);
      setMargin(''); setSl(''); setTp('');
      onTradeComplete?.();
      fetchOpenTrades();
    } catch (err) {
      setError(err.name === 'AbortError' ? 'Request timed out — check History' : `Error: ${err.message}`);
    } finally { setLoading(false); }
  }

  async function exitTrade(tradeId) {
    setExitMsg(null); setExitLoading(tradeId);
    try {
      const ctrl  = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      const res   = await fetch('/api/trade/exit', {
        method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tradeId }),
      });
      clearTimeout(timer);
      const data = await res.json();
      if (!res.ok) { setExitMsg({ err: data.error || 'Exit failed' }); return; }
      setExitMsg({ ok: `Exited @ $${data.order?.price?.toLocaleString()} · P&L: ${data.profit >= 0 ? '+' : ''}$${data.profit?.toFixed(4)}` });
      onTradeComplete?.();
      fetchOpenTrades();
    } catch (err) {
      setExitMsg({ err: err.name === 'AbortError' ? 'Timed out — check History' : 'Network error' });
    } finally { setExitLoading(''); }
  }

  const usdtBal  = balances?.balances?.find(b => b.asset === 'USDT')?.free || 0;
  const posValue = price && margin ? (parseFloat(margin) * leverage).toFixed(2) : null;
  const liqEst   = price && margin && side === 'BUY'
    ? (price * (1 - 1 / leverage * 0.9)).toFixed(2) : null;

  const isLong = side === 'BUY';

  return (
    <div className="card glow-border p-5 mb-5">
      {/* Header + mode tabs */}
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
          <Zap size={15} className="text-blue-500" /> Quick Trade
        </h2>
        <div className="flex gap-1 bg-slate-100 rounded-lg p-0.5">
          {['spot','futures'].map(m => (
            <button key={m} onClick={() => { setMode(m); setError(''); setResult(null); }}
              className="px-3 py-1 rounded-md text-xs font-bold transition-all"
              style={{
                background:  mode === m ? '#fff' : 'transparent',
                color:       mode === m ? '#1e40af' : '#64748b',
                boxShadow:   mode === m ? '0 1px 3px rgba(0,0,0,0.08)' : 'none',
              }}>
              {m.charAt(0).toUpperCase() + m.slice(1)}
              {m === 'futures' && balances?.accountType === 'testnet' && (
                <span className="ml-1 text-[9px] font-bold text-amber-500">N/A</span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Symbol + price */}
      <div className="flex items-center justify-between gap-3 mb-4 flex-wrap">
        <SymbolSearch value={symbol} onChange={s => { setSymbol(s); setError(''); setResult(null); }} size="sm" />
        {price && (
          <div className="flex items-baseline gap-1.5">
            <span className="text-lg font-bold text-slate-900">
              ${price.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 })}
            </span>
            <button onClick={fetchPrice} className="text-[10px] text-blue-500 hover:underline">↻</button>
          </div>
        )}
      </div>

      {/* Side buttons — inactive side is a translucent tint, not a near-white fill */}
      <div className="flex gap-2 mb-4">
        <motion.button onClick={() => setSide('BUY')} whileTap={{ scale: 0.97 }}
          className="flex-1 rounded-lg border py-2.5 text-sm font-bold transition-all"
          style={{
            background:  isLong ? 'var(--success)'       : 'rgba(16,185,129,0.09)',
            color:       isLong ? '#04120c'              : 'var(--success)',
            borderColor: isLong ? 'var(--success)'       : 'rgba(16,185,129,0.35)',
            boxShadow:   isLong ? '0 6px 20px -6px rgba(16,185,129,0.6)' : 'none',
          }}>
          {mode === 'futures' ? 'LONG' : <><ArrowUpCircle size={13} className="inline mr-1" />BUY</>}
        </motion.button>
        <motion.button onClick={() => setSide('SELL')} whileTap={{ scale: 0.97 }}
          className="flex-1 rounded-lg border py-2.5 text-sm font-bold transition-all"
          style={{
            background:  !isLong ? 'var(--danger)'       : 'rgba(239,68,68,0.09)',
            color:       !isLong ? '#140405'             : 'var(--danger)',
            borderColor: !isLong ? 'var(--danger)'       : 'rgba(239,68,68,0.35)',
            boxShadow:   !isLong ? '0 6px 20px -6px rgba(239,68,68,0.55)' : 'none',
          }}>
          {mode === 'futures' ? 'SHORT' : <><ArrowDownCircle size={13} className="inline mr-1" />SELL</>}
        </motion.button>
      </div>

      {mode === 'spot' ? (
        <>
          {/* Spot form */}
          <div className="text-xs text-slate-500 bg-slate-50 px-3 py-1.5 rounded-lg mb-3">
            USDT available: <strong className="text-slate-700">${usdtBal.toFixed(2)}</strong>
          </div>
          <div className="space-y-3">
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1.5">
                {side === 'BUY' ? 'Amount to spend (USDT)' : 'Qty to sell (leave blank = close open position)'}
              </label>
              <input type="number" min="10" placeholder={side === 'BUY' ? 'e.g. 100' : 'optional'}
                value={amount} onChange={e => setAmount(e.target.value)}
                className="input w-full" />
              {side === 'BUY' && price && amount && (
                <div className="text-xs text-slate-400 mt-1">
                  ≈ <strong>{(parseFloat(amount)/price).toFixed(6)}</strong> {symbol.replace('USDT','')}
                </div>
              )}
              {side === 'BUY' && (
                <div className="flex gap-1.5 mt-2">
                  {[25,50,75,100].map(p => (
                    <button key={p} onClick={() => setAmount((usdtBal * p / 100).toFixed(2))}
                      className="flex-1 py-1 text-xs font-semibold rounded border border-slate-200 hover:border-blue-400 hover:text-blue-600 transition-colors">
                      {p}%
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">SL % <span className="text-slate-400 font-normal">(opt)</span></label>
                <div className="flex items-center gap-1">
                  <input type="number" min="0.1" max="50" step="0.1" placeholder="2"
                    value={sl} onChange={e => setSl(e.target.value)} className="input flex-1 text-sm" />
                  <span className="text-xs text-slate-400">%</span>
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">TP % <span className="text-slate-400 font-normal">(opt)</span></label>
                <div className="flex items-center gap-1">
                  <input type="number" min="0.1" max="100" step="0.1" placeholder="4"
                    value={tp} onChange={e => setTp(e.target.value)} className="input flex-1 text-sm" />
                  <span className="text-xs text-slate-400">%</span>
                </div>
              </div>
            </div>
          </div>
        </>
      ) : (
        <>
          {/* Testnet block */}
          {balances?.accountType === 'testnet' && (
            <div className="mb-4 px-3 py-3 rounded-xl border border-amber-200 bg-amber-50 text-amber-800 text-xs flex items-start gap-2">
              <AlertTriangle size={14} className="shrink-0 mt-0.5 text-amber-500" />
              <span>
                <strong>Testnet API key detected.</strong> Futures trading is only available with a live Binance account.
                Switch to a real API key in <a href="/dashboard/apikeys" className="underline font-semibold">API Keys</a>.
              </span>
            </div>
          )}
          {/* Futures form */}
          <div className="mb-3">
            <label className="block text-xs font-semibold text-slate-600 mb-2">Leverage</label>
            <div className="flex flex-wrap gap-1.5">
              {LEVERAGES.map(lv => (
                <button key={lv} onClick={() => setLeverage(lv)}
                  className="px-2.5 py-1 rounded-lg text-xs font-bold border transition-all"
                  style={{
                    background:  leverage === lv ? 'var(--accent)' : 'var(--surface-2)',
                    color:       leverage === lv ? '#fff'    : '#64748b',
                    borderColor: leverage === lv ? '#2563eb' : '#e2e8f0',
                  }}>
                  {lv}x
                </button>
              ))}
            </div>
          </div>
          <div className="mb-3">
            <label className="block text-xs font-semibold text-slate-600 mb-1.5">Margin (USDT)</label>
            <input type="number" min="5" placeholder="e.g. 50"
              value={margin} onChange={e => setMargin(e.target.value)}
              className="input w-full" />
            <div className="flex gap-4 mt-1.5 text-xs text-slate-400">
              {posValue && <span>Position: <strong className="text-slate-700">${posValue}</strong></span>}
              {liqEst   && <span>Est. Liq: <strong className="text-red-500">${liqEst}</strong></span>}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">SL % <span className="text-slate-400 font-normal">(opt)</span></label>
              <div className="flex items-center gap-1">
                <input type="number" min="0.1" max="50" step="0.1" placeholder="2"
                  value={sl} onChange={e => setSl(e.target.value)} className="input flex-1 text-sm" />
                <span className="text-xs text-slate-400">%</span>
              </div>
              {sl && price && (
                <div className="text-[10px] text-red-400 mt-0.5">
                  Liq at ${(price * (isLong ? 1 - parseFloat(sl)/100 : 1 + parseFloat(sl)/100)).toFixed(2)}
                </div>
              )}
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">TP % <span className="text-slate-400 font-normal">(opt)</span></label>
              <div className="flex items-center gap-1">
                <input type="number" min="0.1" max="500" step="0.1" placeholder="4"
                  value={tp} onChange={e => setTp(e.target.value)} className="input flex-1 text-sm" />
                <span className="text-xs text-slate-400">%</span>
              </div>
              {tp && price && (
                <div className="text-[10px] text-emerald-500 mt-0.5">
                  Target ${(price * (isLong ? 1 + parseFloat(tp)/100 : 1 - parseFloat(tp)/100)).toFixed(2)}
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {error && (
        <div className="mt-3 px-3 py-2 rounded-lg bg-red-50 border border-red-200 text-red-600 text-xs flex items-center gap-2">
          <AlertTriangle size={13} /> {error}
        </div>
      )}
      {result && (
        <div className="mt-3 px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs flex items-center gap-2">
          <CheckCircle2 size={13} /> {result}
        </div>
      )}

      <button
        onClick={mode === 'spot' ? placeSpot : placeFutures}
        disabled={loading || (mode === 'futures' && balances?.accountType === 'testnet')}
        className="w-full mt-4 py-2.5 rounded-xl text-sm font-bold flex items-center justify-center gap-2 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
        style={{ background: isLong ? '#16a34a' : '#dc2626', color: '#fff' }}>
        {loading
          ? <RefreshCw size={15} className="animate-spin" />
          : isLong ? <ArrowUpCircle size={15} /> : <ArrowDownCircle size={15} />}
        {loading ? 'Placing...' : mode === 'futures'
          ? `Open ${isLong ? 'LONG' : 'SHORT'} — ${leverage}x`
          : `Place ${side} Order`}
      </button>

      {/* Open positions */}
      {showPositions && openTrades.length > 0 && (
        <div className="mt-5 pt-4 border-t border-slate-100">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-bold text-slate-700">Open Positions</span>
            <span className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse" />
          </div>

          {exitMsg?.err && (
            <div className="mb-2 px-3 py-1.5 rounded-lg bg-red-50 border border-red-200 text-red-600 text-xs flex items-center gap-2">
              <AlertTriangle size={12} /> {exitMsg.err}
            </div>
          )}
          {exitMsg?.ok && (
            <div className="mb-2 px-3 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs flex items-center gap-2">
              <CheckCircle2 size={12} /> {exitMsg.ok}
            </div>
          )}

          <div className="space-y-2">
            {openTrades.map(t => {
              const live   = livePrices[priceKey(t)];
              const { pnl, pnlPct } = unrealized(t, live);
              const up     = pnl !== null && pnl >= 0;
              const badge  = sideBadge(t);
              const mkt    = marketBadge(t);
              return (
                <div key={t._id} className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border border-slate-100 bg-slate-50">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-xs font-bold text-slate-900">{t.symbol}</span>
                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${mkt.className}`}>{mkt.label}</span>
                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${badge.className}`}>{badge.label}</span>
                      {t.source === 'bot' && <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-violet-50 text-violet-600">Bot</span>}
                    </div>
                    <div className="flex items-center gap-3 mt-1 text-[11px]">
                      <span className="text-slate-400">@ <span className="font-mono font-semibold text-slate-700">${t.price?.toLocaleString()}</span></span>
                      <span className="text-slate-400">qty <span className="font-mono text-slate-700">{t.qty}</span></span>
                      {pnl !== null && (
                        <span className={`font-bold ${up ? 'text-emerald-600' : 'text-red-500'}`}>
                          {up ? '+' : ''}${pnl} ({up ? '+' : ''}{pnlPct}%)
                        </span>
                      )}
                    </div>
                  </div>
                  <button onClick={() => exitTrade(t._id)} disabled={exitLoading === t._id}
                    className="shrink-0 flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold disabled:opacity-50 transition-all"
                    style={{ background: 'rgba(239,68,68,0.1)', color: 'var(--danger)', border: '1px solid rgba(239,68,68,0.3)' }}>
                    {exitLoading === t._id ? <RefreshCw size={11} className="animate-spin" /> : <LogOut size={11} />}
                    Exit
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
