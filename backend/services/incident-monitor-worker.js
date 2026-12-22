'use strict';

/**
 * Background worker combining:
 *   1) Strict Incident Auto-Verify sweep (closes provably completed 116/107/AI rows)
 *   2) Weekly >30 Operational Incident Threshold Alert (Bell Socket.IO + LINE OA + Webhook)
 *
 * Strictly zero dbo.* writes; primary DB scoped; single-flight guarded.
 * Disabled when DISABLE_BACKGROUND_WORKERS=true or INCIDENT_MONITOR_WORKER_DISABLED=true.
 */

function clampIntervalMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 5 * 60 * 1000;
  return Math.min(3600000, Math.max(30000, Math.floor(n)));
}

function createIncidentMonitorWorker({
  env = process.env,
  db = require('../db'),
  autoVerify = require('./incident-auto-verify'),
  weeklyAlert = require('./incident-weekly-alert'),
  activeDb = require('./active-database'),
  broadcast = require('./socket').broadcast,
  interval = setInterval,
  timeout = setTimeout,
  clearIntervalFn = clearInterval,
  clearTimeoutFn = clearTimeout,
  initialDelayMs = 30000,
  logger = console,
} = {}) {
  let timer = null;
  let initialTimer = null;
  let running = false;

  function isDisabled() {
    return (
      String(env.DISABLE_BACKGROUND_WORKERS || '').toLowerCase() === 'true' ||
      String(env.INCIDENT_MONITOR_WORKER_DISABLED || '').toLowerCase() === 'true'
    );
  }

  function intervalMs() {
    return clampIntervalMs(env.INCIDENT_MONITOR_INTERVAL_MS || 5 * 60 * 1000);
  }

  async function executeInDatabase() {
    const verifyRes = await autoVerify.runAutoVerifySweep({ db });
    if (verifyRes?.closedCount > 0) {
      logger.log?.(`[incident-monitor-worker] auto-verified ${verifyRes.closedCount} incident(s)`, verifyRes.byRule);
      try { broadcast('incident_updated', { closedCount: verifyRes.closedCount, source: 'auto-verify' }); } catch { /* ignore */ }
    }
    const alertRes = await weeklyAlert.evaluateWeeklyIncidentAlert({ db, broadcast });
    if (alertRes?.alerted) {
      logger.log?.(`[incident-monitor-worker] weekly alert sent (${alertRes.status?.weekKey}, count=${alertRes.status?.weeklyNetCount}, lineSent=${alertRes.lineSent})`);
    }
    return { verifyRes, alertRes };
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
    } catch (e) {
      logger.error?.(`[incident-monitor-worker] ${e.message}`);
      return { error: e.message };
    } finally {
      running = false;
    }
  }

  function start() {
    if (isDisabled() || timer || initialTimer) return;
    const ms = intervalMs();
    initialTimer = timeout(() => {
      initialTimer = null;
      void runOnce();
    }, initialDelayMs);
    if (initialTimer?.unref) initialTimer.unref();
    timer = interval(() => { void runOnce(); }, ms);
    if (timer?.unref) timer.unref();
    logger.log?.(`[incident-monitor-worker] started (interval ${ms}ms)`);
  }

  function stop() {
    if (initialTimer) { clearTimeoutFn(initialTimer); initialTimer = null; }
    if (timer) { clearIntervalFn(timer); timer = null; }
  }

  return { start, stop, runOnce, isDisabled };
}

module.exports = { createIncidentMonitorWorker };
