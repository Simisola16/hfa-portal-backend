import express from 'express';
import Notification from '../models/Notification.js';
import PushSubscription from '../models/PushSubscription.js';
import { authenticateToken } from '../middleware/auth.js';
import { getVapidPublicKey, sendPushToUser } from '../lib/webPush.js';

const router = express.Router();

// GET /api/notifications/vapid-public-key
router.get('/vapid-public-key', (req, res) => {
  res.json({ publicKey: getVapidPublicKey() });
});

// POST /api/notifications/subscribe
router.post('/subscribe', authenticateToken, async (req, res) => {
  try {
    const { subscription, app_name } = req.body;
    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ error: 'Invalid push subscription object' });
    }

    await PushSubscription.findOneAndUpdate(
      { endpoint: subscription.endpoint },
      {
        user_id: req.user._id,
        endpoint: subscription.endpoint,
        keys: {
          p256dh: subscription.keys.p256dh,
          auth: subscription.keys.auth
        },
        app_name: app_name || 'HFA App',
        user_agent: req.headers['user-agent'] || ''
      },
      { upsert: true, new: true }
    );

    res.json({ success: true, message: 'Push subscription saved' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/notifications/unsubscribe
router.post('/unsubscribe', authenticateToken, async (req, res) => {
  try {
    const { endpoint } = req.body;
    if (endpoint) {
      await PushSubscription.deleteOne({ endpoint, user_id: req.user._id });
    }
    res.json({ success: true, message: 'Push subscription removed' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/notifications/test-push
router.post('/test-push', authenticateToken, async (req, res) => {
  try {
    const count = await PushSubscription.countDocuments({ user_id: req.user._id });
    if (count === 0) {
      return res.status(400).json({ error: 'No subscribed device found for this account yet. Please allow notifications first.' });
    }
    await sendPushToUser(req.user._id, {
      title: 'HFA Push Notification Active',
      body: 'Your device is subscribed and receiving real-time VAPID push alerts.',
      type: 'success',
      url: '/'
    });
    res.json({ success: true, message: 'Test push notification sent!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/notifications
router.get('/', authenticateToken, async (req, res) => {
  try {
    const recipientIds = [req.user._id, req.user.parent_client_id].filter(Boolean);
    const notifications = await Notification.find({ recipient_id: { $in: recipientIds } })
      .sort({ created_at: -1 })
      .limit(50);
    const unreadCount = await Notification.countDocuments({ recipient_id: { $in: recipientIds }, is_read: false });
    res.json({ data: notifications, unreadCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/notifications/:id/read
router.put('/:id/read', authenticateToken, async (req, res) => {
  try {
    const recipientIds = [req.user._id, req.user.parent_client_id].filter(Boolean);
    await Notification.findOneAndUpdate(
      { _id: req.params.id, recipient_id: { $in: recipientIds } },
      { is_read: true }
    );
    res.json({ message: 'Marked as read' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/notifications/read-all
router.put('/read-all', authenticateToken, async (req, res) => {
  try {
    const recipientIds = [req.user._id, req.user.parent_client_id].filter(Boolean);
    await Notification.updateMany(
      { recipient_id: { $in: recipientIds }, is_read: false },
      { is_read: true }
    );
    res.json({ message: 'All marked as read' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
