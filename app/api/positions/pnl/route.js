import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { connectDB } from '@/lib/db';
import User from '@/lib/models/User';
import Trade from '@/lib/models/Trade';
import { tradeScope } from '@/bot/services/demo';
import { spotPrices } from '@/lib/positionHealth';
import { BOT_UPGRADE_DATE } from '@/lib/marketSettings';

export const dynamic = 'force-dynamic';

const round = (n) => Math.round(n * 100) / 100;
const fix = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, round(v)]));

/**
 * GET — the user's P&L split so it is clear where a loss comes from:
 *   realised      all closed trades (one row per position — spot BUY / futures opening record)
 *   sinceUpgrade  closed trades opened on or after BOT_UPGRADE_DATE
 *   open          open spot positions valued now, split into old (before the upgrade) and new
 */
export async function GET() {
  const session = await getServerSession(authOptions);
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  await connectDB();
  const user = await User.findOne({ email: session.user.email }).select('_id tradingAccount').lean();
  if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 });
  const scope = tradeScope(user);

  const closed = await Trade.find({
    userId: user._id, status: 'closed', ...scope,
    $or: [{ market: 'futures', reason: /^Futures / }, { market: { $ne: 'futures' }, side: 'BUY' }],
  }).select('profit createdAt').lean();
  const realised = { pnl: 0, n: 0, wins: 0 }, since = { pnl: 0, n: 0, wins: 0 };
  for (const t of closed) {
    const p = t.profit || 0;
    const into = new Date(t.createdAt) >= BOT_UPGRADE_DATE ? [realised, since] : [realised];
    for (const x of into) { x.pnl += p; x.n++; if (p > 0) x.wins++; }
  }

  const open = await Trade.find({ userId: user._id, status: 'open', side: 'BUY', market: { $ne: 'futures' }, ...scope })
    .select('symbol price qty total createdAt').lean();
  const prices = open.length ? await spotPrices().catch(() => ({})) : {};
  const old = { n: 0, invested: 0, unrealised: 0 }, fresh = { n: 0, invested: 0, unrealised: 0 };
  for (const t of open) {
    const b = new Date(t.createdAt) < BOT_UPGRADE_DATE ? old : fresh;
    b.n++;
    b.invested += t.total || t.price * t.qty || 0;
    if (prices[t.symbol]) b.unrealised += (prices[t.symbol] - t.price) * t.qty;
  }

  return NextResponse.json({
    upgradeDate: BOT_UPGRADE_DATE,
    realised: fix(realised), sinceUpgrade: fix(since),
    open: { old: fix(old), new: fix(fresh) },
  });
}
