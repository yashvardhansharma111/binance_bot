'use client';
import { Info } from 'lucide-react';

const money = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}$${Math.abs(n ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const tone = (n) => (n > 0 ? 'text-emerald-600' : n < 0 ? 'text-red-500' : 'text-slate-500');

function Cell({ label, value, sub }) {
  return (
    <div className="min-w-0 rounded-lg border border-slate-200 bg-slate-50 p-3">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{label}</p>
      <p className={`mt-1 font-mono text-lg font-bold ${tone(value)}`}>{money(value)}</p>
      <p className="mt-0.5 text-xs text-slate-500">{sub}</p>
    </div>
  );
}

/**
 * Where the user's P&L comes from: the bot since its upgrade, everything already closed,
 * and open positions (older ones apart). Most of a loss on screen is usually old open
 * positions moving with the market, not new bot trades.
 */
export default function PnlSplitCard({ data }) {
  if (!data) return null;
  const { sinceUpgrade: s, realised: r, open } = data;
  const day = new Date(data.upgradeDate).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  const oldPct = open.old.invested ? (100 * open.old.unrealised) / open.old.invested : 0;

  return (
    <div className="card glow-border mb-5 p-4">
      <p className="mb-3 text-sm font-bold text-slate-800">Where your P&amp;L comes from</p>
      <div className="grid gap-3 sm:grid-cols-3">
        <Cell label={`Bot since ${day}`} value={s.pnl}
          sub={s.n ? `${s.n} closed trade${s.n === 1 ? '' : 's'} · ${Math.round((100 * s.wins) / s.n)}% won` : 'No closed trades yet'} />
        <Cell label="All closed trades" value={r.pnl}
          sub={`${r.n} trade${r.n === 1 ? '' : 's'} · profit or loss already booked`} />
        <Cell label="Open positions now" value={open.old.unrealised + open.new.unrealised}
          sub={open.old.n
            ? `${open.old.n} opened before ${day}: ${money(open.old.unrealised)} (${oldPct.toFixed(0)}%)${open.new.n ? ` · ${open.new.n} newer: ${money(open.new.unrealised)}` : ''}`
            : `${open.new.n} open · not sold yet`} />
      </div>
      {open.old.n > 0 && open.old.unrealised < 0 && (
        <p className="mt-3 flex gap-1.5 text-xs text-slate-500">
          <Info size={13} className="mt-0.5 shrink-0" />
          The open-position figure moves with the market and is not booked until sold. Positions opened before {day} have no
          working stop — use the protection card above to cap further loss, or keep holding.
        </p>
      )}
    </div>
  );
}
