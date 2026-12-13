'use client';
import { useEffect, useState } from 'react';
import { PauseCircle, KeyRound, RefreshCw } from 'lucide-react';

/**
 * Dashboard alerts for things that only showed up in the bot log before:
 * the bot is ON but paused by its stop loss settings, or the exchange rejects the API key.
 * Nothing changes without the user's click.
 */
export default function BotAlerts() {
  const [a, setA] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const load = () => fetch('/api/bot/alerts').then(r => (r.ok ? r.json() : null)).then(setA).catch(() => {});
  useEffect(() => { load(); }, []);

  async function fixStops() {
    const { stopLossPercent: sl, takeProfitPercent: tp } = a.fix;
    if (!window.confirm(
      `Turn the spot stop loss ON at ${sl}% (take profit ${tp}%)?\n\n` +
      `New bot trades will sell if they fall ${sl}%. Your current open positions are not changed.`)) return;
    setBusy(true); setMsg('');
    try {
      const res = await fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ useStopLoss: true, stopLossPercent: sl, takeProfitPercent: tp }) });
      const r = await res.json();
      if (!res.ok) throw new Error(r.error || 'Failed');
      setMsg(`✓ Stop loss ON at ${sl}% — the bot can open trades again.`);
      await load();
    } catch (e) { setMsg(`✗ ${e.message} — open Bot Config to fix it.`); }
    setBusy(false);
  }

  if (!a) return null;
  return (
    <>
      {msg && <p className="mb-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-2.5 text-sm text-slate-700">{msg}</p>}

      {a.paused && (
        <div className="card glow-border mb-5 border border-amber-200 p-4">
          <div className="flex items-start gap-3">
            <PauseCircle size={20} className="mt-0.5 shrink-0 text-amber-500" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-bold text-slate-800">Your bot is ON but not opening any trades</p>
              <p className="mt-0.5 text-xs text-slate-500">{a.paused}.</p>
              <div className="mt-3 flex flex-wrap gap-2">
                {a.fix && (
                  <button onClick={fixStops} disabled={busy}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">
                    {busy && <RefreshCw size={12} className="animate-spin" />} Turn on {a.fix.stopLossPercent}% stop loss
                  </button>
                )}
                <a href="/dashboard/settings" className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                  Use Smart Auto or edit settings →
                </a>
              </div>
            </div>
          </div>
        </div>
      )}

      {a.keyError && (
        <div className="card glow-border mb-5 border border-red-200 p-4">
          <div className="flex items-start gap-3">
            <KeyRound size={20} className="mt-0.5 shrink-0 text-red-500" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-bold text-slate-800">Your exchange is rejecting the bot&apos;s orders</p>
              <p className="mt-0.5 break-words text-xs text-slate-500">{a.keyError.message}</p>
              <p className="mt-1.5 text-xs text-slate-600">
                Until this is fixed the bot cannot sell — stop losses and take profits will not work. In your exchange&apos;s API
                Management, enable <strong>Spot &amp; Margin Trading</strong> for this key. If the key has an IP restriction,
                add our server IP (ask Support for it) or remove the restriction — or create a new key and add it in API Keys.
              </p>
              <a href="/dashboard/apikeys" className="mt-2 inline-block text-xs font-semibold text-red-600 hover:underline">Open API Keys →</a>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
