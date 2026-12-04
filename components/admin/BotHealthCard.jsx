'use client';
import { useEffect, useState } from 'react';
import { RefreshCw, Bell, ShieldAlert, SlidersHorizontal } from 'lucide-react';

const money = (n) => `${n < 0 ? '−' : ''}$${Math.abs(n ?? 0).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;

/** Admin: users whose settings block the bot + users with positions that have no working stop. */
export default function BotHealthCard() {
  const [h, setH] = useState(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [open, setOpen] = useState('');

  const load = () => fetch('/api/admin/bot-health').then(r => (r.ok ? r.json() : null)).then(setH).catch(() => {});
  useEffect(() => { load(); }, []);

  async function remind(target, n) {
    if (!window.confirm(`Send a reminder to ${n} user(s)?\n\nThey get a push notification (if they enabled it) and a note in their bot log.`)) return;
    setBusy(target); setMsg('');
    try {
      const res = await fetch('/api/admin/bot-health', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target }) });
      const r = await res.json();
      if (!res.ok) throw new Error(r.error || 'Failed');
      setMsg(`✓ Reminder sent to ${r.sent} user(s)`);
    } catch (e) { setMsg(`✗ ${e.message}`); }
    setBusy('');
  }

  if (!h) return (
    <div className="card glow-border mb-6 flex items-center gap-2 p-5 text-sm text-slate-400"><RefreshCw size={14} className="animate-spin" /> Loading bot health…</div>
  );

  const T = h.totals;
  return (
    <div className="card glow-border mb-6 p-5">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-base font-bold text-slate-900">Bot health</h2>
        <button onClick={load} className="text-xs font-semibold text-slate-500 hover:text-slate-700"><RefreshCw size={12} className="inline" /> Refresh</button>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
          <div className="flex items-center gap-2 text-sm font-bold text-amber-800"><SlidersHorizontal size={15} /> {h.unsafe.length} user{h.unsafe.length === 1 ? '' : 's'} — unsafe SL/TP</div>
          <p className="mt-0.5 text-xs text-amber-700">Their bot opens no new trades until they fix Settings or turn on Smart Auto.</p>
          <div className="mt-2 flex gap-2">
            <button onClick={() => remind('unsafe', h.unsafe.length)} disabled={!h.unsafe.length || busy}
              className="inline-flex items-center gap-1 rounded-md bg-amber-600 px-2.5 py-1 text-xs font-bold text-white disabled:opacity-40">
              {busy === 'unsafe' ? <RefreshCw size={11} className="animate-spin" /> : <Bell size={11} />} Send reminder
            </button>
            <button onClick={() => setOpen(open === 'unsafe' ? '' : 'unsafe')} className="text-xs font-semibold text-amber-700">{open === 'unsafe' ? 'Hide' : 'Show'} list</button>
          </div>
        </div>

        <div className="rounded-lg border border-red-200 bg-red-50 p-3">
          <div className="flex items-center gap-2 text-sm font-bold text-red-700"><ShieldAlert size={15} /> {T.unprotectedTrades} live positions without a working stop</div>
          <p className="mt-0.5 text-xs text-red-600">
            {h.unprotected.length} users · {money(T.invested)} invested · <strong>{money(T.unrealised)}</strong> now. Users choose on their Dashboard: protection stop or keep holding.
          </p>
          <div className="mt-2 flex gap-2">
            <button onClick={() => remind('unprotected', h.unprotected.length)} disabled={!h.unprotected.length || busy}
              className="inline-flex items-center gap-1 rounded-md bg-red-600 px-2.5 py-1 text-xs font-bold text-white disabled:opacity-40">
              {busy === 'unprotected' ? <RefreshCw size={11} className="animate-spin" /> : <Bell size={11} />} Send reminder
            </button>
            <button onClick={() => setOpen(open === 'unprotected' ? '' : 'unprotected')} className="text-xs font-semibold text-red-700">{open === 'unprotected' ? 'Hide' : 'Show'} list</button>
          </div>
        </div>
      </div>
      {msg && <p className="mt-2 text-xs font-medium text-slate-600">{msg}</p>}

      {open === 'unsafe' && (
        <ul className="mt-3 max-h-64 divide-y divide-slate-100 overflow-auto text-xs">
          {h.unsafe.map(u => (
            <li key={u.userId} className="flex flex-wrap justify-between gap-2 py-1.5">
              <span className="font-medium text-slate-700">{u.email}{u.botActive && <span className="ml-1 text-emerald-600">· bot on</span>}</span>
              <span className="text-slate-500">{u.reason}</span>
            </li>
          ))}
        </ul>
      )}
      {open === 'unprotected' && (
        <ul className="mt-3 max-h-64 divide-y divide-slate-100 overflow-auto text-xs">
          {h.unprotected.map(u => (
            <li key={u.userId} className="flex flex-wrap justify-between gap-2 py-1.5">
              <span className="font-medium text-slate-700">{u.email}{u.botActive && <span className="ml-1 text-emerald-600">· bot on</span>}</span>
              <span className="font-mono text-slate-600">{u.trades} trades · {money(u.invested)} in · <strong className={u.unrealised < 0 ? 'text-red-500' : 'text-emerald-600'}>{money(u.unrealised)}</strong></span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
