import mongoose from 'mongoose';

const pushSubscriptionSchema = new mongoose.Schema({
  user_id: {
    type: mongoose.Schema.Types.ObjectId,
    required: true,
    index: true
  },
  endpoint: {
    type: String,
    required: true,
    unique: true
  },
  keys: {
    p256dh: { type: String, required: true },
    auth: { type: String, required: true }
  },
  app_name: {
    type: String,
    default: 'HFA App'
  },
  user_agent: String
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }
});

pushSubscriptionSchema.index({ user_id: 1, endpoint: 1 });

export default mongoose.model('PushSubscription', pushSubscriptionSchema);
