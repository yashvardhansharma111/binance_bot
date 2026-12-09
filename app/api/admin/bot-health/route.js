import { NextResponse } from 'next/server';
import User from '@/lib/models/User';
import Trade from '@/lib/models/Trade';
import BotLog from '@/lib/models/BotLog';
import BotSettings from '@/lib/models/BotSettings';
import { getAdmin } from '@/lib/adminBots';
import { riskRewardError, futuresConfig, STOP_OFF_ERROR } from '@/lib/marketSettings';
import { isUnprotected, spotPrices } from '@/lib/positionHealth';
import { sendPush } from '@/lib/fcm';

export const dynamic = 'force-dynamic';

/** Why this user's manual config blocks the bot (null = fine or Smart Auto on). */
function unsafeReason(s) {
  if (s.smart?.enabled) return null;
  if (s.spotEnabled !== false && s.useStopLoss === false) return STOP_OFF_ERROR;
  if (s.spotEnabled !== false) {
    const e = riskRewardError(s.stopLossPercent ?? 2, s.takeProfitPercent ?? 4, 'Spot stop loss');
    if (e) return e;
  }
  const f = futuresConfig(s);
  if (f.enabled) return riskRewardError(f.stopLossPercent, f.takeProfitPercent, 'Futures stop loss');
  return null;
}

async function health() {
  const [settings, open, prices] = await Promise.all([
    BotSettings.find({}).lean(),
    Trade.find({ status: 'open', side: 'BUY', market: { $ne: 'futures' }, source: { $ne: 'manual' },
      strategy: { $ne: 'smart-trend' }, forceStop: { $ne: true }, demo: { $ne: true } }).lean(),
    spotPrices().catch(() => ({})),
  ]);
  const byUser = Object.fromEntries(settings.map(s => [String(s.userId), s]));

  const unsafe = settings.map(s => ({ userId: String(s.userId), reason: unsafeReason(s) })).filter(x => x.reason);

  const agg = {};
  for (const t of open) {
    const k = String(t.userId);
    if (!isUnprotected(t, byUser[k]?.useStopLoss)) continue;
    const invested = t.total || t.price * t.qty;
    const now = prices[t.symbol];
    const x = (agg[k] ||= { userId: k, trades: 0, invested: 0, unrealised: 0 });
    x.trades++; x.invested += invested; x.unrealised += now ? now * t.qty - invested : 0;
  }
  const unprotected = Object.values(agg).sort((a, b) => a.unrealised - b.unrealised);

  const ids = [...new Set([...unsafe.map(u => u.userId), ...unprotected.map(u => u.userId)])];
  const users = await User.find({ _id: { $in: ids } }).select('email botActive status').lean();
  const U = Object.fromEntries(users.map(u => [String(u._id), u]));
  const withUser = (x) => ({ ...x, email: U[x.userId]?.email || '?', botActive: !!U[x.userId]?.botActive });
  return {
    unsafe: unsafe.filter(u => U[u.userId]?.status !== 'blocked').map(withUser),
    unprotected: unprotected.map(withUser),
    totals: {
      unprotectedTrades: unprotected.reduce((s, x) => s + x.trades, 0),
      invested: unprotected.reduce((s, x) => s + x.invested, 0),
      unrealised: unprotected.reduce((s, x) => s + x.unrealised, 0),
    },
  };
}

/** GET — users whose settings block the bot, and users with positions that have no working stop. */
export async function GET() {
  const admin = await getAdmin();
  if (!admin) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  return NextResponse.json(await health());
}

const MESSAGES = {
  unsafe: {
    title: '⚠️ Your bot is not opening trades',
    body: 'Your stop-loss / take-profit settings are unsafe, so the bot is paused for new trades. Open Settings to fix them, or switch on Smart Auto.',
    log: '⚠️ Reminder from TrickyX: your stop-loss / take-profit settings are unsafe, so the bot opens no new trades. Fix them in Settings or switch on Smart Auto.',
  },
  unprotected: {
    title: '🛡️ Positions without a stop-loss',
    body: 'Some of your open positions have no working stop-loss. Open your Dashboard to add a protection stop or keep holding — your choice.',
    log: '🛡️ Reminder from TrickyX: some open positions have no working stop-loss. See the card on your Dashboard to add a protection stop or keep holding.',
  },
};

/** POST { target: 'unsafe' | 'unprotected' } — push notification + bot-log note to each of those users. */
export async function POST(req) {
  const admin = await getAdmin();
  if (!admin) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const { target } = await req.json().catch(() => ({}));
  const m = MESSAGES[target];
  if (!m) return NextResponse.json({ error: 'target must be unsafe or unprotected' }, { status: 400 });
  const list = (await health())[target];
  for (const u of list) {
    await BotLog.create({ userId: u.userId, level: 'warn', message: m.log }).catch(() => {});
    await sendPush(u.userId, m.title, m.body, { url: target === 'unsafe' ? '/dashboard/settings' : '/dashboard' }).catch(() => {});
  }
  console.log(`[Admin] ${admin.email} sent '${target}' reminder to ${list.length} user(s)`);
  return NextResponse.json({ sent: list.length });
}
