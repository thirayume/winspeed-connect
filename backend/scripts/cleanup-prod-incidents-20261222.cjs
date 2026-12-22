'use strict';

/**
 * cleanup-prod-incidents-20261222.cjs
 *
 * Audited, idempotent backlog cleanup for wf.RuleIncident:
 * - Default mode is --dry-run (strictly read-only).
 * - Applying requires --apply --actor-id <AppUserId>.
 * - Mutating dbwins_worldfert9 (PROD) additionally requires --allow-prod.
 * - Never touches dbo.* tables.
 * - ALWAYS keeps OPEN:
 *     1) BOOKING_CHANGED_IN_WINSPEED (must go through Snapshot Reconcile UI/API)
 *     2) SHIP_BEFORE_AI where SOHD.AppvFlag <> 'Y' (still unapproved right now)
 * - Tags AckNote cleanly with [FALSE_POSITIVE], [CUTOVER_LEGACY], or [COMPLETED_HISTORY]
 *   and logs a single comprehensive wf.ChangeEvent record inside the SERIALIZABLE transaction.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const ALLOW_PROD = args.includes('--allow-prod');
const getArgVal = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
};
const ACTOR_ID = Number(getArgVal('--actor-id') || 0);
const DB_OVERRIDE = getArgVal('--db');

if (DB_OVERRIDE) {
  process.env.DB_NAME = DB_OVERRIDE;
}

const db = require('../db');
const { sql } = db;
const { plateMatches } = require('../services/rule-incidents');
const { getWeightSettings } = require('../services/weight-reconciliation');
const { logChangeEvent } = require('../services/policy-contract');

const NOTES = Object.freeze({
  FALSE_POSITIVE_SCALE_TONS: '[FALSE_POSITIVE] บิลผสมขาย+ตัดตั๋ว หรือรถหลายบิล ยอดรวมตรงกับใบชั่งแล้ว (แก้ไขตัวตรวจจับแล้ว 22/12/2569)',
  FALSE_POSITIVE_PLATE: '[FALSE_POSITIVE] เลขทะเบียนเดียวกันต่างเพียงรูปแบบหรือคำต่อท้าย (ตัดตั๋ว) (แก้ไขตัวตรวจจับแล้ว 22/12/2569)',
  FALSE_POSITIVE_WEIGHT: '[FALSE_POSITIVE] น้ำหนักชั่งสุทธิสุดท้ายอยู่ในเกณฑ์ยอมรับได้เทียบยอดตามบิล (ปิดยอดย้อนหลัง 22/12/2569)',
  CUTOVER_LEGACY_UNMAPPED: '[CUTOVER_LEGACY] เหตุการณ์ช่วงเปลี่ยนผ่านการตัดตั๋ว 116 (02–09 ธ.ค. 2569) หยุดเกิดแล้ว',
  CUTOVER_LEGACY_BACKDATED: '[CUTOVER_LEGACY] เหตุการณ์ตัดตั๋ว 116 ย้อนหลังช่วงเปลี่ยนผ่าน (01–02 ธ.ค. 2569)',
  COMPLETED_SHIP_BEFORE_AI: '[COMPLETED_HISTORY] อนุมัติ AI ย้อนหลังเรียบร้อยแล้วและปิดการชั่ง/ส่งมอบแล้ว (ล้างยอดย้อนหลัง 22/12/2569)',
  COMPLETED_HISTORY: '[COMPLETED_HISTORY] เหตุการณ์ย้อนหลังที่ดำเนินการจบแล้ว (ล้างยอดย้อนหลัง 22/12/2569 เพื่อติดตามรายการใหม่)',
});

function classifyOpenIncident(row, tolerance) {
  const type = String(row.IncidentType || '');
  if (type === 'BOOKING_CHANGED_IN_WINSPEED') {
    return { bucket: 'KEEP_OPEN_RECONCILE', note: null };
  }
  if (type === 'SHIP_BEFORE_AI') {
    if (String(row.AppvFlag || '').trim() !== 'Y') {
      return { bucket: 'KEEP_OPEN_UNAPPROVED_AI', note: null };
    }
    return { bucket: 'COMPLETED_HISTORY', note: NOTES.COMPLETED_SHIP_BEFORE_AI };
  }
  if (type === 'NATIVE_116_UNMAPPED_OPERATOR') {
    return { bucket: 'CUTOVER_LEGACY', note: NOTES.CUTOVER_LEGACY_UNMAPPED };
  }
  if (type === 'NATIVE_116_BACKDATED_BEFORE_104') {
    return { bucket: 'CUTOVER_LEGACY', note: NOTES.CUTOVER_LEGACY_BACKDATED };
  }
  if (type === 'SCALE_TONS_MISMATCH') {
    const wgTon = Number(row.WgTotalTon || 0);
    const combinedBillTon = Number(row.SodtNonGiveawayTon || 0) + Number(row.CouponExcludedTon || 0);
    if (wgTon > 0 && combinedBillTon > 0 && Math.abs(wgTon - combinedBillTon) <= combinedBillTon * 0.02) {
      return { bucket: 'FALSE_POSITIVE', note: NOTES.FALSE_POSITIVE_SCALE_TONS };
    }
    if (Number(row.WgBillCount || 0) > 1) {
      return { bucket: 'FALSE_POSITIVE', note: NOTES.FALSE_POSITIVE_SCALE_TONS };
    }
    return { bucket: 'COMPLETED_HISTORY', note: NOTES.COMPLETED_HISTORY };
  }
  if (type === 'PLATE_MISMATCH') {
    if (row.WgCarNo && row.BillPlate && plateMatches(row.WgCarNo, row.BillPlate)) {
      return { bucket: 'FALSE_POSITIVE', note: NOTES.FALSE_POSITIVE_PLATE };
    }
    return { bucket: 'COMPLETED_HISTORY', note: NOTES.COMPLETED_HISTORY };
  }
  if (type === 'WEIGHT_OUT_OF_TOLERANCE') {
    const netKg = Number(row.WgNetKg || 0);
    const wgTon = Number(row.WgTotalTon || 0);
    const combinedBillTon = Number(row.SodtNonGiveawayTon || 0) + Number(row.CouponExcludedTon || 0);
    const refKg = (wgTon > 0 ? wgTon : combinedBillTon) * 1000;
    if (netKg > 0 && refKg > 0) {
      const min = refKg * (1 + (tolerance.minPct / 100));
      const max = refKg * (1 + (tolerance.maxPct / 100));
      if (netKg >= min && netKg <= max) {
        return { bucket: 'FALSE_POSITIVE', note: NOTES.FALSE_POSITIVE_WEIGHT };
      }
    }
    return { bucket: 'COMPLETED_HISTORY', note: NOTES.COMPLETED_HISTORY };
  }
  return { bucket: 'COMPLETED_HISTORY', note: NOTES.COMPLETED_HISTORY };
}

async function main() {
  const targetDb = process.env.DB_NAME || 'dbwins_worldfert9';
  if (APPLY && (!Number.isSafeInteger(ACTOR_ID) || ACTOR_ID <= 0)) {
    throw new Error('--apply requires --actor-id <positive integer AppUser.Id>');
  }
  if (APPLY && targetDb.toLowerCase() === 'dbwins_worldfert9' && !ALLOW_PROD) {
    throw new Error('Refusing to apply to PROD (dbwins_worldfert9) without explicit --allow-prod flag');
  }

  console.log(`[cleanup-incidents] mode=${APPLY ? 'APPLY' : 'DRY_RUN'} db=${targetDb} actorId=${ACTOR_ID || '-'}`);
  const tolerance = await getWeightSettings();

  const inspectSql = `
    SELECT i.Id, i.IncidentType, i.Severity, i.SOID, i.DocuNo, i.WghdId, i.OccurredAt,
           RTRIM(ISNULL(h.AppvFlag, 'W')) AS AppvFlag,
           RTRIM(ISNULL(h.TransRegistration, '')) AS BillPlate,
           RTRIM(ISNULL(w.CarNo, '')) AS WgCarNo,
           CAST(ISNULL(w.TotalTon, 0) AS DECIMAL(12,3)) AS WgTotalTon,
           CAST(ISNULL(w.WeightNet, 0) AS DECIMAL(12,2)) AS WgNetKg,
           ISNULL((
             SELECT SUM(l.GoodQty2)
             FROM dbo.SODT l WITH (NOLOCK)
             LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = l.GoodID
             WHERE l.SOID = i.SOID AND ISNULL(g.GoodGroupID, 0) <> 1005
           ), 0) AS SodtNonGiveawayTon,
           CASE
             WHEN EXISTS (
               SELECT 1 FROM wf.SalesOrderLineExt le WITH (NOLOCK)
               WHERE le.SOID = CONVERT(VARCHAR(50), i.SOID)
                 AND (ISNULL(le.IsCouponDrawn, 0) = 1 OR ISNULL(le.IsControlTicketDrawn, 0) = 1 OR le.CouponReservationId IS NOT NULL)
                 AND ISNULL(le.ExcludedQtyTon, 0) > 0
             )
             THEN ISNULL((
               SELECT SUM(ISNULL(le.ExcludedQtyTon, 0))
               FROM wf.SalesOrderLineExt le WITH (NOLOCK)
               WHERE le.SOID = CONVERT(VARCHAR(50), i.SOID)
                 AND (ISNULL(le.IsCouponDrawn, 0) = 1 OR ISNULL(le.IsControlTicketDrawn, 0) = 1 OR le.CouponReservationId IS NOT NULL)
                 AND ISNULL(le.ExcludedQtyTon, 0) > 0
             ), 0)
             WHEN NOT EXISTS (
               SELECT 1 FROM dbo.SODT l2 WITH (NOLOCK)
               LEFT JOIN dbo.EMGood g2 WITH (NOLOCK) ON g2.GoodID = l2.GoodID
               WHERE l2.SOID = i.SOID AND ISNULL(g2.GoodGroupID, 0) <> 1005
             )
             THEN ISNULL((
               SELECT SUM(ISNULL(cr.ReservedQty, 0))
               FROM wf.CouponReservation cr WITH (NOLOCK)
               WHERE cr.CarrierSoId = CONVERT(VARCHAR(50), i.SOID)
                 AND cr.Status IN ('RESERVED', 'CONSUMED')
             ), 0)
             ELSE 0
           END AS CouponExcludedTon,
           CASE WHEN i.WghdId IS NULL THEN 0 ELSE (
             SELECT COUNT(*) FROM (
               SELECT ww.SPID FROM dbo.WGHD ww WITH (NOLOCK) WHERE ww.Id = i.WghdId AND ww.SPID IS NOT NULL
               UNION
               SELECT wd.SPID FROM dbo.WGDT wd WITH (NOLOCK) WHERE wd.WGHDId = i.WghdId AND wd.SPID IS NOT NULL
             ) u
           ) END AS WgBillCount
    FROM wf.RuleIncident i WITH (NOLOCK)
    LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = i.SOID
    LEFT JOIN dbo.WGHD w WITH (NOLOCK) ON w.Id = i.WghdId
    WHERE i.Status = 'OPEN'
    ORDER BY i.Id
  `;

  const rows = (await db.wfQuery(inspectSql)).recordset || [];
  const groups = new Map(); // note -> ids[]
  const bucketCounts = {};
  const typeSummary = {};
  let toAckCount = 0;
  let keepOpenCount = 0;

  for (const r of rows) {
    const { bucket, note } = classifyOpenIncident(r, tolerance);
    bucketCounts[bucket] = (bucketCounts[bucket] || 0) + 1;
    const tKey = `${r.IncidentType} -> ${bucket}`;
    typeSummary[tKey] = (typeSummary[tKey] || 0) + 1;
    if (note) {
      toAckCount += 1;
      if (!groups.has(note)) groups.set(note, []);
      groups.get(note).push(Number(r.Id));
    } else {
      keepOpenCount += 1;
    }
  }

  const report = {
    db: targetDb,
    mode: APPLY ? 'APPLY' : 'DRY_RUN',
    totalOpenBefore: rows.length,
    toAckCount,
    keepOpenCount,
    bucketCounts,
    typeSummary,
  };

  if (!APPLY) {
    console.log(JSON.stringify(report, null, 2));
    await db.closeAll();
    return;
  }

  if (toAckCount === 0) {
    console.log(JSON.stringify({ ...report, updated: 0, message: 'Nothing to update (already clean).' }, null, 2));
    await db.closeAll();
    return;
  }

  let totalUpdated = 0;
  await db.wfTransaction(async tx => {
    const allIds = [];
    for (const [note, ids] of groups.entries()) {
      const chunkSize = 250;
      for (let i = 0; i < ids.length; i += chunkSize) {
        const chunk = ids.slice(i, i + chunkSize);
        const req = tx.request()
          .input('by', sql.Int, ACTOR_ID)
          .input('note', sql.NVarChar(500), note);
        const names = chunk.map((id, idx) => {
          const k = `cid${idx}`;
          req.input(k, sql.Int, id);
          return `@${k}`;
        });
        const upd = await req.query(`
          UPDATE wf.RuleIncident
          SET Status = 'ACK', AckBy = @by, AckAt = SYSUTCDATETIME(), AckNote = @note
          WHERE Id IN (${names.join(', ')}) AND Status = 'OPEN';
          SELECT @@ROWCOUNT AS Affected;
        `);
        totalUpdated += Number(upd.recordset?.[0]?.Affected || 0);
        allIds.push(...chunk);
      }
    }

    await logChangeEvent(tx, {
      entityType: 'RULE_INCIDENT',
      entityId: 'CLEANUP_20261222',
      action: 'BULK_ACK',
      beforeJson: { openBefore: rows.length },
      afterJson: {
        updated: totalUpdated,
        keepOpenCount,
        bucketCounts,
      },
      reasonCode: 'INCIDENT_BACKLOG_CLEANUP',
      reasonText: `Audited backlog cleanup 2026-12-22: ACK ${totalUpdated} rows, kept ${keepOpenCount} OPEN`,
      userId: String(ACTOR_ID),
      ipAddress: '127.0.0.1',
    });
  }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });

  console.log(JSON.stringify({ ...report, updated: totalUpdated }, null, 2));
  await db.closeAll();
}

main().catch(async e => {
  console.error('[cleanup-incidents] ERROR:', e.message);
  try { await db.closeAll(); } catch {}
  process.exit(1);
});
