'use strict';

/**
 * draft-auto-promote.js
 *
 * Strictly READ-ONLY against dbo.* (ZERO dbo.* writes; SQL Server 2008 R2 compat 80).
 * Detects when a Sale-App DRAFT bill's pre-reserved WinSpeed 103 (wf.SalesOrder.ReservedSOID)
 * has already been weighed in Truckscale (dbo.WGHD Status 2/3) or approved/processed in
 * WinSpeed (AppvFlag='Y', AppvDocuNo, 104 issued, DocuStatus='Y'/'P', PkgStatus='Y', ClearFlag='Y'),
 * and safely promotes the Sale-App wf.* records (SalesOrderExt, SalesOrderLineExt,
 * CouponReservation, PaperCopy, SalesTrip, SalesOrderAudit, ChangeEvent) without touching dbo.*.
 */

const defaultDb = require('../db');
const { sql } = defaultDb;
const { hasColumn } = require('./request-context');
const { isCutTicketLine, isMixedCutTicketLines } = require('./plate-utils');
const { resolveTraceStamp } = require('./record-trace');

const DRAFT_DRIFTED_ERROR_CODE = 'DRAFT_ALREADY_PROCESSED_IN_WINSPEED';
const DRAFT_DRIFTED_MESSAGE = 'บิลนี้ถูกชั่งน้ำหนักหรืออนุมัติใน WinSpeed แล้ว ไม่สามารถแก้ไขแบบร่างได้ กรุณารีโหลดหน้าจอ';

function trimStr(v) {
  return v == null ? '' : String(v).trim();
}

function toSafePositiveInt(v) {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 2147483647) return null;
  return n;
}

function makeTxQuery(tx) {
  return (text, inputs = {}) => {
    const r = tx.request();
    for (const [k, { type, value }] of Object.entries(inputs)) {
      r.input(k, type, value);
    }
    return r.query(text);
  };
}

function makeDefaultQuery(db = defaultDb) {
  return (text, inputs = {}) => db.wfQuery(text, inputs);
}

/**
 * Strictly READ-ONLY inspection of a reserved native 103 booking in WinSpeed (dbo.SOHD/SODT/WGHD/WGDT).
 * Uses 3 tiny SARGable sequential queries (<5ms on SQL Server 2008 R2, zero nested OR EXISTS).
 */
async function inspectReservedNativeState(queryFn, reservedSOID) {
  const soid = toSafePositiveInt(reservedSOID);
  const empty = {
    exists: false,
    soid,
    docuNo: null,
    docuDate: null,
    docuStatus: null,
    appvFlag: null,
    appvDocuNo: null,
    pkgStatus: null,
    clearFlag: null,
    has104: false,
    hasWghd: false,
    wghdStatus: null,
    wghdMoveBill: null,
    isDrifted: false,
    isCancelledInWinSpeed: false,
    reasonCode: null,
  };
  if (!soid || typeof queryFn !== 'function') return empty;

  // Query 1: PK seek on dbo.SOHD (DocuType = 103)
  const hRes = await queryFn(`
    SELECT TOP 1
      h.SOID,
      RTRIM(ISNULL(h.DocuNo, '')) AS DocuNo,
      h.DocuDate,
      UPPER(RTRIM(ISNULL(h.DocuStatus, 'N'))) AS DocuStatus,
      UPPER(RTRIM(ISNULL(h.AppvFlag, 'W'))) AS AppvFlag,
      NULLIF(RTRIM(ISNULL(h.AppvDocuNo, '')), '') AS AppvDocuNo,
      UPPER(RTRIM(ISNULL(h.PkgStatus, 'N'))) AS PkgStatus,
      UPPER(RTRIM(ISNULL(h.clearflag, 'N'))) AS ClearFlag,
      h.CustID,
      h.BrchID
    FROM dbo.SOHD h WITH (NOLOCK)
    WHERE h.SOID = @soid
      AND h.DocuType = 103
  `, { soid: { type: sql.Int, value: soid } });

  const row = (Array.isArray(hRes) ? hRes[0] : hRes?.recordset?.[0]) || null;
  if (!row) return empty;

  const docuNo = trimStr(row.DocuNo) || null;
  const docuDate = row.DocuDate || null;
  const docuStatus = trimStr(row.DocuStatus).toUpperCase() || 'N';
  const appvFlag = trimStr(row.AppvFlag).toUpperCase() || 'W';
  const appvDocuNo = trimStr(row.AppvDocuNo) || null;
  const pkgStatus = trimStr(row.PkgStatus).toUpperCase() || 'N';
  const clearFlag = trimStr(row.ClearFlag).toUpperCase() || 'N';
  const isCancelledInWinSpeed = docuStatus === 'C';

  if (isCancelledInWinSpeed) {
    return {
      exists: true,
      soid,
      docuNo,
      docuDate,
      docuStatus,
      appvFlag,
      appvDocuNo,
      pkgStatus,
      clearFlag,
      has104: false,
      hasWghd: false,
      wghdStatus: null,
      wghdMoveBill: null,
      isDrifted: false,
      isCancelledInWinSpeed: true,
      reasonCode: null,
    };
  }

  let minDate = null;
  if (docuDate) {
    const parsedDate = new Date(docuDate);
    if (Number.isFinite(parsedDate.getTime())) {
      minDate = new Date(parsedDate.getTime() - 7 * 24 * 60 * 60 * 1000);
    }
  }

  // Query 2: Active child 104 SOIDs via clean UNION (no nested OR EXISTS, date-bounded)
  const childInputs = { soid: { type: sql.Int, value: soid } };
  if (minDate) childInputs.minDate = { type: sql.Date, value: minDate };

  const refKeys = [...new Set([appvDocuNo, docuNo].filter(Boolean))];
  const custIdInt = toSafePositiveInt(row.CustID);
  const brchIdVal = row.BrchID != null && String(row.BrchID).trim() !== '' ? Number(row.BrchID) : null;
  const hasRefBranch = refKeys.length > 0 && custIdInt != null && brchIdVal != null && Number.isFinite(brchIdVal);

  let refBranchSql = '';
  if (hasRefBranch) {
    childInputs.custId = { type: sql.Int, value: custIdInt };
    childInputs.brchId = { type: sql.Int, value: brchIdVal };
    const refParams = refKeys.map((rk, i) => {
      const pName = `ref${i}`;
      childInputs[pName] = { type: sql.NVarChar(50), value: rk };
      return `@${pName}`;
    });
    refBranchSql = `
      UNION
      SELECT d.SOID
      FROM dbo.SOHD d WITH (NOLOCK)
      WHERE d.DocuType = 104
        AND ISNULL(d.DocuStatus, 'N') <> 'C'
        ${minDate ? 'AND d.DocuDate >= @minDate' : ''}
        AND d.CustID = @custId
        AND d.BrchID = @brchId
        AND d.RefNo IN (${refParams.join(', ')})
    `;
  }

  const childRes = await queryFn(`
    SELECT DISTINCT dt.SOID
    FROM dbo.SODT dt WITH (NOLOCK)
    JOIN dbo.SOHD d WITH (NOLOCK) ON d.SOID = dt.SOID
    WHERE dt.RefSOID = @soid
      AND d.DocuType = 104
      AND ISNULL(d.DocuStatus, 'N') <> 'C'
      ${minDate ? 'AND d.DocuDate >= @minDate' : ''}
    ${refBranchSql}
  `, childInputs);

  const childRows = Array.isArray(childRes) ? childRes : (childRes?.recordset || []);
  const child104Ids = [...new Set(childRows.map(r => toSafePositiveInt(r.SOID)).filter(Boolean))];
  const has104 = child104Ids.length > 0;

  // Query 3: SARGable dbo.WGHD / dbo.WGDT lookup bounded by DateReg & direct SPID IN (...)
  const spids = [...new Set([soid, ...child104Ids])];
  const wgInputs = {};
  if (minDate) wgInputs.minDate = { type: sql.Date, value: minDate };
  const spParams = spids.map((idVal, idx) => {
    const pName = `sp${idx}`;
    wgInputs[pName] = { type: sql.Int, value: idVal };
    return `@${pName}`;
  });
  const spInClause = spParams.join(', ');

  const wgRes = await queryFn(`
    SELECT TOP 1 wg.Id, wg.Status, wg.MoveBill
    FROM (
      SELECT w.Id, RTRIM(ISNULL(w.Status, '')) AS Status, NULLIF(RTRIM(ISNULL(w.MoveBill, '')), '') AS MoveBill
      FROM dbo.WGHD w WITH (NOLOCK)
      WHERE w.WGType = 'SO'
        AND RTRIM(ISNULL(w.Status, '')) IN ('2', '3')
        ${minDate ? 'AND w.DateReg >= @minDate' : ''}
        AND w.SPID IN (${spInClause})
      UNION ALL
      SELECT w.Id, RTRIM(ISNULL(w.Status, '')) AS Status, NULLIF(RTRIM(ISNULL(w.MoveBill, '')), '') AS MoveBill
      FROM dbo.WGDT wd WITH (NOLOCK)
      JOIN dbo.WGHD w WITH (NOLOCK) ON w.Id = wd.WGHDId
      WHERE w.WGType = 'SO'
        AND RTRIM(ISNULL(w.Status, '')) IN ('2', '3')
        ${minDate ? 'AND w.DateReg >= @minDate' : ''}
        AND wd.SPID IN (${spInClause})
    ) wg
    ORDER BY CASE WHEN wg.Status = '3' THEN 0 ELSE 1 END, wg.Id DESC
  `, wgInputs);

  const wgRow = (Array.isArray(wgRes) ? wgRes[0] : wgRes?.recordset?.[0]) || null;
  const wghdStatusRaw = trimStr(wgRow?.Status ?? wgRow?.WghdStatus);
  const wghdStatus = wghdStatusRaw ? Number(wghdStatusRaw) : null;
  const wghdMoveBill = trimStr(wgRow?.MoveBill ?? wgRow?.WghdMoveBill) || null;
  const hasWghd = wghdStatus === 2 || wghdStatus === 3;

  const isDrifted = (
    hasWghd ||
    appvFlag === 'Y' ||
    Boolean(appvDocuNo) ||
    docuStatus === 'Y' ||
    docuStatus === 'P' ||
    pkgStatus === 'Y' ||
    clearFlag === 'Y' ||
    has104
  );

  let reasonCode = null;
  if (isDrifted) {
    if (hasWghd) reasonCode = 'WGHD_WEIGHED';
    else if (has104 || docuStatus === 'Y' || docuStatus === 'P') reasonCode = 'WINSPEED_104_ISSUED';
    else reasonCode = 'WINSPEED_APPROVED_AI';
  }

  return {
    exists: true,
    soid,
    docuNo,
    docuDate,
    docuStatus,
    appvFlag,
    appvDocuNo,
    pkgStatus,
    clearFlag,
    has104,
    hasWghd,
    wghdStatus,
    wghdMoveBill,
    isDrifted,
    isCancelledInWinSpeed: false,
    reasonCode,
  };
}

/**
 * Promotes a drifted wf.SalesOrder (Status='DRAFT', ReservedSOID IS NOT NULL) into wf.SalesOrderExt /
 * wf.SalesOrderLineExt inside caller's transaction, carrying over CouponReservation, PaperCopy,
 * SalesTrip status, and audit logs. Strictly wf.* writes only — ZERO dbo.* writes.
 */
async function promoteDriftedDraftInTx({
  tx,
  draftId,
  user = null,
  ip = null,
  nativeState = null,
  deps = {},
}) {
  const id = toSafePositiveInt(draftId);
  if (!id) return { promoted: false, reason: 'INVALID_DRAFT_ID' };
  const queryTx = makeTxQuery(tx);

  // Acquire exclusive transaction applock matching draft-confirmation.js
  const lockRes = await queryTx(`
    DECLARE @result INT;
    EXEC @result = sp_getapplock @Resource = @resource, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 10000;
    SELECT @result AS LockResult;
  `, { resource: { type: sql.NVarChar(255), value: `ConfirmSO_${id}` } });
  const lockVal = lockRes?.recordset?.[0]?.LockResult;
  if (lockVal !== undefined && !(Number(lockVal) >= 0)) {
    throw Object.assign(new Error('Confirmation lock unavailable'), { status: 409, code: 'CONFIRM_LOCK_UNAVAILABLE' });
  }

  // Lock draft row
  const so = (await queryTx(
    `SELECT * FROM wf.SalesOrder WITH (UPDLOCK, HOLDLOCK) WHERE Id = @id`,
    { id: { type: sql.Int, value: id } }
  ))?.recordset?.[0];

  if (!so || so.Status !== 'DRAFT' || !so.ReservedSOID) {
    return { promoted: false, reason: 'NOT_DRAFT' };
  }

  const reservedSoid = toSafePositiveInt(so.ReservedSOID);
  if (!reservedSoid) {
    return { promoted: false, reason: 'NOT_DRAFT' };
  }

  const state = nativeState && Number(nativeState.soid) === reservedSoid
    ? nativeState
    : await inspectReservedNativeState(queryTx, reservedSoid);

  if (!state?.isDrifted) {
    return { promoted: false, reason: 'NOT_DRIFTED', state };
  }

  const lines = (await queryTx(
    `SELECT * FROM wf.SalesOrderLine WITH (UPDLOCK, HOLDLOCK) WHERE SoId = @id ORDER BY LineNum`,
    { id: { type: sql.Int, value: id } }
  ))?.recordset || [];

  const newSoidStr = String(reservedSoid);
  const oldSoIdStr = String(id);
  const resolvedDocuNo = trimStr(state.docuNo) || trimStr(so.WfRef) || newSoidStr;
  const resolvedPrefix = (trimStr(so.SoPrefix) || resolvedDocuNo.slice(0, 1) || 'I').slice(0, 5);
  const traceStamp = user ? resolveTraceStamp(user) : { userId: null, actorUserId: null };
  const now = new Date();
  const createdAtVal = so.CreatedAt ? new Date(so.CreatedAt) : now;
  const pickupDueVal = so.PickupDueDate ? new Date(so.PickupDueDate) : (state.docuDate ? new Date(state.docuDate) : null);
  const pickupDueTypeVal = trimStr(so.PickupDueType) || 'AUTO_WINSPEED';
  const confirmedAtVal = so.ConfirmedAt ? new Date(so.ConfirmedAt) : now;

  // Detect optional columns strictly sequentially (NEVER Promise.all on a single SqlTransaction — avoids tedious EREQINPROG).
  const colCheck = deps.hasColumn || hasColumn;
  const colSpecs = [
    ['extHasSourceDraftId', 'wf.SalesOrderExt', 'SourceDraftId'],
    ['extHasSplitSpecified', 'wf.SalesOrderExt', 'SplitSpecified'],
    ['extHasPromoZero', 'wf.SalesOrderExt', 'IsPromoZeroControlTicket'],
    ['extHasAttrEmp', 'wf.SalesOrderExt', 'ResolvedEmpId'],
    ['extHasAttrPrimaryEmp', 'wf.SalesOrderExt', 'CustomerPrimaryEmpId'],
    ['extHasAttrPrimaryUser', 'wf.SalesOrderExt', 'CustomerPrimarySalesUserId'],
    ['extHasAttrSource', 'wf.SalesOrderExt', 'EmpIdSource'],
    ['extHasUpdatedBy', 'wf.SalesOrderExt', 'UpdatedBy'],
    ['extHasUpdatedActor', 'wf.SalesOrderExt', 'UpdatedActorUserId'],
    ['extHasEnteredBy', 'wf.SalesOrderExt', 'EnteredByUserId'],
    ['extHasEnteredActor', 'wf.SalesOrderExt', 'EnteredActorUserId'],
    ['extHasPickupDue', 'wf.SalesOrderExt', 'PickupDueDate'],
    ['extHasAppliedClaim', 'wf.SalesOrderExt', 'AppliedRebateClaimId'],
    ['lineExtHasGiveawayQtyTon', 'wf.SalesOrderLineExt', 'GiveawayQtyTon'],
    ['lineExtHasMasterQty', 'wf.SalesOrderLineExt', 'MasterQty'],
    ['lineExtHasSalesMasterQty', 'wf.SalesOrderLineExt', 'SalesMasterQty'],
    ['lineExtHasGiveawayApproval', 'wf.SalesOrderLineExt', 'GiveawayApprovalStatus'],
    ['lineExtHasGiveawayGood', 'wf.SalesOrderLineExt', 'GiveawayGoodId'],
    ['lineExtHasCouponCols', 'wf.SalesOrderLineExt', 'CouponReservationId'],
    ['lineExtHasExcludedCols', 'wf.SalesOrderLineExt', 'ExcludedGoodId'],
    ['lineExtHasLoadSeq', 'wf.SalesOrderLineExt', 'LoadSequence'],
    ['auditHasActorUserId', 'wf.SalesOrderAudit', 'ActorUserId'],
  ];
  const cols = {};
  for (const [flag, tbl, col] of colSpecs) {
    cols[flag] = await colCheck(queryTx, tbl, col);
  }
  const {
    extHasSourceDraftId,
    extHasSplitSpecified,
    extHasPromoZero,
    extHasAttrEmp,
    extHasAttrPrimaryEmp,
    extHasAttrPrimaryUser,
    extHasAttrSource,
    extHasUpdatedBy,
    extHasUpdatedActor,
    extHasEnteredBy,
    extHasEnteredActor,
    extHasPickupDue,
    extHasAppliedClaim,
    lineExtHasGiveawayQtyTon,
    lineExtHasMasterQty,
    lineExtHasSalesMasterQty,
    lineExtHasGiveawayApproval,
    lineExtHasGiveawayGood,
    lineExtHasCouponCols,
    lineExtHasExcludedCols,
    lineExtHasLoadSeq,
    auditHasActorUserId,
  } = cols;

  // 1. Idempotently upsert wf.SalesOrderExt
  const extCols = [
    ['SOID', 'soid', sql.VarChar(50), newSoidStr],
    ['WfRef', 'wfRef', sql.NVarChar(30), resolvedDocuNo.slice(0, 30)],
    ['SoPrefix', 'soPrefix', sql.NVarChar(5), resolvedPrefix],
    ['SalesUserId', 'salesUserId', sql.Int, so.SalesUserId != null ? Number(so.SalesUserId) : null],
    ['ControlTicketNo', 'controlTicketNo', sql.NVarChar(50), so.ControlTicketNo || null],
    ['DeliveryDate', 'deliveryDate', sql.Date, so.DeliveryDate ? new Date(so.DeliveryDate) : null],
    ['RequestedAt', 'requestedAt', sql.DateTime2, so.RequestedAt ? new Date(so.RequestedAt) : null],
    ['IsOwnTruck', 'isOwnTruck', sql.Bit, so.IsOwnTruck ? 1 : 0],
    ['NoTruckRequired', 'noTruckRequired', sql.Bit, so.NoTruckRequired ? 1 : 0],
    ['PSling', 'pSling', sql.Bit, so.PSling ? 1 : 0],
    ['CreatedAt', 'createdAt', sql.DateTime2, createdAtVal],
    ['UpdatedAt', 'updatedAt', sql.DateTime2, now],
    ['RebateDiscountAmt', 'rebateDiscountAmt', sql.Decimal(12, 2), Number(so.RebateDiscountAmt || 0)],
    ['CreditDays', 'creditDays', sql.Int, so.CreditDays != null ? Number(so.CreditDays) : null],
    ['TruckRemark', 'truckRemark', sql.NVarChar(500), so.TruckRemark || null],
    ['BillRemark', 'billRemark', sql.NVarChar(500), so.BillRemark || null],
    ['TripId', 'tripId', sql.Int, so.TripId != null ? Number(so.TripId) : null],
  ];

  if (extHasEnteredBy) extCols.push(['EnteredByUserId', 'enteredByUserId', sql.Int, so.EnteredByUserId != null ? Number(so.EnteredByUserId) : null]);
  if (extHasEnteredActor) extCols.push(['EnteredActorUserId', 'enteredActorUserId', sql.Int, so.EnteredActorUserId != null ? Number(so.EnteredActorUserId) : null]);
  if (extHasPickupDue) {
    extCols.push(['PickupDueDate', 'pickupDueDate', sql.Date, pickupDueVal]);
    extCols.push(['PickupDueType', 'pickupDueType', sql.VarChar(20), pickupDueTypeVal.slice(0, 20)]);
    extCols.push(['ConfirmedAt', 'confirmedAt', sql.DateTime2, confirmedAtVal]);
    extCols.push(['PickupPolicySnapshotId', 'pickupPolicySnapshotId', sql.Int, so.PickupPolicySnapshotId != null ? Number(so.PickupPolicySnapshotId) : null]);
  }
  if (extHasSourceDraftId) extCols.push(['SourceDraftId', 'sourceDraftId', sql.Int, id]);
  if (extHasSplitSpecified) extCols.push(['SplitSpecified', 'splitSpecified', sql.Bit, so.SplitSpecified ? 1 : 0]);
  if (extHasPromoZero) extCols.push(['IsPromoZeroControlTicket', 'isPromoZeroControlTicket', sql.Bit, so.IsPromoZeroControlTicket ? 1 : 0]);
  if (extHasAppliedClaim) {
    extCols.push(['AppliedRebateClaimId', 'appliedRebateClaimId', sql.Int, so.AppliedRebateClaimId != null ? Number(so.AppliedRebateClaimId) : null]);
    extCols.push(['ClaimDiscountAmt', 'claimDiscountAmt', sql.Decimal(12, 2), Number(so.ClaimDiscountAmt || 0)]);
  }
  if (extHasAttrPrimaryEmp) extCols.push(['CustomerPrimaryEmpId', 'customerPrimaryEmpId', sql.Int, so.CustomerPrimaryEmpId != null ? Number(so.CustomerPrimaryEmpId) : null]);
  if (extHasAttrPrimaryUser) extCols.push(['CustomerPrimarySalesUserId', 'customerPrimarySalesUserId', sql.Int, so.CustomerPrimarySalesUserId != null ? Number(so.CustomerPrimarySalesUserId) : null]);
  if (extHasAttrEmp) extCols.push(['ResolvedEmpId', 'resolvedEmpId', sql.Int, so.ResolvedEmpId != null ? Number(so.ResolvedEmpId) : null]);
  if (extHasAttrSource) extCols.push(['EmpIdSource', 'empIdSource', sql.NVarChar(40), so.EmpIdSource || null]);
  if (extHasUpdatedBy) extCols.push(['UpdatedBy', 'updatedBy', sql.Int, traceStamp.userId ?? (so.UpdatedBy != null ? Number(so.UpdatedBy) : null)]);
  if (extHasUpdatedActor) extCols.push(['UpdatedActorUserId', 'updatedActorUserId', sql.Int, traceStamp.actorUserId ?? (so.UpdatedActorUserId != null ? Number(so.UpdatedActorUserId) : null)]);

  const extInputs = {};
  for (const [, param, type, value] of extCols) {
    extInputs[param] = { type, value };
  }
  const updateSets = [
    'TripId = COALESCE(TripId, @tripId)',
    'SalesUserId = COALESCE(SalesUserId, @salesUserId)',
    'UpdatedAt = @updatedAt',
  ];
  if (extHasSourceDraftId) updateSets.push('SourceDraftId = COALESCE(SourceDraftId, @sourceDraftId)');
  if (extHasPickupDue) {
    updateSets.push('PickupDueDate = COALESCE(PickupDueDate, @pickupDueDate)');
    updateSets.push('PickupDueType = COALESCE(PickupDueType, @pickupDueType)');
    updateSets.push('ConfirmedAt = COALESCE(ConfirmedAt, @confirmedAt)');
  }
  if (extHasSplitSpecified) updateSets.push('SplitSpecified = COALESCE(SplitSpecified, @splitSpecified)');
  if (extHasPromoZero) updateSets.push('IsPromoZeroControlTicket = COALESCE(IsPromoZeroControlTicket, @isPromoZeroControlTicket)');
  if (extHasUpdatedBy) updateSets.push('UpdatedBy = COALESCE(@updatedBy, UpdatedBy)');
  if (extHasUpdatedActor) updateSets.push('UpdatedActorUserId = COALESCE(@updatedActorUserId, UpdatedActorUserId)');

  await queryTx(`
    IF EXISTS (SELECT 1 FROM wf.SalesOrderExt WITH (UPDLOCK, HOLDLOCK) WHERE SOID = @soid)
      UPDATE wf.SalesOrderExt
      SET ${updateSets.join(', ')}
      WHERE SOID = @soid;
    ELSE
      INSERT INTO wf.SalesOrderExt (${extCols.map(c => c[0]).join(', ')})
      VALUES (${extCols.map(c => '@' + c[1]).join(', ')});
  `, extInputs);

  // 2. Copy wf.SalesOrderLine -> wf.SalesOrderLineExt using exact sp_ConfirmSalesOrder sort order:
  //    bucket 0 = normal sale lines, bucket 1 = mixed cut-ticket lines, bucket 2 = giveaway lines.
  const isMixedOrder = isMixedCutTicketLines(lines);
  const sortedLines = [...lines].sort((a, b) => {
    const bucketOf = (l) => {
      if (l.IsGiveaway) return 2;
      if (isMixedOrder && isCutTicketLine(l)) return 1;
      return 0;
    };
    const ba = bucketOf(a);
    const bb = bucketOf(b);
    if (ba !== bb) return ba - bb;
    return Number(a.LineNum || 0) - Number(b.LineNum || 0);
  });

  const isSplitSpecified = Boolean(so.SplitSpecified);
  const couponLineNoMap = [];

  for (let i = 0; i < sortedLines.length; i++) {
    const l = sortedLines[i];
    const listNo = i + 1;
    const isGw = Boolean(l.IsGiveaway);
    const qtyTon = Number(l.QtyTon || 0);
    const qtyBag = Number(l.QtyBag || 0);
    const isExcludedCut = isMixedOrder && !isGw && isCutTicketLine(l);
    const isFertGw = isGw && qtyTon > 0;
    const masterQty = isFertGw
      ? (l.MasterQty == null ? qtyTon : Number(l.MasterQty))
      : (l.MasterQty == null && l.ChildQty == null ? qtyTon : (l.MasterQty != null ? Number(l.MasterQty) : null));
    const childQty = isFertGw
      ? (l.ChildQty == null ? 0 : Number(l.ChildQty))
      : (l.ChildQty != null ? Number(l.ChildQty) : (l.MasterQty == null ? 0 : null));
    const salesMasterQty = (!isGw || isFertGw) && isSplitSpecified ? masterQty : null;
    const salesChildQty = (!isGw || isFertGw) && isSplitSpecified ? childQty : null;
    const gwPieces = isGw
      ? (qtyTon > 0 ? (qtyBag > 0 ? qtyBag : Math.round(qtyTon * 20)) : qtyBag)
      : null;

    if (l.CouponReservationId != null) {
      couponLineNoMap.push({ resId: Number(l.CouponReservationId), listNo });
    }

    const lineCols = [
      ['SOID', 'soid', sql.VarChar(50), newSoidStr],
      ['ListNo', 'listNo', sql.Int, listNo],
      ['NetPricePerTon', 'netPrice', sql.Decimal(12, 2), Number(l.NetPricePerTon ?? l.PricePerTon ?? 0)],
      ['IsGiveaway', 'isGiveaway', sql.Bit, isGw ? 1 : 0],
      ['RebateBooked', 'rebateBooked', sql.Bit, l.RebateBooked ? 1 : 0],
    ];
    if (lineExtHasLoadSeq) {
      lineCols.push(['LoadSequence', 'loadSeq', sql.Int, l.LoadSequence != null ? Number(l.LoadSequence) : null]);
      lineCols.push(['RefControlTicketNo', 'refCtrl', sql.NVarChar(30), l.RefControlTicketNo || null]);
      lineCols.push(['IsControlTicketDrawn', 'isCtrl', sql.Bit, l.IsControlTicketDrawn ? 1 : 0]);
    }
    if (lineExtHasGiveawayApproval) {
      lineCols.push(['GiveawayApprovalStatus', 'gwStatus', sql.NVarChar(20), l.GiveawayApprovalStatus || null]);
      lineCols.push(['GiveawayApprovedBy', 'gwBy', sql.Int, l.GiveawayApprovedBy != null ? Number(l.GiveawayApprovedBy) : null]);
      lineCols.push(['GiveawayApprovedAt', 'gwAt', sql.DateTime2, l.GiveawayApprovedAt ? new Date(l.GiveawayApprovedAt) : null]);
      lineCols.push(['GiveawayApprovalNote', 'gwNote', sql.NVarChar(300), l.GiveawayApprovalNote || null]);
    }
    if (lineExtHasGiveawayGood) {
      lineCols.push(['GiveawayGoodId', 'gwGoodId', sql.NVarChar(20), isGw && l.GoodId != null ? String(l.GoodId) : null]);
      lineCols.push(['GiveawayGoodCode', 'gwGoodCode', sql.NVarChar(50), isGw ? (l.GoodCode || null) : null]);
      lineCols.push(['GiveawayGoodName', 'gwGoodName', sql.NVarChar(200), isGw ? (l.GoodName || null) : null]);
      lineCols.push(['GiveawayPieces', 'gwPieces', sql.Int, gwPieces]);
    }
    if (lineExtHasGiveawayQtyTon) {
      lineCols.push(['GiveawayQtyTon', 'gwQtyTon', sql.Decimal(12, 3), isFertGw ? qtyTon : null]);
    }
    if (lineExtHasMasterQty) {
      lineCols.push(['MasterQty', 'masterQty', sql.Decimal(12, 3), masterQty]);
      lineCols.push(['ChildQty', 'childQty', sql.Decimal(12, 3), childQty]);
    }
    if (lineExtHasSalesMasterQty) {
      lineCols.push(['SalesMasterQty', 'salesMasterQty', sql.Decimal(12, 3), salesMasterQty]);
      lineCols.push(['SalesChildQty', 'salesChildQty', sql.Decimal(12, 3), salesChildQty]);
    }
    if (lineExtHasCouponCols) {
      lineCols.push(['IsCouponDrawn', 'isCoupon', sql.Bit, l.IsCouponDrawn ? 1 : 0]);
      lineCols.push(['CouponReservationId', 'couponResId', sql.Int, l.CouponReservationId != null ? Number(l.CouponReservationId) : null]);
      lineCols.push(['RefCouponDocuNo', 'refCoupon', sql.VarChar(50), l.RefCouponDocuNo || null]);
    }
    if (lineExtHasExcludedCols) {
      lineCols.push(['ExcludedGoodId', 'exGoodId', sql.NVarChar(20), isExcludedCut && l.GoodId != null ? String(l.GoodId) : null]);
      lineCols.push(['ExcludedGoodCode', 'exGoodCode', sql.NVarChar(50), isExcludedCut ? (l.GoodCode || null) : null]);
      lineCols.push(['ExcludedGoodName', 'exGoodName', sql.NVarChar(200), isExcludedCut ? (l.GoodName || null) : null]);
      lineCols.push(['ExcludedQtyTon', 'exQtyTon', sql.Decimal(12, 3), isExcludedCut ? qtyTon : null]);
      lineCols.push(['ExcludedQtyBag', 'exQtyBag', sql.Int, isExcludedCut ? qtyBag : null]);
    }

    const lineInputs = {};
    for (const [, param, type, value] of lineCols) {
      lineInputs[param] = { type, value };
    }

    await queryTx(`
      IF NOT EXISTS (SELECT 1 FROM wf.SalesOrderLineExt WITH (UPDLOCK, HOLDLOCK) WHERE SOID = @soid AND ListNo = @listNo)
        INSERT INTO wf.SalesOrderLineExt (${lineCols.map(c => c[0]).join(', ')})
        VALUES (${lineCols.map(c => '@' + c[1]).join(', ')});
    `, lineInputs);
  }

  // 2.5 Validate/deduct catalog giveaway lines (1005) on auto-promotion.
  //     Because the booking is already physically weighed/approved in WinSpeed,
  //     never silently drop the deduction: quarantine any excess + record a
  //     MANUAL_REVIEW GIVEAWAY_IC_OVER_QUOTA incident so RemainingQty stays >= 0.
  const promoteGwLines = sortedLines.filter(l => Boolean(l.IsGiveaway));
  if (promoteGwLines.length > 0) {
    const {
      acquireGiveawayLocksTx,
      classifyGiveawayCatalogGood,
      checkGiveawayQuota,
      linePieces,
      currentBuddhistYear,
    } = require('./giveaway-quota');
    const { matchGiveawayItem, findMatchingQuota } = require('./giveaway-matcher');
    const { recordIncidentTx, ORIGIN_SOURCES } = require('./rule-incidents');
    const recIncFn = deps.recordIncidentTx || recordIncidentTx;

    const catalogGwLines = [];
    for (const gl of promoteGwLines) {
      const gid = gl.GoodId != null ? String(gl.GoodId) : null;
      if (!gid) continue;
      const cat = await classifyGiveawayCatalogGood(queryTx, gid);
      if (cat.found && (!cat.isCatalogGiveaway || cat.isBagGiveaway)) continue;
      catalogGwLines.push(gl);
    }

    if (catalogGwLines.length > 0) {
      const gwGoodIds = catalogGwLines.map(l => String(l.GoodId));
      await acquireGiveawayLocksTx(queryTx, { goodIds: gwGoodIds });

      const targetSalesUserId = toSafePositiveInt(so.SalesUserId || traceStamp.userId);
      const periodYear = currentBuddhistYear(now);
      const hasWdGoodCol = Boolean((await queryTx(`SELECT COL_LENGTH('wf.GiveawayWithdrawal', 'GoodId') AS Len`))?.recordset?.[0]?.Len);
      const hasWdIssueDateCol = Boolean((await queryTx(`SELECT COL_LENGTH('wf.GiveawayWithdrawal', 'IssueDate') AS Len`))?.recordset?.[0]?.Len);
      const hasWdQuarantineCol = Boolean((await queryTx(`SELECT COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantinedQty') AS Len`))?.recordset?.[0]?.Len);

      let regRow = targetSalesUserId
        ? (await queryTx(
            `SELECT TOP 1 Region, EmpId, EmpCode FROM wf.GiveawayBudget WHERE SalesUserId=@su AND PeriodYear=@y`,
            { su: { type: sql.Int, value: targetSalesUserId }, y: { type: sql.Int, value: periodYear } }
          ))?.recordset?.[0]
        : null;
      if (!regRow && targetSalesUserId) {
        try {
          const uRow = (await queryTx(`
            SELECT TOP 1 u.EmpId, e.EmpCode, sr.RegionName AS Region
            FROM wf.AppUser u WITH (NOLOCK)
            LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = u.EmpId
            OUTER APPLY (
              SELECT TOP 1 x.RegionCode FROM wf.UserSaleArea x
              WHERE x.UserId = u.Id ORDER BY x.IsPrimary DESC, x.Id ASC
            ) ua
            LEFT JOIN wf.SaleRegion sr ON sr.RegionCode = ua.RegionCode
            WHERE u.Id = @su
          `, { su: { type: sql.Int, value: targetSalesUserId } }))?.recordset?.[0];
          if (uRow) {
            regRow = {
              Region: uRow.Region || 'ส่วนกลาง',
              EmpId: uRow.EmpId != null ? String(uRow.EmpId) : null,
              EmpCode: uRow.EmpCode || null,
            };
          }
        } catch { /* fallback below */ }
      }
      if (!regRow) regRow = { Region: 'ส่วนกลาง', EmpId: null, EmpCode: null };

      const budgetRows = (await queryTx(
        `SELECT * FROM wf.GiveawayBudget WHERE Region=@rg AND PeriodYear=@y`,
        { rg: { type: sql.NVarChar(60), value: regRow.Region }, y: { type: sql.Int, value: periodYear } }
      ))?.recordset || [];
      const userSpecific = targetSalesUserId
        ? budgetRows.filter(r => Number(r.SalesUserId) === targetSalesUserId)
        : [];
      const budgetPool = userSpecific.length > 0
        ? [...userSpecific, ...budgetRows.filter(r => r.SalesUserId == null)]
        : budgetRows;

      for (const gl of catalogGwLines) {
        const goodId = String(gl.GoodId);
        const rawQty = linePieces(gl);
        if (rawQty <= 0) continue;

        const qCheck = await checkGiveawayQuota({
          queryFn: queryTx,
          salesUserId: targetSalesUserId,
          periodYear,
          excludeSoId: id,
          lines: [{ isGiveaway: true, goodId, goodName: gl.GoodName, pieceQty: rawQty }],
        });

        let quarantinedQty = 0;
        if (!qCheck.ok) {
          const p = qCheck.problems[0] || {};
          const avail = Math.max(0, Number(p.available || 0));
          quarantinedQty = Math.max(0, rawQty - Math.min(rawQty, avail));
          if (quarantinedQty === 0) quarantinedQty = rawQty;
        }
        const deductedQty = Math.max(0, rawQty - quarantinedQty);

        const matched = matchGiveawayItem({ goodId, goodName: gl.GoodName });
        const budgetLine = findMatchingQuota({ goodId, goodName: gl.GoodName }, budgetPool);
        if (budgetLine) {
          matched.brand = budgetLine.Brand;
          matched.itemName = budgetLine.ItemName;
        }

        let incidentId = null;
        if (quarantinedQty > 0) {
          const incRes = await recIncFn(tx, {
            key: `GIVEAWAY_IC_OVER_QUOTA:PROMOTE:${newSoidStr}:${goodId}`,
            type: 'GIVEAWAY_IC_OVER_QUOTA',
            soid: reservedSoid,
            docuNo: resolvedDocuNo,
            detail: `บิล ${resolvedDocuNo} (auto-promote จากร่าง #${id}) ของแถม ${gl.GoodCode || goodId} ${gl.GoodName || ''} จำนวน ${rawQty} ชิ้น — เกินโควต้า ตัดจริง ${deductedQty} ชิ้น พักยอดรอตรวจ ${quarantinedQty} ชิ้น`,
            occurredAt: now,
            originSource: ORIGIN_SOURCES?.SALE_APP_UNCONFIRMED_DRAFT || 'SALE_APP_UNCONFIRMED_DRAFT',
          });
          incidentId = toSafePositiveInt(incRes?.incidentId ?? incRes?.Id ?? incRes?.id);
        }

        if (hasWdGoodCol && hasWdIssueDateCol) {
          const wdInputs = {
            su: { type: sql.Int, value: targetSalesUserId },
            ei: { type: sql.NVarChar(20), value: regRow.EmpId || null },
            ec: { type: sql.NVarChar(20), value: regRow.EmpCode || null },
            rg: { type: sql.NVarChar(60), value: regRow.Region },
            y: { type: sql.Int, value: periodYear },
            mo: { type: sql.Int, value: now.getMonth() + 1 },
            br: { type: sql.NVarChar(50), value: matched.brand },
            it: { type: sql.NVarChar(100), value: matched.itemName },
            gid: { type: sql.VarChar(50), value: goodId },
            gc: { type: sql.NVarChar(50), value: budgetLine?.GoodCode ?? gl.GoodCode ?? null },
            gn: { type: sql.NVarChar(200), value: budgetLine?.GoodName ?? gl.GoodName ?? null },
            qy: { type: sql.Decimal(12, 2), value: rawQty },
            cu: { type: sql.NVarChar(20), value: so.CustId ? String(so.CustId) : null },
            so: { type: sql.Int, value: reservedSoid },
            nt: { type: sql.NVarChar(300), value: `ตัดโควต้าอัตโนมัติจากบิล ${resolvedDocuNo}` },
          };
          if (hasWdQuarantineCol) {
            wdInputs.qqty = { type: sql.Decimal(12, 2), value: quarantinedQty };
            wdInputs.qstatus = { type: sql.NVarChar(24), value: quarantinedQty > 0 ? 'PENDING' : null };
            wdInputs.qinc = { type: sql.Int, value: incidentId };
            await queryTx(`
              INSERT INTO wf.GiveawayWithdrawal (SalesUserId, EmpId, EmpCode, Region, PeriodYear, IssueMonth, IssueDate, Brand, ItemName, GoodId, GoodCode, GoodName, Qty, CustId, SoId, Note, Source, ReconciledStatus, QuarantinedQty, QuarantineStatus, QuarantineIncidentId)
              VALUES (@su, @ei, @ec, @rg, @y, @mo, CONVERT(DATE, DATEADD(hour, 7, GETUTCDATE())), @br, @it, @gid, @gc, @gn, @qy, @cu, @so, @nt, 'APP', N'UNMATCHED', @qqty, @qstatus, @qinc)
            `, wdInputs);
          } else {
            await queryTx(`
              INSERT INTO wf.GiveawayWithdrawal (SalesUserId, EmpId, EmpCode, Region, PeriodYear, IssueMonth, IssueDate, Brand, ItemName, GoodId, GoodCode, GoodName, Qty, CustId, SoId, Note, Source, ReconciledStatus)
              VALUES (@su, @ei, @ec, @rg, @y, @mo, CONVERT(DATE, DATEADD(hour, 7, GETUTCDATE())), @br, @it, @gid, @gc, @gn, @qy, @cu, @so, @nt, 'APP', N'UNMATCHED')
            `, wdInputs);
          }
        }
      }
    }
  }

  // 3. Carry over wf.CouponReservation (CarrierSoId, CarrierDocuNo, LineNum, ExpiresAt=NULL)
  for (const { resId, listNo } of couponLineNoMap) {
    await queryTx(`
      UPDATE wf.CouponReservation
      SET LineNum = @listNo,
          UpdatedAt = GETUTCDATE()
      WHERE Id = @resId
        AND CarrierSoId = @oldSoId
    `, {
      resId: { type: sql.Int, value: resId },
      listNo: { type: sql.Int, value: listNo },
      oldSoId: { type: sql.VarChar(50), value: oldSoIdStr },
    });
  }
  await queryTx(`
    UPDATE wf.CouponReservation
    SET CarrierSoId = @newSoid,
        CarrierDocuNo = @docuNo,
        ExpiresAt = NULL,
        UpdatedAt = GETUTCDATE()
    WHERE CarrierSoId = @oldSoId
  `, {
    newSoid: { type: sql.VarChar(50), value: newSoidStr },
    docuNo: { type: sql.VarChar(50), value: resolvedDocuNo.slice(0, 50) },
    oldSoId: { type: sql.VarChar(50), value: oldSoIdStr },
  });

  // 4. Carry over wf.PaperCopy
  await queryTx(`
    UPDATE wf.PaperCopy
    SET SoId = @newSoid,
        WfRef = COALESCE(WfRef, @docuNo),
        UpdatedAt = GETUTCDATE()
    WHERE SoId = @oldSoId
  `, {
    newSoid: { type: sql.NVarChar(50), value: newSoidStr },
    docuNo: { type: sql.NVarChar(30), value: resolvedDocuNo.slice(0, 30) },
    oldSoId: { type: sql.NVarChar(50), value: oldSoIdStr },
  });

  // 5. Delete wf.SalesOrderLine and wf.SalesOrder (strictly wf.* only)
  await queryTx(`DELETE FROM wf.SalesOrderLine WHERE SoId = @id`, { id: { type: sql.Int, value: id } });
  await queryTx(`DELETE FROM wf.SalesOrder WHERE Id = @id`, { id: { type: sql.Int, value: id } });

  // 6. Promote parent wf.SalesTrip to CONFIRMED if no remaining DRAFT bills exist on that trip
  const tripId = so.TripId != null ? Number(so.TripId) : null;
  if (tripId && Number.isSafeInteger(tripId) && tripId > 0) {
    await queryTx(`
      UPDATE wf.SalesTrip
      SET Status = 'CONFIRMED',
          UpdatedAt = GETUTCDATE()
      WHERE TripId = @tripId
        AND Status = 'DRAFT'
        AND NOT EXISTS (
          SELECT 1 FROM wf.SalesOrder WITH (UPDLOCK, HOLDLOCK)
          WHERE TripId = @tripId AND Status = 'DRAFT'
        )
    `, { tripId: { type: sql.Int, value: tripId } });
  }

  // 7. Write wf.SalesOrderAudit (resolve valid NOT NULL AppUser.Id) & wf.ChangeEvent
  const noteParts = [
    `auto-promoted from DraftId=${id}`,
    `reason=${state.reasonCode}`,
    state.wghdMoveBill ? `wghdMoveBill=${state.wghdMoveBill}` : null,
    state.appvDocuNo ? `appvDocuNo=${state.appvDocuNo}` : null,
  ].filter(Boolean);
  const auditNote = noteParts.join(' · ').slice(0, 500);

  let auditUid = toSafePositiveInt(traceStamp.userId || so.UpdatedBy || so.EnteredByUserId || so.SalesUserId);
  if (!auditUid) {
    const fallbackAdmin = (await queryTx(
      `SELECT TOP 1 Id FROM wf.AppUser WITH (NOLOCK) WHERE Role = 'ADMIN' ORDER BY Id`
    ))?.recordset?.[0];
    auditUid = toSafePositiveInt(fallbackAdmin?.Id);
  }
  if (auditUid) {
    const auditInputs = {
      soId: { type: sql.VarChar(50), value: newSoidStr },
      userId: { type: sql.Int, value: auditUid },
      action: { type: sql.NVarChar(50), value: 'AUTO_PROMOTED_FROM_WINSPEED' },
      fromStatus: { type: sql.NVarChar(20), value: 'DRAFT' },
      toStatus: { type: sql.NVarChar(20), value: 'CONFIRMED' },
      note: { type: sql.NVarChar(500), value: auditNote },
      ip: { type: sql.NVarChar(45), value: ip ? String(ip).slice(0, 45) : null },
    };
    if (auditHasActorUserId) {
      auditInputs.actorUserId = { type: sql.Int, value: traceStamp.actorUserId ?? auditUid };
      await queryTx(`
        INSERT INTO wf.SalesOrderAudit (SoId, UserId, Action, FromStatus, ToStatus, Note, IpAddress, ActorUserId)
        VALUES (@soId, @userId, @action, @fromStatus, @toStatus, @note, @ip, @actorUserId)
      `, auditInputs);
    } else {
      await queryTx(`
        INSERT INTO wf.SalesOrderAudit (SoId, UserId, Action, FromStatus, ToStatus, Note, IpAddress)
        VALUES (@soId, @userId, @action, @fromStatus, @toStatus, @note, @ip)
      `, auditInputs);
    }
  }

  const logEvent = deps.logChangeEvent || require('./policy-contract').logChangeEvent;
  await logEvent(tx, {
    entityType: 'SALES_ORDER',
    entityId: newSoidStr,
    action: 'AUTO_PROMOTED_FROM_WINSPEED',
    beforeJson: {
      draftId: id,
      wfRef: so.WfRef,
      status: 'DRAFT',
      reservedSoid,
      tripId,
    },
    afterJson: {
      soid: newSoidStr,
      docuNo: resolvedDocuNo,
      status: 'CONFIRMED',
      tripId,
      reasonCode: state.reasonCode,
      wghdStatus: state.wghdStatus,
      wghdMoveBill: state.wghdMoveBill,
      appvFlag: state.appvFlag,
      appvDocuNo: state.appvDocuNo,
      has104: state.has104,
    },
    reasonCode: state.reasonCode,
    reasonText: auditNote,
    userId: String(traceStamp.userId || 'SYSTEM'),
    ipAddress: ip || null,
  });

  // Auto-AI on draft promote: ONLY when booking is still unapproved & open in WinSpeed (AppvFlag<>'Y', DocuStatus='N').
  // Strictly read-only price compliance check first; block Auto-AI and log price incidents if any breach exists.
  let autoAiOutcome = null;
  if (state.appvFlag !== 'Y' && state.docuStatus === 'N') {
    const readAutoAiEnabled = deps.isAutoAiOnPromoteEnabled || (async () => {
      try {
        const raw = await require('./policy-contract').getSettingValue('AUTO_AI_ON_DRAFT_PROMOTE_ENABLED');
        return String(raw ?? 'true').trim().toLowerCase() !== 'false';
      } catch {
        return true;
      }
    });
    const autoAiEnabled = Boolean(await readAutoAiEnabled());
    const readLimitsFn = deps.readDiscountLimits || (async () => {
      try {
        return await require('./price-authority').readDiscountLimits();
      } catch {
        return { standard: 200, max: 300, step: 100 };
      }
    });
    const limits = await readLimitsFn();
    const compliance = await evaluateDraftPriceCompliance(queryTx, reservedSoid, limits);

    if (compliance.violations.length > 0) {
      const { recordIncidentTx, ORIGIN_SOURCES } = require('./rule-incidents');
      const recFn = deps.recordIncidentTx || recordIncidentTx;
      const prefix = '[ร่าง Sale-App ไม่กดยืนยัน — หลุดด่านอนุมัติราคา] ';
      for (const v of compliance.violations) {
        await recFn(tx, {
          key: v.key,
          type: v.type,
          soid: reservedSoid,
          docuNo: resolvedDocuNo,
          detail: `${prefix}${v.detail}`,
          occurredAt: v.occurredAt || now,
          originSource: ORIGIN_SOURCES.SALE_APP_UNCONFIRMED_DRAFT,
        });
      }
      await logEvent(tx, {
        entityType: 'SALES_ORDER',
        entityId: newSoidStr,
        action: 'AUTO_AI_BLOCKED_PRICE_VIOLATION',
        beforeJson: { appvFlag: state.appvFlag, docuStatus: state.docuStatus },
        afterJson: {
          blocked: true,
          violationCount: compliance.violations.length,
          violationTypes: [...new Set(compliance.violations.map(v => v.type))],
        },
        reasonCode: 'PRICE_VIOLATION_BLOCKED_AUTO_AI',
        reasonText: `Blocked Auto-AI on promoted draft ${id} (${resolvedDocuNo}): ${compliance.violations.length} price violation(s)`,
        userId: String(traceStamp.userId || 'SYSTEM'),
        ipAddress: ip || null,
      });
      autoAiOutcome = { issued: false, blocked: true, violationCount: compliance.violations.length };
    } else if (autoAiEnabled) {
      let isNativeTarget = false;
      if (typeof deps.isNativeTarget === 'function') {
        isNativeTarget = Number(await deps.isNativeTarget()) === 1;
      } else {
        try {
          const tgtRes = await queryTx(`SELECT wf.fn_IsNativeDocumentTarget() AS IsTarget`);
          const tgtRow = (Array.isArray(tgtRes) ? tgtRes[0] : tgtRes?.recordset?.[0]) || null;
          isNativeTarget = Number(tgtRow?.IsTarget || 0) === 1;
        } catch {
          isNativeTarget = false;
        }
      }
      if (isNativeTarget) {
        let savepointCreated = false;
        try {
          await queryTx(`SAVE TRANSACTION sp_auto_ai_promote`);
          savepointCreated = true;
          const aiReq = tx.request();
          aiReq.input('SOID', sql.Int, reservedSoid);
          aiReq.input('UserId', sql.Int, auditUid || 0);
          aiReq.input('AuditUser', sql.NVarChar(100), user?.username ? String(user.username).slice(0, 100) : 'auto-promote');
          aiReq.output('AiNo', sql.VarChar(30));
          const aiRes = await aiReq.execute('wf.usp_AutoIssueBookingAI');
          const issuedAiNo = trimStr(aiRes?.output?.AiNo || aiRes?.recordset?.[0]?.AiNo) || null;
          await logEvent(tx, {
            entityType: 'SALES_ORDER',
            entityId: newSoidStr,
            action: 'AUTO_AI_ON_DRAFT_PROMOTE',
            beforeJson: { appvFlag: state.appvFlag, docuStatus: state.docuStatus },
            afterJson: { issued: Boolean(issuedAiNo), aiNo: issuedAiNo },
            reasonCode: 'AUTO_AI_ON_DRAFT_PROMOTE',
            reasonText: `Auto-issued AI (${issuedAiNo || '-'}) for compliant promoted draft ${id}`,
            userId: String(traceStamp.userId || 'SYSTEM'),
            ipAddress: ip || null,
          });
          autoAiOutcome = { issued: Boolean(issuedAiNo), aiNo: issuedAiNo, blocked: false };
        } catch (aiErr) {
          if (savepointCreated) {
            try {
              await queryTx(`IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION sp_auto_ai_promote`);
            } catch { /* ignore savepoint rollback error */ }
          }
          (deps.logger || console).warn(`[draft-auto-promote] Auto-AI failed for SOID ${reservedSoid} (non-fatal):`, aiErr?.message || aiErr);
          autoAiOutcome = { issued: false, blocked: false, error: String(aiErr?.message || aiErr) };
        }
      }
    }
  }

  return {
    promoted: true,
    draftId: id,
    soid: newSoidStr,
    docuNo: resolvedDocuNo,
    tripId,
    reasonCode: state.reasonCode,
    wghdMoveBill: state.wghdMoveBill,
    autoAi: autoAiOutcome,
  };
}

/**
 * Sweeps drifted wf.SalesOrder DRAFT rows whose ReservedSOID has already been
 * weighed in Truckscale or approved/issued in WinSpeed, promoting each in its own tx.
 */
async function sweepDriftedDrafts({ limit = 100, db = defaultDb, deps = {} } = {}) {
  const cap = Math.min(500, Math.max(1, Number(limit) || 100));
  const queryFn = deps.wfQuery || makeDefaultQuery(db);
  const txFn = deps.wfTransaction || db.wfTransaction;

  const hasReservedCol = await (deps.hasColumn || hasColumn)(queryFn, 'wf.SalesOrder', 'ReservedSOID');
  if (!hasReservedCol) {
    return { scanned: 0, promoted: 0, skipped: 0, failed: 0, results: [] };
  }

  // Fetch small wf.SalesOrder draft set (~tens of rows) and inspect each sequentially
  // via the fast 3-step SARGable inspectReservedNativeState (avoids heavy cross-table SQL joins).
  const candidateRows = (await queryFn(`
    SELECT TOP (${cap}) o.Id AS DraftId, o.ReservedSOID
    FROM wf.SalesOrder o WITH (NOLOCK)
    WHERE o.Status = 'DRAFT'
      AND o.ReservedSOID IS NOT NULL
    ORDER BY o.Id ASC
  `))?.recordset || [];

  let promoted = 0;
  let skipped = 0;
  let failed = 0;
  const results = [];

  for (const row of candidateRows) {
    const draftId = toSafePositiveInt(row.DraftId);
    const reservedSoid = toSafePositiveInt(row.ReservedSOID);
    if (!draftId || !reservedSoid) continue;
    try {
      const nativeState = await inspectReservedNativeState(queryFn, reservedSoid);
      if (!nativeState?.isDrifted) {
        skipped += 1;
        continue;
      }
      const outcome = await txFn(
        async (tx) => promoteDriftedDraftInTx({ tx, draftId, user: null, ip: null, nativeState, deps }),
        { isolationLevel: sql.ISOLATION_LEVEL.READ_COMMITTED }
      );
      if (outcome?.promoted) {
        promoted += 1;
        results.push(outcome);
      } else {
        skipped += 1;
      }
    } catch (err) {
      failed += 1;
      (deps.logger || console).error(`[draft-auto-promote] draft ${draftId} failed:`, err?.code || err?.message || err);
    }
  }

  if (promoted > 0) {
    try {
      (deps.invalidatePapertrail || (() => require('../routes/papertrail').invalidateBoardCache?.()))();
    } catch { /* non-fatal */ }
    try {
      (deps.invalidateTrips || (() => require('../routes/trips').invalidateBoardCache?.()))();
    } catch { /* non-fatal */ }
    try {
      const broadcastFn = deps.broadcast || require('./socket').broadcast;
      broadcastFn('so_updated', { source: 'draft_auto_promote', promotedCount: promoted });
    } catch { /* non-fatal */ }
  }

  return {
    scanned: candidateRows.length,
    promoted,
    skipped,
    failed,
    results,
  };
}

/**
 * Strictly READ-ONLY check of a native 103 booking's lines (dbo.SODT where GoodPrice2 > 0)
 * against dbo.EMSetPriceHD/DT matching rule-incidents.js priority & tie rule.
 * Zero-price / cut-ticket lines pass automatically.
 */
async function evaluateDraftPriceCompliance(queryTx, reservedSOID, limits = { standard: 200, max: 300, step: 100 }) {
  const soid = toSafePositiveInt(reservedSOID);
  if (!soid || typeof queryTx !== 'function') return { checked: false, violations: [] };
  const standard = Number(limits?.standard ?? 200);
  const max = Number(limits?.max ?? 300);
  const step = Math.max(1, Math.trunc(Number(limits?.step) || 100));

  const res = await queryTx(`
    SELECT h.SOID, RTRIM(ISNULL(h.DocuNo, '')) AS DocuNo, h.DocuDate, d.ListNo, d.GoodID,
           CAST(d.GoodPrice2 AS decimal(18,2)) AS Price,
           CAST(d.GoodQty2 AS decimal(18,3)) AS Qty,
           bp.BasePrice, bp.CustomerPrice, bp.Ties
    FROM dbo.SOHD h WITH (NOLOCK)
    JOIN dbo.SODT d WITH (NOLOCK) ON d.SOID = h.SOID AND d.DocuType = 103
    OUTER APPLY (
      SELECT TOP 1 CAST(dt.GoodPriceNet AS decimal(18,2)) AS BasePrice,
             CASE WHEN hd.CustID IS NULL THEN 0 ELSE 1 END AS CustomerPrice,
             (SELECT COUNT(*) FROM dbo.EMSetPriceHD h2 WITH (NOLOCK)
                JOIN dbo.EMSetPriceDT d2 WITH (NOLOCK) ON d2.SetPriceID = h2.SetPriceID
               WHERE ((hd.CustID IS NULL AND h2.CustID IS NULL) OR h2.CustID = hd.CustID)
                 AND d2.ListID = d.GoodID AND d2.GoodPriceNet > 0 AND h2.BeginDate = hd.BeginDate
                 AND (h2.EndDate IS NULL OR h2.EndDate >= h.DocuDate)) AS Ties
      FROM dbo.EMSetPriceHD hd WITH (NOLOCK)
      JOIN dbo.EMSetPriceDT dt WITH (NOLOCK) ON dt.SetPriceID = hd.SetPriceID
      WHERE (hd.CustID IS NULL OR hd.CustID = h.CustID)
        AND dt.ListID = d.GoodID
        AND dt.GoodPriceNet > 0
        AND hd.BeginDate <= h.DocuDate
        AND (hd.EndDate IS NULL OR hd.EndDate >= h.DocuDate)
      ORDER BY CASE WHEN hd.CustID = h.CustID THEN 0 ELSE 1 END,
               hd.BeginDate DESC,
               dt.SetPriceID DESC,
               dt.ListNo ASC
    ) bp
    WHERE h.SOID = @soid
      AND h.DocuType = 103
      AND ISNULL(h.DocuStatus, '') <> 'C'
      AND d.GoodPrice2 > 0
    ORDER BY d.ListNo
  `, { soid: { type: sql.Int, value: soid } });

  const rows = Array.isArray(res) ? res : (res?.recordset || []);
  if (!rows.length) return { checked: false, violations: [] };

  const fmtBaht = n => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtTons = n => Number(n).toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
  const { localToUtc } = require('./rule-incidents');
  const violations = [];

  for (const r of rows) {
    const price = Number(r.Price);
    const qty = Number(r.Qty);
    if (!(price > 0) || r.BasePrice == null || Number(r.Ties) !== 1) continue;
    const basePrice = Number(r.BasePrice);
    const diff = Math.round((basePrice - price) * 100) / 100;
    const priceName = Number(r.CustomerPrice) === 1 ? 'ราคาประกาศของลูกค้า' : 'ราคากลาง';
    const occurredAt = r.DocuDate ? localToUtc(r.DocuDate) : new Date();
    const docuNo = trimStr(r.DocuNo) || String(soid);

    if (Math.round(diff * 100) % (step * 100) !== 0) {
      violations.push({
        key: `BOOKING_PRICE_OFF_STEP:${soid}:${r.ListNo}`,
        type: 'BOOKING_PRICE_OFF_STEP',
        soid,
        docuNo,
        listNo: Number(r.ListNo),
        goodId: r.GoodID,
        price,
        qty,
        basePrice,
        diff,
        occurredAt,
        detail: `บรรทัด ${r.ListNo}: ${priceName} ${fmtBaht(basePrice)} ขาย ${fmtBaht(price)} บาท/ตัน ต่างกัน ${fmtBaht(Math.abs(diff))} บาท/ตัน ไม่ลง step ${step} บาท/ตัน · ${fmtTons(qty)} ตัน`,
      });
    }
    if (diff > standard) {
      const type = diff > max ? 'BOOKING_PRICE_OVER_MAX' : 'BOOKING_PRICE_NEEDS_APPROVAL';
      violations.push({
        key: `${type}:${soid}:${r.ListNo}`,
        type,
        soid,
        docuNo,
        listNo: Number(r.ListNo),
        goodId: r.GoodID,
        price,
        qty,
        basePrice,
        diff,
        occurredAt,
        detail: `บรรทัด ${r.ListNo}: ${priceName} ${fmtBaht(basePrice)} ขาย ${fmtBaht(price)} บาท/ตัน ต่ำกว่า ${fmtBaht(diff)} บาท/ตัน ${fmtTons(qty)} ตัน · เกณฑ์ ${standard}/${max} บาท/ตัน`,
      });
    }
  }

  return { checked: true, violations };
}

module.exports = {
  DRAFT_DRIFTED_ERROR_CODE,
  DRAFT_DRIFTED_MESSAGE,
  inspectReservedNativeState,
  evaluateDraftPriceCompliance,
  promoteDriftedDraftInTx,
  sweepDriftedDrafts,
};
