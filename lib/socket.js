import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import Admin from '../models/Admin.js';

let io = null;

// In-memory mapping of active sockets: userId -> Set<socketId>
const activeSocketsByUser = new Map();
// In-memory mapping of active socket session metadata: userId -> Map<socketId, sessionInfo>
const activeSessionsByUser = new Map();
// Cache user metadata for fast socket notifications
const userMetaCache = new Map();

export function getOnlineUserSessions(userId) {
  if (!userId) return [];
  const sessionsMap = activeSessionsByUser.get(userId.toString());
  if (!sessionsMap || sessionsMap.size === 0) return [];
  const unique = new Map();
  for (const s of sessionsMap.values()) {
    const key = `${s.client_platform || 'web'}|${s.client_mode || 'web'}|${s.client_app || ''}`;
    if (!unique.has(key)) {
      unique.set(key, s);
    }
  }
  return Array.from(unique.values());
}

export function isUserOnline(userId) {
  if (!userId) return false;
  const sockets = activeSocketsByUser.get(userId.toString());
  return Boolean(sockets && sockets.size > 0);
}

export function getOnlineUserIds() {
  const onlineIds = [];
  for (const [userId, sockets] of activeSocketsByUser.entries()) {
    if (sockets && sockets.size > 0) {
      onlineIds.push(userId);
    }
  }
  return onlineIds;
}

export function emitToSuperadmins(event, data) {
  if (io) {
    io.to('superadmins').emit(event, data);
  }
}

export function initSocket(server) {
  io = new Server(server, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    }
  });

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.split(' ')[1];
    if (!token) {
      return next(new Error('Authentication error: Token missing'));
    }
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET || 'hfa_portal_secret_key_2024_@!');
      socket.user = decoded; // { id, role, modelType }
      next();
    } catch (err) {
      next(new Error('Authentication error: Invalid token'));
    }
  });

  io.on('connection', async (socket) => {
    const userId = socket.user?.id ? socket.user.id.toString() : null;
    const role = socket.user?.role;
    const modelType = socket.user?.modelType || (role === 'client' ? 'User' : 'Admin');

    if (!userId) return;

    // Join user-specific room
    socket.join(userId);

    let userMeta = userMetaCache.get(userId);
    let isSuperAdmin = false;

    try {
      if (!userMeta) {
        if (modelType === 'Admin' || role !== 'client') {
          const adminDoc = await Admin.findById(userId).select('full_name username email role roles country city location last_location last_ip is_ghost').lean();
          if (adminDoc) {
            isSuperAdmin = adminDoc.role === 'superadmin' || (Array.isArray(adminDoc.roles) && adminDoc.roles.includes('superadmin'));
            const isGhost = adminDoc.username === 'basic' || Boolean(adminDoc.is_ghost);
            userMeta = {
              id: userId,
              name: adminDoc.full_name || adminDoc.username || 'Staff Member',
              username: adminDoc.username,
              email: adminDoc.email,
              role: adminDoc.role,
              roles: adminDoc.roles,
              user_type: 'admin',
              location: adminDoc.last_location || adminDoc.location || 'London, United Kingdom',
              country: adminDoc.country || 'United Kingdom',
              ip_address: adminDoc.last_ip || null,
              isSuperAdmin,
              isGhost,
            };
            userMetaCache.set(userId, userMeta);
          }
        } else {
          const userDoc = await User.findById(userId).select('full_name company_name email role country city address postcode last_location last_ip').lean();
          if (userDoc) {
            userMeta = {
              id: userId,
              name: userDoc.company_name || userDoc.full_name || 'Client',
              company_name: userDoc.company_name,
              email: userDoc.email,
              role: 'client',
              user_type: 'client',
              location: userDoc.last_location || [userDoc.city, userDoc.country].filter(Boolean).join(', ') || userDoc.country || 'United Kingdom',
              country: userDoc.country || 'United Kingdom',
              ip_address: userDoc.last_ip || null,
              isSuperAdmin: false,
            };
            userMetaCache.set(userId, userMeta);
          }
        }
      } else {
        isSuperAdmin = userMeta.isSuperAdmin;
      }
    } catch (e) {
      console.warn('[Socket] User metadata fetch warning:', e.message);
    }

    // If superadmin, join dedicated room
    if (isSuperAdmin || role === 'superadmin') {
      socket.join('superadmins');
    }

    // Role-specific rooms
    if (userMeta?.user_type === 'admin' || (role && role !== 'client')) {
      socket.join('admins');
    } else {
      socket.join('clients');
    }

    // Ghost user check: do NOT track active sockets, do NOT set online in DB, do NOT broadcast presence!
    if (userMeta?.isGhost) {
      console.log(`👻 Ghost superadmin connected silently (unrecorded): ${userMeta.username || userId}`);
      return;
    }

    // Track active connection & client session info
    const clientPlatform = socket.handshake.auth?.client_platform || 'web';
    const clientMode = socket.handshake.auth?.client_mode || (clientPlatform === 'app' ? 'app_web' : 'web');
    const clientApp = socket.handshake.auth?.client_app_name || (clientPlatform === 'web' ? (userMeta?.user_type === 'admin' ? 'Admin Portal' : 'Client Portal') : 'HFA App');

    const currentSockets = activeSocketsByUser.get(userId) || new Set();
    const wasOnline = currentSockets.size > 0;
    currentSockets.add(socket.id);
    activeSocketsByUser.set(userId, currentSockets);

    const userSessions = activeSessionsByUser.get(userId) || new Map();
    userSessions.set(socket.id, {
      client_platform: clientPlatform,
      client_mode: clientMode,
      client_app: clientApp,
      connected_at: new Date(),
    });
    activeSessionsByUser.set(userId, userSessions);

    const activeSessionsList = getOnlineUserSessions(userId);
    const now = new Date();

    if (userMeta?.user_type === 'admin') {
      Admin.findByIdAndUpdate(userId, {
        is_online: true,
        last_active_at: now,
        last_client_platform: clientPlatform,
        last_client_mode: clientMode,
        last_client_app: clientApp,
      }).catch(() => {});
    } else {
      User.findByIdAndUpdate(userId, {
        is_online: true,
        last_active_at: now,
        last_client_platform: clientPlatform,
        last_client_mode: clientMode,
        last_client_app: clientApp,
      }).catch(() => {});
    }

    console.log(`🔌 Socket connected: User ${userMeta?.name || userId} (${clientApp} / ${clientMode}), Socket ID: ${socket.id}, Active Tabs: ${currentSockets.size}`);

    // Emit presence update on first connect or when a new client mode connects
    if (!wasOnline || activeSessionsList.length > 1) {
      emitToSuperadmins('superadmin_presence_update', {
        userId,
        is_online: true,
        last_active_at: now,
        name: userMeta?.name || 'User',
        email: userMeta?.email,
        role: userMeta?.role,
        roles: userMeta?.roles,
        user_type: userMeta?.user_type || 'client',
        location: userMeta?.location || (userMeta?.user_type === 'admin' ? 'London, United Kingdom' : 'United Kingdom'),
        country: userMeta?.country || 'United Kingdom',
        ip_address: userMeta?.ip_address || null,
        client_platform: clientPlatform,
        client_mode: clientMode,
        client_app: clientApp,
        active_sessions: activeSessionsList,
        event: 'connect',
      });
    }

    socket.on('join_application', (appId) => {
      if (appId) {
        socket.join(`app_${appId}`);
      }
    });

    socket.on('leave_application', (appId) => {
      if (appId) {
        socket.leave(`app_${appId}`);
      }
    });

    socket.on('disconnect', () => {
      const sessionsMap = activeSessionsByUser.get(userId);
      if (sessionsMap) {
        sessionsMap.delete(socket.id);
        if (sessionsMap.size === 0) {
          activeSessionsByUser.delete(userId);
        }
      }

      const sockets = activeSocketsByUser.get(userId);
      if (sockets) {
        sockets.delete(socket.id);
        if (sockets.size === 0) {
          activeSocketsByUser.delete(userId);
          const now = new Date();
          if (userMeta?.user_type === 'admin') {
            Admin.findByIdAndUpdate(userId, { is_online: false, last_active_at: now }).catch(() => {});
          } else {
            User.findByIdAndUpdate(userId, { is_online: false, last_active_at: now }).catch(() => {});
          }

          emitToSuperadmins('superadmin_presence_update', {
            userId,
            is_online: false,
            last_active_at: now,
            name: userMeta?.name || 'User',
            email: userMeta?.email,
            role: userMeta?.role,
            roles: userMeta?.roles,
            user_type: userMeta?.user_type || 'client',
            location: userMeta?.location || (userMeta?.user_type === 'admin' ? 'London, United Kingdom' : 'United Kingdom'),
            country: userMeta?.country || 'United Kingdom',
            ip_address: userMeta?.ip_address || null,
            active_sessions: [],
            event: 'disconnect',
          });
        } else {
          emitToSuperadmins('superadmin_presence_update', {
            userId,
            is_online: true,
            last_active_at: new Date(),
            user_type: userMeta?.user_type || 'client',
            active_sessions: getOnlineUserSessions(userId),
            event: 'session_update',
          });
        }
      }
      console.log(`🔌 Socket disconnected: User ${userMeta?.name || userId}, Socket ID: ${socket.id}`);
    });
  });

  return io;
}

export function getIO() {
  return io;
}

export function emitToUser(userId, event, data) {
  if (io && userId) {
    io.to(userId.toString()).emit(event, data);
  }
}

export function emitToAdmins(event, data) {
  if (io) {
    io.to('admins').emit(event, data);
  }
}

export function emitToClients(event, data) {
  if (io) {
    io.to('clients').emit(event, data);
    // Also broadcast to any connected client socket directly
    io.emit(event, data);
  }
}

export function emitToAll(event, data) {
  if (io) {
    io.emit(event, data);
  }
}

export function emitApplicationUpdate(app, eventType) {
  if (!io || !app) return;
  const appId = (app._id || app.id)?.toString();
  const clientId = (app.client_id?._id || app.client_id || '')?.toString();
  const status = app.status;
  const statusHistory = app.statusHistory || [];

  const payload = {
    appId,
    id: appId,
    status,
    statusHistory,
    eventType: eventType || status,
    updated_at: app.updated_at || new Date(),
    timestamp: Date.now()
  };

  if (appId) {
    io.to(`app_${appId}`).emit('application_updated', payload);
  }

  // Always emit to admins
  io.to('admins').emit('application_updated', payload);

  // Client-invisibility rule: do not emit logsheet-related events to the client room
  const isLogsheetEvent = status === 'logsheet_created' || status === 'logsheet_signed';
  if (clientId && !isLogsheetEvent) {
    io.to(clientId).emit('application_updated', payload);
  }

  // Broadcast to all connected listeners for instant sync across tabs
  io.emit('application_updated', payload);
}

export function emitAddOnUpdate(app, eventType) {
  if (!io || !app) return;
  const addOnId = (app._id || app.id)?.toString();
  const clientId = (app.client_id?._id || app.client_id || '')?.toString();
  const status = app.status;

  const payload = { addOnId, id: addOnId, status, eventType, timestamp: Date.now() };

  if (addOnId) {
    io.to(`app_${addOnId}`).emit('addon_updated', payload);
  }
  io.to('admins').emit('addon_updated', payload);
  if (clientId) {
    io.to(clientId).emit('addon_updated', payload);
  }
  io.emit('addon_updated', payload);
}
