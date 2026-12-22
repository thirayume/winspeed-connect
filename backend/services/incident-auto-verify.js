'use strict';

/**
 * incident-auto-verify.js — Strict, audited auto-verification sweep for wf.RuleIncident.
 *
 * - READ-ONLY on dbo.* (SOHD, WGHD, WFRedemtionHD, SOInvHD); writes ONLY wf.RuleIncident + wf.ChangeEvent.
 * - Uses AckBy = NULL (nullable per migration 167) and AckNote prefixed with '[AUTO-VERIFY]'.
 * - HARD GUARDS (never auto-close):
 *     1) Cancelled 103 bookings (SOHD.DocuStatus = 'C')
 *     2) BOOKING_CHANGED_IN_WINSPEED (must go through Snapshot Reconcile UI/API)
 *     3) Unapproved commercial bookings (AppvFlag <> 'Y') whose 116 has NOT posted 107 (PostInv <> 'Y')
 * - SQL Server 2008 R2 compatibility level 80 safe.
 */

const AUTO_NOTES = Object.freeze({
  SHIP_BEFORE_AI_POSTED_107: '[AUTO-VERIFY] ยืนยันอัตโนมัติ: ใบ 116 โพสต์ใบส่งของ (107) เรียบร้อยแล้ว',
  SHIP_BEFORE_AI_APPROVED_FOLLOWED: '[AUTO-VERIFY] ยืนยันอัตโนมัติ: ใบสั่งจองได้รับอนุมัติ AI และออกเอกสารต่อเนื่อง (104/116) แล้ว',
  SCALE_OR_PLATE_POSTED_ACCOUNTING: '[AUTO-VERIFY] ยืนยันอัตโนมัติ: เอกสารชั่ง/ส่งมอบปิดบัญชี (107/PostGL) เรียบร้อยแล้ว',
});

function classifyAutoVerifyCandidate(row) {
  const type = String(row.IncidentType || '');
  const docuStatus = String(row.DocuStatus || 'N').trim().toUpperCase();
  if (docuStatus === 'C') return null; // Hard Guard: cancelled 103 weighed out -> human must check
  if (type === 'BOOKING_CHANGED_IN_WINSPEED') return null; // Hard Guard: must reconcile snapshot

  const hasPosted116 = Number(row.HasPosted116 || 0) === 1;
  const hasAny116 = Number(row.HasAny116 || 0) === 1;
  const hasAny104 = Number(row.HasAny104 || 0) === 1;
  const hasPosted107 = Number(row.HasPosted107 || 0) === 1;
  const appvFlag = String(row.AppvFlag || '').trim().toUpperCase();

  if (type === 'SHIP_BEFORE_AI') {
    if (hasPosted116) {
      return { rule: 'SHIP_BEFORE_AI_POSTED_107', note: AUTO_NOTES.SHIP_BEFORE_AI_POSTED_107 };
    }
    if (appvFlag === 'Y' && (hasAny104 || hasAny116)) {
      return { rule: 'SHIP_BEFORE_AI_APPROVED_FOLLOWED', note: AUTO_NOTES.SHIP_BEFORE_AI_APPROVED_FOLLOWED };
    }
    return null;
  }

  if (type === 'SCALE_TONS_MISMATCH' || type === 'WEIGHT_OUT_OF_TOLERANCE' || type === 'PLATE_MISMATCH') {
    if (hasPosted116 || hasPosted107) {
      return { rule: 'SCALE_OR_PLATE_POSTED_ACCOUNTING', note: AUTO_NOTES.SCALE_OR_PLATE_POSTED_ACCOUNTING };
    }
    return null;
  }

  return null;
}

const CANDIDATES_SQL = `
  SELECT i.Id, i.IncidentType, i.SOID, i.DocuNo, i.WghdId,
         RTRIM(ISNULL(h.DocuStatus, 'N')) AS DocuStatus,
         RTRIM(ISNULL(h.AppvFlag, 'W')) AS AppvFlag,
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
         ) THEN 1 ELSE 0 END AS HasPosted107
  FROM wf.RuleIncident i WITH (NOLOCK)
  LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = i.SOID
  LEFT JOIN dbo.WGHD w WITH (NOLOCK) ON w.Id = i.WghdId
  WHERE i.Status = 'OPEN'
    AND i.IncidentType IN ('SHIP_BEFORE_AI', 'SCALE_TONS_MISMATCH', 'WEIGHT_OUT_OF_TOLERANCE', 'PLATE_MISMATCH')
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
  const enabled = await readAutoVerifyEnabled(deps);
  if (!enabled) return { skipped: true, reason: 'DISABLED', checked: 0, closedCount: 0, closedIds: [], byRule: {} };

  const db = deps.db || require('../db');
  const sql = deps.sql || db.sql;
  const queryFn = deps.wfQuery || db.wfQuery;
  const txFn = deps.wfTransaction || db.wfTransaction;
  const logChangeEvent = deps.logChangeEvent || require('./policy-contract').logChangeEvent;

  const candidates = (await queryFn(CANDIDATES_SQL)).recordset || [];
  const groups = new Map(); // note -> { rule, ids[] }
  const byRule = {};
  const allIds = [];

  for (const row of candidates) {
    const match = classifyAutoVerifyCandidate(row);
    if (!match) continue;
    byRule[match.rule] = (byRule[match.rule] || 0) + 1;
    if (!groups.has(match.note)) groups.set(match.note, { rule: match.rule, ids: [] });
    groups.get(match.note).ids.push(Number(row.Id));
    allIds.push(Number(row.Id));
  }

  if (!allIds.length) {
    return { skipped: false, checked: candidates.length, closedCount: 0, closedIds: [], byRule };
  }

  let closedCount = 0;
  await txFn(async tx => {
    for (const [note, grp] of groups.entries()) {
      const chunkSize = 250;
      for (let i = 0; i < grp.ids.length; i += chunkSize) {
        const chunk = grp.ids.slice(i, i + chunkSize);
        const req = tx.request().input('note', sql.NVarChar(500), note);
        const names = chunk.map((id, idx) => {
          const k = `av${idx}`;
          req.input(k, sql.Int, id);
          return `@${k}`;
        });
        const upd = await req.query(`
          UPDATE wf.RuleIncident
          SET Status = 'ACK', AckBy = NULL, AckAt = SYSUTCDATETIME(), AckNote = @note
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
    checked: candidates.length,
    closedCount,
    closedIds: allIds,
    byRule,
  };
}

module.exports = {
  AUTO_NOTES,
  CANDIDATES_SQL,
  classifyAutoVerifyCandidate,
  runAutoVerifySweep,
};
