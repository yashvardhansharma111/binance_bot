import mongoose from 'mongoose';

/** Wallet ledger: admin credits/debits, Asset Balance transfers, and the 15% platform fee on profits. */
const WalletTransactionSchema = new mongoose.Schema({
  userId:       { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  amount:       { type: Number, required: true },          // + credit, − debit (USDT)
  balanceAfter: { type: Number, required: true },
  note:         { type: String, default: '' },
  source:       { type: String, enum: ['admin', 'asset_transfer', 'platform_fee'], default: 'admin' },
  adminId:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }, // set for admin entries
  adminEmail:   { type: String },
}, { timestamps: true });

WalletTransactionSchema.index({ userId: 1, createdAt: -1 });

export default mongoose.models.WalletTransaction || mongoose.model('WalletTransaction', WalletTransactionSchema);
