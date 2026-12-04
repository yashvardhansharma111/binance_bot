import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { connectDB } from '@/lib/db';
import User from '@/lib/models/User';
import Trade from '@/lib/models/Trade';
import BotLog from '@/lib/models/BotLog';
import BotSettings from '@/lib/models/BotSettings';
import { tradeScope } from '@/bot/services/demo';
import { unprotectedFor, spotPrices, PROTECT_CHOICES, SNOOZE_DAYS } from '@/lib/positionHealth';

export const dynamic = 'force-dynamic';

async function currentUser() {
  const session = await getServerSession(authOptions);
  if (!session) return null;
  await connectDB();
  return User.findOne({ email: session.user.email });
}

/** GET — the user's open positions without a working stop-loss, valued now. */
export async function GET() {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const prices = await spotPrices().catch(() => ({}));
  const h = await unprotectedFor(user._id, tradeScope(user), prices);
  return NextResponse.json({ ...h, items: h.items.slice(0, 8), choices: PROTECT_CHOICES });
}

/**
 * POST { action: 'protect', percent }  — set a protection stop `percent`% below the current
 *        price on every unprotected position (the bot sells if the price falls that far).
 * POST { action: 'snooze' }            — keep holding; hide the card for 7 days.
 */
export async function POST(req) {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { action, percent } = await req.json().catch(() => ({}));

  if (action === 'snooze') {
    const until = new Date(Date.now() + SNOOZE_DAYS * 86_400_000);
    await BotSettings.updateOne({ userId: user._id }, { $set: { protectSnoozeUntil: until } }, { upsert: true });
    return NextResponse.json({ snoozedUntil: until });
  }
  if (action !== 'protect') return NextResponse.json({ error: 'action must be protect or snooze' }, { status: 400 });
  const pct = Number(percent);
  if (!PROTECT_CHOICES.includes(pct)) return NextResponse.json({ error: `percent must be one of ${PROTECT_CHOICES.join(', ')}` }, { status: 400 });

  const prices = await spotPrices().catch(() => null);
  if (!prices) return NextResponse.json({ error: 'Could not load prices — try again in a minute' }, { status: 503 });
  const h = await unprotectedFor(user._id, tradeScope(user), prices);
  let set = 0, skipped = 0;
  for (const it of h.items) {
    if (!it.now) { skipped++; continue; }
    const stopLoss = parseFloat((it.now * (1 - pct / 100)).toPrecision(8));
    const r = await Trade.updateOne({ _id: it.id, userId: user._id, status: 'open' }, { $set: { stopLoss, forceStop: true } });
    if (r.modifiedCount) set++;
  }
  await BotLog.create({ userId: user._id, level: 'info',
    message: `🛡️ Protection stop set on ${set} position(s): sell if the price falls ${pct}% below today's price${skipped ? ` (${skipped} skipped — no price)` : ''}. Works even when the bot is stopped.` }).catch(() => {});
  console.log(`[protect] ${user.email} set ${pct}% protection on ${set} position(s)`);
  return NextResponse.json({ set, skipped, percent: pct });
}
