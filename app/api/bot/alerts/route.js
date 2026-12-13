import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { connectDB } from '@/lib/db';
import User from '@/lib/models/User';
import BotSettings from '@/lib/models/BotSettings';
import BotLog from '@/lib/models/BotLog';
import { botBlockReason, MAX_STOP_LOSS_PERCENT } from '@/lib/marketSettings';

export const dynamic = 'force-dynamic';

// Exchange answers that mean the API key itself must be fixed by the user.
const KEY_ERROR = /code -2015|code -2014|Invalid API-key|API-key format invalid|Signature for this request is not valid/i;

/**
 * GET — problems the user cannot see from the dashboard otherwise:
 *   paused    the bot is ON but opens no trades because of its stop loss settings
 *   keyError  the exchange rejected the API key in the last 6 hours (bot cannot sell)
 *   fix       stop loss / take profit the one-click fix would set (spot)
 */
export async function GET() {
  const session = await getServerSession(authOptions);
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  await connectDB();
  const user = await User.findOne({ email: session.user.email }).select('_id botActive tradingAccount').lean();
  if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 });

  const [s, keyLog] = await Promise.all([
    BotSettings.findOne({ userId: user._id }).lean(),
    ['demo', 'wallet'].includes(user.tradingAccount) ? null
      : BotLog.findOne({ userId: user._id, createdAt: { $gte: new Date(Date.now() - 6 * 3_600_000) }, message: KEY_ERROR })
        .sort({ createdAt: -1 }).select('message createdAt').lean(),
  ]);

  const paused = user.botActive ? botBlockReason(s) : null;
  const sl = Math.min(s?.stopLossPercent || 2, MAX_STOP_LOSS_PERCENT);
  const tp = Math.max(s?.takeProfitPercent || 4, sl);
  return NextResponse.json({
    paused,
    // One-click fix only covers the main spot values; per-pair or futures problems go to Settings.
    fix: paused && /^Spot stop loss/.test(paused) ? { stopLossPercent: sl, takeProfitPercent: tp } : null,
    keyError: keyLog ? { message: keyLog.message.replace(/^\[[A-Z0-9]+\]\s*❌?\s*/, ''), at: keyLog.createdAt } : null,
  });
}
