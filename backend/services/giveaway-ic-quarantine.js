'use strict';

/**
 * giveaway-ic-quarantine.js — Over-quota WinSpeed IC (703) Quarantine management
 *
 * Provides:
 * - listQuarantinedWithdrawals
 * - resolveQuarantinedWithdrawal (APPLY_TO_QUOTA | REASSIGN_USER | ACK_SOURCE_CANCELLED)
 * - getOrphanIcWithdrawals
 * - getPendingQuarantineSummary
 * - Express router mounted at /api/giveaway/ic-quarantine
 *
 * SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* writes.
 */

const router = require('express').Router();
const { sql, wfQuery, wfTransaction } = require('../db');
const { requireRole } = require('../middleware/auth');
const { hasRole } = require('./role-capabilities');
const { businessIds, actorPerspective } = require('./business-identity');
const { getVisibleScope, scopeFilter } = require('./visible-scope');
const { logChangeEvent } = require('./policy-contract');
const { committedOnOpenDrafts } = require('./giveaway-quota');
const { POSITION_REGION_MAP } = require('./giveaway-ic-sync');

const RESOLVE_ROLES = ['MANAGER', 'ACCOUNTING', 'C_LEVEL', 'ADMIN'];
const VIEW_ROLES = ['MANAGER', 'ACCOUNTING', 'C_LEVEL', 'ADMIN', 'SALES', 'COUNTER_SALES', 'APPROVER'];
const VALID_STATUSES = new Set(['PENDING', 'SOURCE_CANCELLED', 'CLEARED', 'ALL']);
const VALID_ACTIONS = new Set(['APPLY_TO_QUOTA', 'REASSIGN_USER', 'ACK_SOURCE_CANCELLED']);

function currentBuddhistYear(date = new Date()) {
  const y = date.getFullYear();
  return y < 2500 ? y + 543 : y;
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function txQueryFrom(tx) {
  return async function txQuery(statement, inputs = {}) {
    const req = tx.request();
    for (const [k, v] of Object.entries(inputs)) {
      req.input(k, v.type, v.value);
    }
    return req.query(statement);
  };
}

function tryBroadcast(eventName, payload, injectedBroadcast) {
  try {
    if (typeof injectedBroadcast === 'function') {
      injectedBroadcast(eventName, payload);
      return;
    }
    const { broadcast } = require('./socket');
    if (typeof broadcast === 'function') broadcast(eventName, payload);
  } catch { /* socket optional */ }
}

function isMissingColumnError(err) {
  const msg = String(err?.message || '');
  return err?.number === 207 || /Invalid column name/i.test(msg);
}

async function acquireGoodLockTx(tx, goodId, deps = {}) {
  if (!goodId) return;
  const txQuery = txQueryFrom(tx);
  if (typeof deps.acquireGiveawayLocksTx === 'function') {
    await deps.acquireGiveawayLocksTx(txQuery, { goodIds: [goodId] });
    return;
  }
  if (!deps.wfTransaction) {
    try {
      const gq = require('./giveaway-quota');
      if (typeof gq.acquireGiveawayLocksTx === 'function') {
        await gq.acquireGiveawayLocksTx(txQuery, { goodIds: [goodId] });
        return;
      }
    } catch (err) {
      if (err?.code === 'GIVEAWAY_LOCK_TIMEOUT') throw err;
    }
  }
  const resName = `WF_GIVEAWAY_GOOD_${String(goodId).trim()}`.slice(0, 255);
  const req = tx.request()
    .input('res', sql.NVarChar(255), resName)
    .input('timeout', sql.Int, 5000);
  const r = await req.query(`
    DECLARE @rc INT;
    EXEC @rc = sp_getapplock @Resource = @res, @LockMode = N'Exclusive', @LockOwner = N'Transaction', @LockTimeout = @timeout;
    SELECT @rc AS LockResult;
  `);
  const rc = r?.recordset?.[0]?.LockResult;
  if (rc !== undefined && Number(rc) < 0) {
    throw Object.assign(new Error('GIVEAWAY_LOCK_TIMEOUT'), { status: 409, code: 'GIVEAWAY_LOCK_TIMEOUT' });
  }
}

async function getPendingQuarantineSummary(queryFn = wfQuery, periodYear = null) {
  const y = Number(periodYear) || currentBuddhistYear();
  try {
    const r = (await queryFn(`
      SELECT
        ISNULL(SUM(CASE WHEN QuarantineStatus = 'PENDING' THEN 1 ELSE 0 END), 0) AS PendingCount,
        ISNULL(SUM(CASE WHEN QuarantineStatus = 'PENDING' THEN ISNULL(QuarantinedQty, 0) ELSE 0 END), 0) AS PendingQty,
        ISNULL(SUM(CASE WHEN QuarantineStatus = 'SOURCE_CANCELLED' THEN 1 ELSE 0 END), 0) AS SourceCancelledCount,
        ISNULL(SUM(CASE WHEN QuarantineStatus = 'CLEARED' THEN 1 ELSE 0 END), 0) AS ClearedCount
      FROM wf.GiveawayWithdrawal WITH (NOLOCK)
      WHERE PeriodYear = @y
        AND QuarantineStatus IS NOT NULL
    `, { y: { type: sql.Int, value: y } }))?.recordset?.[0] || {};
    return {
      pendingCount: Number(r.PendingCount || 0),
      pendingQty: round2(r.PendingQty || 0),
      sourceCancelledCount: Number(r.SourceCancelledCount || 0),
      clearedCount: Number(r.ClearedCount || 0),
    };
  } catch (err) {
    if (isMissingColumnError(err)) {
      return { pendingCount: 0, pendingQty: 0, sourceCancelledCount: 0, clearedCount: 0 };
    }
    throw err;
  }
}

async function getOrphanIcWithdrawals(queryFn = wfQuery, periodYear = null) {
  const y = Number(periodYear) || currentBuddhistYear();
  const rows = (await queryFn(`
    SELECT
      w.Id,
      w.GoodId,
      w.GoodCode,
      w.GoodName,
      w.SalesUserId,
      w.EmpCode,
      w.Region,
      w.Qty,
      w.WinSpeedDocuNo
    FROM wf.GiveawayWithdrawal w WITH (NOLOCK)
    WHERE w.Source = 'WINSPEED_IC'
      AND w.PeriodYear = @y
      AND w.CreatedAt >= ISNULL((SELECT MAX(z.ZeroAt) FROM wf.GiveawayZeroLog z WITH (NOLOCK)), CONVERT(DATETIME2, '1900-01-01'))
      AND ISNULL(w.ReconciledStatus, '') NOT IN ('SETTLED', 'CANCELLED_IN_WS', 'DELETED_IN_WS')
      AND NOT EXISTS (
        SELECT 1 FROM wf.GiveawayBudget b WITH (NOLOCK)
        WHERE b.PeriodYear = w.PeriodYear
          AND (
            (b.SalesUserId IS NOT NULL AND w.SalesUserId = b.SalesUserId)
            OR (b.SalesUserId IS NOT NULL AND w.SalesUserId IS NULL AND w.Region = b.Region)
            OR (b.SalesUserId IS NULL AND w.Region = b.Region)
          )
          AND (
            (b.GoodId IS NOT NULL AND w.GoodId IS NOT NULL
              AND (w.GoodId = b.GoodId
                   OR EXISTS (SELECT 1 FROM wf.GiveawayGoodAlias ga WITH (NOLOCK) WHERE ga.OldGoodId = w.GoodId AND ga.NewGoodId = b.GoodId)))
            OR ((b.GoodId IS NULL OR w.GoodId IS NULL) AND w.Brand = b.Brand AND w.ItemName = b.ItemName)
          )
      )
    ORDER BY w.GoodCode ASC, w.EmpCode ASC, w.WinSpeedDocuNo ASC
  `, { y: { type: sql.Int, value: y } }))?.recordset || [];

  const groups = new Map();
  for (const r of rows) {
    const key = `${r.GoodId || ''}|${r.SalesUserId ?? 'NULL'}|${r.EmpCode || ''}|${r.Region || ''}`;
    if (!groups.has(key)) {
      groups.set(key, {
        GoodId: r.GoodId != null ? String(r.GoodId).trim() : null,
        GoodCode: r.GoodCode != null ? String(r.GoodCode).trim() : null,
        GoodName: r.GoodName != null ? String(r.GoodName).trim() : null,
        SalesUserId: r.SalesUserId != null ? Number(r.SalesUserId) : null,
        EmpCode: r.EmpCode != null ? String(r.EmpCode).trim() : null,
        Region: r.Region != null ? String(r.Region).trim() : null,
        Qty: 0,
        DocuNos: [],
        _docSet: new Set(),
        Count: 0,
      });
    }
    const g = groups.get(key);
    g.Qty = round2(g.Qty + Number(r.Qty || 0));
    g.Count += 1;
    const docNo = r.WinSpeedDocuNo != null ? String(r.WinSpeedDocuNo).trim() : '';
    if (docNo && !g._docSet.has(docNo)) {
      g._docSet.add(docNo);
      g.DocuNos.push(docNo);
    }
  }

  return Array.from(groups.values()).map(({ _docSet, ...item }) => item);
}

async function listQuarantinedWithdrawals({
  queryFn = wfQuery,
  user,
  year = null,
  status = 'PENDING',
  getVisibleScopeFn = getVisibleScope,
} = {}) {
  const y = Number(year) || currentBuddhistYear();
  const normalizedStatus = String(status || 'PENDING').trim().toUpperCase();
  if (!VALID_STATUSES.has(normalizedStatus)) {
    throw Object.assign(new Error('Invalid status filter (PENDING | SOURCE_CANCELLED | CLEARED | ALL)'), {
      status: 400,
      code: 'INVALID_STATUS',
    });
  }

  const ids = businessIds(user);
  const where = ['w.PeriodYear = @y', 'w.QuarantineStatus IS NOT NULL'];
  const inputs = { y: { type: sql.Int, value: y } };

  const isAllRole = hasRole(user, ...RESOLVE_ROLES);
  const actor = actorPerspective(user);
  const actorAll = actor === user ? isAllRole : hasRole(actor, ...RESOLVE_ROLES);

  if (!isAllRole) {
    if (hasRole(user, 'APPROVER')) {
      const scope = await getVisibleScopeFn(user, queryFn);
      if (scope.all === true) {
        where.push('w.SalesUserId = @ownUserId');
        inputs.ownUserId = { type: sql.Int, value: ids.effective };
      } else {
        const f = scopeFilter(scope, { userCol: 'w.SalesUserId', prefix: 'qEff' });
        where.push(f.sql);
        Object.assign(inputs, f.inputs);
      }
    } else {
      where.push('w.SalesUserId = @ownUserId');
      inputs.ownUserId = { type: sql.Int, value: ids.effective };
    }
  }

  if (actor !== user && !actorAll) {
    if (hasRole(actor, 'APPROVER')) {
      const aScope = await getVisibleScopeFn(actor, queryFn);
      if (aScope.all === true) {
        where.push('w.SalesUserId = @actOwnUserId');
        inputs.actOwnUserId = { type: sql.Int, value: ids.actor };
      } else {
        const af = scopeFilter(aScope, { userCol: 'w.SalesUserId', prefix: 'qAct' });
        where.push(af.sql);
        Object.assign(inputs, af.inputs);
      }
    } else {
      where.push('w.SalesUserId = @actOwnUserId');
      inputs.actOwnUserId = { type: sql.Int, value: ids.actor };
    }
  }

  const summaryWhere = where.join(' AND ');
  const itemWhere = normalizedStatus === 'ALL'
    ? summaryWhere
    : `${summaryWhere} AND w.QuarantineStatus = @status`;
  if (normalizedStatus !== 'ALL') {
    inputs.status = { type: sql.NVarChar(24), value: normalizedStatus };
  }

  try {
    const items = (await queryFn(`
      SELECT
        w.Id,
        w.SalesUserId,
        u.DisplayName AS SalesDisplayName,
        w.EmpId,
        w.EmpCode,
        w.Region,
        w.PeriodYear,
        w.IssueMonth,
        CONVERT(VARCHAR(10), w.IssueDate, 120) AS IssueDate,
        w.Brand,
        w.ItemName,
        w.GoodId,
        w.GoodCode,
        w.GoodName,
        w.Qty,
        ISNULL(w.QuarantinedQty, 0) AS QuarantinedQty,
        w.QuarantineStatus,
        w.QuarantineIncidentId,
        w.QuarantineResolvedAt,
        w.QuarantineResolvedBy,
        rb.DisplayName AS QuarantineResolvedByName,
        w.QuarantineResolvedActorId,
        w.QuarantineResolutionNote,
        w.Source,
        w.WinSpeedDocuId,
        w.WinSpeedDocuNo,
        w.WinSpeedDocuType,
        w.WinSpeedListNo,
        w.ReconciledStatus,
        w.Note,
        w.CreatedAt,
        w.UpdatedAt,
        i.Status AS IncidentStatus,
        i.Detail AS IncidentDetail
      FROM wf.GiveawayWithdrawal w WITH (NOLOCK)
      LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = w.SalesUserId
      LEFT JOIN wf.AppUser rb WITH (NOLOCK) ON rb.Id = w.QuarantineResolvedBy
      LEFT JOIN wf.RuleIncident i WITH (NOLOCK) ON i.Id = w.QuarantineIncidentId
      WHERE ${itemWhere}
      ORDER BY CASE w.QuarantineStatus WHEN 'PENDING' THEN 0 WHEN 'SOURCE_CANCELLED' THEN 1 ELSE 2 END,
               w.IssueDate DESC,
               w.Id DESC
    `, inputs))?.recordset || [];

    const summaryRow = (await queryFn(`
      SELECT
        ISNULL(SUM(CASE WHEN w.QuarantineStatus = 'PENDING' THEN 1 ELSE 0 END), 0) AS PendingCount,
        ISNULL(SUM(CASE WHEN w.QuarantineStatus = 'PENDING' THEN ISNULL(w.QuarantinedQty, 0) ELSE 0 END), 0) AS PendingQty,
        ISNULL(SUM(CASE WHEN w.QuarantineStatus = 'SOURCE_CANCELLED' THEN 1 ELSE 0 END), 0) AS SourceCancelledCount,
        ISNULL(SUM(CASE WHEN w.QuarantineStatus = 'CLEARED' THEN 1 ELSE 0 END), 0) AS ClearedCount
      FROM wf.GiveawayWithdrawal w WITH (NOLOCK)
      WHERE ${summaryWhere}
    `, inputs))?.recordset?.[0] || {};

    return {
      items,
      summary: {
        pendingCount: Number(summaryRow.PendingCount || 0),
        pendingQty: round2(summaryRow.PendingQty || 0),
        sourceCancelledCount: Number(summaryRow.SourceCancelledCount || 0),
        clearedCount: Number(summaryRow.ClearedCount || 0),
      },
    };
  } catch (err) {
    if (isMissingColumnError(err)) {
      return {
        items: [],
        summary: { pendingCount: 0, pendingQty: 0, sourceCancelledCount: 0, clearedCount: 0 },
      };
    }
    throw err;
  }
}

async function computeUserAvailableQuotaTx(txQuery, { salesUserId, goodId, periodYear, excludeWithdrawalId = null, committedFn = committedOnOpenDrafts }) {
  if (!salesUserId || !goodId) {
    return { budget: null, withdrawn: 0, remaining: 0, openDrafts: 0, available: 0 };
  }

  const budget = (await txQuery(`
    SELECT TOP 1 Id, SalesUserId, Region, Brand, ItemName, GoodId, GoodCode, GoodName, BudgetQty, PeriodYear
    FROM wf.GiveawayBudget WITH (UPDLOCK, HOLDLOCK)
    WHERE SalesUserId = @su
      AND PeriodYear = @y
      AND (
        GoodId = @gid
        OR EXISTS (
          SELECT 1 FROM wf.GiveawayGoodAlias ga WITH (NOLOCK)
          WHERE ga.OldGoodId = @gid AND ga.NewGoodId = wf.GiveawayBudget.GoodId
        )
      )
    ORDER BY Id ASC
  `, {
    su: { type: sql.Int, value: Number(salesUserId) },
    y: { type: sql.Int, value: Number(periodYear) },
    gid: { type: sql.VarChar(50), value: String(goodId).trim() },
  }))?.recordset?.[0] || null;

  if (!budget) {
    return { budget: null, withdrawn: 0, remaining: 0, openDrafts: 0, available: 0 };
  }

  const budgetGoodId = budget.GoodId != null ? String(budget.GoodId).trim() : String(goodId).trim();
  const wRes = (await txQuery(`
    SELECT ISNULL(SUM(
      CASE
        WHEN w.Qty > 0 THEN
          CASE WHEN w.Qty - ISNULL(w.QuarantinedQty, 0) > 0
               THEN w.Qty - ISNULL(w.QuarantinedQty, 0)
               ELSE 0
          END
        ELSE w.Qty
      END
    ), 0) AS Withdrawn
    FROM wf.GiveawayWithdrawal w WITH (UPDLOCK, HOLDLOCK)
    WHERE w.PeriodYear = @y
      AND w.CreatedAt >= ISNULL((SELECT MAX(z.ZeroAt) FROM wf.GiveawayZeroLog z WITH (NOLOCK)), CONVERT(DATETIME2, '1900-01-01'))
      AND ISNULL(w.ReconciledStatus, '') NOT IN ('SETTLED', 'CANCELLED_IN_WS', 'DELETED_IN_WS')
      AND (@exId IS NULL OR w.Id <> @exId)
      AND (
        w.SalesUserId = @su
        OR (w.SalesUserId IS NULL AND w.Region = @rg)
      )
      AND (
        w.GoodId = @budgetGoodId
        OR EXISTS (
          SELECT 1 FROM wf.GiveawayGoodAlias ga WITH (NOLOCK)
          WHERE ga.OldGoodId = w.GoodId AND ga.NewGoodId = @budgetGoodId
        )
      )
  `, {
    y: { type: sql.Int, value: Number(periodYear) },
    exId: { type: sql.Int, value: excludeWithdrawalId != null ? Number(excludeWithdrawalId) : null },
    su: { type: sql.Int, value: Number(salesUserId) },
    rg: { type: sql.NVarChar(60), value: String(budget.Region || '') },
    budgetGoodId: { type: sql.VarChar(50), value: budgetGoodId },
  }))?.recordset?.[0] || {};

  const withdrawn = Number(wRes.Withdrawn || 0);
  const remaining = round2(Number(budget.BudgetQty || 0) - withdrawn);

  let openDrafts = 0;
  try {
    const quotaRow = { ...budget, RemainingQty: remaining };
    const committedMap = await committedFn(txQuery, Number(salesUserId), [quotaRow], null);
    for (const v of committedMap.values()) openDrafts += Number(v || 0);
  } catch { /* ignore if draft tables absent in minimal stubs */ }

  return {
    budget,
    withdrawn: round2(withdrawn),
    remaining,
    openDrafts: round2(openDrafts),
    available: round2(remaining - openDrafts),
  };
}

async function ackLinkedIncidentTx(txQuery, { incidentId, note, ackBy, isSourceCancelled = false }) {
  if (!incidentId) return;
  const finalNote = (isSourceCancelled
    ? `[เอกสารต้นทางถูกยกเลิก/ลบใน WinSpeed] ${note}`
    : note).slice(0, 500);
  let hasResCol = false;
  try {
    const cr = await txQuery(`SELECT CASE WHEN COL_LENGTH('wf.RuleIncident', 'ResolutionCode') IS NULL THEN 0 ELSE 1 END AS HasCol`);
    hasResCol = Number(cr?.recordset?.[0]?.HasCol || 0) === 1;
  } catch { /* ignore */ }
  const resSet = hasResCol ? `, ResolutionCode = 'MANUAL_ACK'` : '';
  await txQuery(`
    UPDATE wf.RuleIncident
    SET Status = 'ACK',
        AckBy = @ackBy,
        AckAt = SYSUTCDATETIME(),
        AckNote = @ackNote${resSet}
    WHERE Id = @incId
      AND Status = 'OPEN'
  `, {
    incId: { type: sql.Int, value: Number(incidentId) },
    ackBy: { type: sql.Int, value: Number(ackBy) },
    ackNote: { type: sql.NVarChar(500), value: finalNote },
  });
}

async function resolveQuarantinedWithdrawal({
  withdrawalId,
  action,
  targetUserId = null,
  note,
  user,
  ipAddress = null,
  deps = {},
} = {}) {
  const effectiveTx = deps.wfTransaction || wfTransaction;
  const effectiveLogChangeEvent = deps.logChangeEvent || logChangeEvent;
  const effectiveCommittedFn = deps.committedOnOpenDrafts || committedOnOpenDrafts;

  const ids = businessIds(user);
  if (!ids.effective || !ids.actor) {
    throw Object.assign(new Error('AUTH_IDENTITY_REQUIRED'), { status: 403, code: 'AUTH_IDENTITY_REQUIRED' });
  }
  const actorIfDiff = ids.actor !== ids.effective ? ids.actor : null;

  const wid = Number(withdrawalId);
  if (!Number.isSafeInteger(wid) || wid <= 0) {
    throw Object.assign(new Error('รหัสรายการพักยอดไม่ถูกต้อง'), { status: 400, code: 'INVALID_WITHDRAWAL_ID' });
  }

  const cleanAction = String(action || '').trim().toUpperCase();
  if (!VALID_ACTIONS.has(cleanAction)) {
    throw Object.assign(new Error('action ไม่ถูกต้อง (รองรับ APPLY_TO_QUOTA | REASSIGN_USER | ACK_SOURCE_CANCELLED)'), {
      status: 400,
      code: 'INVALID_ACTION',
    });
  }

  const cleanNote = String(note ?? '').trim();
  if (!cleanNote) {
    throw Object.assign(new Error('กรุณาระบุหมายเหตุการจัดการยอดพัก'), { status: 400, code: 'NOTE_REQUIRED' });
  }
  if (cleanNote.length > 500) {
    throw Object.assign(new Error('หมายเหตุต้องไม่เกิน 500 ตัวอักษร'), { status: 400, code: 'NOTE_TOO_LONG' });
  }

  let parsedTargetUserId = null;
  if (cleanAction === 'REASSIGN_USER') {
    parsedTargetUserId = Number(targetUserId);
    if (!Number.isSafeInteger(parsedTargetUserId) || parsedTargetUserId <= 0) {
      throw Object.assign(new Error('กรุณาระบุผู้รับโอนยอด (targetUserId) ให้ถูกต้อง'), {
        status: 400,
        code: 'INVALID_TARGET_USER',
      });
    }
  }

  const result = await effectiveTx(async (tx) => {
    const txQuery = txQueryFrom(tx);

    const row = (await txQuery(`
      SELECT TOP 1 *
      FROM wf.GiveawayWithdrawal WITH (UPDLOCK, HOLDLOCK)
      WHERE Id = @id
    `, { id: { type: sql.Int, value: wid } }))?.recordset?.[0] || null;
    if (!row) {
      throw Object.assign(new Error('ไม่พบรายการพักยอดนี้'), { status: 404, code: 'QUARANTINE_NOT_FOUND' });
    }

    await acquireGoodLockTx(tx, row.GoodId, deps);

    const qStatus = String(row.QuarantineStatus || '').trim().toUpperCase();
    const recStatus = String(row.ReconciledStatus || '').trim().toUpperCase();
    const quarantinedQty = Number(row.QuarantinedQty || 0);
    const totalQty = Number(row.Qty || 0);

    if (cleanAction === 'APPLY_TO_QUOTA') {
      if (qStatus !== 'PENDING') {
        throw Object.assign(new Error(`ไม่สามารถตัดโควต้าได้ เนื่องจากสถานะปัจจุบันคือ ${qStatus || 'NONE'}`), {
          status: 409,
          code: 'QUARANTINE_NOT_PENDING',
        });
      }
      if (quarantinedQty <= 0) {
        throw Object.assign(new Error('รายการนี้ไม่มียอดพักคงเหลือ'), {
          status: 409,
          code: 'QUARANTINE_ALREADY_CLEARED',
        });
      }

      const quota = await computeUserAvailableQuotaTx(txQuery, {
        salesUserId: row.SalesUserId,
        goodId: row.GoodId,
        periodYear: row.PeriodYear,
        excludeWithdrawalId: null,
        committedFn: effectiveCommittedFn,
      });

      if (!quota.budget || quota.available < quarantinedQty) {
        throw Object.assign(
          new Error(`โควต้าคงเหลือไม่พอสำหรับตัดยอดพัก (ต้องการ ${quarantinedQty} ชิ้น, คงเหลือหลังหักบิลร่าง ${Math.max(0, quota.available)} ชิ้น)`),
          {
            status: 409,
            code: 'QUARANTINE_QUOTA_INSUFFICIENT',
            details: {
              required: quarantinedQty,
              available: quota.available,
              remaining: quota.remaining,
              openDrafts: quota.openDrafts,
              salesUserId: row.SalesUserId,
              goodId: row.GoodId,
            },
          }
        );
      }

      await txQuery(`
        UPDATE wf.GiveawayWithdrawal
        SET QuarantinedQty = 0,
            QuarantineStatus = N'CLEARED',
            QuarantineResolvedAt = GETUTCDATE(),
            QuarantineResolvedBy = @resolvedBy,
            QuarantineResolvedActorId = @actorId,
            QuarantineResolutionNote = @note,
            UpdatedAt = GETUTCDATE()
        WHERE Id = @id
      `, {
        id: { type: sql.Int, value: wid },
        resolvedBy: { type: sql.Int, value: ids.effective },
        actorId: { type: sql.Int, value: actorIfDiff },
        note: { type: sql.NVarChar(500), value: cleanNote },
      });

      await effectiveLogChangeEvent(tx, {
        entityType: 'GIVEAWAY_WITHDRAWAL',
        entityId: String(wid),
        action: 'RESOLVE_IC_QUARANTINE',
        beforeJson: {
          quarantinedQty,
          quarantineStatus: qStatus,
          salesUserId: row.SalesUserId,
          goodId: row.GoodId,
          qty: totalQty,
        },
        afterJson: {
          resolutionAction: cleanAction,
          quarantinedQty: 0,
          quarantineStatus: 'CLEARED',
          availableBefore: quota.available,
        },
        reasonCode: 'QUARANTINE_APPLY_TO_QUOTA',
        reasonText: cleanNote,
        userId: String(ids.effective),
        ipAddress,
      });

      await ackLinkedIncidentTx(txQuery, {
        incidentId: row.QuarantineIncidentId,
        note: cleanNote,
        ackBy: ids.effective,
        isSourceCancelled: false,
      });

      return {
        withdrawalId: wid,
        action: cleanAction,
        quarantineStatus: 'CLEARED',
        quarantinedQty: 0,
        incidentId: row.QuarantineIncidentId || null,
      };
    }

    if (cleanAction === 'REASSIGN_USER') {
      if (qStatus !== 'PENDING') {
        throw Object.assign(new Error(`ไม่สามารถโอนผู้รับผิดชอบได้ เนื่องจากสถานะปัจจุบันคือ ${qStatus || 'NONE'}`), {
          status: 409,
          code: 'QUARANTINE_NOT_PENDING',
        });
      }

      const targetUser = (await txQuery(`
        SELECT TOP 1 Id, EmpId, PositionCode, IsActive, DisplayName
        FROM wf.AppUser WITH (NOLOCK)
        WHERE Id = @tid
      `, { tid: { type: sql.Int, value: parsedTargetUserId } }))?.recordset?.[0] || null;
      if (!targetUser || !targetUser.IsActive) {
        throw Object.assign(new Error('ไม่พบผู้ใช้งานปลายทางหรือบัญชีถูกปิดใช้งาน'), {
          status: 400,
          code: 'TARGET_USER_INVALID',
        });
      }

      const quota = await computeUserAvailableQuotaTx(txQuery, {
        salesUserId: parsedTargetUserId,
        goodId: row.GoodId,
        periodYear: row.PeriodYear,
        excludeWithdrawalId: Number(row.SalesUserId) === parsedTargetUserId ? wid : null,
        committedFn: effectiveCommittedFn,
      });

      if (!quota.budget || quota.available < totalQty) {
        throw Object.assign(
          new Error(`โควต้าของผู้รับโอนไม่พอ (ต้องการ ${totalQty} ชิ้น, คงเหลือหลังหักบิลร่าง ${Math.max(0, quota.available)} ชิ้น)`),
          {
            status: 409,
            code: 'QUARANTINE_QUOTA_INSUFFICIENT',
            details: {
              required: totalQty,
              available: quota.available,
              remaining: quota.remaining,
              openDrafts: quota.openDrafts,
              targetUserId: parsedTargetUserId,
              goodId: row.GoodId,
            },
          }
        );
      }

      let targetEmpCode = null;
      const targetEmpId = targetUser.EmpId != null ? String(targetUser.EmpId).trim() : null;
      if (targetEmpId) {
        try {
          const empRow = (await txQuery(`
            SELECT TOP 1 RTRIM(EmpCode) AS EmpCode
            FROM dbo.EMEmp WITH (NOLOCK)
            WHERE EmpID = @empId
          `, { empId: { type: sql.Int, value: Number(targetEmpId) } }))?.recordset?.[0] || null;
          if (empRow?.EmpCode) targetEmpCode = String(empRow.EmpCode).trim();
        } catch { /* ignore */ }
      }

      let targetRegion = quota.budget?.Region ? String(quota.budget.Region).trim() : null;
      if (!targetRegion) {
        const posKey = String(targetUser.PositionCode || '').trim().toUpperCase();
        targetRegion = POSITION_REGION_MAP[posKey]?.name || row.Region || 'ส่วนกลาง / อื่นๆ';
      }

      await txQuery(`
        UPDATE wf.GiveawayWithdrawal
        SET SalesUserId = @targetUserId,
            EmpId = @targetEmpId,
            EmpCode = @targetEmpCode,
            Region = @targetRegion,
            QuarantinedQty = 0,
            QuarantineStatus = N'CLEARED',
            QuarantineResolvedAt = GETUTCDATE(),
            QuarantineResolvedBy = @resolvedBy,
            QuarantineResolvedActorId = @actorId,
            QuarantineResolutionNote = @note,
            UpdatedAt = GETUTCDATE()
        WHERE Id = @id
      `, {
        id: { type: sql.Int, value: wid },
        targetUserId: { type: sql.Int, value: parsedTargetUserId },
        targetEmpId: { type: sql.NVarChar(20), value: targetEmpId },
        targetEmpCode: { type: sql.NVarChar(20), value: targetEmpCode },
        targetRegion: { type: sql.NVarChar(60), value: targetRegion },
        resolvedBy: { type: sql.Int, value: ids.effective },
        actorId: { type: sql.Int, value: actorIfDiff },
        note: { type: sql.NVarChar(500), value: cleanNote },
      });

      await effectiveLogChangeEvent(tx, {
        entityType: 'GIVEAWAY_WITHDRAWAL',
        entityId: String(wid),
        action: 'RESOLVE_IC_QUARANTINE',
        beforeJson: {
          salesUserId: row.SalesUserId,
          empId: row.EmpId ?? null,
          empCode: row.EmpCode ?? null,
          region: row.Region ?? null,
          quarantinedQty,
          quarantineStatus: qStatus,
        },
        afterJson: {
          resolutionAction: cleanAction,
          salesUserId: parsedTargetUserId,
          empId: targetEmpId,
          empCode: targetEmpCode,
          region: targetRegion,
          quarantinedQty: 0,
          quarantineStatus: 'CLEARED',
        },
        reasonCode: 'QUARANTINE_REASSIGN_USER',
        reasonText: cleanNote,
        userId: String(ids.effective),
        ipAddress,
      });

      await ackLinkedIncidentTx(txQuery, {
        incidentId: row.QuarantineIncidentId,
        note: cleanNote,
        ackBy: ids.effective,
        isSourceCancelled: false,
      });

      return {
        withdrawalId: wid,
        action: cleanAction,
        quarantineStatus: 'CLEARED',
        quarantinedQty: 0,
        targetUserId: parsedTargetUserId,
        targetRegion,
        incidentId: row.QuarantineIncidentId || null,
      };
    }

    // ACK_SOURCE_CANCELLED
    if (qStatus !== 'SOURCE_CANCELLED' && !['CANCELLED_IN_WS', 'DELETED_IN_WS'].includes(recStatus)) {
      throw Object.assign(
        new Error('ไม่สามารถรับทราบเอกสารต้นทางยกเลิกได้ เนื่องจากเอกสารใน WinSpeed ยังไม่ถูกยกเลิกหรือลบ'),
        { status: 409, code: 'QUARANTINE_NOT_SOURCE_CANCELLED' }
      );
    }

    await txQuery(`
      UPDATE wf.GiveawayWithdrawal
      SET QuarantinedQty = 0,
          QuarantineStatus = N'CLEARED',
          QuarantineResolvedAt = GETUTCDATE(),
          QuarantineResolvedBy = @resolvedBy,
          QuarantineResolvedActorId = @actorId,
          QuarantineResolutionNote = @note,
          UpdatedAt = GETUTCDATE()
      WHERE Id = @id
    `, {
      id: { type: sql.Int, value: wid },
      resolvedBy: { type: sql.Int, value: ids.effective },
      actorId: { type: sql.Int, value: actorIfDiff },
      note: { type: sql.NVarChar(500), value: cleanNote },
    });

    await effectiveLogChangeEvent(tx, {
      entityType: 'GIVEAWAY_WITHDRAWAL',
      entityId: String(wid),
      action: 'RESOLVE_IC_QUARANTINE',
      beforeJson: {
        quarantinedQty,
        quarantineStatus: qStatus,
        reconciledStatus: recStatus,
      },
      afterJson: {
        resolutionAction: cleanAction,
        quarantinedQty: 0,
        quarantineStatus: 'CLEARED',
      },
      reasonCode: 'QUARANTINE_ACK_SOURCE_CANCELLED',
      reasonText: cleanNote,
      userId: String(ids.effective),
      ipAddress,
    });

    await ackLinkedIncidentTx(txQuery, {
      incidentId: row.QuarantineIncidentId,
      note: cleanNote,
      ackBy: ids.effective,
      isSourceCancelled: true,
    });

    return {
      withdrawalId: wid,
      action: cleanAction,
      quarantineStatus: 'CLEARED',
      quarantinedQty: 0,
      incidentId: row.QuarantineIncidentId || null,
    };
  }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });

  tryBroadcast('incidents:updated', { source: 'ic_quarantine_resolve', ...result }, deps.broadcast);
  tryBroadcast('giveaway:updated', { source: 'ic_quarantine_resolve', ...result }, deps.broadcast);

  return result;
}

// ── Express Router (mounted at /api/giveaway/ic-quarantine) ─────────────────
router.get('/', requireRole(...VIEW_ROLES), async (req, res) => {
  try {
    const year = req.query.year ? Number(req.query.year) : currentBuddhistYear();
    const status = String(req.query.status || 'PENDING').trim().toUpperCase();
    const data = await listQuarantinedWithdrawals({
      queryFn: wfQuery,
      user: req.user,
      year,
      status,
    });
    return res.json(data);
  } catch (err) {
    console.error('[giveaway-ic-quarantine] list error:', err);
    return res.status(err.status || 500).json({ code: err.code, message: err.message });
  }
});

router.post('/:withdrawalId/resolve', requireRole(...RESOLVE_ROLES), async (req, res) => {
  try {
    const result = await resolveQuarantinedWithdrawal({
      withdrawalId: req.params.withdrawalId,
      action: req.body?.action,
      targetUserId: req.body?.targetUserId,
      note: req.body?.note,
      user: req.user,
      ipAddress: req.ip,
    });
    return res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[giveaway-ic-quarantine] resolve error:', err);
    return res.status(err.status || 500).json({ code: err.code, message: err.message, details: err.details });
  }
});

module.exports = {
  router,
  listQuarantinedWithdrawals,
  resolveQuarantinedWithdrawal,
  getOrphanIcWithdrawals,
  getPendingQuarantineSummary,
};
