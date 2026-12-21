import * as webpush from 'web-push';
import PushSubscription from '../models/PushSubscription.js';

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:support@hfaportal.company';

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

const AUDIT_PUSH_RE = /\b(audit|audits|auditor|inspection|nc report|nc correction|nc closed|non-conformity|non conformity|stage 1|stage 2|surveillance)\b/i;
const FOOD_TECH_PUSH_RE = /\b(add-on|addon|add on|product|products|product approval|food tech|ingredient|ingredients|supplier|suppliers)\b/i;
const LOGSHEET_PUSH_RE = /\b(logsheet|logsheets|extension logsheet|signatory|signatories|committee signature|awaiting signature)\b/i;

function matchesAppPushFilter(payload, regex) {
  if (!payload) return false;
  if (payload.title === 'HFA Push Notification Active') return true;
  const url = String(payload.url || '').toLowerCase();
  if (url.startsWith('/tickets') || url.startsWith('/ticket')) return false;
  const text = `${payload.title || ''} ${payload.body || payload.message || ''} ${payload.url || ''}`;
  return regex.test(text);
}

export async function sendPushToUser(recipientId, payload) {
  if (!recipientId) return;
  try {
    ensureConfigured();
    const subs = await PushSubscription.find({ user_id: recipientId }).lean();
    if (!subs || subs.length === 0) return;

    const eligibleSubs = subs.filter((sub) => {
      if (sub.app_name === 'Auditor App') return matchesAppPushFilter(payload, AUDIT_PUSH_RE);
      if (sub.app_name === 'Food Tech App') return matchesAppPushFilter(payload, FOOD_TECH_PUSH_RE);
      if (sub.app_name === 'Committee App') return matchesAppPushFilter(payload, LOGSHEET_PUSH_RE);
      return true;
    });
    if (eligibleSubs.length === 0) return;

    const body = JSON.stringify({
      title: payload.title || 'HFA Notification',
      body: payload.body || payload.message || '',
      type: payload.type || 'info',
      url: payload.url || '/',
      tag: payload.tag || `hfa-${Date.now()}`
    });

    await Promise.allSettled(
      eligibleSubs.map(async (sub) => {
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
