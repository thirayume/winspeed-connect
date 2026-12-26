'use strict';

/**
 * incident-auto-verify.js — Strict, audited auto-verification & historical reconciliation sweep for wf.RuleIncident.
 *
 * - READ-ONLY on dbo.* (SOHD, WGHD, WFRedemtionHD, SOInvHD, SMAudit); writes ONLY wf.RuleIncident + wf.ChangeEvent.
 * - Uses AckBy = NULL (nullable per migration 167) and sets ResolutionCode (when column exists after Mig 326).
 * - HARD GUARDS (never auto-close):
 *     1) Cancelled 103 bookings (SOHD.DocuStatus = 'C') for SHIP_BEFORE_AI / scale rules
 *     2) BOOKING_CHANGED_IN_WINSPEED (must go through Snapshot Reconcile UI/API)
 *     3) Unapproved commercial bookings (AppvFlag <> 'Y') whose 116 has NOT posted 107
 *     4) SHIP_BEFORE_AI with an OPEN price violation on the same SOID
 * - SQL Server 2008 R2 compatibility level 80 safe.
 */

const { hasColumn } = require('./request-context');

const STAT_ONLY_TYPES = Object.freeze([
  'BOOKING_SHORT_LEAD_TIME',
  'BOOKING_AFTER_TRUCK_ARRIVAL',
  'COUPON_SHORT_OR_SWAPPED_AT_SHIP',
  'INVOICE_107_REPLACED',
  'SHIP_BEFORE_LOAD_ACK',
]);

const AUTO_NOTES = Object.freeze({
  SHIP_BEFORE_AI_POSTED_107: '[AUTO-VERIFY] ยืนยันอัตโนมัติ: ใบ 116 โพสต์ใบส่งของ (107) เรียบร้อยแล้ว',
  SHIP_BEFORE_AI_APPROVED_FOLLOWED: '[AUTO-VERIFY] ยืนยันอัตโนมัติ: ใบสั่งจองได้รับอนุมัติ AI และออกเอกสารต่อเนื่อง (104/116) แล้ว',
  SHIP_BEFORE_AI_FALSE_POSITIVE_990000005: '[FALSE_POSITIVE] พบหลักฐานอนุมัติใบสั่งจอง (AI 990000005) ใน Sale-App ก่อนเวลารถชั่งออก',
  SCALE_OR_PLATE_POSTED_ACCOUNTING: '[AUTO-VERIFY] ยืนยันอัตโนมัติ: เอกสารชั่ง/ส่งมอบปิดบัญชี (107/PostGL) เรียบร้อยแล้ว',
  PICKUP_RESOLVED_BEFORE_WEIGH: '[RESOLVED_BEFORE_WEIGH] กำหนดวันนัดรับสินค้าทันก่อนรถเข้าตาชั่ง (ผ่านเกณฑ์)',
  PICKUP_AUTO_CONFIRMED_VIOLATION: '[AUTO_CONFIRMED_VIOLATION] รถเข้าตาชั่งโดยยังไม่มีวันนัดรับสินค้า (ยืนยันผิดกฎอัตโนมัติ)',
  PICKUP_CANCELLED_BEFORE_WEIGH: '[CANCELLED_DOC] ยกเลิกใบสั่งจองก่อนรถเข้าตาชั่ง',
  STAT_ONLY_AUTO_RECORDED: '[AUTO_RECORDED_STAT] บันทึกสถิติอัตโนมัติ (ไม่ต้องรอตรวจรับรอง)',
});

function classifyAutoVerifyCandidate(row) {
  const type = String(row.IncidentType || '');
  const docuStatus = String(row.DocuStatus || 'N').trim().toUpperCase();
  if (type === 'BOOKING_CHANGED_IN_WINSPEED') return null; // Hard Guard: must reconcile snapshot

  if (STAT_ONLY_TYPES.includes(type)) {
    return {
      rule: 'STAT_ONLY_AUTO_RECORDED',
      resolutionCode: 'AUTO_RECORDED_STAT',
      note: AUTO_NOTES.STAT_ONLY_AUTO_RECORDED,
    };
  }

  const hasAnyWeigh = Number(row.HasAnyWeigh || 0) === 1;
  if (type === 'CONFIRM_WITHOUT_PICKUP_DATE') {
    if (docuStatus === 'C' && !hasAnyWeigh) {
      return {
        rule: 'PICKUP_CANCELLED_BEFORE_WEIGH',
        resolutionCode: 'CANCELLED_DOC',
        note: AUTO_NOTES.PICKUP_CANCELLED_BEFORE_WEIGH,
      };
    }
    const extType = String(row.ExtPickupDueType || '').trim().toUpperCase();
    const explicitSet = row.TripPickupDueDate != null || extType === 'EXPLICIT';
    if (explicitSet) {
      if (!hasAnyWeigh) {
        return {
          rule: 'PICKUP_RESOLVED_BEFORE_WEIGH',
          resolutionCode: 'RESOLVED_BEFORE_WEIGH',
          note: AUTO_NOTES.PICKUP_RESOLVED_BEFORE_WEIGH,
        };
      }
      if (row.TripUpdatedAt != null && row.FirstWeighAt != null && new Date(row.TripUpdatedAt) <= new Date(row.FirstWeighAt)) {
        return {
          rule: 'PICKUP_RESOLVED_BEFORE_WEIGH',
          resolutionCode: 'RESOLVED_BEFORE_WEIGH',
          note: AUTO_NOTES.PICKUP_RESOLVED_BEFORE_WEIGH,
        };
      }
    }
    if (hasAnyWeigh) {
      return {
        rule: 'PICKUP_AUTO_CONFIRMED_VIOLATION',
        resolutionCode: 'AUTO_CONFIRMED_VIOLATION',
        note: AUTO_NOTES.PICKUP_AUTO_CONFIRMED_VIOLATION,
      };
    }
    return null;
  }

  if (docuStatus === 'C') return null; // Hard Guard: cancelled 103 weighed out -> human must check

  const hasPosted116 = Number(row.HasPosted116 || 0) === 1;
  const hasAny116 = Number(row.HasAny116 || 0) === 1;
  const hasAny104 = Number(row.HasAny104 || 0) === 1;
  const hasPosted107 = Number(row.HasPosted107 || 0) === 1;
  const hasSaleAppAiBeforeWeighOut = Number(row.HasSaleAppAiBeforeWeighOut || 0) === 1;
  const hasOpenPriceViolation = Number(row.HasOpenPriceViolation || 0) === 1;
  const appvFlag = String(row.AppvFlag || '').trim().toUpperCase();

  if (type === 'SHIP_BEFORE_AI') {
    if (hasSaleAppAiBeforeWeighOut) {
      return {
        rule: 'SHIP_BEFORE_AI_FALSE_POSITIVE_990000005',
        resolutionCode: 'FALSE_POSITIVE',
        note: AUTO_NOTES.SHIP_BEFORE_AI_FALSE_POSITIVE_990000005,
      };
    }
    if (hasOpenPriceViolation) return null; // Hard Guard: open price violation requires human review
    if (hasPosted116 || hasPosted107) {
      return {
        rule: 'SHIP_BEFORE_AI_POSTED_107',
        resolutionCode: 'AUTO_VERIFIED_DOC_FLOW',
        note: AUTO_NOTES.SHIP_BEFORE_AI_POSTED_107,
      };
    }
    if (appvFlag === 'Y' && (hasAny104 || hasAny116)) {
      return {
        rule: 'SHIP_BEFORE_AI_APPROVED_FOLLOWED',
        resolutionCode: 'AUTO_VERIFIED_DOC_FLOW',
        note: AUTO_NOTES.SHIP_BEFORE_AI_APPROVED_FOLLOWED,
      };
    }
    return null;
  }

  if (type === 'SCALE_TONS_MISMATCH' || type === 'WEIGHT_OUT_OF_TOLERANCE' || type === 'PLATE_MISMATCH') {
    if (hasPosted116 || hasPosted107) {
      return {
        rule: 'SCALE_OR_PLATE_POSTED_ACCOUNTING',
        resolutionCode: 'AUTO_VERIFIED_DOC_FLOW',
        note: AUTO_NOTES.SCALE_OR_PLATE_POSTED_ACCOUNTING,
      };
    }
    return null;
  }

  return null;
}

const CANDIDATES_SQL = `
  SELECT i.Id, i.IncidentType, i.SOID, i.DocuNo, i.WghdId,
         RTRIM(ISNULL(h.DocuStatus, 'N')) AS DocuStatus,
         RTRIM(ISNULL(h.AppvFlag, 'W')) AS AppvFlag,
         ext.PickupDueType AS ExtPickupDueType,
         st.PickupDueDate AS TripPickupDueDate,
         st.UpdatedAt AS TripUpdatedAt,
         CASE WHEN w.MoveBill IS NOT NULL AND EXISTS (
           SELECT 1 FROM dbo.WFRedemtionHD rh WITH (NOLOCK)
           WHERE rh.DocuType = 116
             AND RTRIM(rh.DocuNo) = RTRIM(w.MoveBill)
             AND RTRIM(ISNULL(rh.DocuStatus, 'N')) = 'Y'
         ) THEN 1 ELSE 0 END AS HasPosted116,
         CASE WHEN w.MoveBill IS NOT NULL AND EXISTS (
           SELECT 1 FROM dbo.WFRedemtionHD rh WITH (NOLOCK)
           WHERE rh.DocuType = 116
             AND RTRIM(rh.DocuNo) = RTRIM(w.MoveBill)
             AND RTRIM(ISNULL(rh.DocuStatus, 'N')) <> 'C'
         ) THEN 1 ELSE 0 END AS HasAny116,
         CASE WHEN h.AppvDocuNo IS NOT NULL AND RTRIM(h.AppvDocuNo) <> '' AND EXISTS (
           SELECT 1 FROM dbo.SOHD d WITH (NOLOCK)
           WHERE d.DocuType = 104
             AND d.RefNo = h.AppvDocuNo
             AND ISNULL(d.DocuStatus, 'N') <> 'C'
         ) THEN 1 ELSE 0 END AS HasAny104,
         CASE WHEN h.AppvDocuNo IS NOT NULL AND RTRIM(h.AppvDocuNo) <> '' AND EXISTS (
           SELECT 1 FROM dbo.SOHD d WITH (NOLOCK)
           JOIN dbo.SOInvHD inv WITH (NOLOCK) ON inv.SONo = d.DocuNo AND inv.Docutype = 107
           WHERE d.DocuType = 104
             AND d.RefNo = h.AppvDocuNo
             AND ISNULL(d.DocuStatus, 'N') <> 'C'
             AND ISNULL(inv.PostGL, 'N') = 'Y'
             AND ISNULL(inv.DocuStatus, 'N') <> 'C'
         ) THEN 1 ELSE 0 END AS HasPosted107,
         CASE WHEN i.IncidentType = 'SHIP_BEFORE_AI' AND w.DateOut IS NOT NULL AND EXISTS (
           SELECT 1 FROM dbo.SMAudit a WITH (NOLOCK)
           WHERE a.audit_docuno = h.DocuNo
             AND a.audit_screen = 990000005
             AND a.audit_action = 'APPROVE'
             AND a.audit_datetime <= w.DateOut
         ) THEN 1 ELSE 0 END AS HasSaleAppAiBeforeWeighOut,
         CASE WHEN i.IncidentType = 'SHIP_BEFORE_AI' AND i.SOID IS NOT NULL AND EXISTS (
           SELECT 1 FROM wf.RuleIncident p WITH (NOLOCK)
           WHERE p.SOID = i.SOID
             AND p.Status = 'OPEN'
             AND p.IncidentType IN ('BOOKING_PRICE_OVER_MAX', 'BOOKING_PRICE_NEEDS_APPROVAL', 'BOOKING_PRICE_OFF_STEP')
         ) THEN 1 ELSE 0 END AS HasOpenPriceViolation,
         CASE WHEN i.SOID IS NOT NULL AND EXISTS (
           SELECT 1 FROM dbo.WGHD wg WITH (NOLOCK)
           WHERE wg.WGType = 'SO'
             AND RTRIM(ISNULL(wg.Status, '')) IN ('1', '2', '3')
             AND wg.SPID = i.SOID
         ) THEN 1 ELSE 0 END AS HasAnyWeigh,
         (SELECT MIN(DATEADD(hour, -7, COALESCE(wg.DateReg, wg.DateIn, wg.DateOut)))
          FROM dbo.WGHD wg WITH (NOLOCK)
          WHERE wg.WGType = 'SO'
            AND RTRIM(ISNULL(wg.Status, '')) IN ('1', '2', '3')
            AND wg.SPID = i.SOID) AS FirstWeighAt
  FROM wf.RuleIncident i WITH (NOLOCK)
  LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = i.SOID
  LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = CONVERT(VARCHAR(50), i.SOID)
  LEFT JOIN wf.SalesTrip st WITH (NOLOCK) ON st.TripId = ext.TripId
  LEFT JOIN dbo.WGHD w WITH (NOLOCK) ON w.Id = i.WghdId
  WHERE i.Status = 'OPEN'
    AND i.IncidentType IN (
      'SHIP_BEFORE_AI', 'SCALE_TONS_MISMATCH', 'WEIGHT_OUT_OF_TOLERANCE', 'PLATE_MISMATCH',
      'CONFIRM_WITHOUT_PICKUP_DATE',
      'BOOKING_SHORT_LEAD_TIME', 'BOOKING_AFTER_TRUCK_ARRIVAL',
      'COUPON_SHORT_OR_SWAPPED_AT_SHIP', 'INVOICE_107_REPLACED', 'SHIP_BEFORE_LOAD_ACK'
    )
  ORDER BY i.Id
`;

async function readAutoVerifyEnabled(deps = {}) {
  if (typeof deps.isEnabled === 'function') return Boolean(await deps.isEnabled());
  try {
    const raw = await require('./policy-contract').getSettingValue('INCIDENT_AUTO_VERIFY_ENABLED');
    return String(raw ?? 'true').trim().toLowerCase() !== 'false';
  } catch {
    return true;
  }
}

async function runAutoVerifySweep(deps = {}) {
  const dryRun = Boolean(deps.dryRun);
  const enabled = await readAutoVerifyEnabled(deps);
  if (!enabled) return { skipped: true, reason: 'DISABLED', dryRun, checked: 0, closedCount: 0, closedIds: [], byRule: {} };

  const db = deps.db || require('../db');
  const sql = deps.sql || db.sql;
  const queryFn = deps.wfQuery || db.wfQuery;
  const txFn = deps.wfTransaction || db.wfTransaction;
  const logChangeEvent = deps.logChangeEvent || require('./policy-contract').logChangeEvent;
  const colCheck = deps.hasColumn || hasColumn;

  const candidates = (await queryFn(CANDIDATES_SQL)).recordset || [];
  const groups = new Map(); // `${resolutionCode}::${note}` -> { rule, resolutionCode, note, ids[] }
  const byRule = {};
  const allIds = [];

  for (const row of candidates) {
    const match = classifyAutoVerifyCandidate(row);
    if (!match) continue;
    byRule[match.rule] = (byRule[match.rule] || 0) + 1;
    const gKey = `${match.resolutionCode}::${match.note}`;
    if (!groups.has(gKey)) groups.set(gKey, { rule: match.rule, resolutionCode: match.resolutionCode, note: match.note, ids: [] });
    groups.get(gKey).ids.push(Number(row.Id));
    allIds.push(Number(row.Id));
  }

  if (!allIds.length || dryRun) {
    return {
      skipped: false,
      dryRun,
      checked: candidates.length,
      closedCount: dryRun ? allIds.length : 0,
      closedIds: allIds,
      byRule,
    };
  }

  const hasResCol = await colCheck(queryFn, 'wf.RuleIncident', 'ResolutionCode');
  let closedCount = 0;
  await txFn(async tx => {
    for (const grp of groups.values()) {
      const chunkSize = 250;
      for (let i = 0; i < grp.ids.length; i += chunkSize) {
        const chunk = grp.ids.slice(i, i + chunkSize);
        const req = tx.request().input('note', sql.NVarChar(500), grp.note);
        if (hasResCol) req.input('resCode', sql.VarChar(40), grp.resolutionCode);
        const names = chunk.map((id, idx) => {
          const k = `av${idx}`;
          req.input(k, sql.Int, id);
          return `@${k}`;
        });
        const resColSet = hasResCol ? ', ResolutionCode = @resCode' : '';
        const upd = await req.query(`
          UPDATE wf.RuleIncident
          SET Status = 'ACK', AckBy = NULL, AckAt = SYSUTCDATETIME(), AckNote = @note${resColSet}
          WHERE Id IN (${names.join(', ')})
            AND Status = 'OPEN'
            AND IncidentType <> 'BOOKING_CHANGED_IN_WINSPEED';
          SELECT @@ROWCOUNT AS Affected;
        `);
        closedCount += Number(upd.recordset?.[0]?.Affected || 0);
      }
    }

    if (closedCount > 0) {
      await logChangeEvent(tx, {
        entityType: 'RULE_INCIDENT',
        entityId: 'AUTO_VERIFY_SWEEP',
        action: 'AUTO_ACK',
        beforeJson: { status: 'OPEN', candidateCount: allIds.length },
        afterJson: { status: 'ACK', closedCount, byRule, ids: allIds.slice(0, 200) },
        reasonCode: 'INCIDENT_AUTO_VERIFY',
        reasonText: `Auto-verified and closed ${closedCount} completed incident(s) from WinSpeed 116/107/AI status`,
        userId: 'SYSTEM',
        ipAddress: '127.0.0.1',
      });
    }
  }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });

  return {
    skipped: false,
    dryRun: false,
    checked: candidates.length,
    closedCount,
    closedIds: allIds,
    byRule,
  };
}

/**
 * Historical reconciliation sweep (manual / admin trigger with optional dryRun):
 *   1) Repair BOOKING_AFTER_TRUCK_ARRIVAL rows where SOID IS NULL (match DocuNo -> SOHD.SOID or WghdId -> WGHD.SPID),
 *      deduplicating if a row with the target (SOID, WghdId) already exists.
 *   2) Re-evaluate SHIP_BEFORE_AI (including already-ACK [COMPLETED_HISTORY]) where SMAudit 990000005:APPROVE <= WGHD.DateOut
 *      -> FALSE_POSITIVE.
 *   3) Backfill missing OriginSource on wf.RuleIncident (when column exists).
 *   4) Run runAutoVerifySweep (respecting dryRun).
 */
async function runHistoricalReconciliationSweep(deps = {}) {
  const dryRun = Boolean(deps.dryRun);
  const db = deps.db || require('../db');
  const sql = deps.sql || db.sql;
  const queryFn = deps.wfQuery || db.wfQuery;
  const txFn = deps.wfTransaction || db.wfTransaction;
  const logChangeEvent = deps.logChangeEvent || require('./policy-contract').logChangeEvent;
  const colCheck = deps.hasColumn || hasColumn;

  const hasResCol = await colCheck(queryFn, 'wf.RuleIncident', 'ResolutionCode');
  const hasOriginCol = await colCheck(queryFn, 'wf.RuleIncident', 'OriginSource');

  let repairedNullSoid = 0;
  let dedupedDuplicates = 0;
  let reclassifiedFalsePositive990000005 = 0;
  let backfilledOriginSource = 0;

  // Step 1: Identify BOOKING_AFTER_TRUCK_ARRIVAL with SOID IS NULL
  const nullSoidRows = (await queryFn(`
    SELECT i.Id, i.DocuNo, i.WghdId,
           COALESCE(
             (SELECT TOP 1 h.SOID FROM dbo.SOHD h WITH (NOLOCK) WHERE h.DocuType = 103 AND RTRIM(h.DocuNo) = RTRIM(i.DocuNo)),
             (SELECT TOP 1 w.SPID FROM dbo.WGHD w WITH (NOLOCK) WHERE w.Id = i.WghdId AND w.WGType = 'SO')
           ) AS MatchedSOID
    FROM wf.RuleIncident i WITH (NOLOCK)
    WHERE i.IncidentType = 'BOOKING_AFTER_TRUCK_ARRIVAL'
      AND i.SOID IS NULL
  `)).recordset || [];

  const matchedNullSoids = nullSoidRows.filter(r => r.MatchedSOID != null && Number(r.MatchedSOID) > 0);
  const repairUpdates = [];
  const dupDeletes = [];
  for (const r of matchedNullSoids) {
    const targetSoid = Number(r.MatchedSOID);
    const existsRes = r.WghdId != null
      ? ((await queryFn(`
          SELECT TOP 1 Id FROM wf.RuleIncident WITH (NOLOCK)
          WHERE IncidentType = 'BOOKING_AFTER_TRUCK_ARRIVAL'
            AND SOID = @soid
            AND WghdId = @wghdId
            AND Id <> @id
        `, {
          soid: { type: sql.Int, value: targetSoid },
          wghdId: { type: sql.Int, value: Number(r.WghdId) },
          id: { type: sql.Int, value: Number(r.Id) },
        })).recordset || [])
      : [];
    if (existsRes.length > 0) {
      dupDeletes.push(Number(r.Id));
    } else {
      repairUpdates.push({ id: Number(r.Id), soid: targetSoid });
    }
  }

  // Step 2: Re-evaluate SHIP_BEFORE_AI (including [COMPLETED_HISTORY]) for Sale-App AI 990000005 <= DateOut
  const fpCandidates = (await queryFn(`
    SELECT i.Id
    FROM wf.RuleIncident i WITH (NOLOCK)
    JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = i.SOID
    JOIN dbo.WGHD w WITH (NOLOCK) ON w.Id = i.WghdId
    WHERE i.IncidentType = 'SHIP_BEFORE_AI'
      AND w.DateOut IS NOT NULL
      AND (
        i.Status = 'OPEN'
        OR LEFT(ISNULL(i.AckNote, N''), 19) = N'[COMPLETED_HISTORY]'
      )
      AND EXISTS (
        SELECT 1 FROM dbo.SMAudit a WITH (NOLOCK)
        WHERE a.audit_docuno = h.DocuNo
          AND a.audit_screen = 990000005
          AND a.audit_action = 'APPROVE'
          AND a.audit_datetime <= w.DateOut
      )
  `)).recordset || [];
  const fpIds = fpCandidates.map(r => Number(r.Id)).filter(n => Number.isSafeInteger(n) && n > 0);

  // Step 3: Backfill missing OriginSource count / rows
  const originRows = hasOriginCol
    ? ((await queryFn(`
        SELECT i.Id,
               CASE
                 WHEN ext.SOID IS NULL THEN 'WINSPEED_DIRECT'
                 WHEN UPPER(RTRIM(ISNULL(ext.PickupDueType, ''))) = 'AUTO_WINSPEED'
                      OR (ext.SourceDraftId IS NOT NULL
                          AND NOT EXISTS (SELECT 1 FROM wf.RebateBookingPriceSnapshot s WITH (NOLOCK) WHERE s.BookingSOID = i.SOID)
                          AND NOT EXISTS (SELECT 1 FROM wf.NativeBookingOrigin no WITH (NOLOCK) WHERE no.SOID = i.SOID))
                   THEN 'SALE_APP_UNCONFIRMED_DRAFT'
                 ELSE 'SALE_APP_CONFIRMED'
               END AS ComputedOrigin
        FROM wf.RuleIncident i WITH (NOLOCK)
        LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = CONVERT(VARCHAR(50), i.SOID)
        WHERE i.OriginSource IS NULL
          AND i.SOID IS NOT NULL
      `)).recordset || [])
    : [];

  if (dryRun) {
    repairedNullSoid = repairUpdates.length;
    dedupedDuplicates = dupDeletes.length;
    reclassifiedFalsePositive990000005 = fpIds.length;
    backfilledOriginSource = originRows.length;
  } else if (repairUpdates.length || dupDeletes.length || fpIds.length || originRows.length) {
    await txFn(async tx => {
      for (const u of repairUpdates) {
        const res = await tx.request()
          .input('id', sql.Int, u.id)
          .input('soid', sql.Int, u.soid)
          .query(`UPDATE wf.RuleIncident SET SOID = @soid WHERE Id = @id AND SOID IS NULL; SELECT @@ROWCOUNT AS Affected;`);
        repairedNullSoid += Number(res.recordset?.[0]?.Affected || 0);
      }

      if (dupDeletes.length) {
        for (let i = 0; i < dupDeletes.length; i += 250) {
          const chunk = dupDeletes.slice(i, i + 250);
          const req = tx.request();
          const names = chunk.map((id, idx) => { const k = `dd${idx}`; req.input(k, sql.Int, id); return `@${k}`; });
          const res = await req.query(`DELETE FROM wf.RuleIncident WHERE Id IN (${names.join(', ')}) AND SOID IS NULL; SELECT @@ROWCOUNT AS Affected;`);
          dedupedDuplicates += Number(res.recordset?.[0]?.Affected || 0);
        }
      }

      if (fpIds.length) {
        const resColSet = hasResCol ? `, ResolutionCode = 'FALSE_POSITIVE'` : '';
        for (let i = 0; i < fpIds.length; i += 250) {
          const chunk = fpIds.slice(i, i + 250);
          const req = tx.request().input('note', sql.NVarChar(500), AUTO_NOTES.SHIP_BEFORE_AI_FALSE_POSITIVE_990000005);
          const names = chunk.map((id, idx) => { const k = `fp${idx}`; req.input(k, sql.Int, id); return `@${k}`; });
          const res = await req.query(`
            UPDATE wf.RuleIncident
            SET Status = 'ACK', AckBy = NULL, AckAt = SYSUTCDATETIME(), AckNote = @note${resColSet}
            WHERE Id IN (${names.join(', ')})
              AND IncidentType = 'SHIP_BEFORE_AI';
            SELECT @@ROWCOUNT AS Affected;
          `);
          reclassifiedFalsePositive990000005 += Number(res.recordset?.[0]?.Affected || 0);
        }
      }

      if (hasOriginCol && originRows.length) {
        const byOrigin = new Map();
        for (const r of originRows) {
          if (!byOrigin.has(r.ComputedOrigin)) byOrigin.set(r.ComputedOrigin, []);
          byOrigin.get(r.ComputedOrigin).push(Number(r.Id));
        }
        for (const [origin, ids] of byOrigin.entries()) {
          for (let i = 0; i < ids.length; i += 250) {
            const chunk = ids.slice(i, i + 250);
            const req = tx.request().input('origin', sql.VarChar(30), origin);
            const names = chunk.map((id, idx) => { const k = `bo${idx}`; req.input(k, sql.Int, id); return `@${k}`; });
            const res = await req.query(`
              UPDATE wf.RuleIncident
              SET OriginSource = @origin
              WHERE Id IN (${names.join(', ')})
                AND OriginSource IS NULL;
              SELECT @@ROWCOUNT AS Affected;
            `);
            backfilledOriginSource += Number(res.recordset?.[0]?.Affected || 0);
          }
        }
      }

      const totalTouched = repairedNullSoid + dedupedDuplicates + reclassifiedFalsePositive990000005 + backfilledOriginSource;
      if (totalTouched > 0) {
        await logChangeEvent(tx, {
          entityType: 'RULE_INCIDENT',
          entityId: 'HISTORICAL_RECONCILIATION_SWEEP',
          action: 'HISTORICAL_RECONCILE',
          beforeJson: { nullSoidCandidates: nullSoidRows.length, fpCandidates: fpIds.length, originCandidates: originRows.length },
          afterJson: { repairedNullSoid, dedupedDuplicates, reclassifiedFalsePositive990000005, backfilledOriginSource },
          reasonCode: 'INCIDENT_HISTORICAL_RECONCILE',
          reasonText: `Reconciled incidents: repairedNullSoid=${repairedNullSoid}, deduped=${dedupedDuplicates}, fp990000005=${reclassifiedFalsePositive990000005}, backfilledOrigin=${backfilledOriginSource}`,
          userId: deps.userId ? String(deps.userId) : 'SYSTEM',
          ipAddress: deps.ipAddress || '127.0.0.1',
        });
      }
    }, { isolationLevel: sql.ISOLATION_LEVEL.READ_COMMITTED });
  }

  const autoVerify = await runAutoVerifySweep({ ...deps, dryRun });
  return {
    dryRun,
    repairedNullSoid,
    dedupedDuplicates,
    reclassifiedFalsePositive990000005,
    backfilledOriginSource,
    autoVerify,
  };
}

module.exports = {
  STAT_ONLY_TYPES,
  AUTO_NOTES,
  CANDIDATES_SQL,
  classifyAutoVerifyCandidate,
  runAutoVerifySweep,
  runHistoricalReconciliationSweep,
};
