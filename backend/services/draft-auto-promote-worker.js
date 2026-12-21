'use strict';

/**
 * Background worker for auto-promoting Sale-App DRAFT bills whose pre-reserved
 * WinSpeed 103 (wf.SalesOrder.ReservedSOID) has already been weighed in Truckscale
 * or approved/issued in WinSpeed.
 *
 * - Strictly zero dbo.* writes (wf.* promotion only).
 * - Runs only on the configured primary database (via db.runWithTarget when onprem).
 * - Single-flight guarded; per-draft errors never abort remaining drafts.
 * - Disabled when DISABLE_BACKGROUND_WORKERS=true or DRAFT_AUTO_PROMOTE_DISABLED=true.
 */

function clampIntervalMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 60000;
  return Math.min(3600000, Math.max(10000, Math.floor(n)));
}

function createDraftAutoPromoteWorker({
  env = process.env,
  db = require('../db'),
  autoPromoteService = require('./draft-auto-promote'),
  activeDb = require('./active-database'),
  interval = setInterval,
  timeout = setTimeout,
  clearIntervalFn = clearInterval,
  clearTimeoutFn = clearTimeout,
  initialDelayMs = 10000,
  logger = console,
} = {}) {
  let timer = null;
  let initialTimer = null;
  let running = false;

  function isDisabled() {
    return (
      String(env.DISABLE_BACKGROUND_WORKERS || '').toLowerCase() === 'true' ||
      String(env.DRAFT_AUTO_PROMOTE_DISABLED || '').toLowerCase() === 'true'
    );
  }

  function intervalMs() {
    return clampIntervalMs(env.DRAFT_AUTO_PROMOTE_INTERVAL_MS || 60000);
  }

  async function executeInDatabase() {
    return autoPromoteService.sweepDriftedDrafts({ limit: 100, db, deps: { logger } });
  }

  async function runOnce() {
    if (running) return { skipped: true };
    running = true;
    try {
      const target = db.DEFAULT_TARGET || 'onprem';
      if (target === 'onprem' && typeof db.runWithTarget === 'function') {
        const primaryDb = String(
          (typeof activeDb?.primaryDatabase === 'function' ? activeDb.primaryDatabase() : '') ||
          env.ONPREM_DB_NAME ||
          ''
        ).trim();
        if (!primaryDb) {
          return { skipped: true, reason: 'PRIMARY_DATABASE_REQUIRED' };
        }
        return await db.runWithTarget('onprem', executeInDatabase, primaryDb);
      }
      return await executeInDatabase();
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer || initialTimer || isDisabled()) return false;
    const ms = intervalMs();
    const tick = () => {
      runOnce().catch(err => {
        logger.error('[draft-auto-promote-worker] tick error:', err?.code || err?.message || err);
      });
    };
    initialTimer = timeout(() => {
      initialTimer = null;
      tick();
    }, initialDelayMs);
    initialTimer?.unref?.();

    timer = interval(tick, ms);
    timer?.unref?.();
    logger.log?.(`[draft-auto-promote-worker] started (interval ${ms}ms)`);
    return true;
  }

  function stop() {
    if (initialTimer) {
      clearTimeoutFn(initialTimer);
      initialTimer = null;
    }
    if (timer) {
      clearIntervalFn(timer);
      timer = null;
    }
  }

  return { start, stop, runOnce, intervalMs, isDisabled };
}

module.exports = { createDraftAutoPromoteWorker, clampIntervalMs };
