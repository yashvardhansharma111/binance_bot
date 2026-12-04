/**
 * Platform fee on Wallet (admin-funded) trades: 15% of every PROFITABLE close is taken
 * from the wallet balance — the same rate live trades pay from Asset Balance.
 * The whole 15% stays with the platform (no MLM split: wallet money is the platform's,
 * and paying referrers real Asset Balance from it would turn credits into cash).
 * Losses pay nothing. Demo trades pay nothing.
 *
 * Relative imports only — the bot process uses this file too.
 */
import WalletAccount from './models/WalletAccount.js';
import WalletTransaction from './models/WalletTransaction.js';

export const WALLET_FEE_RATE = 15;

/** Is this trade on the user's Wallet account? */
export const isWalletTrade = (trade) => trade?.demo === true && trade?.virtualAccount === 'wallet';

/**
 * Take the fee for one closed wallet trade. Returns the fee charged (0 when none).
 * Never throws — a failed fee must not break closing a position.
 */
export async function applyWalletFee(userId, trade, profit) {
  try {
    if (!(profit > 0) || !trade) return 0;
    const fee = parseFloat((profit * WALLET_FEE_RATE / 100).toFixed(8));
    if (!(fee > 0)) return 0;
    const acct = await WalletAccount.findOneAndUpdate(
      { userId },
      { $inc: { usdt: -fee, totalFees: fee } },
      { new: true },
    );
    if (!acct) return 0;
    await WalletTransaction.create({
      userId, amount: -fee, balanceAfter: acct.usdt, source: 'platform_fee',
      note: `Platform fee ${WALLET_FEE_RATE}% of ${trade.symbol} profit $${profit.toFixed(2)}`,
    });
    console.log(`[wallet-fee] ${userId} ${trade.symbol}: ${WALLET_FEE_RATE}% of $${profit.toFixed(4)} = $${fee.toFixed(4)}`);
    return fee;
  } catch (e) {
    console.error('[wallet-fee] failed:', e.message);
    return 0;
  }
}
