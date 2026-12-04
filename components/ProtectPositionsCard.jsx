'use client';
import { useEffect, useState } from 'react';
import { ShieldAlert, Shield, RefreshCw } from 'lucide-react';

const money = (n) => `${n < 0 ? '−' : ''}$${Math.abs(n ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const price = (n) => (n == null ? '—' : n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4) : n.toPrecision(4));

/**
 * Open positions without a working stop-loss — the user decides: add a protection stop
 * (sell if the price falls X% more) or keep holding. Nothing changes without a click.
 */
export default function ProtectPositionsCard() {
  const [h, setH] = useState(null);
  const [pct, setPct] = useState(10);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const load = () => fetch('/api/positions/protect').then(r => (r.ok ? r.json() : null)).then(setH).catch(() => {});
  useEffect(() => { load(); }, []);

  if (!h || !h.count) return msg ? <p className="mb-5 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">{msg}</p> : null;
  if (h.snoozedUntil && new Date(h.snoozedUntil) > new Date()) return null;

  async function act(body) {
    setBusy(true); setMsg('');
    try {
      const res = await fetch('/api/positions/protect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const r = await res.json();
      if (!res.ok) throw new Error(r.error || 'Failed');
      setMsg(body.action === 'protect'
        ? `🛡️ Protection stop set on ${r.set} position(s) — the bot sells any that fall ${r.percent}% below today's price.`
        : '');
      await load();
    } catch (e) { setMsg(`✗ ${e.message}`); }
    setBusy(false);
  }

  function protect() {
    if (!window.confirm(
      `Add a protection stop to ${h.count} position(s)?\n\n` +
      `The bot will SELL each one if its price falls another ${pct}% from today's price.\n` +
      `That locks in the loss so far (now ${money(h.unrealised)}) plus up to ${pct}% more — but stops it from growing further.\n\n` +
      'If prices go up, nothing is sold. This works even when your bot is stopped.')) return;
    act({ action: 'protect', percent: pct });
  }

  const down = h.unrealised < 0;
  return (
    <div className="card glow-border mb-5 border border-red-200 p-4">
      <div className="flex flex-wrap items-start gap-3">
        <ShieldAlert size={20} className="mt-0.5 shrink-0 text-red-500" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold text-slate-800">
            {h.count} open position{h.count === 1 ? '' : 's'} without a working stop-loss
            <span className={`ml-2 font-mono ${down ? 'text-red-500' : 'text-emerald-600'}`}>{money(h.unrealised)} ({h.pct.toFixed(1)}%)</span>
          </p>
          <p className="mt-0.5 text-xs text-slate-500">
            {h.stopLossSettingOff ? 'Your stop-loss setting is OFF, so ' : ''}
            if the market keeps falling these keep losing — nothing will sell them. You decide what happens.
          </p>
        </div>
      </div>

      <ul className="mt-3 divide-y divide-slate-100 text-xs">
        {h.items.slice(0, 5).map(i => (
          <li key={i.id} className="flex items-center justify-between gap-3 py-1.5">
            <span className="min-w-0 truncate">
              <strong className="text-slate-700">{i.symbol.replace('USDT', '')}</strong>
              <span className="text-slate-400"> · bought ${price(i.entry)} → now ${price(i.now)} · {i.ageDays}d</span>
            </span>
            <span className={`shrink-0 font-mono font-semibold ${i.unrealised < 0 ? 'text-red-500' : 'text-emerald-600'}`}>
              {money(i.unrealised)} ({i.pct.toFixed(1)}%)
            </span>
          </li>
        ))}
        {h.count > 5 && <li className="py-1.5 text-slate-400">+ {h.count - 5} more</li>}
      </ul>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <span className="text-xs text-slate-500">Sell if price falls</span>
        <select value={pct} onChange={e => setPct(Number(e.target.value))} className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs">
          {(h.choices || [5, 10, 15, 20]).map(c => <option key={c} value={c}>{c}% more</option>)}
        </select>
        <button onClick={protect} disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-red-700 disabled:opacity-50">
          {busy ? <RefreshCw size={12} className="animate-spin" /> : <Shield size={12} />} Add protection stop
        </button>
        <button onClick={() => act({ action: 'snooze' })} disabled={busy}
          className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50">
          Keep holding (remind me in 7 days)
        </button>
      </div>
      <p className="mt-2 text-[11px] text-slate-400">
        You can also sell any position yourself from Trades. Holding means waiting for prices to recover — that may or may not happen.
      </p>
      {msg && <p className="mt-1 text-xs font-medium text-slate-600">{msg}</p>}
    </div>
  );
}
