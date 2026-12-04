import mongoose from 'mongoose';

/**
 * Admin-funded virtual trading wallet (bonus / contest credits).
 * Same shape as DemoAccount, but starts at 0, is only topped up by an admin,
 * and the user cannot reset it. The free balance can be withdrawn to Asset Balance
 * with admin approval (lib/walletPayout.js); profitable trades pay a 15% fee (lib/walletFee.js).
 */
const WalletAccountSchema = new mongoose.Schema({
  userId:        { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  usdt:          { type: Number, default: 0 },                     // free virtual USDT
  holdings:      { type: Map, of: Number, default: () => ({}) },   // spot coins
  totalCredited: { type: Number, default: 0 },                     // sum of admin credits
  totalDebited:  { type: Number, default: 0 },                     // sum of admin debits
  totalPaidOut:  { type: Number, default: 0 },                     // moved to Asset Balance (approved withdrawals)
  totalFees:     { type: Number, default: 0 },                     // 15% platform fee on profitable trades (lib/walletFee.js)
}, { timestamps: true });

export default mongoose.models.WalletAccount || mongoose.model('WalletAccount', WalletAccountSchema);
