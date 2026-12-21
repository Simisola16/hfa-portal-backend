import * as webpush from 'web-push';
import PushSubscription from '../models/PushSubscription.js';

const VAPID_PUBLIC_KEY =
  process.env.VAPID_PUBLIC_KEY ||
  'BGXJMocbw2-MxYDytUmnZ6rErzTsRTJHw5iu6io88-7t1PSJwIglZ722-ipPRaQVR6UZuAzfrhdb_jpKaFVgrvY';

const VAPID_PRIVATE_KEY =
  process.env.VAPID_PRIVATE_KEY ||
  'El-3dParqvDcCnppbypVk7YhZbPj6f8OhLrwGFPaOGA';

const VAPID_SUBJECT =
  process.env.VAPID_SUBJECT ||
  'mailto:support@hfaportal.company';

let configured = false;

function ensureConfigured() {
  if (!configured && VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    configured = true;
  }
}

export function getVapidPublicKey() {
  return VAPID_PUBLIC_KEY;
}

export async function sendPushToUser(recipientId, payload) {
  if (!recipientId) return;
  try {
    ensureConfigured();
    const subs = await PushSubscription.find({ user_id: recipientId }).lean();
    if (!subs || subs.length === 0) return;

    const body = JSON.stringify({
      title: payload.title || 'HFA Notification',
      body: payload.body || payload.message || '',
      type: payload.type || 'info',
      url: payload.url || '/',
      tag: payload.tag || `hfa-${Date.now()}`
    });

    await Promise.allSettled(
      subs.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: sub.keys
            },
            body
          );
        } catch (err) {
          if (err.statusCode === 404 || err.statusCode === 410) {
            await PushSubscription.deleteOne({ _id: sub._id }).catch(() => {});
          } else {
            console.warn('[WebPush] Delivery error:', err.statusCode || err.message);
          }
        }
      })
    );
  } catch (err) {
    console.warn('[WebPush] Error sending push:', err.message);
  }
}
