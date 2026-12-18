const { Server } = require('socket.io');

let io;

function initSocket(server) {
  const allowed = (process.env.CORS_ORIGIN || '*').split(',').map(s => s.trim());
  
  io = new Server(server, {
    cors: {
      origin: allowed.includes('*') ? '*' : allowed,
      methods: ['GET', 'POST']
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
