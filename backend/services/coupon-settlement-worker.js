'use strict';

/**
 * Background worker for authoritative WGHD-backed coupon reservation settlement
 * and stale/orphan reservation cleanup.
 *
 * - Strictly zero dbo.* triggers/DDL (Migration 310 zero-trigger v3 compliant).
 * - Runs only on the configured primary database (via db.runWithTarget when onprem).
 * - Single-flight guarded; per-coupon errors never abort remaining coupons.
 * - Disabled when DISABLE_BACKGROUND_WORKERS=true or COUPON_AUTO_SETTLE_DISABLED=true.
 */

function clampIntervalMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 60000;
  return Math.min(3600000, Math.max(10000, Math.floor(n)));
}

function createCouponSettlementWorker({
  env = process.env,
  db = require('../db'),
  couponService = require('./coupon-service'),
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

  function isDisabled() {
    return (
      String(env.DISABLE_BACKGROUND_WORKERS || '').toLowerCase() === 'true' ||
      String(env.COUPON_AUTO_SETTLE_DISABLED || '').toLowerCase() === 'true'
    );
  }

  function intervalMs() {
    return clampIntervalMs(env.COUPON_AUTO_SETTLE_INTERVAL_MS || 60000);
  }

  async function executeInDatabase() {
    let healedCarriers = { healed: [], healedCount: 0 };
    try {
      if (typeof couponService.healStaleDraftCarrierReservations === 'function') {
        healedCarriers = await couponService.healStaleDraftCarrierReservations({ actorUserId: null });
      }
    } catch (err) {
      logger.error('[coupon-settlement-worker] carrier healing failed:', err?.code || err?.message || err);
    }

    let staleCleanup = { cancelledWinspeed103: [], expiredDrafts: [], cancelledWinSpeedCount: 0, expiredDraftCount: 0, totalCancelled: 0 };
    try {
      if (typeof couponService.cleanupStaleCouponReservations === 'function') {
        staleCleanup = await couponService.cleanupStaleCouponReservations({ actorUserId: null });
      }
    } catch (err) {
      logger.error('[coupon-settlement-worker] stale cleanup failed:', err?.code || err?.message || err);
    }

    const has139 = typeof couponService.checkMigration139 === 'function'
      ? await couponService.checkMigration139()
      : true;
    if (!has139) {
      return {
        skipped: false,
        processedCoupons: 0,
        totalSettled: 0,
        failedCoupons: 0,
        staleCleanup,
      };
    }

    let settlementSource = 'wf.CouponReservationSettlement';
    try {
      settlementSource = await require('./coupon-recovery-readiness').assertRecoveryReadiness(db.wfQuery);
    } catch (err) {
      logger.error('[coupon-settlement-worker] recovery readiness hold:', err?.code || err?.message || err);
      return {
        skipped: false,
        processedCoupons: 0,
        totalSettled: 0,
        failedCoupons: 0,
        staleCleanup,
        readinessCode: err?.code || 'RECOVERY_NOT_READY',
      };
    }

    // Find distinct CouponIds with active RESERVED reservations that have unsettled
    // WinSpeed 116 cuts authoritatively linked via dbo.WGHD (WGType='SO', Status='3', DateOut IS NOT NULL).
    const candidateRows = (await db.wfQuery(`
      SELECT DISTINCT cr.CouponId
      FROM wf.CouponReservation cr WITH (NOLOCK)
      LEFT JOIN wf.SalesOrder so WITH (NOLOCK) ON CONVERT(VARCHAR(50), so.Id) = cr.CarrierSoId
      JOIN dbo.WGHD w WITH (NOLOCK)
        ON w.WGType = 'SO'
       AND RTRIM(w.Status) = '3'
       AND w.DateOut IS NOT NULL
       AND (
         (NULLIF(LTRIM(RTRIM(cr.CarrierDocuNo)), '') IS NOT NULL AND RTRIM(w.DocuNo) = RTRIM(cr.CarrierDocuNo))
         OR (so.ReservedSOID IS NOT NULL AND w.SPID = so.ReservedSOID)
         OR (
           w.SPID = CASE
             WHEN cr.CarrierSoId IS NOT NULL
              AND cr.CarrierSoId NOT LIKE '%[^0-9]%'
              AND LEN(cr.CarrierSoId) BETWEEN 1 AND 9
             THEN CONVERT(INT, cr.CarrierSoId)
             ELSE NULL
           END
         )
         OR EXISTS (
           SELECT 1 FROM dbo.WGDT wd WITH (NOLOCK)
           WHERE wd.WGHDId = w.Id AND ISNULL(w.isMulti, 0) = 1
             AND (
               (so.ReservedSOID IS NOT NULL AND wd.SPID = so.ReservedSOID)
               OR (
                 wd.SPID = CASE
                   WHEN cr.CarrierSoId IS NOT NULL
                    AND cr.CarrierSoId NOT LIKE '%[^0-9]%'
                    AND LEN(cr.CarrierSoId) BETWEEN 1 AND 9
                   THEN CONVERT(INT, cr.CarrierSoId)
                   ELSE NULL
                 END
               )
             )
         )
       )
      JOIN dbo.WFRedemtionHD rh WITH (NOLOCK)
        ON rh.DocuType = 116
       AND ISNULL(LTRIM(RTRIM(rh.DocuStatus)), '') IN ('N', 'Y')
       AND RTRIM(rh.DocuNo) = RTRIM(w.MoveBill)
      JOIN dbo.WFRedemtionDT rd WITH (NOLOCK)
        ON rd.RedemtionID = rh.RedemtionID
       AND rd.CouponID = cr.CouponId
      LEFT JOIN (
        SELECT NativeRedemptionId, CouponId, SUM(SettledQty) AS TotalSettled
        FROM ${settlementSource} WITH (NOLOCK)
        GROUP BY NativeRedemptionId, CouponId
      ) st ON st.NativeRedemptionId = rd.RedemtionID AND st.CouponId = rd.CouponID
      WHERE cr.Status = 'RESERVED'
        AND (cr.ExpiresAt IS NULL OR cr.ExpiresAt > GETUTCDATE())
        AND (cr.ReservedQty - ISNULL(cr.ConsumedQty, 0)) > 0
        AND (rd.GoodQty - ISNULL(st.TotalSettled, 0)) > 0
    `))?.recordset || [];

    let totalSettled = 0;
    let failedCoupons = 0;

    for (const row of candidateRows) {
      const couponId = Number(row.CouponId);
      if (!couponId) continue;
      try {
        const res = await couponService.settleCouponReservations(couponId, null);
        totalSettled += Number(res?.settledCount || 0);
      } catch (err) {
        failedCoupons += 1;
        logger.error(`[coupon-settlement-worker] coupon ${couponId} settle failed:`, err?.code || err?.message || err);
      }
    }

    let releasedRemainders = { released: [], releasedCount: 0 };
    try {
      if (typeof couponService.releaseUnconsumedShippedReservations === 'function') {
        releasedRemainders = await couponService.releaseUnconsumedShippedReservations({ actorUserId: null });
      }
    } catch (err) {
      logger.error('[coupon-settlement-worker] auto-release remainder failed:', err?.code || err?.message || err);
    }

    if (totalSettled > 0 || (staleCleanup?.totalCancelled || 0) > 0 || (releasedRemainders?.releasedCount || 0) > 0 || (healedCarriers?.healedCount || 0) > 0) {
      try {
        require('./socket').broadcast('tickets_updated', {
          source: 'coupon_settlement_worker',
          settledCount: totalSettled,
          staleCancelled: staleCleanup?.totalCancelled || 0,
          releasedRemainders: releasedRemainders?.releasedCount || 0,
          healedCarriers: healedCarriers?.healedCount || 0,
        });
      } catch {
        // Socket broadcast is non-fatal
      }
    }

    return {
      skipped: false,
      processedCoupons: candidateRows.length,
      totalSettled,
      failedCoupons,
      staleCleanup,
    };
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
        logger.error('[coupon-settlement-worker] tick error:', err?.code || err?.message || err);
      });
    };
    initialTimer = timeout(() => {
      initialTimer = null;
      tick();
    }, initialDelayMs);
    initialTimer?.unref?.();

    timer = interval(tick, ms);
    timer?.unref?.();
    logger.log?.(`[coupon-settlement-worker] started (interval ${ms}ms)`);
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

module.exports = { createCouponSettlementWorker, clampIntervalMs };
