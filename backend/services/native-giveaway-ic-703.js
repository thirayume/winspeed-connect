'use strict';

/**
 * native-giveaway-ic-703.js — Phase 2 Native WinSpeed IC 703/6 Writer Service
 *
 * Issues and voids WinSpeed IC 703 (DocuTypeCode=6, GoodGroupID=1005 ONLY) documents
 * via wf.usp_IssueNativeGiveaway703 / wf.usp_VoidNativeGiveaway703 (dbo ownership chaining,
 * zero EXECUTE AS, zero custom dbo.* triggers, zero changes to frozen v3 release artifacts).
 *
 * Enforces:
 *   - NATIVE_GIVEAWAY_IC_703_ENABLED === 'true' AND wf.fn_IsNativeDocumentTarget() === 1
 *   - UUID RequestId idempotency + SHA-256 fingerprint conflict detection
 *   - SERIALIZABLE tx + WF_NATIVE_DOCUMENTS_V3 applock + per-GoodId sp_getapplock + budget row locks
 *   - Strict GoodGroupID = 1005 only (409 NATIVE_IC_703_WRONG_GROUP)
 *   - Tier 1 (personal quota) + Tier 2 (central net stock), excluding paired APP row being settled
 *   - Atomic APP settlement (Source='APP' -> SETTLED, Source='APP_NATIVE_IC' -> MATCHED_APP / NATIVE_ISSUED)
 */

const os = require('os');
const { createHash } = require('crypto');
const { sql, wfQuery, wfTransaction } = require('../db');
const { hasPermission } = require('./role-capabilities');
const { businessIds, actorPerspective } = require('./business-identity');
const {
  acquireGiveawayLocksTx,
  getCentralAvailableStock,
  currentBuddhistYear,
} = require('./giveaway-quota');
const { matchGiveawayItem } = require('./giveaway-matcher');

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function fail(code, message, status = 409, extra = {}) {
  const err = new Error(message || code);
  err.code = code;
  err.status = status;
  Object.assign(err, extra);
  throw err;
}

function isFeatureEnabled(env = process.env) {
  return String(env.NATIVE_GIVEAWAY_IC_703_ENABLED || '').trim().toLowerCase() === 'true';
}

function escapeXmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&apos;');
}

function buildLinesXml(lines = []) {
  const items = lines.map(l =>
    `<line goodId="${escapeXmlAttr(l.goodId)}" qty="${escapeXmlAttr(Number(l.qty).toFixed(2))}" brand="${escapeXmlAttr(l.brand || '')}" itemName="${escapeXmlAttr(l.itemName || '')}" />`
  );
  return `<lines>${items.join('')}</lines>`;
}

function todayBangkokIso(now = new Date()) {
  const bkk = new Date(now.getTime() + 7 * 3600000);
  return bkk.toISOString().slice(0, 10);
}

function txRun(tx, text, inputs = {}) {
  const req = tx.request();
  for (const [k, v] of Object.entries(inputs)) {
    if (v && typeof v === 'object' && 'type' in v && 'value' in v) {
      req.input(k, v.type, v.value);
    } else {
      req.input(k, v);
    }
  }
  return req.query(text);
}

async function checkIsNativeTarget(queryFn = wfQuery) {
  try {
    const r = await queryFn('SELECT wf.fn_IsNativeDocumentTarget() AS IsTarget');
    return Number(r?.recordset?.[0]?.IsTarget || 0) === 1;
  } catch {
    return false;
  }
}

async function acquireNativeDocLock(txQuery) {
  try {
    const r = await txQuery(`
      DECLARE @res INT;
      EXEC @res = sp_getapplock
        @Resource = N'WF_NATIVE_DOCUMENTS_V3',
        @LockMode = 'Exclusive',
        @LockOwner = 'Transaction',
        @LockTimeout = 5000;
      SELECT @res AS LockResult;
    `);
    const code = r?.recordset?.[0]?.LockResult;
    if (code !== undefined && code !== null && Number(code) < 0) {
      fail('NATIVE_IC_703_LOCK_TIMEOUT', 'ระบบกำลังออกเอกสาร WinSpeed อยู่ กรุณาลองใหม่อีกครั้ง', 409);
    }
  } catch (err) {
    if (err?.code === 'NATIVE_IC_703_LOCK_TIMEOUT') throw err;
    const msg = String(err?.message || '').toLowerCase();
    if (msg.includes('timeout') || msg.includes('deadlock')) throw err;
  }
}

function requireIssuePermission(user) {
  const actor = actorPerspective(user);
  if (!hasPermission(user, 'giveaway.issue-native-703') || !hasPermission(actor, 'giveaway.issue-native-703')) {
    fail('NATIVE_IC_703_FORBIDDEN', 'ไม่มีสิทธิ์ออกหรือยกเลิกใบเบิกของแถม (IC 703)', 403);
  }
}

function mapProcError(err) {
  const msg = String(err?.message || '');
  const m = /\b(NATIVE_IC_703_[A-Z0-9_]+)\b/.exec(msg);
  if (!m) return err;
  const code = m[1];
  const map = {
    NATIVE_IC_703_TARGET_DISABLED: ['ฐานข้อมูลนี้ไม่รองรับการออกใบเบิกของแถม WinSpeed (703)', 409],
    NATIVE_IC_703_WRONG_GROUP: ['ออกใบเบิก 703 ได้เฉพาะสินค้าของแถมส่งเสริมการขาย (GoodGroupID 1005) เท่านั้น', 409],
    NATIVE_IC_703_REQUEST_CONFLICT: ['RequestId นี้ถูกใช้งานแล้วด้วยข้อมูลที่ต่างออกไป', 409],
    NATIVE_IC_703_SAVE_EMP_MISSING: ['ไม่พบรหัสพนักงานผู้เบิก (SaveEmpID) ใน WinSpeed', 409],
    NATIVE_IC_703_RECE_EMP_MISSING: ['ไม่พบรหัสพนักงานผู้จ่าย (ReceEmpID) ใน WinSpeed', 409],
    NATIVE_IC_703_UNIT_MISSING: ['ไม่พบหน่วยนับหลักของสินค้าใน WinSpeed', 409],
    NATIVE_IC_703_NOT_FOUND: ['ไม่พบใบเบิกของแถม (703) ที่ระบุ', 404],
    NATIVE_IC_703_ALREADY_VOIDED: ['ใบเบิกของแถม (703) นี้ถูกยกเลิกแล้ว', 409],
    NATIVE_IC_703_POSTED_CANNOT_VOID: ['เอกสารนี้ผ่านรายการ/ปิดงวดใน WinSpeed แล้ว ไม่สามารถยกเลิกจากแอปได้', 409],
    NATIVE_IC_703_VOID_REASON_REQUIRED: ['กรุณาระบุเหตุผลในการยกเลิกใบเบิก 703', 400],
    NATIVE_IC_703_LINES_EMPTY: ['ต้องมีรายการของแถมอย่างน้อย 1 รายการ', 400],
    NATIVE_IC_703_QTY_INVALID: ['จำนวนเบิกต้องมากกว่า 0', 400],
  };
  const [thMsg, status] = map[code] || [msg, 409];
  return Object.assign(new Error(thMsg), { code, status });
}

function broadcastSafe(event, payload) {
  try {
    const socket = require('./socket');
    if (typeof socket?.broadcast === 'function') socket.broadcast(event, payload);
  } catch { /* socket optional in unit tests */ }
}

/**
 * List the 2-step giveaway handout queue: PENDING (unmatched APP 1005), ISSUED, VOIDED.
 */
async function listHandoutQueue(user, { tab = 'PENDING', soId = null, year = null } = {}, deps = {}) {
  const queryFn = deps.wfQuery || wfQuery;
  const featureEnabled = deps.featureEnabled !== undefined ? Boolean(deps.featureEnabled) : isFeatureEnabled();
  const canIssueNative703 = hasPermission(user, 'giveaway.issue-native-703') && hasPermission(actorPerspective(user), 'giveaway.issue-native-703');
  const isNativeTarget = await checkIsNativeTarget(queryFn);
  const periodYear = Number(year) || currentBuddhistYear();
  const filterSoId = soId != null && soId !== '' && /^\d+$/.test(String(soId)) ? Number(soId) : null;

  // Pending unmatched APP withdrawals (Group 1005)
  const pendingRows = (await queryFn(`
    SELECT w.Id AS WithdrawalId,
           CASE WHEN w.SoId IS NOT NULL THEN 'SO_LINKED' ELSE 'STANDALONE' END AS SourceKind,
           w.SoId,
           COALESCE(so.WfRef, sohd.DocuNo) AS WfRef,
           COALESCE(sohd.DocuNo, so.WfRef) AS DocuNo,
           CONVERT(VARCHAR(10), COALESCE(w.IssueDate, CONVERT(DATE, DATEADD(HOUR, 7, w.CreatedAt))), 23) AS IssueDate,
           w.PeriodYear,
           w.SalesUserId AS QuotaOwnerUserId,
           w.EmpCode AS QuotaOwnerEmpCode,
           COALESCE(ou.DisplayName, e.EmpName, w.EmpCode) AS QuotaOwnerName,
           w.Region,
           w.GoodId,
           w.GoodCode,
           w.GoodName,
           w.Brand,
           w.ItemName,
           w.Qty,
           w.Note,
           bs.RemainingQty AS PersonalRemainingQty
    FROM wf.GiveawayWithdrawal w WITH (NOLOCK)
    LEFT JOIN wf.SalesOrder so WITH (NOLOCK) ON so.Id = w.SoId
    LEFT JOIN dbo.SOHD sohd WITH (NOLOCK) ON sohd.SOID = w.SoId
    LEFT JOIN wf.AppUser ou WITH (NOLOCK) ON ou.Id = w.SalesUserId
    LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = ou.EmpId
    OUTER APPLY (
      SELECT TOP 1 v.RemainingQty
      FROM wf.v_GiveawayBudgetStatus v
      WHERE v.PeriodYear = w.PeriodYear
        AND v.SalesUserId = w.SalesUserId
        AND v.GoodId = w.GoodId
    ) bs
    WHERE w.Source = 'APP'
      AND ISNULL(w.ReconciledStatus, N'UNMATCHED') = N'UNMATCHED'
      AND w.PeriodYear = @y
      AND w.GoodId IS NOT NULL
      AND w.CreatedAt >= ISNULL((SELECT MAX(z.ZeroAt) FROM wf.GiveawayZeroLog z), CONVERT(DATETIME2, '1900-01-01'))
      AND (@soId IS NULL OR w.SoId = @soId)
      AND (
        EXISTS (
          SELECT 1 FROM dbo.EMGood g WITH (NOLOCK)
          WHERE CONVERT(VARCHAR(50), g.GoodID) = w.GoodId AND g.GoodGroupID = 1005
        )
      )
    ORDER BY COALESCE(w.IssueDate, CONVERT(DATE, DATEADD(HOUR, 7, w.CreatedAt))) DESC, w.Id DESC
  `, {
    y: { type: sql.Int, value: periodYear },
    soId: { type: sql.Int, value: filterSoId },
  }))?.recordset || [];

  const centralCache = new Map();
  const pending = [];
  for (const r of pendingRows) {
    const gid = r.GoodId != null ? String(r.GoodId) : null;
    if (gid && !centralCache.has(gid)) {
      centralCache.set(gid, await getCentralAvailableStock(queryFn, gid, { periodYear }));
    }
    const c = gid ? centralCache.get(gid) : null;
    pending.push({
      WithdrawalId: Number(r.WithdrawalId),
      SourceKind: r.SourceKind || (r.SoId ? 'SO_LINKED' : 'STANDALONE'),
      SoId: r.SoId != null ? Number(r.SoId) : null,
      WfRef: r.WfRef || null,
      DocuNo: r.DocuNo || null,
      IssueDate: r.IssueDate || null,
      PeriodYear: Number(r.PeriodYear || periodYear),
      QuotaOwnerUserId: r.QuotaOwnerUserId != null ? Number(r.QuotaOwnerUserId) : null,
      QuotaOwnerEmpCode: r.QuotaOwnerEmpCode || null,
      QuotaOwnerName: r.QuotaOwnerName || null,
      Region: r.Region || null,
      GoodId: gid,
      GoodCode: r.GoodCode || null,
      GoodName: r.GoodName || null,
      Brand: r.Brand || null,
      ItemName: r.ItemName || null,
      Qty: Number(r.Qty || 0),
      Note: r.Note || null,
      CentralNetStock: c?.stockVerified ? Number(c.centralNetAvailable) : null,
      PersonalRemainingQty: r.PersonalRemainingQty != null ? Number(r.PersonalRemainingQty) : null,
    });
  }

  // Issued & Voided receipts (guarded if Migration 328 not yet applied)
  let issued = [];
  let voided = [];
  try {
    const receiptRows = (await queryFn(`
      SELECT r.Id AS ReceiptId, r.DocuId, r.DocuNo,
             CONVERT(VARCHAR(10), r.DocuDate, 23) AS DocuDate,
             r.SourceKind, r.SoId, r.WfRef,
             r.QuotaOwnerUserId,
             COALESCE(oe.EmpCode, '') AS QuotaOwnerEmpCode,
             COALESCE(ou.DisplayName, oe.EmpName, '') AS QuotaOwnerName,
             COALESCE(ie.EmpCode, '') AS IssuerEmpCode,
             COALESCE(iu.DisplayName, ie.EmpName, '') AS IssuerName,
             r.Status, r.Remark, r.CreatedAtUtc, r.VoidedAtUtc, r.VoidReason
      FROM wf.GiveawayNativeIcReceipt r WITH (NOLOCK)
      LEFT JOIN wf.AppUser ou WITH (NOLOCK) ON ou.Id = r.QuotaOwnerUserId
      LEFT JOIN dbo.EMEmp oe WITH (NOLOCK) ON oe.EmpID = r.QuotaOwnerEmpId
      LEFT JOIN wf.AppUser iu WITH (NOLOCK) ON iu.Id = r.IssuerUserId
      LEFT JOIN dbo.EMEmp ie WITH (NOLOCK) ON ie.EmpID = r.IssuerEmpId
      WHERE (@soId IS NULL OR r.SoId = @soId)
        AND (YEAR(r.DocuDate) + 543) = @y
      ORDER BY r.Id DESC
    `, {
      y: { type: sql.Int, value: periodYear },
      soId: { type: sql.Int, value: filterSoId },
    }))?.recordset || [];

    const docuIds = receiptRows.map(r => Number(r.DocuId)).filter(n => Number.isSafeInteger(n) && n > 0);
    const linesByDocuId = new Map();
    if (docuIds.length > 0) {
      const inputs = {};
      const inList = docuIds.map((id, i) => {
        const k = `d${i}`;
        inputs[k] = { type: sql.Int, value: id };
        return `@${k}`;
      }).join(', ');
      const lineRows = (await queryFn(`
        SELECT w.WinSpeedDocuId AS DocuId,
               w.WinSpeedListNo AS ListNo,
               w.GoodId, w.GoodCode, w.GoodName, w.Qty,
               ISNULL(u.GoodUnitName, N'ชิ้น') AS UnitName
        FROM wf.GiveawayWithdrawal w WITH (NOLOCK)
        LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON CONVERT(VARCHAR(50), g.GoodID) = w.GoodId
        LEFT JOIN dbo.EMGoodUnit u WITH (NOLOCK) ON u.GoodUnitID = COALESCE(g.MainGoodUnitID, g.SaleGoodUnitID)
        WHERE w.Source = 'APP_NATIVE_IC'
          AND w.WinSpeedDocuId IN (${inList})
        ORDER BY w.WinSpeedDocuId, w.WinSpeedListNo
      `, inputs))?.recordset || [];
      for (const lr of lineRows) {
        const key = Number(lr.DocuId);
        if (!linesByDocuId.has(key)) linesByDocuId.set(key, []);
        linesByDocuId.get(key).push({
          ListNo: Number(lr.ListNo || 1),
          GoodId: lr.GoodId != null ? String(lr.GoodId) : null,
          GoodCode: lr.GoodCode || null,
          GoodName: lr.GoodName || null,
          Qty: Number(lr.Qty || 0),
          UnitName: lr.UnitName || 'ชิ้น',
        });
      }
    }

    for (const r of receiptRows) {
      const item = {
        ReceiptId: Number(r.ReceiptId),
        DocuId: Number(r.DocuId),
        DocuNo: r.DocuNo,
        DocuDate: r.DocuDate,
        SourceKind: r.SourceKind,
        SoId: r.SoId != null ? Number(r.SoId) : null,
        WfRef: r.WfRef || null,
        QuotaOwnerUserId: Number(r.QuotaOwnerUserId),
        QuotaOwnerEmpCode: r.QuotaOwnerEmpCode || null,
        QuotaOwnerName: r.QuotaOwnerName || null,
        IssuerEmpCode: r.IssuerEmpCode || null,
        IssuerName: r.IssuerName || null,
        Status: r.Status,
        Remark: r.Remark || null,
        CreatedAtUtc: r.CreatedAtUtc || null,
        VoidedAtUtc: r.VoidedAtUtc || null,
        VoidReason: r.VoidReason || null,
        Lines: linesByDocuId.get(Number(r.DocuId)) || [],
      };
      if (r.Status === 'VOIDED') voided.push(item);
      else issued.push(item);
    }
  } catch {
    // Migration 328 table may not exist yet in pre-328 DBs
    issued = [];
    voided = [];
  }

  return {
    featureEnabled,
    canIssueNative703,
    isNativeTarget,
    tab: String(tab || 'PENDING').toUpperCase(),
    pending,
    issued,
    voided,
    summary: {
      pendingCount: pending.length,
      issuedCount: issued.length,
      voidedCount: voided.length,
    },
  };
}

/**
 * Issue a Native WinSpeed IC 703/6 document (Group 1005 ONLY) inside a SERIALIZABLE tx.
 */
async function issueNativeGiveaway703(user, input = {}, deps = {}) {
  requireIssuePermission(user);
  const featureEnabled = deps.featureEnabled !== undefined ? Boolean(deps.featureEnabled) : isFeatureEnabled();
  if (!featureEnabled) {
    fail('NATIVE_IC_703_DISABLED', 'ระบบออกใบเบิกของแถม WinSpeed (703) ปิดใช้งานในสภาพแวดล้อมนี้', 409);
  }

  const requestId = String(input.requestId || '').trim();
  if (!UUID_RE.test(requestId)) {
    fail('NATIVE_IC_703_REQUEST_ID_INVALID', 'ต้องระบุ requestId รูปแบบ UUID ที่ถูกต้อง', 400);
  }
  const sourceKind = String(input.sourceKind || (input.pairedAppWithdrawalId ? 'SO_LINKED' : 'STANDALONE')).toUpperCase();
  if (!['STANDALONE', 'SO_LINKED'].includes(sourceKind)) {
    fail('NATIVE_IC_703_SOURCE_KIND_INVALID', 'sourceKind ต้องเป็น STANDALONE หรือ SO_LINKED', 400);
  }
  const pairedAppWithdrawalId = input.pairedAppWithdrawalId != null ? Number(input.pairedAppWithdrawalId) : null;
  if (pairedAppWithdrawalId !== null && (!Number.isSafeInteger(pairedAppWithdrawalId) || pairedAppWithdrawalId <= 0)) {
    fail('NATIVE_IC_703_PAIRED_ID_INVALID', 'pairedAppWithdrawalId ไม่ถูกต้อง', 400);
  }
  const docuDate = input.docuDate ? String(input.docuDate).trim() : todayBangkokIso();
  if (!DATE_RE.test(docuDate)) {
    fail('NATIVE_IC_703_DATE_INVALID', 'docuDate ต้องเป็นรูปแบบ YYYY-MM-DD', 400);
  }
  const remark = input.remark != null ? String(input.remark).trim().slice(0, 250) : null;
  const periodYear = Number(docuDate.slice(0, 4)) + 543;
  const ids = businessIds(user);
  const issuerUserId = Number(ids.effective || user.sub);
  const issuerActorUserId = Number(ids.actor || issuerUserId);

  const runTx = deps.wfTransaction || wfTransaction;
  const result = await runTx(async (tx) => {
    const txQuery = (text, inputs = {}) => txRun(tx, text, inputs);

    // Target fence check inside tx
    if (!await checkIsNativeTarget(txQuery)) {
      fail('NATIVE_IC_703_DISABLED', 'ฐานข้อมูลนี้ไม่รองรับการออกใบเบิกของแถม WinSpeed (703)', 409);
    }

    await acquireNativeDocLock(txQuery);

    // Load paired APP row if settling an existing SO/standalone APP reservation
    let pairedRow = null;
    if (pairedAppWithdrawalId !== null) {
      pairedRow = (await txQuery(`
        SELECT TOP 1 w.*, COALESCE(so.WfRef, sohd.DocuNo) AS WfRef
        FROM wf.GiveawayWithdrawal w WITH (UPDLOCK, HOLDLOCK)
        LEFT JOIN wf.SalesOrder so WITH (NOLOCK) ON so.Id = w.SoId
        LEFT JOIN dbo.SOHD sohd WITH (NOLOCK) ON sohd.SOID = w.SoId
        WHERE w.Id = @id AND w.Source = 'APP'
      `, { id: { type: sql.Int, value: pairedAppWithdrawalId } }))?.recordset?.[0];
      if (!pairedRow) {
        fail('NATIVE_IC_703_PAIRED_NOT_FOUND', 'ไม่พบรายการเบิกรอจ่าย (APP) ที่ระบุ', 404);
      }
      if (String(pairedRow.ReconciledStatus || 'UNMATCHED').toUpperCase() === 'SETTLED') {
        fail('NATIVE_IC_703_PAIRED_ALREADY_SETTLED', 'รายการเบิกนี้ถูกออกใบเบิก 703 ไปแล้ว', 409);
      }
    }

    const rawLines = pairedRow
      ? [{ goodId: pairedRow.GoodId, qty: Number(pairedRow.Qty), brand: pairedRow.Brand, itemName: pairedRow.ItemName }]
      : (Array.isArray(input.lines) ? input.lines : []);
    if (!rawLines.length) {
      fail('NATIVE_IC_703_LINES_EMPTY', 'ต้องมีรายการของแถมอย่างน้อย 1 รายการ', 400);
    }

    const quotaOwnerUserId = Number(pairedRow?.SalesUserId || input.quotaOwnerUserId || issuerUserId);
    const soId = pairedRow?.SoId != null ? Number(pairedRow.SoId) : (input.soId != null ? Number(input.soId) : null);
    const wfRef = pairedRow?.WfRef || null;

    // Fingerprint idempotency check
    const fingerprint = createHash('sha256').update(JSON.stringify([
      sourceKind,
      pairedAppWithdrawalId,
      soId,
      quotaOwnerUserId,
      docuDate,
      remark || '',
      rawLines.map(l => [String(l.goodId), Number(l.qty).toFixed(2)]),
    ])).digest('hex');

    const existingReceipt = (await txQuery(`
      SELECT TOP 1 * FROM wf.GiveawayNativeIcReceipt WITH (UPDLOCK, HOLDLOCK)
      WHERE RequestId = @reqId
    `, { reqId: { type: sql.VarChar(36), value: requestId } }))?.recordset?.[0];
    if (existingReceipt) {
      if (existingReceipt.Fingerprint !== fingerprint) {
        fail('NATIVE_IC_703_REQUEST_CONFLICT', 'RequestId นี้ถูกใช้งานแล้วด้วยข้อมูลที่ต่างออกไป', 409);
      }
      return {
        ok: true,
        replayed: true,
        receiptId: Number(existingReceipt.Id),
        docuId: Number(existingReceipt.DocuId),
        docuNo: existingReceipt.DocuNo,
        docuDate: existingReceipt.DocuDate ? String(existingReceipt.DocuDate).slice(0, 10) : docuDate,
        status: existingReceipt.Status,
        lines: rawLines,
      };
    }

    // Validate all lines are GoodGroupID = 1005 ONLY and enrich metadata
    const validatedLines = [];
    for (const rl of rawLines) {
      const gid = Number(rl.goodId);
      const qty = Number(rl.qty);
      if (!Number.isSafeInteger(gid) || gid <= 0) {
        fail('NATIVE_IC_703_GOOD_INVALID', `รหัสสินค้าไม่ถูกต้อง: ${rl.goodId}`, 400);
      }
      if (!Number.isFinite(qty) || qty <= 0) {
        fail('NATIVE_IC_703_QTY_INVALID', 'จำนวนเบิกต้องมากกว่า 0', 400);
      }
      const gRow = (await txQuery(`
        SELECT TOP 1 g.GoodID, RTRIM(g.GoodCode) AS GoodCode, RTRIM(g.GoodName1) AS GoodName,
               g.GoodGroupID, COALESCE(g.MainGoodUnitID, g.SaleGoodUnitID) AS UnitId,
               ISNULL(u.GoodUnitName, N'ชิ้น') AS UnitName
        FROM dbo.EMGood g WITH (NOLOCK)
        LEFT JOIN dbo.EMGoodUnit u WITH (NOLOCK) ON u.GoodUnitID = COALESCE(g.MainGoodUnitID, g.SaleGoodUnitID)
        WHERE g.GoodID = @gid
      `, { gid: { type: sql.Int, value: gid } }))?.recordset?.[0];
      if (!gRow || Number(gRow.GoodGroupID) !== 1005) {
        fail('NATIVE_IC_703_WRONG_GROUP', `สินค้า ${gRow?.GoodCode || gid} ไม่ใช่ของแถมส่งเสริมการขาย (GoodGroupID 1005)`, 409);
      }
      if (!gRow.UnitId) {
        fail('NATIVE_IC_703_UNIT_MISSING', `สินค้า ${gRow.GoodCode || gid} ไม่มีหน่วยนับหลักใน WinSpeed`, 409);
      }
      const matched = matchGiveawayItem({
        goodId: String(gRow.GoodID),
        goodName: gRow.GoodName,
        brand: rl.brand || null,
        itemName: rl.itemName || null,
      });
      validatedLines.push({
        goodId: gid,
        goodCode: gRow.GoodCode,
        goodName: gRow.GoodName,
        unitName: gRow.UnitName || 'ชิ้น',
        qty,
        brand: rl.brand || matched.brand || 'ทั่วไป',
        itemName: rl.itemName || matched.itemName || gRow.GoodName,
      });
    }

    // Resolve SaveEmpId (quota owner) & ReceEmpId (issuer)
    const usersRes = (await txQuery(`
      SELECT u.Id, u.EmpId, e.EmpCode, sr.RegionName
      FROM wf.AppUser u WITH (NOLOCK)
      LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = u.EmpId
      OUTER APPLY (
        SELECT TOP 1 x.RegionCode FROM wf.UserSaleArea x
        WHERE x.UserId = u.Id ORDER BY x.IsPrimary DESC, x.Id ASC
      ) ua
      LEFT JOIN wf.SaleRegion sr ON sr.RegionCode = ua.RegionCode
      WHERE u.Id IN (@ownerId, @issuerId)
    `, {
      ownerId: { type: sql.Int, value: quotaOwnerUserId },
      issuerId: { type: sql.Int, value: issuerUserId },
    }))?.recordset || [];
    const ownerUser = usersRes.find(u => Number(u.Id) === quotaOwnerUserId);
    const issuerUser = usersRes.find(u => Number(u.Id) === issuerUserId);
    const saveEmpId = Number(pairedRow?.EmpId || ownerUser?.EmpId || 0);
    const receEmpId = Number(issuerUser?.EmpId || saveEmpId || 0);
    if (!Number.isSafeInteger(saveEmpId) || saveEmpId <= 0) {
      fail('NATIVE_IC_703_SAVE_EMP_MISSING', 'ผู้เบิก (เจ้าของโควต้า) ยังไม่ได้ผูก EmpID กับ WinSpeed', 409);
    }
    if (!Number.isSafeInteger(receEmpId) || receEmpId <= 0) {
      fail('NATIVE_IC_703_RECE_EMP_MISSING', 'ผู้จ่ายของแถมยังไม่ได้ผูก EmpID กับ WinSpeed', 409);
    }
    const effRegion = pairedRow?.Region || ownerUser?.RegionName || 'ส่วนกลาง';

    // Lock per-GoodId + budgets
    const goodIds = validatedLines.map(l => String(l.goodId));
    await acquireGiveawayLocksTx(txQuery, { goodIds });

    // Tier 1 & Tier 2 validation (exclude pairedRow qty when settling an existing APP reservation!)
    const pairedQtyByGood = new Map();
    if (pairedRow) {
      const pg = String(pairedRow.GoodId);
      pairedQtyByGood.set(pg, (pairedQtyByGood.get(pg) || 0) + Number(pairedRow.Qty || 0));
    }
    const reqByGood = new Map();
    for (const l of validatedLines) {
      const gk = String(l.goodId);
      reqByGood.set(gk, (reqByGood.get(gk) || 0) + l.qty);
    }

    for (const [gk, totalReq] of reqByGood) {
      const creditedAppQty = pairedQtyByGood.get(gk) || 0;
      const stock = await getCentralAvailableStock(txQuery, gk, { periodYear });
      if (stock.stockVerified) {
        const effectiveCentralNet = stock.centralNetAvailable + creditedAppQty;
        if (totalReq > effectiveCentralNet) {
          fail('GIVEAWAY_CENTRAL_STOCK_INSUFFICIENT', `สต็อกคลังกลางสุทธิไม่พอ (ขอ ${totalReq} ชิ้น เหลือเบิกได้ ${Math.max(0, effectiveCentralNet)} ชิ้น)`, 409, {
            canBorrow: false,
            centralNetAvailable: Math.max(0, effectiveCentralNet),
          });
        }
      }
      // Personal quota check (only when standalone or requesting more than paired APP row)
      if (!pairedRow || totalReq > creditedAppQty) {
        const bRow = (await txQuery(`
          SELECT TOP 1 RemainingQty FROM wf.v_GiveawayBudgetStatus
          WHERE SalesUserId = @su AND GoodId = @gid AND PeriodYear = @y
        `, {
          su: { type: sql.Int, value: quotaOwnerUserId },
          gid: { type: sql.VarChar(50), value: gk },
          y: { type: sql.Int, value: periodYear },
        }))?.recordset?.[0];
        if (!bRow) {
          fail('GIVEAWAY_NO_BUDGET_LINE', 'ไม่มีงบของแถมสำหรับสินค้านี้ในภาคของผู้เบิก', 409, { canBorrow: true });
        }
        const availablePersonal = Number(bRow.RemainingQty || 0) + creditedAppQty;
        if (totalReq > availablePersonal) {
          fail('GIVEAWAY_QUOTA_INSUFFICIENT', `โควต้าของแถมไม่พอ (ขอ ${totalReq} ชิ้น เหลือใช้ได้ ${Math.max(0, availablePersonal)} ชิ้น)`, 409, {
            canBorrow: true,
            available: Math.max(0, availablePersonal),
          });
        }
      }
    }

    // Call wf.usp_IssueNativeGiveaway703 (static dbo.* DML via ownership chaining)
    const linesXml = buildLinesXml(validatedLines);
    const spReq = tx.request();
    spReq.input('RequestId', sql.VarChar(36), requestId);
    spReq.input('Fingerprint', sql.VarChar(64), fingerprint);
    spReq.input('SourceKind', sql.VarChar(20), sourceKind);
    spReq.input('SoId', sql.Int, soId);
    spReq.input('WfRef', sql.NVarChar(50), wfRef);
    spReq.input('PairedAppWithdrawalId', sql.Int, pairedAppWithdrawalId);
    spReq.input('QuotaOwnerUserId', sql.Int, quotaOwnerUserId);
    spReq.input('SaveEmpId', sql.Int, saveEmpId);
    spReq.input('IssuerUserId', sql.Int, issuerUserId);
    spReq.input('IssuerActorUserId', sql.Int, issuerActorUserId);
    spReq.input('ReceEmpId', sql.Int, receEmpId);
    spReq.input('ActorUsername', sql.NVarChar(100), String(user.username || user.displayName || issuerUserId).slice(0, 100));
    spReq.input('MachineName', sql.NVarChar(255), os.hostname().slice(0, 255));
    spReq.input('DocuDate', sql.Date, new Date(`${docuDate}T00:00:00Z`));
    spReq.input('Remark', sql.NVarChar(250), remark);
    spReq.input('LinesXml', sql.Xml, linesXml);
    spReq.input('Region', sql.NVarChar(60), effRegion);
    spReq.input('PeriodYear', sql.Int, periodYear);
    spReq.output('OutReceiptId', sql.Int);
    spReq.output('OutDocuId', sql.Int);
    spReq.output('OutDocuNo', sql.NVarChar(50));

    let spRes;
    try {
      spRes = await spReq.execute('wf.usp_IssueNativeGiveaway703');
    } catch (err) {
      throw mapProcError(err);
    }

    return {
      ok: true,
      replayed: false,
      receiptId: Number(spRes?.output?.OutReceiptId || spRes?.recordset?.[0]?.OutReceiptId || 0),
      docuId: Number(spRes?.output?.OutDocuId || spRes?.recordset?.[0]?.OutDocuId || 0),
      docuNo: String(spRes?.output?.OutDocuNo || spRes?.recordset?.[0]?.OutDocuNo || ''),
      docuDate,
      status: 'ISSUED',
      lines: validatedLines,
    };
  }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });

  broadcastSafe('giveaway:updated', { action: 'native_703_issued', docuId: result.docuId, docuNo: result.docuNo });
  return result;
}

/**
 * Void (hard-delete in WinSpeed Desktop order) a Native WinSpeed IC 703/6 document.
 */
async function voidNativeGiveaway703(user, docuIdInput, reasonInput, deps = {}) {
  requireIssuePermission(user);
  const featureEnabled = deps.featureEnabled !== undefined ? Boolean(deps.featureEnabled) : isFeatureEnabled();
  if (!featureEnabled) {
    fail('NATIVE_IC_703_DISABLED', 'ระบบออก/ยกเลิกใบเบิกของแถม WinSpeed (703) ปิดใช้งานในสภาพแวดล้อมนี้', 409);
  }
  const docuId = Number(docuIdInput);
  if (!Number.isSafeInteger(docuId) || docuId <= 0) {
    fail('NATIVE_IC_703_DOCUID_INVALID', 'รหัสเอกสาร docuId ไม่ถูกต้อง', 400);
  }
  const reason = String(reasonInput || '').trim().slice(0, 500);
  if (!reason) {
    fail('NATIVE_IC_703_VOID_REASON_REQUIRED', 'กรุณาระบุเหตุผลในการยกเลิกใบเบิก 703', 400);
  }
  const ids = businessIds(user);
  const runTx = deps.wfTransaction || wfTransaction;

  const result = await runTx(async (tx) => {
    const txQuery = (text, inputs = {}) => txRun(tx, text, inputs);
    if (!await checkIsNativeTarget(txQuery)) {
      fail('NATIVE_IC_703_DISABLED', 'ฐานข้อมูลนี้ไม่รองรับการยกเลิกใบเบิกของแถม WinSpeed (703)', 409);
    }
    await acquireNativeDocLock(txQuery);

    const spReq = tx.request();
    spReq.input('DocuId', sql.Int, docuId);
    spReq.input('UserId', sql.Int, Number(ids.effective || user.sub));
    spReq.input('ActorUserId', sql.Int, Number(ids.actor || ids.effective || user.sub));
    spReq.input('ActorUsername', sql.NVarChar(100), String(user.username || user.displayName || ids.actor || user.sub).slice(0, 100));
    spReq.input('MachineName', sql.NVarChar(255), os.hostname().slice(0, 255));
    spReq.input('Reason', sql.NVarChar(500), reason);
    spReq.output('OutDocuNo', sql.NVarChar(50));

    let spRes;
    try {
      spRes = await spReq.execute('wf.usp_VoidNativeGiveaway703');
    } catch (err) {
      throw mapProcError(err);
    }
    return {
      ok: true,
      docuId,
      docuNo: String(spRes?.output?.OutDocuNo || spRes?.recordset?.[0]?.OutDocuNo || ''),
      status: 'VOIDED',
    };
  }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });

  broadcastSafe('giveaway:updated', { action: 'native_703_voided', docuId: result.docuId, docuNo: result.docuNo });
  return result;
}

/**
 * Fetch printable data for a Native WinSpeed IC 703/6 document (ISO key: 'giveaway-issue-703').
 */
async function getNativeGiveaway703PrintData(docuIdInput, deps = {}) {
  const queryFn = deps.wfQuery || wfQuery;
  const docuId = Number(docuIdInput);
  if (!Number.isSafeInteger(docuId) || docuId <= 0) {
    fail('NATIVE_IC_703_DOCUID_INVALID', 'รหัสเอกสาร docuId ไม่ถูกต้อง', 400);
  }

  const r = (await queryFn(`
    SELECT TOP 1 r.Id AS ReceiptId, r.DocuId, r.DocuNo,
           CONVERT(VARCHAR(10), r.DocuDate, 23) AS DocuDate,
           r.SourceKind, r.SoId, r.WfRef, r.Status, r.Remark,
           r.VoidedAtUtc, r.VoidReason,
           COALESCE(oe.EmpCode, '') AS OwnerEmpCode,
           COALESCE(ou.DisplayName, oe.EmpName, '') AS OwnerName,
           COALESCE(sr.RegionName, N'ส่วนกลาง') AS OwnerRegion,
           COALESCE(ie.EmpCode, '') AS IssuerEmpCode,
           COALESCE(iu.DisplayName, ie.EmpName, '') AS IssuerName,
           COALESCE(vu.DisplayName, '') AS VoidedByName
    FROM wf.GiveawayNativeIcReceipt r WITH (NOLOCK)
    LEFT JOIN wf.AppUser ou WITH (NOLOCK) ON ou.Id = r.QuotaOwnerUserId
    LEFT JOIN dbo.EMEmp oe WITH (NOLOCK) ON oe.EmpID = r.QuotaOwnerEmpId
    OUTER APPLY (
      SELECT TOP 1 x.RegionCode FROM wf.UserSaleArea x
      WHERE x.UserId = r.QuotaOwnerUserId ORDER BY x.IsPrimary DESC, x.Id ASC
    ) ua
    LEFT JOIN wf.SaleRegion sr ON sr.RegionCode = ua.RegionCode
    LEFT JOIN wf.AppUser iu WITH (NOLOCK) ON iu.Id = r.IssuerUserId
    LEFT JOIN dbo.EMEmp ie WITH (NOLOCK) ON ie.EmpID = r.IssuerEmpId
    LEFT JOIN wf.AppUser vu WITH (NOLOCK) ON vu.Id = r.VoidedByUserId
    WHERE r.DocuId = @docuId
  `, { docuId: { type: sql.Int, value: docuId } }))?.recordset?.[0];
  if (!r) {
    fail('NATIVE_IC_703_NOT_FOUND', 'ไม่พบใบเบิกของแถม (703) ที่ระบุ', 404);
  }

  const lines = (await queryFn(`
    SELECT w.WinSpeedListNo AS ListNo,
           w.GoodCode, w.GoodName, w.Qty,
           ISNULL(u.GoodUnitName, N'ชิ้น') AS UnitName
    FROM wf.GiveawayWithdrawal w WITH (NOLOCK)
    LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON CONVERT(VARCHAR(50), g.GoodID) = w.GoodId
    LEFT JOIN dbo.EMGoodUnit u WITH (NOLOCK) ON u.GoodUnitID = COALESCE(g.MainGoodUnitID, g.SaleGoodUnitID)
    WHERE w.Source = 'APP_NATIVE_IC' AND w.WinSpeedDocuId = @docuId
    ORDER BY w.WinSpeedListNo
  `, { docuId: { type: sql.Int, value: docuId } }))?.recordset || [];

  let company = { name: '', taxId: '' };
  try {
    const compRow = (await queryFn(`
      SELECT TOP 1 RTRIM(CompName) AS CompName, RTRIM(TaxID) AS TaxID
      FROM dbo.EMComp WITH (NOLOCK)
    `))?.recordset?.[0];
    if (compRow) company = { name: compRow.CompName || '', taxId: compRow.TaxID || '' };
  } catch { /* optional */ }

  let isoStamp = null;
  try {
    const reports = require('../routes/reports');
    if (typeof reports.resolveIsoStamp === 'function') {
      isoStamp = await reports.resolveIsoStamp('giveaway-issue-703');
    }
  } catch { /* optional */ }

  return {
    docuId: Number(r.DocuId),
    docuNo: r.DocuNo,
    docuDate: r.DocuDate,
    sourceKind: r.SourceKind,
    wfRef: r.WfRef || null,
    status: r.Status,
    remark: r.Remark || null,
    owner: {
      empCode: r.OwnerEmpCode || null,
      name: r.OwnerName || null,
      region: r.OwnerRegion || null,
    },
    issuer: {
      empCode: r.IssuerEmpCode || null,
      name: r.IssuerName || null,
    },
    lines: lines.map(l => ({
      listNo: Number(l.ListNo || 1),
      goodCode: l.GoodCode || '',
      goodName: l.GoodName || '',
      qty: Number(l.Qty || 0),
      unitName: l.UnitName || 'ชิ้น',
    })),
    company,
    isoStamp,
    voidInfo: r.Status === 'VOIDED' ? {
      voidedAtUtc: r.VoidedAtUtc || null,
      voidedByName: r.VoidedByName || null,
      reason: r.VoidReason || null,
    } : null,
  };
}

module.exports = {
  isFeatureEnabled,
  listHandoutQueue,
  issueNativeGiveaway703,
  voidNativeGiveaway703,
  getNativeGiveaway703PrintData,
  buildLinesXml,
};
