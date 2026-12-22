'use strict';

/**
 * Background worker for Reconciled Hybrid WinSpeed IC (703/704) giveaway sync.
 * - Single-flight guarded; primary DB only.
 * - Zero dbo.* writes (read-only ICStockHD/ICStockDT).
 * - Disabled when DISABLE_BACKGROUND_WORKERS=true, GIVEAWAY_IC_SYNC_WORKER_DISABLED=true,
 *   or NODE_ENV=test.
 */

function clampIntervalMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 60000;
  return Math.min(3600000, Math.max(10000, Math.floor(n)));
}

function createGiveawayIcSyncWorker({
  env = process.env,
  db = require('../db'),
  syncService = require('./giveaway-ic-sync'),
  activeDb = require('./active-database'),
  interval = setInterval,
  timeout = setTimeout,
  clearIntervalFn = clearInterval,
  clearTimeoutFn = clearTimeout,
  initialDelayMs = 15000,
  logger = console,
} = {}) {
  let timer = null;
  let initialTimer = null;
  let running = false;
  let lastRunAt = null;
  let lastSummary = null;
  let lastError = null;

  function isDisabled() {
    return (
      String(env.NODE_ENV || '').toLowerCase() === 'test' ||
      String(env.DISABLE_BACKGROUND_WORKERS || '').toLowerCase() === 'true' ||
      String(env.GIVEAWAY_IC_SYNC_WORKER_DISABLED || '').toLowerCase() === 'true'
    );
  }

  function intervalMs() {
    return clampIntervalMs(env.GIVEAWAY_IC_SYNC_INTERVAL_MS || 60000);
  }

  async function runOnce() {
    if (running || isDisabled()) return { skipped: true, reason: running ? 'ALREADY_RUNNING' : 'DISABLED' };
    running = true;
    try {
      const target = db.DEFAULT_TARGET;
      const runFn = async () => syncService.syncWinSpeedGiveawayIssues({ actorUserId: null });
      let summary;
      if (target === 'onprem' && typeof db.runWithTarget === 'function' && typeof activeDb.getPrimaryDbName === 'function') {
        const primaryDb = activeDb.getPrimaryDbName();
        summary = await db.runWithTarget('onprem', primaryDb, runFn);
      } else {
        summary = await runFn();
      }
      lastRunAt = new Date().toISOString();
      lastSummary = summary;
      lastError = null;

      const changed = (summary?.inserted || 0) + (summary?.updated || 0) + (summary?.settledApp || 0) + (summary?.cancelled || 0);
      if (changed > 0) {
        try {
          const { getIO } = require('./socket');
          const io = typeof getIO === 'function' ? getIO() : null;
          if (io) io.emit('giveaway:synced', summary);
        } catch { /* socket optional */ }
        logger.log(
          `[giveaway-ic-sync-worker] inserted=${summary.inserted} updated=${summary.updated} settledApp=${summary.settledApp} cancelled=${summary.cancelled}`
        );
      }
      return summary;
    } catch (err) {
      lastError = err?.message || String(err);
      logger.error('[giveaway-ic-sync-worker] sync failed:', err?.code || err?.message || err);
      return { skipped: false, error: lastError };
    } finally {
      running = false;
    }
  }

  function start() {
    if (isDisabled()) return false;
    if (timer || initialTimer) return false;
    initialTimer = timeout(() => {
      initialTimer = null;
      void runOnce();
    }, initialDelayMs);
    if (initialTimer.unref) initialTimer.unref();

    timer = interval(() => {
      void runOnce();
    }, intervalMs());
    if (timer.unref) timer.unref();
    return true;
  }

  function stop() {
    if (initialTimer) { clearTimeoutFn(initialTimer); initialTimer = null; }
    if (timer) { clearIntervalFn(timer); timer = null; }
  }

  function getStatus() {
    return {
      disabled: isDisabled(),
      running,
      intervalMs: intervalMs(),
      lastRunAt,
      lastSummary,
      lastError,
    };
  }

  return { start, stop, runOnce, getStatus };
}

module.exports = { createGiveawayIcSyncWorker, clampIntervalMs };
