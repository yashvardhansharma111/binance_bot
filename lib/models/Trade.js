import mongoose from 'mongoose';

const TradeSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  symbol: { type: String, required: true },
  side: { type: String, enum: ['BUY', 'SELL'], required: true },
  price: { type: Number, required: true },
  qty: { type: Number, required: true },
  total: { type: Number },
  profit: { type: Number, default: 0 },
  stopLoss: { type: Number },
  takeProfit: { type: Number },
  // Best price since entry for the trailing stop: highest for spot/long, lowest for a futures short.
  trailingHighPrice: { type: Number, default: null },
  trailHoldLoggedAt: { type: Date, default: null },   // throttles the repeating "trail hit but holding" log
  status: { type: String, enum: ['open', 'closed', 'cancelled'], default: 'open' },
  orderId: { type: String },
  source: { type: String, enum: ['bot', 'manual'], default: 'bot' },

  // Futures — absent/'spot' on every spot trade, so existing data is unchanged.
  market:           { type: String, enum: ['spot', 'futures'], default: 'spot' },
  demo:             { type: Boolean, default: false },  // virtual trade — never counted in real P&L / commission / admin stats
  virtualAccount:   { type: String, enum: ['demo', 'wallet', null], default: null }, // which virtual account (null on old demo trades = demo)
  positionSide:     { type: String, enum: ['LONG', 'SHORT', null], default: null },
  leverage:         { type: Number, default: null },
  margin:           { type: Number, default: null },   // USDT isolated margin committed
  liquidationPrice: { type: Number, default: null },
  protectionIds:    { stopLossId: String, takeProfitId: String }, // exchange algo order ids
  reason: { type: String },
  closedAt: { type: Date },
  // 'smart-trend' = opened by Smart Auto (bot/engine/smartTrend.js), which manages its own trailing stop.
  strategy: { type: String, default: null },
  // Protection stop the user chose on the dashboard (lib/positionHealth.js): the bot sells at
  // stopLoss even when the account's stop-loss setting is OFF and even when the bot is stopped.
  forceStop: { type: Boolean, default: false },
  // Manual BUY with a stop loss / take profit typed in Quick Trade: the bot sells at those
  // levels (only that — it never trades manual positions otherwise). Set from Dec 2026 on;
  // older manual trades keep their stored levels unenforced so nothing sells by surprise.
  enforceStops: { type: Boolean, default: false },
}, { timestamps: true });

TradeSchema.index({ userId: 1, status: 1 });
TradeSchema.index({ userId: 1, createdAt: -1 });
TradeSchema.index({ userId: 1, symbol: 1, status: 1 });
TradeSchema.index({ userId: 1, demo: 1, status: 1 });

export default mongoose.models.Trade || mongoose.model('Trade', TradeSchema);
