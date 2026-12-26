const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const {
  getAllowedOrigins,
  isBearerAuthDisabled,
  timingSafeEqualStr,
} = require('../middleware/internal-api-guard');

let io;

function initSocket(server) {
  const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
  const allowed = getAllowedOrigins();
  const originOpt = isProd ? allowed : (allowed.length === 0 || allowed.includes('*') ? true : allowed);

  io = new Server(server, {
    cors: {
      origin: originOpt,
      credentials: true,
      methods: ['GET', 'POST'],
    },
  });

  // Require valid gateway secret (when configured) and authenticated browser session cookie.
  io.use(async (socket, next) => {
    try {
      const expectedGw = String(process.env.INTERNAL_GATEWAY_SECRET || '').trim();
      if (expectedGw) {
        const providedGw = String(socket.request?.headers?.['x-wf-gateway-secret'] || '').trim();
        if (!timingSafeEqualStr(providedGw, expectedGw)) {
          return next(new Error('GATEWAY_REQUIRED'));
        }
      }
      const { extractSessionToken, checkAccountStatus, SECRET } = require('../middleware/auth');
      let { token, source } = extractSessionToken(socket.request);
      if (!token && source === 'none' && !isBearerAuthDisabled()) {
        const hsToken = String(socket.handshake?.auth?.token || '').trim();
        if (hsToken) token = hsToken;
      }
      if (!token) {
        return next(new Error('UNAUTHORIZED'));
      }
      const payload = jwt.verify(token, SECRET);
      const effectiveId = Number(payload?.sub || payload?.id);
      if (!Number.isInteger(effectiveId) || effectiveId <= 0) {
        return next(new Error('UNAUTHORIZED'));
      }
      const status = await checkAccountStatus(effectiveId);
      if (!status.ok) {
        return next(new Error('UNAUTHORIZED'));
      }
      socket.user = payload;
      return next();
    } catch {
      return next(new Error('UNAUTHORIZED'));
    }
  });

  io.on('connection', (socket) => {
    console.log(`[Socket.IO] Client connected: ${socket.id}`);

    socket.on('disconnect', () => {
      console.log(`[Socket.IO] Client disconnected: ${socket.id}`);
    });
  });

  return io;
}

function getIo() {
  if (!io) {
    throw new Error('Socket.IO is not initialized');
  }
  return io;
}

const APPROVAL_CACHE_EVENTS = new Set([
  'so_updated',
  'edit_request',
  'price_approval',
  'trip_multi_cust_approval',
  'giveaway_updated',
  'unlock_request',
  'credit_updated',
]);

/**
 * Broadcast an event to all connected clients
 * @param {string} eventName 
 * @param {any} data 
 */
function broadcast(eventName, data) {
  if (APPROVAL_CACHE_EVENTS.has(eventName)) {
    try {
      const opsRoutes = require('../routes/ops');
      if (typeof opsRoutes?.invalidateApprovalCountsCache === 'function') {
        opsRoutes.invalidateApprovalCountsCache();
      }
    } catch { /* fail-safe if ops routes not loaded in isolated unit tests */ }
  }
  if (io) {
    io.emit(eventName, data);
  }
}

module.exports = {
  initSocket,
  getIo,
  broadcast
};
