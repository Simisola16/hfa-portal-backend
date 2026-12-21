import Notification from '../models/Notification.js';
import Admin from '../models/Admin.js';
import { getIO } from './socket.js';
import { sendPushToUser } from './webPush.js';

/**
 * Create a new notification for a user
 * @param {string} recipientId - User ID of the recipient
 * @param {string} title - Title of the notification
 * @param {string} message - Detailed message
 * @param {string} type - 'info', 'success', 'warning', 'error'
 * @param {string} link - Optional link to navigate to
 */
export const createNotification = async (recipientId, title, message, type = 'info', link = null) => {
  try {
    const notification = new Notification({
      recipient_id: recipientId,
      title,
      message,
      type,
      link
    });
    await notification.save();

    // Emit real-time notification via Socket.IO
    const io = getIO();
    if (io) {
      io.to(recipientId.toString()).emit('notification', notification);
    }

    // Deliver native Web Push Notification via VAPID to all subscribed devices
    sendPushToUser(recipientId, {
      title,
      body: message,
      type,
      url: link || '/',
      tag: `hfa-notif-${notification._id}`
    }).catch(() => {});

    return notification;
  } catch (error) {
    console.error('Failed to create notification:', error);
  }
};

/**
 * Notify all active staff signatories (committee members / superadmins / admins with can_sign_logsheet)
 */
export const notifySignatories = async (title, message, link = '/') => {
  try {
    const signatories = await Admin.find({
      is_active: { $ne: false },
      $or: [
        { can_sign_logsheet: true },
        { role: { $in: ['mufti', 'superadmin'] } },
        { roles: { $in: ['mufti', 'superadmin'] } }
      ]
    }).select('_id').lean();

    await Promise.allSettled(
      signatories.map((s) => createNotification(s._id, title, message, 'info', link))
    );
  } catch (error) {
    console.error('Failed to notify signatories:', error);
  }
};
