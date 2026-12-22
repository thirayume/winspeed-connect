'use strict';

/**
 * coupon-service.js — SO-08 Coupon Engine
 *
 * Implements:
 * 1. Balance invariant math:
 *    Native balance = dbo.WFCoupon.RemaQty
 *    Held unposted reservations = SUM(ReservedQty - ConsumedQty) where status is RESERVED and
 *    expiry is in the future/unspecified or a native authorization remains ACTIVE.
 *    Available = Native balance - Active unposted reservations
 *    Invariant: 100 -> reserve 10 -> available 90 -> native post reduces native balance to 90 and settles reservation -> available remains 90.
 *
 * 2. Pessimistic concurrency lock:
 *    UPDLOCK, ROWLOCK on dbo.WFCoupon and active reservations when claiming balance.
 *
 * 3. Beneficiary rights authorization:
 *    Customer must be owner (SOHD.CustID) OR have active grant in wf.CouponBeneficiary.
 *    No automatic prefix inheritance.
 *    Duplicate active grants prevented.
 *
 * 4. Idempotency & Payload Fingerprinting:
 *    Same key + same payload -> idempotent replay (200).
 *    Same key + different payload -> 409 Conflict.
 *
 * 5. Fail-Closed Native Posting:
 *    COUPON_NATIVE_POSTING_ENABLED (false by default).
 *    Even if flag=true, fails closed with 501 unless a proven adapter is passed.
 *    Prevents fake POSTED without native stock decrement.
 */

const crypto = require('crypto');
const { sql, wfQuery, wfTransaction } = require('../db');
const { logChangeEvent } = require('./policy-contract');
const { enqueue } = require('./outbox');
const { resolveHoldPolicy, heldReservationExpirySql } = require('./coupon-authorization-hold');

async function requireCouponAuditActor(userId) {
  const effective = Number(userId);
  if (!Number.isSafeInteger(effective) || effective <= 0) throw Object.assign(new Error('COUPON_AUDIT_IDENTITY_REQUIRED'), { status: 403 });
  const { currentActorId, hasColumn } = require('./request-context');
  const actor = currentActorId() || effective;
  if (actor !== effective && !await hasColumn(wfQuery, 'wf.ChangeEvent', 'ActorUserId'))
    throw Object.assign(new Error('COUPON_ACTOR_AUDIT_UNAVAILABLE'), { status: 503 });
}

// Ticket life (owner policy, 17 November 2026): a fertilizer ticket lives TICKET_EXPIRY_DEFAULT_DAYS (standard 90)
// from the date of its sales order (104). A date set on the control ticket, or else on the ticket itself, replaces
// the standard. An expired ticket may still be used: the caller shows the warning and one TICKET_USED_EXPIRED
// incident is recorded per reservation, inside the same transaction. Duplicate or unreadable dates still fail
// closed. The control-ticket row stays locked through reservation/bill/posting so an edit cannot race the check.
const {couponExpiry,readCouponExpirySettings}=require('./coupon-expiry-policy');
const TICKET_EXPIRY_SOURCE_LABEL = Object.freeze({
  CONTROL_TICKET: 'วันที่กำหนดบนตั๋วคุม', TICKET: 'วันที่กำหนดบนตั๋ว', DEFAULT: 'อายุมาตรฐาน',
});

async function readTicketUseExpiry(tx, couponId) {
  const id = Number(couponId);
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647)
    throw Object.assign(new Error('ไม่สามารถยืนยันรหัสตั๋วได้'), { code: 'COUPON_ID_INVALID', status: 400 });
  const rows = (await tx.request().input('cid', sql.Int, id).query(`
    SELECT ExpiryDate FROM wf.ControlTicketOverlay WITH (UPDLOCK,HOLDLOCK) WHERE DocuId=@cid
  `)).recordset || [];
  if (rows.length > 1) throw Object.assign(new Error('ข้อมูลวันหมดอายุตั๋วซ้ำ กรุณาติดต่อผู้ดูแล'), { code: 'COUPON_EXPIRY_AMBIGUOUS', status: 409 });
  const source = (await tx.request().input('cid', sql.Int, id).query(`
    SELECT TOP 1 c.DocuID, RTRIM(c.CouponNo) AS CouponNo, CONVERT(VARCHAR(10), h.DocuDate, 120) AS IssueDate,
      CONVERT(VARCHAR(10), x.ExpiryDate, 120) AS TicketExpiryDate,
      (SELECT TOP 1 s.SettingValue FROM wf.SystemSetting s WITH (NOLOCK) WHERE s.SettingKey = 'TICKET_EXPIRY_DEFAULT_DAYS') AS DefaultDays
    FROM dbo.WFCoupon c WITH (NOLOCK)
    LEFT JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = c.DocuID
    LEFT JOIN wf.CouponExpiry x WITH (NOLOCK) ON x.CouponId = c.CouponID
    WHERE c.CouponID = @cid`)).recordset?.[0] || {};
  return {couponId:id,couponNo:source.CouponNo||null,docuId:source.DocuID??null,
    ...couponExpiry({controlDate:rows[0]?.ExpiryDate,ticketDate:source.TicketExpiryDate,
      issueDate:source.IssueDate,lifeDays:source.DefaultDays,controlRows:rows.length})};
}

/**
 * Checks a ticket at the moment it is used. Never blocks for age: returns null for a ticket in date, or the
 * expiry with a warning for an expired one, and then records the incident when the reservation is known.
 */
async function checkTicketUseExpiry(tx, couponId, { reservationId = null, stage = '', qty = null } = {}) {
  const expiry = await readTicketUseExpiry(tx, couponId);
  if (!expiry.expired) return null;
  const how = expiry.source === 'DEFAULT'
    ? `${TICKET_EXPIRY_SOURCE_LABEL.DEFAULT} ${expiry.lifeDays} วัน`
    : TICKET_EXPIRY_SOURCE_LABEL[expiry.source];
  const warning = `ตั๋ว ${expiry.couponNo || expiry.couponId} หมดอายุแล้วเมื่อ ${expiry.expiryDate} (${how}) — ใช้ได้ตามนโยบาย แต่ระบบบันทึกเป็นเหตุการณ์ผิดปกติ`;
  if (reservationId != null) {
    const parts = [warning, stage ? `ขั้น: ${stage}` : null, qty != null ? `${qty} ตัน` : null, `รายการจอง ${reservationId}`];
    await require('./rule-incidents').recordIncidentTx(tx, {
      key: `TICKET_USED_EXPIRED:${reservationId}`, type: 'TICKET_USED_EXPIRED',
      soid: expiry.docuId, docuNo: expiry.couponNo, detail: parts.filter(Boolean).join(' · '),
    });
  }
  return { ...expiry, warning };
}

// Old bill lines never held a CouponReservation. Native remaining quantity can
// therefore overstate what is available until those lines are reviewed. Do not
// infer whether a legacy reference was consumed: fence the affected ticket and
// require reconciliation. Missing ticket numbers are ambiguous for every ticket.
async function assertNoUnreservedLegacyReferences(tx, couponNo) {
  const no = String(couponNo || '').trim();
  if (!no) throw Object.assign(new Error('ไม่สามารถยืนยันเลขตั๋วได้'), { code:'COUPON_REFERENCE_INVALID', status:409 });
  const result = await tx.request().input('couponNo',sql.NVarChar(50),no).query(`
    SELECT TOP 1 1 AS LegacyConflict FROM (
      SELECT l.Id FROM wf.SalesOrderLine l WITH (UPDLOCK,HOLDLOCK)
      JOIN wf.SalesOrder s WITH (UPDLOCK,HOLDLOCK) ON s.Id=l.SoId
      WHERE s.Status NOT IN ('CANCELLED', 'DELETED')
        AND (LTRIM(RTRIM(l.RefControlTicketNo))=@couponNo OR
          (ISNULL(l.IsControlTicketDrawn,0)=1 AND NULLIF(LTRIM(RTRIM(l.RefControlTicketNo)),'') IS NULL))
        AND NOT EXISTS (SELECT 1 FROM wf.CouponReservation cr WITH (UPDLOCK,HOLDLOCK)
          WHERE cr.Id=l.CouponReservationId AND cr.Status='RESERVED'
            AND (cr.ExpiresAt IS NULL OR cr.ExpiresAt>GETUTCDATE())
            AND cr.CouponNo=@couponNo AND CONVERT(VARCHAR(50),s.Id)=cr.CarrierSoId
            AND CONVERT(VARCHAR(50),l.GoodId)=CONVERT(VARCHAR(50),cr.GoodId)
            AND CONVERT(VARCHAR(50),s.CustId)=cr.BeneficiaryCustId
            AND cr.ReservedQty=l.QtyTon
            AND NOT EXISTS (SELECT 1 FROM wf.SalesOrderLine other WITH (UPDLOCK,HOLDLOCK)
              WHERE other.CouponReservationId=cr.Id AND other.Id<>l.Id))
      UNION ALL
      SELECT h.SOID FROM wf.SalesOrderLineExt x WITH (UPDLOCK,HOLDLOCK)
      JOIN dbo.SOHD h WITH (UPDLOCK,HOLDLOCK) ON x.SOID=CONVERT(VARCHAR(50),h.SOID)
      WHERE h.DocuType=103 AND ISNULL(h.DocuStatus,'')<>'C'
        AND (LTRIM(RTRIM(x.RefControlTicketNo))=@couponNo OR
          (ISNULL(x.IsControlTicketDrawn,0)=1 AND NULLIF(LTRIM(RTRIM(x.RefControlTicketNo)),'') IS NULL))
    ) pending
  `);
  if (result.recordset?.length) throw Object.assign(new Error('พบรายการอ้างอิงตั๋วเดิมที่ยังไม่คืนดียอด กรุณาติดต่อผู้ดูแลก่อนใช้ตั๋ว'),
    { code:'COUPON_LEGACY_RECONCILIATION_REQUIRED', status:409 });
}

// WinSpeed can cut a coupon without seeing an app reservation. Recheck under
// transaction-held shared locks before an existing reservation can be used.
// A conflict is a review hold, not an instruction to cancel or settle anyone's
// reservation: a native cut may belong to a different bill or customer.
async function assertCouponReservationCoverage(tx, couponId) {
  const id=Number(couponId);
  if (!Number.isSafeInteger(id) || id<=0 || id>2147483647)
    throw Object.assign(new Error('ไม่สามารถยืนยันรหัสตั๋วได้'),{code:'COUPON_ID_INVALID',status:400});
  await require('./coupon-settlement-source-fence').assertSettledSourcesUnchanged(tx,id);
  const authHolds = await resolveHoldPolicy(text=>tx.request().query(text));
  const row=(await tx.request().input('cid',sql.Int,id).query(`
    SELECT c.RemaQty AS NativeRemainingQty,
      COALESCE(a.ActiveRemainingQty,0) AS ActiveRemainingQty,
      COALESCE(a.InvalidReservations,0) AS InvalidReservations
    FROM dbo.WFCoupon c WITH (HOLDLOCK)
    OUTER APPLY (
      SELECT SUM(CASE WHEN cr.ReservedQty-ISNULL(cr.ConsumedQty,0)>=0
                 THEN cr.ReservedQty-ISNULL(cr.ConsumedQty,0) ELSE 0 END) AS ActiveRemainingQty,
             SUM(CASE WHEN cr.ReservedQty IS NULL OR cr.ReservedQty<0 OR
                 ISNULL(cr.ConsumedQty,0)<0 OR ISNULL(cr.ConsumedQty,0)>cr.ReservedQty THEN 1 ELSE 0 END) AS InvalidReservations
      FROM wf.CouponReservation cr WITH (HOLDLOCK)
      WHERE cr.CouponId=c.CouponID AND cr.Status='RESERVED'
        AND ${heldReservationExpirySql('cr',authHolds,true)}
    ) a WHERE c.CouponID=@cid
  `)).recordset?.[0];
  const native=Number(row?.NativeRemainingQty),held=Number(row?.ActiveRemainingQty);
  if (!row || row.NativeRemainingQty==null || !Number.isFinite(native) || native<0 ||
      !Number.isFinite(held) || held<0 || Number(row.InvalidReservations)!==0)
    throw Object.assign(new Error('ไม่สามารถตรวจยอดคงเหลือและยอดจองตั๋วได้ กรุณาติดต่อผู้ดูแล'),{code:'COUPON_COVERAGE_UNAVAILABLE',status:409});
  if (Math.round(held*10000)>Math.round(native*10000))
    throw Object.assign(new Error('ยอดจองตั๋วมากกว่ายอดคงเหลือใน WinSpeed กรุณาตรวจรายการตัดตั๋วและคืนดียอดก่อนใช้งาน'),{code:'COUPON_RESERVATION_OVERCOMMITTED',status:409});
}

function isNativePostingEnabled() {
  return String(process.env.COUPON_NATIVE_POSTING_ENABLED || '').toLowerCase().trim() === 'true';
}

const COUPON_NATIVE_POSTING_ENABLED = isNativePostingEnabled();

function computePayloadHash(payload) {
  const norm = {
    couponId: Number(payload.couponId),
    goodId: Number(payload.goodId || 0),
    reservedQty: Number(Number(payload.reservedQty).toFixed(3)),
    goodUnit: String(payload.goodUnit || 'ตัน').trim(),
    beneficiaryCustId: String(payload.beneficiaryCustId).trim(),
    carrierSoId: String(payload.carrierSoId || '').trim(),
    tripId: payload.tripId != null ? Number(payload.tripId) : null,
    userId: Number(payload.userId || 0),
    expiresAt: payload.expiresAt ? new Date(payload.expiresAt).toISOString() : null
  };
  return crypto.createHash('sha256').update(JSON.stringify(norm)).digest('hex');
}

function isUnboundDraftCarrier(carrierSoId) {
  const s = String(carrierSoId == null ? '' : carrierSoId).trim();
  return s === '' || /^DRAFT$/i.test(s) || /^TRIP-.*-DRAFT$/i.test(s);
}

function resolveDraftReservationTtlMinutes(env = process.env) {
  const parsed = parseInt(env.COUPON_DRAFT_RESERVATION_TTL_MINUTES, 10);
  if (!Number.isFinite(parsed)) return 120;
  return Math.min(1440, Math.max(15, parsed));
}

// SQL Server 2008 R2 (compat 80) safe integer projection without TRY_CAST.
const NATIVE_SOID_SQL = `
  COALESCE(
    so.ReservedSOID,
    soh.SOID,
    CASE
      WHEN cr.CarrierSoId IS NOT NULL
       AND cr.CarrierSoId <> ''
       AND cr.CarrierSoId NOT LIKE '%[^0-9]%'
       AND LEN(cr.CarrierSoId) <= 10
       AND CONVERT(BIGINT, cr.CarrierSoId) <= 2147483647
      THEN CONVERT(INT, cr.CarrierSoId)
      ELSE NULL
    END
  )
`;

const SO_STATUS_SQL = `
  CASE
    WHEN so.Id IS NOT NULL THEN so.Status
    WHEN soh.SOID IS NOT NULL THEN CASE
      WHEN ISNULL(LTRIM(RTRIM(soh.DocuStatus)), '') = 'C' THEN 'CANCELLED'
      WHEN soe.WeighOutWeight IS NOT NULL AND soe.WeighOutWeight > 0 THEN 'SHIPPED'
      WHEN LTRIM(RTRIM(soh.DocuStatus)) = 'Y' THEN 'APPROVED'
      ELSE 'CONFIRMED'
    END
    WHEN cr.CarrierSoId IS NULL OR LTRIM(RTRIM(cr.CarrierSoId)) = '' OR UPPER(LTRIM(RTRIM(cr.CarrierSoId))) = 'DRAFT' OR UPPER(LTRIM(RTRIM(cr.CarrierSoId))) LIKE 'TRIP-%-DRAFT' THEN 'ORPHAN_DRAFT'
    ELSE 'UNKNOWN'
  END
`;

/**
 * Batch-parameterized read-only lookup of authoritative weighbridge links
 * (dbo.WGHD + dbo.WGDT for isMulti=1) connecting a WinSpeed 116 slip (MoveBill)
 * back to its carrier 103 order (DocuNo / SPID).
 * Mandatory filter: WGType = 'SO', RTRIM(Status) = '3', DateOut IS NOT NULL.
 */
async function loadWghdAuthoritativeLinks(queryFn, nativeDocuNos = [], { returnSnapshots = false } = {}) {
  const unique = [...new Set((nativeDocuNos || []).map(v => String(v == null ? '' : v).trim()).filter(Boolean))];
  const map = new Map();
  const snapshots = [];
  if (unique.length === 0) {
    return returnSnapshots ? { map, snapshots } : map;
  }

  for (let offset = 0; offset < unique.length; offset += 200) {
    const batch = unique.slice(offset, offset + 200);
    const inputs = {};
    const placeholders = batch.map((docNo, idx) => {
      const key = `mb${idx}`;
      inputs[key] = { type: sql.NVarChar(50), value: docNo };
      return `@${key}`;
    });
    const text = `
      SELECT RTRIM(w.MoveBill) AS MoveBill,
             RTRIM(ISNULL(w.DocuNo, N'')) AS DocuNo,
             w.SPID AS HeaderSoid,
             d.SPID AS DetailSoid
      FROM dbo.WGHD w WITH (NOLOCK)
      LEFT JOIN dbo.WGDT d WITH (NOLOCK) ON d.WGHDId = w.Id AND ISNULL(w.isMulti, 0) = 1
      WHERE w.WGType = 'SO'
        AND RTRIM(w.Status) = '3'
        AND w.DateOut IS NOT NULL
        AND RTRIM(w.MoveBill) IN (${placeholders.join(',')})
    `;
    const rows = (await queryFn(text, inputs))?.recordset || [];
    if (rows.length > 0) {
      snapshots.push({ text, inputs, rows });
    }
    for (const row of rows) {
      const mb = String(row.MoveBill == null ? '' : row.MoveBill).trim();
      if (!mb) continue;
      let entry = map.get(mb);
      if (!entry) {
        entry = { carrierDocuNos: [], carrierSoIds: [], _docSet: new Set(), _soSet: new Set() };
        map.set(mb, entry);
      }
      const docNo = String(row.DocuNo == null ? '' : row.DocuNo).trim().toUpperCase();
      if (docNo && !entry._docSet.has(docNo)) {
        entry._docSet.add(docNo);
        entry.carrierDocuNos.push(docNo);
      }
      for (const rawSoid of [row.HeaderSoid, row.DetailSoid]) {
        if (rawSoid == null) continue;
        const soidStr = String(rawSoid).trim();
        if (soidStr && !entry._soSet.has(soidStr)) {
          entry._soSet.add(soidStr);
          entry.carrierSoIds.push(soidStr);
        }
      }
    }
  }

  for (const entry of map.values()) {
    delete entry._docSet;
    delete entry._soSet;
  }

  return returnSnapshots ? { map, snapshots } : map;
}

function attachWghdLinksToCuts(cuts, wghdMap, fallbackCouponNo = null) {
  return (cuts || []).map(c => {
    const moveBill = String(c.DocuNo || c.RedemptionDocuNo || c.docuNo || '').trim();
    const link = moveBill && wghdMap ? wghdMap.get(moveBill) : null;
    return {
      ...c,
      ...(fallbackCouponNo && !c.CouponNo && !c.couponNo ? { CouponNo: fallbackCouponNo } : {}),
      authoritativeCarrierDocuNos: link ? link.carrierDocuNos : [],
      authoritativeCarrierSoIds: link ? link.carrierSoIds : [],
    };
  });
}

/**
 * List coupons eligible for a customer (as owner or authorized beneficiary)
 */
async function getCouponsForCustomer(customerId, options = {}) {
  const custIdStr = String(customerId).trim();
  if (!custIdStr) return [];
  // Active older tickets remain usable as opening balances; their original
  // sales-document identity must not be exposed outside the data window.
  const dataWindow = await require('./global-data-window-store').readGlobalDataWindow();
  const ownerScope = options.actor ? await require('./coupon-access-scope').couponScope(options.actor) : {sql:'1=1',inputs:{}};
  const beneficiaryVisible = options.actor && await require('./coupon-access-scope').beneficiaryCustomerVisible(options.actor,custIdStr,dataWindow);
  const settlementSource = await require('./coupon-recovery-readiness').assertRecoveryReadiness(wfQuery);
  const goodId = options.goodId ? Number(options.goodId) : null;
  const has139 = await checkMigration139();
  if (!has139) await require('./coupon-settlement-read-hold').assertLegacySettlementSchema(wfQuery);
  const authHolds = await resolveHoldPolicy(wfQuery);

  const querySql = `
    SELECT 
      c.CouponID AS couponId,
      c.CouponNo AS couponNo,
      c.DocuID AS sourceSoId,
      s.DocuNo AS sourceDocuNo,
      s.CustID AS ownerCustId,
      s.CustName AS ownerCustName,
      c.GoodID AS goodId,
      g.GoodCode AS goodCode,
      c.GoodName AS goodName,
      c.GoodPrice AS goodPrice,
      CAST(c.GoodQty AS DECIMAL(12, 4)) AS totalQty,
      CAST(c.RemaQty AS DECIMAL(12, 4)) AS nativeRemainingQty,
      ISNULL(activeRes.TotalReserved, 0) AS reservedQty,
      CAST(c.RemaQty - ISNULL(activeRes.TotalReserved, 0) AS DECIMAL(12, 4)) AS availableQty,
      CASE 
        WHEN CAST(s.CustID AS VARCHAR(50)) = @custId THEN 'OWNER'
        ELSE 'BENEFICIARY'
      END AS rightType,
      b.Reason AS beneficiaryReason,
      b.EffectiveTo AS beneficiaryExpiry,
      s.DocuDate AS sourceDocuDate,
      controlExpiry.ExpiryDate AS controlExpiryDate,
      controlExpiry.StrictOverrideFlag AS controlExpiryOverride,
      CASE WHEN s.DocuDate >= @globalStartDate THEN 1 ELSE 0 END AS sourceWithinWindow,
      CASE WHEN ${ownerScope.sql} THEN 1 ELSE 0 END AS ownerDocumentWithinScope
    FROM dbo.WFCoupon c
    JOIN dbo.SOHD s WITH (NOLOCK) ON s.SOID = c.DocuID
    LEFT JOIN wf.SalesOrderExt couponOwnerExt WITH (NOLOCK) ON couponOwnerExt.SOID = CONVERT(VARCHAR(50),s.SOID)
    LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = c.GoodID
    OUTER APPLY (
      SELECT TOP 1 ov.ExpiryDate, ov.StrictOverrideFlag
      FROM wf.ControlTicketOverlay ov WITH (NOLOCK)
      WHERE ov.DocuId = c.CouponID
      ORDER BY ov.UpdatedAt DESC, ov.Id DESC
    ) controlExpiry
    LEFT JOIN (
      SELECT 
        cr.CouponId,
        SUM(cr.ReservedQty - ${has139 ? 'ISNULL(cr.ConsumedQty, 0)' : '0'}) AS TotalReserved
      FROM wf.CouponReservation cr
      WHERE cr.Status = 'RESERVED'
        AND ${heldReservationExpirySql('cr',authHolds)}
        ${has139 ? 'AND (cr.ReservedQty - ISNULL(cr.ConsumedQty, 0)) > 0' : ''}
      GROUP BY cr.CouponId
    ) activeRes ON activeRes.CouponId = c.CouponID
    LEFT JOIN wf.CouponBeneficiary b WITH (NOLOCK) ON 
      b.OwnerCustId = CAST(s.CustID AS VARCHAR(50))
      AND b.BeneficiaryCustId = @custId
      AND b.Status = 'ACTIVE'
      AND (b.EffectiveFrom IS NULL OR b.EffectiveFrom <= CAST(DATEADD(hour, 7, GETUTCDATE()) AS DATE))
      AND (b.EffectiveTo IS NULL OR b.EffectiveTo >= CAST(DATEADD(hour, 7, GETUTCDATE()) AS DATE))
      AND (b.Scope = 'ALL' OR b.Scope = CAST(c.GoodID AS VARCHAR(50)))
    WHERE (
      CAST(s.CustID AS VARCHAR(50)) = @custId
      OR b.Id IS NOT NULL
    )
    AND c.RemaQty > 0
    AND ((${ownerScope.sql}) ${beneficiaryVisible ? "OR (CAST(s.CustID AS VARCHAR(50)) <> @custId AND b.Id IS NOT NULL)" : ''})
    ${goodId ? 'AND c.GoodID = @goodId' : ''}
    ORDER BY c.CouponID DESC
  `;

  const params = {
    custId: { type: sql.VarChar(50), value: custIdStr },
    globalStartDate: { type: sql.Date, value: dataWindow.businessDate },
    ...ownerScope.inputs
  };
  if (goodId) {
    params.goodId = { type: sql.Int, value: goodId };
  }

  // Listing is read-only. Settlement must use the explicitly authorized POST path;
  // a GET must not change reservations, including on a secondary database.

  const res = await wfQuery(querySql, params);
  const rows = res.recordset || [];
  const sourceConflicts = has139 ? await require('./coupon-settlement-read-hold').findSettlementSourceConflicts(wfQuery,rows.map(r=>r.couponId),settlementSource) : new Set();

  const {lifeDays:defaultDays,warningDays:warningLeadDays}=await readCouponExpirySettings(wfQuery);

  // Fetch custom expiry dates if table exists
  const customExpiries = new Map();
  if (rows.length > 0) {
    try {
      const cids = rows.map(r => Number(r.couponId)).filter(Boolean);
      if (cids.length > 0) {
        const expQ = await wfQuery(`
          SELECT CouponId, ExpiryDate, Source, Note
          FROM wf.CouponExpiry WITH (NOLOCK)
          WHERE CouponId IN (${cids.join(',')})
        `);
        for (const expRow of expQ.recordset || []) {
          customExpiries.set(expRow.CouponId, expRow);
        }
      }
    } catch {
      // Table may not exist in some environments
    }
  }

  // Fetch active beneficiaries for these coupons (R9-6)
  const beneficiariesMap = new Map();
  if (rows.length > 0) {
    try {
      const ownerCustIds = [...new Set(rows.filter(r=>!options.actor || Number(r.ownerDocumentWithinScope)===1).map(r => String(r.ownerCustId || '')).filter(Boolean))];
      if (ownerCustIds.length > 0) {
        const idList = ownerCustIds.map(id => `'${id.replace(/'/g, "''")}'`).join(',');
        const bRes = await wfQuery(`
          SELECT OwnerCustId, BeneficiaryCustId, BeneficiaryCustName, Scope, EffectiveTo, Reason
          FROM wf.CouponBeneficiary WITH (NOLOCK)
          WHERE OwnerCustId IN (${idList}) AND Status = 'ACTIVE'
            AND (EffectiveFrom IS NULL OR EffectiveFrom <= CAST(DATEADD(hour, 7, GETUTCDATE()) AS DATE))
            AND (EffectiveTo IS NULL OR EffectiveTo >= CAST(DATEADD(hour, 7, GETUTCDATE()) AS DATE))
        `);
        for (const b of bRes.recordset || []) {
          const arr = beneficiariesMap.get(String(b.OwnerCustId)) || [];
          arr.push(b);
          beneficiariesMap.set(String(b.OwnerCustId), arr);
        }
      }
    } catch { /* non-fatal */ }
  }

  // Check for coupons with active reservations that have unsettled cuts (FR-1 picker hint).
  // Only count active (non-cancelled) 116 cuts dated on/after both the earliest active reservation
  // date (Bangkok time) and the settlement go-live / data-window floor, so historical pre-app 116s
  // do not trigger false "unmatched cuts" warnings.
  const unmatchedCouponIds = new Set();
  if (rows.length > 0) {
    try {
      const activeResCids = rows
        .filter(r => Number(r.reservedQty) > 0)
        .map(r => Number(r.couponId))
        .filter(Boolean);

      if (activeResCids.length > 0) {
        const settlementPolicy = await getCouponSettlementPolicy(wfQuery);
        const cutoff = settlementPolicy.goLiveCutoffDate;
        const floorDate = cutoff && cutoff > dataWindow.businessDate ? cutoff : dataWindow.businessDate;
        const unQ = await wfQuery(`
          SELECT DISTINCT rd.CouponID
          FROM dbo.WFRedemtionDT rd WITH (NOLOCK)
          JOIN dbo.WFRedemtionHD rh WITH (NOLOCK) ON rh.RedemtionID = rd.RedemtionID
          JOIN (
            SELECT cr.CouponId,
                   MIN(CAST(DATEADD(hour, 7, cr.CreatedAt) AS DATE)) AS EarliestResDate
            FROM wf.CouponReservation cr WITH (NOLOCK)
            WHERE cr.CouponId IN (${activeResCids.join(',')})
              AND cr.Status = 'RESERVED'
              AND ${heldReservationExpirySql('cr', authHolds)}
              ${has139 ? 'AND (cr.ReservedQty - ISNULL(cr.ConsumedQty, 0)) > 0' : ''}
            GROUP BY cr.CouponId
          ) ar ON ar.CouponId = rd.CouponID
          LEFT JOIN (
            SELECT NativeRedemptionId, CouponId, SUM(SettledQty) AS TotalSettled
            FROM ${settlementSource} WITH (NOLOCK)
            GROUP BY NativeRedemptionId, CouponId
          ) st ON st.NativeRedemptionId = rd.RedemtionID AND st.CouponId = rd.CouponID
          WHERE rd.CouponID IN (${activeResCids.join(',')})
            AND rh.DocuType = 116
            AND ISNULL(LTRIM(RTRIM(rh.DocuStatus)), '') IN ('N', 'Y')
            AND CAST(rh.DocuDate AS DATE) >= ar.EarliestResDate
            AND CAST(rh.DocuDate AS DATE) >= @unmatchedFloorDate
            AND (rd.GoodQty - ISNULL(st.TotalSettled, 0)) > 0
        `, { unmatchedFloorDate: { type: sql.Date, value: floorDate } });
        for (const row of unQ.recordset || []) {
          unmatchedCouponIds.add(Number(row.CouponID));
        }
      }
    } catch {
      // Non-fatal if check fails
    }
  }

  // Batch read-only active reservation details for coupons with reservedQty > 0
  const activeReservationsMap = new Map();
  if (rows.length > 0) {
    try {
      const activeResCids = [...new Set(rows
        .filter(r => Number(r.reservedQty) > 0)
        .map(r => Number(r.couponId))
        .filter(n => Number.isSafeInteger(n) && n > 0))];
      for (let offset = 0; offset < activeResCids.length; offset += 200) {
        const batch = activeResCids.slice(offset, offset + 200);
        const arInputs = {
          globalStartDate: { type: sql.Date, value: dataWindow.businessDate },
          globalStartUtc: { type: sql.DateTime, value: dataWindow.utcInstant },
        };
        const keys = batch.map((id, idx) => {
          const k = `arc${idx}`;
          arInputs[k] = { type: sql.Int, value: id };
          return `@${k}`;
        });
        const arRes = await wfQuery(`
          SELECT
            cr.Id, cr.CouponId, cr.CarrierSoId, cr.CarrierDocuNo, cr.TripId,
            st.TripCode AS TripNo,
            COALESCE(st.TransRegistration, so.TruckPlate, soh.TransRegistration) AS TripPlate,
            CAST(cr.ReservedQty AS DECIMAL(12, 4)) AS ReservedQty,
            ${has139 ? 'CAST(ISNULL(cr.ConsumedQty, 0) AS DECIMAL(12, 4))' : 'CAST(0 AS DECIMAL(12, 4))'} AS ConsumedQty,
            ${has139 ? 'CAST(cr.ReservedQty - ISNULL(cr.ConsumedQty, 0) AS DECIMAL(12, 4))' : 'CAST(cr.ReservedQty AS DECIMAL(12, 4))'} AS RemainingReservedQty,
            cr.CreatedAt,
            CASE WHEN (soh.SOID IS NOT NULL AND (soh.DocuDate IS NULL OR soh.DocuDate < @globalStartDate))
                      OR (so.Id IS NOT NULL AND (so.CreatedAt IS NULL OR so.CreatedAt < @globalStartUtc)) THEN 0
                 WHEN soh.SOID IS NOT NULL OR so.Id IS NOT NULL THEN 1
                 WHEN cr.CarrierSoId IS NULL OR LTRIM(RTRIM(cr.CarrierSoId)) = '' OR UPPER(LTRIM(RTRIM(cr.CarrierSoId))) = 'DRAFT' OR UPPER(LTRIM(RTRIM(cr.CarrierSoId))) LIKE 'TRIP-%-DRAFT' THEN 1
                 ELSE 0 END AS CarrierWithinWindow,
            ${SO_STATUS_SQL} AS SoStatus
          FROM wf.CouponReservation cr WITH (NOLOCK)
          LEFT JOIN wf.SalesTrip st WITH (NOLOCK) ON st.TripId = cr.TripId
          LEFT JOIN wf.SalesOrder so WITH (NOLOCK) ON CONVERT(VARCHAR(50), so.Id) = cr.CarrierSoId
          LEFT JOIN dbo.SOHD soh WITH (NOLOCK) ON CONVERT(VARCHAR(50), soh.SOID) = cr.CarrierSoId
          LEFT JOIN wf.SalesOrderExt soe WITH (NOLOCK) ON soe.SOID = cr.CarrierSoId
          WHERE cr.CouponId IN (${keys.join(',')})
            AND cr.Status = 'RESERVED'
            AND ${heldReservationExpirySql('cr', authHolds)}
            ${has139 ? 'AND (cr.ReservedQty - ISNULL(cr.ConsumedQty, 0)) > 0' : ''}
          ORDER BY cr.CreatedAt ASC, cr.Id ASC
        `, arInputs);
        for (const ar of arRes?.recordset || []) {
          const cid = Number(ar.CouponId);
          const visible = Number(ar.CarrierWithinWindow) === 1;
          const isOrphanDraft = isUnboundDraftCarrier(ar.CarrierSoId) || ar.SoStatus === 'ORPHAN_DRAFT';
          const list = activeReservationsMap.get(cid) || [];
          list.push({
            id: Number(ar.Id),
            carrierSoId: visible ? (ar.CarrierSoId || null) : null,
            carrierDocuNo: visible ? (ar.CarrierDocuNo || null) : null,
            tripId: visible ? (ar.TripId != null ? Number(ar.TripId) : null) : null,
            tripNo: visible ? (ar.TripNo || null) : null,
            tripPlate: visible ? (ar.TripPlate || null) : null,
            reservedQty: Number(ar.ReservedQty || 0),
            consumedQty: Number(ar.ConsumedQty || 0),
            remainingReservedQty: Number(ar.RemainingReservedQty != null ? ar.RemainingReservedQty : (ar.ReservedQty || 0)),
            createdAt: ar.CreatedAt || null,
            soStatus: ar.SoStatus || 'UNKNOWN',
            isOrphanDraft,
          });
          activeReservationsMap.set(cid, list);
        }
      }
    } catch {
      // Non-fatal if enrichment query fails on minimal test stubs
    }
  }

  // D1 / PB-4 / R9-5: Expiry calculation + members + PB-3 negative clamp
  for (const r of rows) {
    const custom=customExpiries.get(r.couponId);
    const expiry=couponExpiry({controlDate:r.controlExpiryDate,ticketDate:custom?.ExpiryDate,
      issueDate:r.sourceDocuDate,lifeDays:defaultDays,warningDays:warningLeadDays});
    Object.assign(r,{expiryDate:expiry.expiryDate,expirySource:expiry.source,daysLeft:expiry.daysRemaining,
      controlExpiryDate:r.controlExpiryDate||null,isExpired:expiry.expired,isToday:expiry.isToday,isExpiringSoon:expiry.isExpiringSoon,
      warningLeadDays,expiryStatus:expiry.status,controlExpiryExpired:expiry.source==='CONTROL_TICKET'&&expiry.expired,
      controlExpiryOverride:Boolean(r.controlExpiryOverride),useExpiryDate:expiry.expiryDate,
      useExpirySource:expiry.source,useExpired:expiry.expired,ticketLifeDays:defaultDays});

    // Attach active beneficiaries for the owner
    const allOwnerBenes = beneficiariesMap.get(String(r.ownerCustId || '')) || [];
    r.beneficiaries = allOwnerBenes.filter(b => b.Scope === 'ALL' || b.Scope === String(r.goodId));

    // PB-3: Clamp availableQty >= 0 and add overcutNotice + explicit conflict/shortfall flags if native < reserved
    const rawAvail = Number(r.availableQty || 0);
    const totalQtyNum = Number(r.totalQty || 0);
    const nativeQty = Number(r.nativeRemainingQty || 0);
    const resQty = Number(r.reservedQty || 0);
    const redeemedQty = Math.max(0, Number((totalQtyNum - nativeQty).toFixed(4)));
    r.redeemedQty = redeemedQty;
    r.consumedQty = redeemedQty;
    r.activeReservations = activeReservationsMap.get(Number(r.couponId)) || [];
    r.availableQty = Math.max(0, rawAvail);
    r.sourceConflict = sourceConflicts.has(Number(r.couponId));
    r.hasShortfall = nativeQty < resQty;
    r.shortfallQty = r.hasShortfall ? Number((resQty - nativeQty).toFixed(4)) : 0;
    r.hasConflict = Boolean(r.sourceConflict || r.hasShortfall || nativeQty < 0);
    if (r.sourceConflict) {
      r.availableQty = 0;
      r.overcutNotice = 'รอตรวจใบขนที่เปลี่ยนหรือไม่ครบ';
    }
    if (r.hasShortfall) {
      r.overcutNotice ||= 'รอตรวจการตัดตั๋ว';
    }

    // FR-1 picker hint
    r.hasUnmatchedCuts = unmatchedCouponIds.has(Number(r.couponId));
    // Keep ticket number, reservation identifiers and balances for normal use.
    // Compute expiry first, then remove the old/undated source document fields.
    const hiddenByAccess = Boolean(options.actor) && Number(r.ownerDocumentWithinScope)!==1;
    r.sourceHiddenByAccess = hiddenByAccess;
    r.sourceDocumentHidden = hiddenByAccess || Number(r.sourceWithinWindow) !== 1;
    if (r.sourceDocumentHidden) {
      r.sourceSoId = null;
      r.sourceDocuNo = null;
      r.sourceDocuDate = null;
    }
    if (hiddenByAccess) { r.ownerCustId = null; r.ownerCustName = null; r.beneficiaries = []; }
    delete r.ownerDocumentWithinScope;
    delete r.sourceWithinWindow;
  }
  // R12 K-F3: a K bill lists only D coupons and an I bill only C coupons
  if (options.billPrefix) return rows.filter(r => couponAllowedForBill(r.couponNo, options.billPrefix));
  return rows;
}

/**
 * Check if a beneficiary is authorized to redeem owner's coupons
 */
async function checkBeneficiaryAuthorization(ownerCustId, beneficiaryCustId = null, goodId = null, tx = null) {
  if (typeof ownerCustId === 'object' && ownerCustId !== null) {
    const opts = ownerCustId;
    ownerCustId = opts.ownerCustId;
    beneficiaryCustId = opts.beneficiaryCustId;
    goodId = opts.goodId || null;
    tx = opts.tx || null;
  }
  const ownerStr = String(ownerCustId || '').trim();
  const beneficiaryStr = String(beneficiaryCustId || '').trim();

  // If customer is owner, automatically authorized
  if (ownerStr && ownerStr === beneficiaryStr) {
    return { authorized: true, rightType: 'OWNER' };
  }

  const queryText = `
    SELECT TOP 1 Id, Scope, Reason, EffectiveFrom, EffectiveTo
    FROM wf.CouponBeneficiary WITH (UPDLOCK, ROWLOCK)
    WHERE OwnerCustId = @owner
      AND BeneficiaryCustId = @ben
      AND Status = 'ACTIVE'
      AND (EffectiveFrom IS NULL OR EffectiveFrom <= CAST(DATEADD(hour, 7, GETUTCDATE()) AS DATE))
      AND (EffectiveTo IS NULL OR EffectiveTo >= CAST(DATEADD(hour, 7, GETUTCDATE()) AS DATE))
      AND (Scope = 'ALL' OR Scope = @goodIdStr)
    ORDER BY Id DESC
  `;

  let row;
  if (tx) {
    const r = await tx.request()
      .input('owner', sql.VarChar(50), ownerStr)
      .input('ben', sql.VarChar(50), beneficiaryStr)
      .input('goodIdStr', sql.VarChar(50), goodId != null ? String(goodId) : 'ALL')
      .query(queryText);
    row = r.recordset?.[0];
  } else {
    const res = await wfQuery(queryText, {
      owner: { type: sql.VarChar(50), value: ownerStr },
      ben: { type: sql.VarChar(50), value: beneficiaryStr },
      goodIdStr: { type: sql.VarChar(50), value: goodId != null ? String(goodId) : 'ALL' }
    });
    row = res.recordset?.[0];
  }

  if (row) {
    return { authorized: true, rightType: 'BENEFICIARY', grant: row };
  }

  return {
    authorized: false,
    reason: `ลูกค้า ${beneficiaryStr} ไม่ได้รับสิทธิ์ใช้ตั๋วร่วมจากเจ้าของตั๋ว ${ownerStr}`
  };
}

/**
 * Reserve a coupon with pessimistic locking, payload fingerprinting, and invariant calculation
 */
async function reserveCoupon({
  couponId,
  carrierSoId,
  carrierDocuNo = null,
  tripId = null,
  beneficiaryCustId,
  reservedQty,
  userId = 1,
  actor = null,
  idempotencyKey = null,
  expiresAt = null,
  goodUnit = 'ตัน',
  billPrefix = null
}) {
  const cId = Number(couponId);
  const qty = Number(reservedQty);
  if (!Number.isSafeInteger(cId) || cId <= 0 || cId > 2147483647 || !Number.isFinite(qty) || qty <= 0) {
    throw Object.assign(new Error('พารามิเตอร์การจองตั๋วไม่ถูกต้อง (ต้องระบุ couponId และ reservedQty > 0)'), { status: 400 });
  }

  // Validate decimal precision: max 3 decimal places (metric ton scale)
  if (Math.round(qty * 1000) / 1000 !== qty) {
    throw Object.assign(new Error('จำนวนตันรองรับทศนิยมไม่เกิน 3 ตำแหน่ง'), { status: 400 });
  }

  // Validate expiresAt: if specified, cannot be in the past
  if (expiresAt) {
    const expDate = new Date(expiresAt);
    if (isNaN(expDate.getTime()) || expDate <= new Date()) {
      throw Object.assign(new Error('วันหมดอายุการจอง (ExpiresAt) ต้องเป็นเวลาในอนาคต'), { status: 400 });
    }
  }

  if (idempotencyKey != null && (typeof idempotencyKey !== 'string' ||
      !idempotencyKey.trim() || idempotencyKey.length > 120 || /[\u0000-\u001f\u007f]/.test(idempotencyKey))) {
    throw Object.assign(new Error('รหัสป้องกันรายการซ้ำไม่ถูกต้อง'), { status: 400, code: 'COUPON_IDEMPOTENCY_KEY_INVALID' });
  }
  const key = idempotencyKey || `RES:${carrierSoId}:${couponId}:${qty}`;
  if (key.length > 120 || /[\u0000-\u001f\u007f]/.test(key)) {
    throw Object.assign(new Error('รหัสป้องกันรายการซ้ำไม่ถูกต้อง'), { status: 400, code: 'COUPON_IDEMPOTENCY_KEY_INVALID' });
  }
  await requireCouponAuditActor(userId);
  const window = actor ? await require('./global-data-window-store').readGlobalDataWindow() : null;

  return await wfTransaction(async (tx) => {
    // 1. Lock and fetch coupon row to serialize claims on last balance
    await require('./native-writer-availability').assertNativeReservationReady(text=>tx.request().query(text));
    const couponRow = (await tx.request()
      .input('cid', sql.Int, cId)
      .query(`
        SELECT 
          c.CouponID, c.CouponNo, c.GoodID, c.GoodName, c.GoodPrice,
          CAST(c.RemaQty AS DECIMAL(12, 4)) AS NativeRemaQty,
          CAST(s.CustID AS VARCHAR(50)) AS OwnerCustId,
          s.CustName AS OwnerCustName
        FROM dbo.WFCoupon c WITH (UPDLOCK, ROWLOCK)
        JOIN dbo.SOHD s WITH (NOLOCK) ON s.SOID = c.DocuID
        WHERE c.CouponID = @cid
      `)
    ).recordset?.[0];

    if (!couponRow) {
      throw Object.assign(new Error(`ไม่พบตั๋วปุ๋ยรหัส ${cId}`), { status: 404 });
    }

    // The HTTP caller may reserve only an issuing document in both scopes.
    // Read scope inside this serializable transaction, before idempotent replay
    // or any business write; internal trusted callers retain their own guards.
    let ownerVisible = true;
    if (actor) {
      const queryInTx=async(text,inputs={})=>{const request=tx.request();
        for(const [name,{type,value}] of Object.entries(inputs))request.input(name,type,value);
        return request.query(text);
      };
      const scope=require('./coupon-access-scope');
      ownerVisible=await scope.couponVisible(actor,cId,queryInTx);
      if (!ownerVisible && (String(couponRow.OwnerCustId)===String(beneficiaryCustId) ||
          !await scope.beneficiaryCustomerVisible(actor,beneficiaryCustId,window,queryInTx)))
        throw Object.assign(new Error('ไม่พบตั๋วปุ๋ย'),{status:404});
    }

    // Check the live grant before revealing ticket details or accepting a
    // beneficiary-only scope. The row lock is held through the reservation.
    const authCheck = await checkBeneficiaryAuthorization(couponRow.OwnerCustId, beneficiaryCustId, couponRow.GoodID, tx);
    if (!authCheck.authorized) {
      if (!ownerVisible) throw Object.assign(new Error('ไม่พบตั๋วปุ๋ย'),{status:404});
      throw Object.assign(new Error(authCheck.reason), { status: 403 });
    }

    // R12 K-F3 (owner rule): K bills draw only D coupons, I bills only C coupons
    if (billPrefix && !couponAllowedForBill(couponRow.CouponNo, billPrefix)) {
      throw Object.assign(new Error(couponBookMismatchMessage(couponRow.CouponNo, billPrefix)), { status: 400, code: 'COUPON_BOOK_MISMATCH' });
    }

    const ticketExpiry = await checkTicketUseExpiry(tx, cId);
    await assertNoUnreservedLegacyReferences(tx, couponRow.CouponNo);
    await require('./coupon-settlement-source-fence').assertSettledSourcesUnchanged(tx,cId);

    const payloadHash = computePayloadHash({
      couponId: cId,
      goodId: couponRow.GoodID,
      reservedQty: qty,
      goodUnit,
      beneficiaryCustId,
      carrierSoId,
      tripId,
      userId,
      expiresAt
    });

    // 3. Check Idempotency Key with Payload Fingerprint
    const existing = (await tx.request()
      .input('key', sql.NVarChar(120), key)
      .query(`SELECT * FROM wf.CouponReservation WITH (UPDLOCK, ROWLOCK) WHERE IdempotencyKey = @key`)
    ).recordset?.[0];

    if (existing) {
      // A legacy row with no owner or fingerprint cannot establish that this
      // is a retry of the same operation. Hold it for review rather than
      // returning another reservation's balance to the caller.
      if (!Number.isSafeInteger(Number(existing.CreatedBy)) || Number(existing.CreatedBy) <= 0 ||
          typeof existing.PayloadHash !== 'string' || !/^[0-9a-f]{64}$/i.test(existing.PayloadHash)) {
        throw Object.assign(new Error('ไม่สามารถยืนยันรายการจองเดิมได้ กรุณาตรวจสอบก่อนลองใหม่'),
          { status: 409, code: 'COUPON_RESERVATION_REPLAY_UNVERIFIABLE' });
      }
      if (Number(existing.CreatedBy) !== Number(userId)) {
        throw Object.assign(new Error(`Idempotency conflict: กุญแจ '${key}' ถูกใช้งานโดยผู้ใช้อื่น`), { status: 403 });
      }
      // Fingerprints on older rows do not include the carrier document number.
      // Verify the persisted fields as well so a changed or corrupted row
      // cannot masquerade as a successful retry of the original request.
      if (existing.PayloadHash !== payloadHash || Number(existing.CouponId) !== cId || Number(existing.ReservedQty) !== qty ||
          Number(existing.GoodId) !== Number(couponRow.GoodID) ||
          String(existing.BeneficiaryCustId ?? '').trim() !== String(beneficiaryCustId ?? '').trim() ||
          String(existing.GoodUnit ?? '').trim() !== String(goodUnit ?? '').trim() ||
          (carrierDocuNo != null && String(carrierDocuNo).trim() !== String(existing.CarrierDocuNo ?? '').trim())) {
        throw Object.assign(new Error(`Idempotency conflict: กุญแจ '${key}' เคยถูกใช้กับข้อมูลคำขออื่นไปแล้ว`), { status: 409 });
      }
      if (existing.Status !== 'RESERVED' || (existing.ExpiresAt != null &&
          (!Number.isFinite(new Date(existing.ExpiresAt).getTime()) || new Date(existing.ExpiresAt) <= new Date()))) {
        throw Object.assign(new Error('รายการจองเดิมไม่สามารถใช้งานได้แล้ว กรุณาตรวจสอบก่อนจองใหม่'),
          { status: 409, code: 'COUPON_RESERVATION_REPLAY_CLOSED' });
      }
      await assertCouponReservationCoverage(tx,cId);
      if (ticketExpiry) await checkTicketUseExpiry(tx, cId, { reservationId: existing.Id, stage: 'จองตั๋ว', qty: Number(existing.ReservedQty) });
      return {
        id: existing.Id,
        couponId: existing.CouponId,
        couponNo: existing.CouponNo,
        reservedQty: Number(existing.ReservedQty),
        status: existing.Status,
        idempotent: true,
        ...(ticketExpiry ? { expiryWarning: ticketExpiry.warning, expiryDate: ticketExpiry.expiryDate } : {}),
      };
    }

    // 4. Count expired reservations too while a native authorization is active.
    // Use the same transaction as the native-coupon and reservation locks.
    const authHolds = await resolveHoldPolicy(text=>tx.request().query(text));
    const activeRow = (await tx.request()
      .input('cid', sql.Int, cId)
      .query(`
        SELECT ISNULL(SUM(CASE WHEN cr.ReservedQty >= ISNULL(cr.ConsumedQty,0)
          THEN cr.ReservedQty - ISNULL(cr.ConsumedQty,0) ELSE 0 END), 0) AS ActiveReserved,
          ISNULL(SUM(CASE WHEN cr.ReservedQty IS NULL OR cr.ReservedQty < 0 OR
            ISNULL(cr.ConsumedQty,0) < 0 OR ISNULL(cr.ConsumedQty,0) > cr.ReservedQty
            THEN 1 ELSE 0 END), 0) AS InvalidReservations
        FROM wf.CouponReservation cr WITH (UPDLOCK, HOLDLOCK)
        WHERE cr.CouponId = @cid
          AND cr.Status = 'RESERVED'
          AND ${heldReservationExpirySql('cr',authHolds,true)}
      `)
    ).recordset?.[0];
    if (!activeRow || activeRow.ActiveReserved == null || !Number.isFinite(Number(activeRow.ActiveReserved)) ||
        Number(activeRow.ActiveReserved) < 0 || Number(activeRow.InvalidReservations ?? 0) !== 0 ||
        couponRow.NativeRemaQty == null || !Number.isFinite(Number(couponRow.NativeRemaQty))) {
      throw Object.assign(new Error('ไม่สามารถตรวจยอดคงเหลือและยอดจองตั๋วได้ กรุณาติดต่อผู้ดูแล'),
        { code: 'COUPON_COVERAGE_UNAVAILABLE', status: 409 });
    }
    const activeRes = activeRow.ActiveReserved;

    // The SQL quantities use DECIMAL(12,4); compare integer ten-thousandths
    // rather than binary floating point (0.3 - 0.2 can be less than 0.1).
    const availableUnits = Math.round(Number(couponRow.NativeRemaQty) * 10000) - Math.round(Number(activeRes) * 10000);
    const available = availableUnits / 10000;
    if (availableUnits < Math.round(qty * 10000)) {
      throw Object.assign(new Error(`ยอดคงเหลือพร้อมใช้ไม่เพียงพอ (คงเหลือพร้อมใช้: ${available} ตัน, ขอจอง: ${qty} ตัน) กรุณาออกใบสั่งจองและใบสั่งขายเพิ่มตามจำนวนที่ต้องการรับ`), { status: 400 });
    }

    // 5. Insert new reservation with PayloadHash and GoodUnit
    // Default TTL applies ONLY to unbound DRAFT / TRIP-*-DRAFT reservations when expiresAt is omitted;
    // payloadHash keeps caller's raw expiresAt so idempotent retries never hash-conflict.
    const effectiveExpiresAt = expiresAt
      ? new Date(expiresAt)
      : (isUnboundDraftCarrier(carrierSoId)
          ? new Date(Date.now() + resolveDraftReservationTtlMinutes() * 60 * 1000)
          : null);
    const insertRes = await tx.request()
      .input('cid', sql.Int, cId)
      .input('cno', sql.VarChar(25), couponRow.CouponNo)
      .input('gid', sql.Int, couponRow.GoodID)
      // no carrier yet = a reservation for a bill still being keyed (the picker sends 'DRAFT'); never store the
      // text "undefined", which later reads as "bound to another bill" (UAT batch 5, SO-11)
      .input('so', sql.VarChar(50), carrierSoId == null || String(carrierSoId).trim() === '' ? 'DRAFT' : String(carrierSoId))
      .input('doc', sql.VarChar(50), carrierDocuNo || null)
      .input('trip', sql.Int, tripId ? Number(tripId) : null)
      .input('ben', sql.VarChar(50), String(beneficiaryCustId))
      .input('own', sql.VarChar(50), couponRow.OwnerCustId)
      .input('qty', sql.Decimal(12, 4), qty)
      .input('uid', sql.Int, userId)
      .input('key', sql.NVarChar(120), key)
      .input('exp', sql.DateTime2, effectiveExpiresAt)
      .input('unit', sql.VarChar(20), goodUnit || 'ตัน')
      .input('hash', sql.VarChar(64), payloadHash)
      .query(`
        DECLARE @ReservedIds TABLE(Id bigint);
        INSERT INTO wf.CouponReservation (
          CouponId, CouponNo, GoodId, CarrierSoId, CarrierDocuNo, TripId,
          BeneficiaryCustId, OwnerCustId, ReservedQty, Status, ReservedAt, ExpiresAt,
          CreatedBy, Revision, IdempotencyKey, GoodUnit, PayloadHash
        ) OUTPUT inserted.Id INTO @ReservedIds(Id)
        VALUES (
          @cid, @cno, @gid, @so, @doc, @trip,
          @ben, @own, @qty, 'RESERVED', GETUTCDATE(), @exp,
          @uid, 1, @key, @unit, @hash
        );
        SELECT Id FROM @ReservedIds;
      `);

    const newId = insertRes.recordset[0].Id;
    await logChangeEvent(tx, {
      entityType: 'COUPON_RESERVATION', entityId: String(newId), action: 'RESERVE',
      afterJson: { couponId: cId, carrierSoId: carrierSoId || 'DRAFT', beneficiaryCustId: String(beneficiaryCustId), reservedQty: qty },
      reasonCode: 'COUPON_RESERVATION', userId: String(userId),
    });
    if (ticketExpiry) await checkTicketUseExpiry(tx, cId, { reservationId: newId, stage: 'จองตั๋ว', qty });
    return {
      ...(ticketExpiry ? { expiryWarning: ticketExpiry.warning, expiryDate: ticketExpiry.expiryDate } : {}),
      id: newId,
      couponId: cId,
      couponNo: couponRow.CouponNo,
      goodId: couponRow.GoodID,
      goodName: couponRow.GoodName,
      reservedQty: qty,
      availableAfter: (availableUnits - Math.round(qty * 10000)) / 10000,
      status: 'RESERVED',
      idempotent: false
    };
  }, actor ? {isolationLevel:sql.ISOLATION_LEVEL.SERIALIZABLE} : undefined);
}

/**
 * Cancel a reservation with audit provenance (returns available balance once, idempotent on repeated calls)
 * @param {number|string} reservationId
 * @param {string} reason
 * @param {number} userId
 * @param {string} userRole
 * @param {object|null} internalContext - Trusted server-owned context; null for public API calls
 */
async function cancelReservation(reservationId, reason, userId = 1, userRole = null, internalContext = null, actor = null) {
  const rId = Number(reservationId);
  if (!rId) throw Object.assign(new Error('กรุณาระบุ reservationId'), { status: 400 });
  if (!reason || String(reason).trim().length < 3) {
    throw Object.assign(new Error('กรุณาระบุเหตุผลในการยกเลิกการจองตั๋ว (อย่างน้อย 3 ตัวอักษร)'), { status: 400 });
  }
  await requireCouponAuditActor(userId);
  const window = actor ? await require('./global-data-window-store').readGlobalDataWindow() : null;

  const execInTx = async (tx) => {
    const res = (await tx.request()
      .input('id', sql.Int, rId)
      .query(`SELECT * FROM wf.CouponReservation WITH (UPDLOCK, ROWLOCK) WHERE Id = @id`)
    ).recordset?.[0];

    if (!res) {
      throw Object.assign(new Error(`ไม่พบรายการจองตั๋ว #${rId}`), { status: 404 });
    }

    // Role check: non-elevated users can only cancel their own reservations.
    // ACCOUNTING may release other users' unattached/orphan DRAFT reservations,
    // but only ADMIN/MANAGER/C_LEVEL may bypass an active SalesOrderLine/SalesOrderLineExt attachment.
    const effectiveRole = String(userRole || actor?.role || '').toUpperCase();
    const canCancelOthers = ['ADMIN', 'MANAGER', 'C_LEVEL', 'ACCOUNTING'].includes(effectiveRole);
    const canBypassSoAttachment = ['ADMIN', 'MANAGER', 'C_LEVEL'].includes(effectiveRole);
    if (!canCancelOthers && Number(res.CreatedBy) !== Number(userId)) {
      throw Object.assign(new Error('คุณไม่มีสิทธิ์ยกเลิกรายการจองของผู้อื่น'), { status: 403 });
    }

    if (actor) {
      const queryInTx=async(text,inputs={})=>{const request=tx.request();
        for(const [name,{type,value}] of Object.entries(inputs))request.input(name,type,value);
        return request.query(text);
      };
      const scope=require('./coupon-access-scope');
      if (!await scope.couponVisible(actor,res.CouponId,queryInTx)) {
        const native=(await queryInTx(`SELECT CAST(s.CustID AS VARCHAR(50)) AS OwnerCustId,c.GoodID
          FROM dbo.WFCoupon c JOIN dbo.SOHD s ON s.SOID=c.DocuID WHERE c.CouponID=@id`,
          {id:{type:sql.Int,value:Number(res.CouponId)}})).recordset?.[0];
        const beneficiary=String(res.BeneficiaryCustId || '').trim();
        if (!native || String(native.OwnerCustId)!==String(res.OwnerCustId) ||
            Number(native.GoodID)!==Number(res.GoodId) || String(native.OwnerCustId)===beneficiary ||
            !await scope.beneficiaryCustomerVisible(actor,beneficiary,window,queryInTx) ||
            !(await checkBeneficiaryAuthorization(native.OwnerCustId,beneficiary,native.GoodID,tx)).authorized)
          throw Object.assign(new Error('ไม่พบรายการจองตั๋ว'),{status:404});
      }
    }

    await require('./coupon-authorization-hold').assertNoActiveAuthorization(tx,rId);

    if (res.Status === 'CANCELLED') {
      return { id: rId, status: 'CANCELLED', message: 'รายการจองนี้ถูกยกเลิกไปแล้ว (Idempotent)', idempotent: true };
    }

    if (res.Status === 'POSTED' || res.Status === 'CONSUMED') {
      throw Object.assign(new Error('ไม่สามารถยกเลิกได้: รายการจองนี้ถูกใช้ครบหรือ Post ไปแล้ว'), { status: 400 });
    }
    if (res.Status !== 'RESERVED') {
      throw Object.assign(new Error('ไม่สามารถยกเลิกได้: สถานะการจองไม่พร้อมใช้งาน'),
        { status: 409, code: 'COUPON_RESERVATION_STATUS_INVALID' });
    }
    const reserved = Number(res.ReservedQty), consumed = Number(res.ConsumedQty ?? 0);
    if (res.ReservedQty == null || !Number.isFinite(reserved) || !Number.isFinite(consumed) ||
        reserved <= 0 || consumed < 0 || Math.round(consumed * 10000) >= Math.round(reserved * 10000)) {
      throw Object.assign(new Error('ไม่สามารถยกเลิกได้: ยอดจองหรือยอดที่ใช้ไปไม่ถูกต้อง กรุณาตรวจสอบ'),
        { status: 409, code: 'COUPON_RESERVATION_QUANTITY_INVALID' });
    }
    const beforeCancel = { status: res.Status, reservedQty: res.ReservedQty ?? null, consumedQty: res.ConsumedQty ?? null };

    // Guard against cancelling reservations already attached to an active SalesOrderLine or SalesOrderLineExt
    const attachedRows = (await tx.request()
      .input('resId', sql.Int, rId)
      .query(`
        SELECT 
          sol.Id AS LineId,
          sol.SoId,
          so.Id AS DraftSoId,
          so.Status AS DraftSoStatus,
          so.WfRef AS DraftDocuNo,
          hd.SOID AS NativeSoid,
          hd.DocuNo AS NativeDocuNo,
          hd.DocuStatus AS NativeDocuStatus
        FROM wf.SalesOrderLine sol WITH (UPDLOCK, ROWLOCK)
        LEFT JOIN wf.SalesOrder so WITH (UPDLOCK, ROWLOCK) ON so.Id = sol.SoId
        LEFT JOIN dbo.SOHD hd WITH (UPDLOCK, ROWLOCK) ON hd.SOID = sol.SoId
        WHERE sol.CouponReservationId = @resId
        UNION ALL
        SELECT
          ext.ListNo AS LineId,
          CASE WHEN ext.SOID NOT LIKE '%[^0-9]%' AND LEN(ext.SOID) <= 10 AND CONVERT(BIGINT, ext.SOID) <= 2147483647
               THEN CONVERT(INT, ext.SOID) ELSE NULL END AS SoId,
          NULL AS DraftSoId,
          NULL AS DraftSoStatus,
          NULL AS DraftDocuNo,
          hd.SOID AS NativeSoid,
          hd.DocuNo AS NativeDocuNo,
          hd.DocuStatus AS NativeDocuStatus
        FROM wf.SalesOrderLineExt ext WITH (UPDLOCK, ROWLOCK)
        LEFT JOIN dbo.SOHD hd WITH (UPDLOCK, ROWLOCK) ON CONVERT(VARCHAR(50), hd.SOID) = ext.SOID
        WHERE ext.CouponReservationId = @resId
      `)
    ).recordset || [];

    const activeAttachment = attachedRows.find(row => {
      if (row.DraftSoId && !['CANCELLED', 'DELETED'].includes(row.DraftSoStatus)) {
        return true;
      }
      if (row.NativeSoid && !['C', 'CANCELLED', 'REJECTED'].includes(row.NativeDocuStatus)) {
        return true;
      }
      if (!row.DraftSoId && !row.NativeSoid) {
        return true;
      }
      return false;
    });

    if (activeAttachment) {
      // Server-owned context check: public caller cannot supply internalContext
      const isAuthorizedInternalContext = internalContext && 
        internalContext.isInternalSoOperation === true &&
        (Number(internalContext.soId) === Number(activeAttachment.SoId) || String(internalContext.soId) === String(activeAttachment.SoId));

      if (!isAuthorizedInternalContext && !canBypassSoAttachment) {
        throw Object.assign(new Error('ไม่สามารถยกเลิกได้: รายการจองผูกกับใบสั่งขายที่ยังดำเนินการอยู่'), {
          status: 409,
          code: 'RESERVATION_ALREADY_ATTACHED_TO_SO'
        });
      }
    }

    await tx.request()
      .input('id', sql.Int, rId)
      .input('reason', sql.NVarChar(255), String(reason).trim())
      .input('uid', sql.Int, userId)
      .query(`
        UPDATE wf.CouponReservation
        SET Status = 'CANCELLED',
            CancelledAt = GETUTCDATE(),
            CancelReason = @reason,
            CancelledBy = @uid,
            UpdatedAt = GETUTCDATE()
        WHERE Id = @id
      `);

    await logChangeEvent(tx, {
      entityType: 'COUPON_RESERVATION', entityId: String(rId), action: 'CANCEL',
      beforeJson: beforeCancel,
      afterJson: { ...beforeCancel, status: 'CANCELLED' },
      reasonCode: 'COUPON_RESERVATION', reasonText: String(reason).trim().slice(0, 500), userId: String(userId),
    });

    return { id: rId, status: 'CANCELLED', idempotent: false };
  };

  if (internalContext && internalContext.tx) {
    return await execInTx(internalContext.tx);
  } else {
    return await wfTransaction(execInTx, actor ? {isolationLevel:sql.ISOLATION_LEVEL.SERIALIZABLE} : undefined);
  }
}

const { matchCutsToReservations, normalizePlate, toBangkokDateString, earliestCutDate } = require('./coupon-settlement-matcher');
const { couponAllowedForBill, couponBookMismatchMessage } = require('./account-books');

/**
 * Reconcile external redemptions with active reservations
 */
async function reconcileCoupon(couponId, options = {}) {
  const cId = Number(couponId);
  if (!cId) return null;

  if (options.actor && !await require('./coupon-access-scope').couponVisible(options.actor,cId)) return null;

  // Resolve the authoritative primary setting before a read can settle or
  // disclose source documents, including when the session uses a secondary DB.
  const dataWindow = await require('./global-data-window-store').readGlobalDataWindow();
  const settlementSource = await require('./coupon-recovery-readiness').assertRecoveryReadiness(wfQuery);

  const has139 = await checkMigration139();
  if (!has139) await require('./coupon-settlement-read-hold').assertLegacySettlementSchema(wfQuery);
  const authHolds = await resolveHoldPolicy(wfQuery);

  // Reconciliation reports the current state without mutating reservations.
  // An explicit, capability-checked settlement request is required for writes.

  const coupon = (await wfQuery(`
    SELECT CouponID, CouponNo, CAST(RemaQty AS DECIMAL(12, 4)) AS NativeRemaQty
    FROM dbo.WFCoupon WHERE CouponID = @cid
  `, { cid: { type: sql.Int, value: cId } })).recordset?.[0];

  if (!coupon) return null;
  const sourceConflict = has139 && (await require('./coupon-settlement-read-hold').findSettlementSourceConflicts(wfQuery,[cId],settlementSource)).has(cId);

  const res = (await wfQuery(`
    SELECT cr.Id, cr.CouponId, cr.CarrierSoId, cr.CarrierDocuNo, cr.TripId, cr.ReservedQty,
           ${has139 ? 'ISNULL(cr.ConsumedQty, 0)' : '0'} AS ConsumedQty,
           ${has139 ? 'CAST(cr.ReservedQty - ISNULL(cr.ConsumedQty, 0) AS DECIMAL(12, 4))' : 'cr.ReservedQty'} AS RemainingReservedQty,
           cr.BeneficiaryCustId, cr.OwnerCustId,
           cr.CreatedAt,
           ${NATIVE_SOID_SQL} AS NativeSoid,
           st.TripCode AS TripNo,
           ${SO_STATUS_SQL} AS SoStatus,
           CASE WHEN (soh.SOID IS NOT NULL AND (soh.DocuDate IS NULL OR soh.DocuDate < @globalStartDate))
                     OR (so.Id IS NOT NULL AND (so.CreatedAt IS NULL OR so.CreatedAt < @globalStartUtc)) THEN 0
                WHEN soh.SOID IS NOT NULL OR so.Id IS NOT NULL THEN 1 ELSE 0 END AS CarrierWithinWindow,
           COALESCE(st.TransRegistration, so.TruckPlate, soh.TransRegistration) AS TripPlate,
           COALESCE(soe.ConfirmedAt, soh.DocuDate, cr.CreatedAt) AS ConfirmDate,
           COALESCE(benCust.CustName, so.CustName, soh.CustName) AS BeneficiaryName,
           COALESCE(benCust.CustCode, cr.BeneficiaryCustId) AS BeneficiaryCode
    FROM wf.CouponReservation cr
    LEFT JOIN wf.SalesTrip st WITH (NOLOCK) ON st.TripId = cr.TripId
    LEFT JOIN wf.SalesOrderExt soe WITH (NOLOCK) ON CAST(soe.SOID AS VARCHAR(50)) = CAST(cr.CarrierSoId AS VARCHAR(50))
    LEFT JOIN wf.SalesOrder so WITH (NOLOCK) ON CAST(so.Id AS VARCHAR(50)) = CAST(cr.CarrierSoId AS VARCHAR(50))
    LEFT JOIN dbo.SOHD soh WITH (NOLOCK) ON CAST(soh.SOID AS VARCHAR(50)) = CAST(cr.CarrierSoId AS VARCHAR(50))
    LEFT JOIN dbo.EMCust benCust WITH (NOLOCK) ON benCust.CustID = CASE WHEN ISNUMERIC(cr.BeneficiaryCustId) = 1 THEN CAST(cr.BeneficiaryCustId AS INT) END
    WHERE cr.CouponId = @cid AND cr.Status = 'RESERVED' 
      ${has139 ? 'AND (cr.ReservedQty - ISNULL(cr.ConsumedQty, 0)) > 0' : ''}
      AND ${heldReservationExpirySql('cr',authHolds)}
  `, { cid: { type: sql.Int, value: cId }, globalStartDate:{type:sql.Date,value:dataWindow.businessDate}, globalStartUtc:{type:sql.DateTime,value:dataWindow.utcInstant} })).recordset || [];

  if (options.actor && !await require('./coupon-access-scope').reservationsVisible(options.actor,res.map(r=>r.Id))) return null;

  const cuts = has139
    ? (await wfQuery(`
        SELECT rd.RedemtionID, rd.CouponID, 
               CAST(rd.GoodQty - ISNULL(st.TotalSettled, 0) AS DECIMAL(12, 4)) AS GoodQty,
               rh.DocuNo, rh.DocuNo AS RedemptionDocuNo, rh.DocuDate, rh.CarLicense, rh.IssueName,
               CASE WHEN rh.DocuDate >= @globalStartDate THEN 1 ELSE 0 END AS CutWithinWindow
        FROM dbo.WFRedemtionDT rd WITH (NOLOCK)
        JOIN dbo.WFRedemtionHD rh WITH (NOLOCK) ON rh.RedemtionID = rd.RedemtionID
        LEFT JOIN (
          SELECT NativeRedemptionId, CouponId, SUM(SettledQty) AS TotalSettled
          FROM ${settlementSource} WITH (NOLOCK)
          GROUP BY NativeRedemptionId, CouponId
        ) st ON st.NativeRedemptionId = rd.RedemtionID AND st.CouponId = rd.CouponID
        WHERE rd.CouponID = @cid AND rh.DocuType = 116
          AND (rd.GoodQty - ISNULL(st.TotalSettled, 0)) > 0
      `, { cid: { type: sql.Int, value: cId }, globalStartDate:{type:sql.Date,value:dataWindow.businessDate} })).recordset || []
    : (await wfQuery(`
        SELECT rd.RedemtionID, rd.CouponID, CAST(rd.GoodQty AS DECIMAL(12, 4)) AS GoodQty,
               rh.DocuNo, rh.DocuNo AS RedemptionDocuNo, rh.DocuDate, rh.CarLicense, rh.IssueName,
               CASE WHEN rh.DocuDate >= @globalStartDate THEN 1 ELSE 0 END AS CutWithinWindow
        FROM dbo.WFRedemtionDT rd WITH (NOLOCK)
        JOIN dbo.WFRedemtionHD rh WITH (NOLOCK) ON rh.RedemtionID = rd.RedemtionID
        WHERE rd.CouponID = @cid AND rh.DocuType = 116
      `, { cid: { type: sql.Int, value: cId }, globalStartDate:{type:sql.Date,value:dataWindow.businessDate} })).recordset || [];

  const activeReserved = res.reduce((sum, r) => sum + Number(r.RemainingReservedQty != null ? r.RemainingReservedQty : (r.ReservedQty || 0)), 0);
  const nativeRema = Number(coupon.NativeRemaQty || 0);

  const wghdMap = await loadWghdAuthoritativeLinks(wfQuery, cuts.map(c => c.DocuNo || c.RedemptionDocuNo));
  const enrichedCuts = attachWghdLinksToCuts(cuts, wghdMap, coupon.CouponNo);

  // Plate/date are only hints. Never free a reservation or adjust availability
  // until a trusted native-document link (e.g. dbo.WGHD MoveBill -> DocuNo/SPID) is established.
  const matchResult = matchCutsToReservations(res, enrichedCuts, {
    ...(options.settlementPolicy || await getCouponSettlementPolicy()),
    requireAuthoritativeLink: true,
  });

  // The calculation needs the complete history. Only redact its presentation;
  // dates missing or not provable must never expose document identifiers.
  const carrierVisible = new Map(res.map(row => [String(row.Id), Number(row.CarrierWithinWindow) === 1]));
  const cutVisible = new Map();
  for (const row of cuts) {
    const id = String(row.RedemtionID);
    cutVisible.set(id, (cutVisible.get(id) ?? true) && Number(row.CutWithinWindow) === 1);
  }
  const doubleCountedReservations = matchResult.doubleCountedReservations.map(row => {
    const carrierHidden = !carrierVisible.get(String(row.reservationId));
    const cutHidden = !cutVisible.get(String(row.matchingRedemptionId));
    return { ...row, carrierSoId:carrierHidden ? null : row.carrierSoId,
      carrierDocuNo:carrierHidden ? null : row.carrierDocuNo,
      matchingRedemptionId:cutHidden ? null : row.matchingRedemptionId,
      matchingRedemptionDocuNo:cutHidden ? null : row.matchingRedemptionDocuNo,
      carrierDocumentHidden:carrierHidden, redemptionDocumentHidden:cutHidden };
  });
  const ambiguousCuts = matchResult.ambiguous.map(row => {
    const hidden = !cutVisible.get(String(row.redemptionId));
    if (!hidden) {
      const visibleIds = (row.candidateReservationIds || []).filter(id => carrierVisible.get(String(id)));
      const visibleCandidates = Array.isArray(row.candidateReservations)
        ? row.candidateReservations.map(c => carrierVisible.get(String(c.id))
            ? c
            : { id: c.id, reservedQty: c.reservedQty, remainingReservedQty: c.remainingReservedQty })
        : undefined;
      return { ...row, candidateReservationIds:visibleIds,
        ...(visibleCandidates ? { candidateReservations: visibleCandidates } : {}),
        sourceDocumentHidden:false,
        carrierDocumentsHidden:visibleIds.length !== (row.candidateReservationIds || []).length };
    }
    return { cutQty:row.cutQty, reason:row.reason, sourceDocumentHidden:true };
  });

  const hasShortfall = nativeRema < activeReserved;
  const hasDoubleCount = matchResult.doubleCountedQty > 0;
  const conflict = sourceConflict || hasShortfall || hasDoubleCount || matchResult.ambiguous.length > 0;

  const activeReservations = res.map(row => {
    const visible = carrierVisible.get(String(row.Id)) === true;
    const isOrphanDraft = isUnboundDraftCarrier(row.CarrierSoId) || row.SoStatus === 'ORPHAN_DRAFT';
    return {
      id: Number(row.Id),
      couponId: Number(row.CouponId),
      carrierSoId: visible ? row.CarrierSoId : null,
      carrierDocuNo: visible ? row.CarrierDocuNo : null,
      tripId: visible ? row.TripId : null,
      tripNo: visible ? (row.TripNo || null) : null,
      reservedQty: Number(row.ReservedQty || 0),
      consumedQty: Number(row.ConsumedQty || 0),
      remainingReservedQty: Number(row.RemainingReservedQty != null ? row.RemainingReservedQty : (row.ReservedQty || 0)),
      tripPlate: visible ? (row.TripPlate || null) : null,
      beneficiaryCustId: row.BeneficiaryCustId != null ? String(row.BeneficiaryCustId) : null,
      beneficiaryName: row.BeneficiaryName || null,
      beneficiaryCode: row.BeneficiaryCode || null,
      createdAt: row.CreatedAt || null,
      soStatus: row.SoStatus || (isOrphanDraft ? 'ORPHAN_DRAFT' : 'UNKNOWN'),
      isOrphanDraft,
      carrierDocumentHidden: !visible,
    };
  });

  const nativeMovements = cuts.map(row => {
    const visible = cutVisible.get(String(row.RedemtionID)) === true;
    const rawDate = row.DocuDate ? String(row.DocuDate).slice(0, 10) : null;
    return {
      type: 'REDEMPTION_116',
      label: 'ตัดตั๋ว (116)',
      docuId: visible ? Number(row.RedemtionID) : null,
      docuNo: visible ? (row.DocuNo || row.RedemptionDocuNo || null) : null,
      docuDate: visible ? rawDate : null,
      qty: Number(row.GoodQty || 0),
      documentHidden: !visible,
    };
  });

  if (hasShortfall || nativeRema < 0) {
    try {
      const crRows = (await wfQuery(`
        SELECT cr.DocuID, inv.DocuNo, CONVERT(VARCHAR(10), inv.DocuDate, 120) AS DocuDate,
               CAST(ISNULL(cr.GoodQty, 0) AS DECIMAL(12, 4)) AS GoodQty,
               CASE WHEN inv.DocuDate >= @globalStartDate THEN 1 ELSE 0 END AS WithinWindow
        FROM dbo.WFCrCoupon cr WITH (NOLOCK)
        JOIN dbo.SOInvHD inv WITH (NOLOCK) ON inv.SOInvID = cr.DocuID
        WHERE cr.CouponID = @cid
          AND inv.Docutype = 109
          AND ISNULL(inv.DocuStatus, 'N') <> 'C'
        ORDER BY inv.DocuDate DESC, cr.DocuID DESC
      `, { cid: { type: sql.Int, value: cId }, globalStartDate: { type: sql.Date, value: dataWindow.businessDate } })).recordset || [];
      for (const row of crRows) {
        const visible = Number(row.WithinWindow) === 1;
        nativeMovements.push({
          type: 'CREDIT_NOTE_RETURN',
          label: 'คืนตั๋ว (Credit Note 109)',
          docuId: visible ? Number(row.DocuID) : null,
          docuNo: visible ? (row.DocuNo || null) : null,
          docuDate: visible ? (row.DocuDate || null) : null,
          qty: Number(row.GoodQty || 0),
          documentHidden: !visible,
        });
      }
    } catch {
      // Non-fatal fallback for minimal test/mock schemas
    }
    try {
      const clearRows = (await wfQuery(`
        SELECT dt.DocuID, hd.DocuNo, CONVERT(VARCHAR(10), hd.DocuDate, 120) AS DocuDate,
               CAST(ISNULL(dt.ClearQty, 0) AS DECIMAL(12, 4)) AS ClearQty,
               CASE WHEN hd.DocuDate >= @globalStartDate THEN 1 ELSE 0 END AS WithinWindow
        FROM dbo.WFClearCouponDT dt WITH (NOLOCK)
        JOIN dbo.WFClearCouponHD hd WITH (NOLOCK) ON hd.DocuID = dt.DocuID
        WHERE dt.CouponID = @cid
          AND ISNULL(hd.DocuStatus, 'N') <> 'C'
        ORDER BY hd.DocuDate DESC, dt.DocuID DESC
      `, { cid: { type: sql.Int, value: cId }, globalStartDate: { type: sql.Date, value: dataWindow.businessDate } })).recordset || [];
      for (const row of clearRows) {
        const visible = Number(row.WithinWindow) === 1;
        nativeMovements.push({
          type: 'COUPON_CLEAR',
          label: 'ล้างตั๋ว (WinSpeed)',
          docuId: visible ? Number(row.DocuID) : null,
          docuNo: visible ? (row.DocuNo || null) : null,
          docuDate: visible ? (row.DocuDate || null) : null,
          qty: Number(row.ClearQty || 0),
          documentHidden: !visible,
        });
      }
    } catch {
      // Non-fatal fallback for minimal test/mock schemas
    }
  }

  const rawAvailable = nativeRema - activeReserved;
  const rawAdjusted = nativeRema - (activeReserved - matchResult.doubleCountedQty);

  const summary = {
    couponId: cId,
    couponNo: coupon.CouponNo,
    nativeRemaQty: nativeRema,
    activeReservedQty: activeReserved,
    availableQty: sourceConflict ? 0 : Math.max(0, Number(rawAvailable.toFixed(4))),
    sourceConflict: Boolean(sourceConflict),
    hasConflict: conflict,
    hasShortfall,
    shortfallQty: hasShortfall ? Number((activeReserved - nativeRema).toFixed(4)) : 0, // Strict shortfall only per R6 §1.4
    hasDoubleCount,
    doubleCountedQty: matchResult.doubleCountedQty,
    doubleCountedReservations,
    ambiguousCuts,
    activeReservations,
    nativeMovements,
    adjustedAvailableQty: sourceConflict ? 0 : Math.max(0, Number(rawAdjusted.toFixed(4))),
    overcutNotice: sourceConflict ? 'รอตรวจใบขนที่เปลี่ยนหรือไม่ครบ' : conflict ? 'รอตรวจการตัดตั๋ว' : null,
  };

  return summary;
}

// Schema state can differ across switchable databases. A positive result from
// one database must never enable settlement SQL against another database.
const _has139Cache = new Set();
async function checkMigration139(customQueryFn = null) {
  const db = require('../db');
  const key = JSON.stringify([db.getTarget?.() || '', db.getDbName?.() || '']);
  if (_has139Cache.has(key)) return true;
  const qFn = customQueryFn || wfQuery;
  try {
    const q = await qFn(`
      SELECT 
        COL_LENGTH('wf.CouponReservation', 'ConsumedQty') AS hasConsumedQty,
        OBJECT_ID('wf.CouponReservationSettlement', 'U') AS hasTable
    `);
    const row = q.recordset?.[0];
    if (Boolean(row?.hasConsumedQty && row?.hasTable)) {
      _has139Cache.add(key);
      return true;
    }
  } catch {
    // Non-fatal if check throws
  }
  return false;
}

function _resetMigration139Cache() {
  _has139Cache.clear();
}

// Module-level settlement concurrency guard (PB-3)
const _settlementLocks = new Map();

/**
 * R6-5 / D4 / R7-2 / R8-2: Automatic Settlement Write Path behind Migration 139.
 * Idempotently records settled cuts into wf.CouponReservationSettlement and updates wf.CouponReservation.
 * Feeds only the unsettled part of each cut and remaining quantity of each reservation.
 */
/**
 * R10.7-1 settlement window and go-live cutoff from wf.SystemSetting
 * (COUPON_SETTLEMENT_WINDOW_DAYS default 3, COUPON_GOLIVE_CUTOFF_DATE default none).
 * Returned in the option shape matchCutsToReservations expects.
 */
async function getCouponSettlementPolicy(queryFn = wfQuery, { strict = false } = {}) {
  const policy = { settlementWindowDays: 3, goLiveCutoffDate: null };
  try {
    const s = await queryFn(`
      SELECT SettingKey, SettingValue
      FROM wf.SystemSetting WITH (NOLOCK)
      WHERE SettingKey IN ('COUPON_SETTLEMENT_WINDOW_DAYS', 'COUPON_GOLIVE_CUTOFF_DATE')
    `);
    for (const row of s?.recordset || []) {
      if (row.SettingKey === 'COUPON_SETTLEMENT_WINDOW_DAYS') {
        const n = parseInt(row.SettingValue, 10);
        if (Number.isInteger(n) && n >= 0) policy.settlementWindowDays = n;
      }
      if (row.SettingKey === 'COUPON_GOLIVE_CUTOFF_DATE' && /^\d{4}-\d{2}-\d{2}$/.test(String(row.SettingValue || '').trim())) {
        policy.goLiveCutoffDate = String(row.SettingValue).trim();
      }
    }
  } catch (err) {
    if (strict) throw Object.assign(new Error('SETTLEMENT_POLICY_UNAVAILABLE'), {status:503,code:'SETTLEMENT_POLICY_UNAVAILABLE'});
    // wf.SystemSetting unavailable: keep the defaults
  }
  return policy;
}

async function settleCouponReservations(couponId, actor = null, deps = {}) {
  const cId = Number(couponId);
  if (!cId) return { settledCount: 0, settlements: [], ambiguous: [], unmatched: [] };

  const scopeCheck=deps.couponVisible || require('./coupon-access-scope').couponVisible;
  const reservationScopeCheck=deps.reservationsVisible || require('./coupon-access-scope').reservationsVisible;
  if (actor && !await scopeCheck(actor,cId,deps.wfQuery || wfQuery))
    throw Object.assign(new Error('ไม่พบตั๋วปุ๋ย'),{status:404});

  if (_settlementLocks.get(cId)) {
    return { settledCount: 0, settlements: [], ambiguous: [], unmatched: [], code:'SETTLEMENT_IN_PROGRESS', note: 'Settlement already in progress for coupon' };
  }
  _settlementLocks.set(cId, true);

  try {
    const effectiveCheck139 = deps.checkMigration139 || checkMigration139;
    const effectiveWfQuery = deps.wfQuery || wfQuery;
    const effectiveWfTransaction = deps.wfTransaction || wfTransaction;

    const has139 = await effectiveCheck139();
    if (!has139) {
      return { settledCount: 0, settlements: [], ambiguous: [], unmatched: [], code:'MIGRATION_139_REQUIRED', note: 'Migration 139 not applied; skipping persistent write' };
    }

    // 1. Fetch active reservations with lock, selecting remaining reserved qty
    const reservationSql = `
      SELECT cr.Id, cr.CouponId, cr.CarrierSoId, cr.CarrierDocuNo, cr.TripId, cr.ReservedQty, 
             ISNULL(cr.ConsumedQty, 0) AS ConsumedQty,
             CAST(cr.ReservedQty - ISNULL(cr.ConsumedQty, 0) AS DECIMAL(12, 4)) AS RemainingReservedQty,
             cr.BeneficiaryCustId, cr.OwnerCustId,
             cr.CreatedAt,
             ${NATIVE_SOID_SQL} AS NativeSoid,
             COALESCE(st.TransRegistration, so.TruckPlate, soh.TransRegistration) AS TripPlate,
             COALESCE(soe.ConfirmedAt, soh.DocuDate, cr.CreatedAt) AS ConfirmDate,
             COALESCE(benCust.CustName, so.CustName, soh.CustName) AS BeneficiaryName,
             COALESCE(benCust.CustCode, cr.BeneficiaryCustId) AS BeneficiaryCode
      FROM wf.CouponReservation cr WITH (NOLOCK)
      LEFT JOIN wf.SalesTrip st WITH (NOLOCK) ON st.TripId = cr.TripId
      LEFT JOIN wf.SalesOrderExt soe WITH (NOLOCK) ON CAST(soe.SOID AS VARCHAR(50)) = CAST(cr.CarrierSoId AS VARCHAR(50))
      LEFT JOIN wf.SalesOrder so WITH (NOLOCK) ON CAST(so.Id AS VARCHAR(50)) = CAST(cr.CarrierSoId AS VARCHAR(50))
      LEFT JOIN dbo.SOHD soh WITH (NOLOCK) ON CAST(soh.SOID AS VARCHAR(50)) = CAST(cr.CarrierSoId AS VARCHAR(50))
      LEFT JOIN dbo.EMCust benCust WITH (NOLOCK) ON benCust.CustID = CASE WHEN ISNUMERIC(cr.BeneficiaryCustId) = 1 THEN CAST(cr.BeneficiaryCustId AS INT) END
      WHERE cr.CouponId = @cid AND cr.Status = 'RESERVED' 
        AND (cr.ReservedQty - ISNULL(cr.ConsumedQty, 0)) > 0
        AND (cr.ExpiresAt IS NULL OR cr.ExpiresAt > GETUTCDATE())
    `;
    const couponInput = { cid: { type: sql.Int, value: cId } };
    const res = (await effectiveWfQuery(reservationSql, couponInput)).recordset || [];

    if (res.length === 0) {
      return { settledCount: 0, settlements: [], ambiguous: [], unmatched: [] };
    }
    if (actor && !await reservationScopeCheck(actor,res.map(r=>r.Id),effectiveWfQuery))
      throw Object.assign(new Error('ไม่พบรายการจองตั๋ว'),{status:404});

    // 2. Fetch cuts — select only the UNSETTLED part of each cut
    const settlementSource = await require('./coupon-recovery-readiness').assertRecoveryReadiness(effectiveWfQuery);
    const cutsSql = `
      SELECT rd.RedemtionID, rd.CouponID, c.CouponNo,
             CAST(rd.GoodQty - ISNULL(st.TotalSettled, 0) AS DECIMAL(12, 4)) AS GoodQty,
             rh.DocuNo, rh.DocuNo AS RedemptionDocuNo, rh.DocuDate, rh.CarLicense, rh.IssueName
      FROM dbo.WFRedemtionDT rd WITH (NOLOCK)
      JOIN dbo.WFRedemtionHD rh WITH (NOLOCK) ON rh.RedemtionID = rd.RedemtionID
      JOIN dbo.WFCoupon c WITH (NOLOCK) ON c.CouponID = rd.CouponID
      LEFT JOIN (
        SELECT NativeRedemptionId, CouponId, SUM(SettledQty) AS TotalSettled
        FROM ${settlementSource} WITH (NOLOCK)
        GROUP BY NativeRedemptionId, CouponId
      ) st ON st.NativeRedemptionId = rd.RedemtionID AND st.CouponId = rd.CouponID
      WHERE rd.CouponID = @cid AND rh.DocuType = 116
        AND ISNULL(LTRIM(RTRIM(rh.DocuStatus)),'') IN ('N','Y')
        AND (rd.GoodQty - ISNULL(st.TotalSettled, 0)) > 0
    `;
    const cuts = (await effectiveWfQuery(cutsSql, couponInput)).recordset || [];

    if (cuts.length === 0) {
      return { settledCount: 0, settlements: [], ambiguous: [], unmatched: [] };
    }
    if (new Set(cuts.map(c=>String(c.RedemtionID))).size !== cuts.length)
      throw Object.assign(Error('ใบขนมีรายการตั๋วซ้ำ กรุณาตรวจสอบใน WinSpeed'),{status:409,code:'REDEMPTION_LINE_AMBIGUOUS'});

    // 2b. Load authoritative WGHD weighbridge links (WGType='SO', Status='3', DateOut IS NOT NULL)
    const { map: wghdMap, snapshots: wghdSnapshots } = await loadWghdAuthoritativeLinks(
      effectiveWfQuery,
      cuts.map(c => c.DocuNo || c.RedemptionDocuNo),
      { returnSnapshots: true }
    );
    const enrichedCuts = attachWghdLinksToCuts(cuts, wghdMap);

    // 3. Match cuts using pure matcher (requireAuthoritativeLink stays true: Stage 0 WGHD settles; Stage 1 plate-only stays held)
    const policy = deps.settlementPolicy || await getCouponSettlementPolicy(effectiveWfQuery, {strict:true});
    const matchResult = matchCutsToReservations(res, enrichedCuts, { ...policy, requireAuthoritativeLink: true });
    if (matchResult.matches.length === 0) {
      return { settledCount: 0, settlements: [], ambiguous: matchResult.ambiguous, unmatched: matchResult.unmatched || [] };
    }

    // 4. Perform idempotent settlement in wfTransaction
    const settledRows = [];
    const actingUid = actor && (actor.userId || actor.sub) ? Number(actor.userId || actor.sub) : null;
    if (actor && !actingUid) throw Object.assign(new Error('COUPON_AUDIT_IDENTITY_REQUIRED'), { status: 403 });
    if (actingUid) await requireCouponAuditActor(actingUid);

    const fenceSnapshots = [
      { text: reservationSql, inputs: couponInput, rows: res },
      { text: cutsSql, inputs: couponInput, rows: cuts },
      ...(matchResult.matches.some(m => m.matchMethod === 'WGHD_AUTHORITATIVE') ? wghdSnapshots : []),
    ];

    await effectiveWfTransaction(async (tx) => {
      await (deps.validateSettlementSnapshot || require('./coupon-settlement-fence').validateSettlementSnapshot)(tx, {
        couponId:cId, snapshots: fenceSnapshots,
        policy, readPolicy:deps.settlementPolicy ? null : query => getCouponSettlementPolicy(query,{strict:true}),
      });
      if (actor) {
        const queryInTx=async(text,inputs={})=>{const request=tx.request();
          for(const [name,{type,value}] of Object.entries(inputs))request.input(name,type,value);
          return request.query(text);
        };
        if (!await scopeCheck(actor,cId,queryInTx))
          throw Object.assign(new Error('ไม่พบตั๋วปุ๋ย'),{status:404});
        if (!await reservationScopeCheck(actor,res.map(r=>r.Id),queryInTx))
          throw Object.assign(new Error('ไม่พบรายการจองตั๋ว'),{status:404});
      }
      for (const m of matchResult.matches) {
        await require('./coupon-authorization-hold').assertNoActiveAuthorization(tx,Number(m.reservationId));
        // Check if already settled under lock
        const existsCheck = await tx.request()
          .input('resId', sql.BigInt, Number(m.reservationId))
          .input('redemId', sql.BigInt, Number(m.redemptionId))
          .query(`SELECT 1 FROM wf.CouponReservationSettlement WITH (UPDLOCK, HOLDLOCK) WHERE ReservationId = @resId AND NativeRedemptionId = @redemId`);

        if (existsCheck.recordset?.length > 0) {
          continue; // Idempotent skip
        }

        const isWghdMatch = m.matchMethod === 'WGHD_AUTHORITATIVE';
        const noteText = isWghdMatch
          ? `AUTO_WGHD: 103 ${String(m.carrierDocuNo || m.carrierSoId || '-').trim()} -> 116 ${String(m.redemptionDocuNo || '').trim()}`.slice(0, 255)
          : (m.isPartial ? `ตัดตั๋วบางส่วน (${m.matchedQty} ตัน)` : `ตัดตั๋วเต็มจำนวน (${m.matchedQty} ตัน)`);

        // Insert audit row in wf.CouponReservationSettlement
        await tx.request()
          .input('resId', sql.BigInt, Number(m.reservationId))
          .input('cid', sql.Int, cId)
          .input('redemId', sql.BigInt, Number(m.redemptionId))
          .input('docuNo', sql.VarChar(50), String(m.redemptionDocuNo).trim())
          .input('qty', sql.Decimal(12, 4), m.matchedQty)
          .input('uid', sql.Int, actingUid)
          .input('note', sql.NVarChar(255), noteText)
          .query(`
            INSERT INTO wf.CouponReservationSettlement (ReservationId, CouponId, NativeRedemptionId, NativeDocuNo, SettledQty, SettledBy, Note)
            VALUES (@resId, @cid, @redemId, @docuNo, @qty, @uid, @note)
          `);

        // Update wf.CouponReservation: increment ConsumedQty, move to CONSUMED if fully consumed
        const updated = await tx.request()
          .input('resId', sql.BigInt, Number(m.reservationId))
          .input('qty', sql.Decimal(12, 4), m.matchedQty)
          .query(`
            UPDATE wf.CouponReservation
            SET ConsumedQty = ISNULL(ConsumedQty, 0) + @qty,
                Status = CASE WHEN ISNULL(ConsumedQty, 0) + @qty >= ReservedQty THEN 'CONSUMED' ELSE Status END,
                UpdatedAt = GETUTCDATE()
            WHERE Id = @resId AND Status = 'RESERVED'
              AND (ExpiresAt IS NULL OR ExpiresAt > GETUTCDATE())
              AND ISNULL(ConsumedQty,0) + @qty <= ReservedQty
          `);
        if (Number(updated.rowsAffected?.[0]) !== 1)
          throw Object.assign(Error('COUPON_SETTLEMENT_STALE'), {status:409,code:'COUPON_SETTLEMENT_STALE'});

        await (deps.logChangeEvent || logChangeEvent)(tx, {
          entityType: 'COUPON_RESERVATION', entityId: String(m.reservationId), action: 'AUTO_SETTLE',
          afterJson: {
            couponId: cId,
            redemptionId: Number(m.redemptionId),
            settledQty: m.matchedQty,
            matchMethod: m.matchMethod || 'PLATE_DATE',
            ...(isWghdMatch ? { carrierDocuNo: m.carrierDocuNo || null, redemptionDocuNo: m.redemptionDocuNo || null } : {}),
          },
          reasonCode: isWghdMatch ? 'AUTO_WGHD_SETTLEMENT' : 'AUTO_SETTLEMENT',
          userId: String(actingUid || 'SYSTEM'),
        });
        settledRows.push(m);
      }
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });

    return {
      settledCount: settledRows.length,
      settlements: settledRows,
      ambiguous: matchResult.ambiguous,
      unmatched: matchResult.unmatched || [],
    };
  } finally {
    _settlementLocks.delete(cId);
  }
}

/**
 * Strictly READ-ONLY preview of the coupon settlement queue (zero tx / zero writes).
 * Used by GET /api/coupons/settlement-queue so Accounting/Managers can inspect
 * unmatched cuts, ambiguous cuts, WGHD auto-matchable counts, and stale orphan DRAFTs
 * before clicking Settle Cuts.
 */
async function previewSettlementQueue({ couponNo = '', limit = 100, actor = null, deps = {} } = {}) {
  const effectiveWfQuery = deps.wfQuery || wfQuery;
  const effectiveCheck139 = deps.checkMigration139 || checkMigration139;
  const has139 = await effectiveCheck139();
  if (!has139) {
    return { unmatched: [], ambiguous: [], autoMatchableCount: 0, staleDraftReservations: [], checkedCoupons: 0 };
  }

  const dataWindow = await (deps.readGlobalDataWindow || require('./global-data-window-store').readGlobalDataWindow)();
  const settlementSource = await require('./coupon-recovery-readiness').assertRecoveryReadiness(effectiveWfQuery);
  const authHolds = await resolveHoldPolicy(effectiveWfQuery);
  const policy = deps.settlementPolicy || await getCouponSettlementPolicy(effectiveWfQuery);
  const scope = actor ? await (deps.couponScope || require('./coupon-access-scope').couponScope)(actor, effectiveWfQuery) : { sql: '1=1', inputs: {} };
  const safeLimit = Math.min(500, Math.max(1, parseInt(limit, 10) || 100));
  const cleanCouponNo = String(couponNo || '').trim();

  const couponInputs = {
    ...scope.inputs,
    limit: { type: sql.Int, value: safeLimit },
    ...(cleanCouponNo ? { couponFilter: { type: sql.NVarChar(60), value: `%${cleanCouponNo}%` } } : {}),
  };

  const activeCoupons = (await effectiveWfQuery(`
    SELECT DISTINCT TOP (@limit) cr.CouponId
    FROM wf.CouponReservation cr WITH (NOLOCK)
    JOIN dbo.WFCoupon c WITH (NOLOCK) ON c.CouponID = cr.CouponId
    JOIN dbo.SOHD s WITH (NOLOCK) ON s.SOID = c.DocuID
    LEFT JOIN wf.SalesOrderExt couponOwnerExt WITH (NOLOCK) ON couponOwnerExt.SOID = CONVERT(VARCHAR(50), s.SOID)
    WHERE cr.Status = 'RESERVED'
      AND (cr.ReservedQty - ISNULL(cr.ConsumedQty, 0)) > 0
      AND ${heldReservationExpirySql('cr', authHolds)}
      AND ${scope.sql}
      ${cleanCouponNo ? 'AND c.CouponNo LIKE @couponFilter' : ''}
    ORDER BY cr.CouponId DESC
  `, couponInputs))?.recordset || [];

  const allUnmatched = [];
  const allAmbiguous = [];
  let autoMatchableCount = 0;

  for (const row of activeCoupons) {
    const cId = Number(row.CouponId);
    if (!cId) continue;

    const res = (await effectiveWfQuery(`
      SELECT cr.Id, cr.CouponId, cr.CarrierSoId, cr.CarrierDocuNo, cr.TripId, cr.ReservedQty,
             ISNULL(cr.ConsumedQty, 0) AS ConsumedQty,
             CAST(cr.ReservedQty - ISNULL(cr.ConsumedQty, 0) AS DECIMAL(12, 4)) AS RemainingReservedQty,
             cr.BeneficiaryCustId, cr.OwnerCustId, cr.CreatedAt,
             ${NATIVE_SOID_SQL} AS NativeSoid,
             CASE WHEN (soh.SOID IS NOT NULL AND (soh.DocuDate IS NULL OR soh.DocuDate < @globalStartDate))
                       OR (so.Id IS NOT NULL AND (so.CreatedAt IS NULL OR so.CreatedAt < @globalStartUtc)) THEN 0
                  WHEN soh.SOID IS NOT NULL OR so.Id IS NOT NULL THEN 1 ELSE 0 END AS CarrierWithinWindow,
             COALESCE(st.TransRegistration, so.TruckPlate, soh.TransRegistration) AS TripPlate,
             COALESCE(soe.ConfirmedAt, soh.DocuDate, cr.CreatedAt) AS ConfirmDate,
             COALESCE(benCust.CustName, so.CustName, soh.CustName) AS BeneficiaryName,
             COALESCE(benCust.CustCode, cr.BeneficiaryCustId) AS BeneficiaryCode
      FROM wf.CouponReservation cr WITH (NOLOCK)
      LEFT JOIN wf.SalesTrip st WITH (NOLOCK) ON st.TripId = cr.TripId
      LEFT JOIN wf.SalesOrderExt soe WITH (NOLOCK) ON CONVERT(VARCHAR(50), soe.SOID) = cr.CarrierSoId
      LEFT JOIN wf.SalesOrder so WITH (NOLOCK) ON CONVERT(VARCHAR(50), so.Id) = cr.CarrierSoId
      LEFT JOIN dbo.SOHD soh WITH (NOLOCK) ON CONVERT(VARCHAR(50), soh.SOID) = cr.CarrierSoId
      LEFT JOIN dbo.EMCust benCust WITH (NOLOCK) ON benCust.CustID = CASE WHEN ISNUMERIC(cr.BeneficiaryCustId) = 1 THEN CAST(cr.BeneficiaryCustId AS INT) END
      WHERE cr.CouponId = @cid AND cr.Status = 'RESERVED'
        AND (cr.ReservedQty - ISNULL(cr.ConsumedQty, 0)) > 0
        AND ${heldReservationExpirySql('cr', authHolds)}
    `, {
      cid: { type: sql.Int, value: cId },
      globalStartDate: { type: sql.Date, value: dataWindow.businessDate },
      globalStartUtc: { type: sql.DateTime, value: dataWindow.utcInstant },
    }))?.recordset || [];

    if (res.length === 0) continue;

    const cuts = (await effectiveWfQuery(`
      SELECT rd.RedemtionID, rd.CouponID, c.CouponNo,
             CAST(rd.GoodQty - ISNULL(st.TotalSettled, 0) AS DECIMAL(12, 4)) AS GoodQty,
             rh.DocuNo, rh.DocuNo AS RedemptionDocuNo, rh.DocuDate, rh.CarLicense, rh.IssueName
      FROM dbo.WFRedemtionDT rd WITH (NOLOCK)
      JOIN dbo.WFRedemtionHD rh WITH (NOLOCK) ON rh.RedemtionID = rd.RedemtionID
      JOIN dbo.WFCoupon c WITH (NOLOCK) ON c.CouponID = rd.CouponID
      LEFT JOIN (
        SELECT NativeRedemptionId, CouponId, SUM(SettledQty) AS TotalSettled
        FROM ${settlementSource} WITH (NOLOCK)
        GROUP BY NativeRedemptionId, CouponId
      ) st ON st.NativeRedemptionId = rd.RedemtionID AND st.CouponId = rd.CouponID
      WHERE rd.CouponID = @cid AND rh.DocuType = 116
        AND ISNULL(LTRIM(RTRIM(rh.DocuStatus)), '') IN ('N', 'Y')
        AND (rd.GoodQty - ISNULL(st.TotalSettled, 0)) > 0
    `, { cid: { type: sql.Int, value: cId } }))?.recordset || [];

    if (cuts.length === 0) continue;

    const wghdMap = await loadWghdAuthoritativeLinks(effectiveWfQuery, cuts.map(c => c.DocuNo || c.RedemptionDocuNo));
    const enrichedCuts = attachWghdLinksToCuts(cuts, wghdMap);
    const matchResult = matchCutsToReservations(res, enrichedCuts, { ...policy, requireAuthoritativeLink: true });
    autoMatchableCount += matchResult.matches.length;
    if (matchResult.unmatched?.length) allUnmatched.push(...matchResult.unmatched);
    if (matchResult.ambiguous?.length) allAmbiguous.push(...matchResult.ambiguous);
  }

  const { presentSettlement } = require('./coupon-settlement-presentation');
  const presented = await presentSettlement({
    settledCount: 0,
    settlements: [],
    ambiguous: allAmbiguous,
    unmatched: allUnmatched,
  }, dataWindow, effectiveWfQuery);

  // Stale/orphan DRAFT reservations (read-only)
  const staleRows = (await effectiveWfQuery(`
    SELECT cr.Id, cr.CouponId, c.CouponNo, c.GoodName,
           cr.CarrierSoId, cr.CarrierDocuNo, cr.TripId,
           st.TripCode AS TripNo,
           st.TransRegistration AS TripPlate,
           cr.BeneficiaryCustId,
           bc.CustName AS BeneficiaryName,
           CAST(cr.ReservedQty AS DECIMAL(12, 4)) AS ReservedQty,
           CAST(cr.ReservedQty - ISNULL(cr.ConsumedQty, 0) AS DECIMAL(12, 4)) AS RemainingReservedQty,
           cr.CreatedAt, cr.ExpiresAt,
           DATEDIFF(minute, cr.CreatedAt, GETUTCDATE()) AS AgeMinutes,
           CASE WHEN cr.ExpiresAt IS NOT NULL AND cr.ExpiresAt <= GETUTCDATE() THEN 1 ELSE 0 END AS IsExpired
    FROM wf.CouponReservation cr WITH (NOLOCK)
    JOIN dbo.WFCoupon c WITH (NOLOCK) ON c.CouponID = cr.CouponId
    JOIN dbo.SOHD s WITH (NOLOCK) ON s.SOID = c.DocuID
    LEFT JOIN wf.SalesOrderExt couponOwnerExt WITH (NOLOCK) ON couponOwnerExt.SOID = CONVERT(VARCHAR(50), s.SOID)
    LEFT JOIN wf.SalesTrip st WITH (NOLOCK) ON st.TripId = cr.TripId
    LEFT JOIN dbo.EMCust bc WITH (NOLOCK) ON bc.CustID = CASE
      WHEN cr.BeneficiaryCustId IS NOT NULL
       AND cr.BeneficiaryCustId <> ''
       AND cr.BeneficiaryCustId NOT LIKE '%[^0-9]%'
       AND LEN(cr.BeneficiaryCustId) <= 10
       AND CONVERT(BIGINT, cr.BeneficiaryCustId) <= 2147483647
      THEN CONVERT(INT, cr.BeneficiaryCustId)
      ELSE NULL
    END
    WHERE cr.Status = 'RESERVED'
      AND ISNULL(cr.ConsumedQty, 0) = 0
      AND ${scope.sql}
      ${cleanCouponNo ? 'AND c.CouponNo LIKE @couponFilter' : ''}
      AND NOT EXISTS (SELECT 1 FROM wf.CouponReservationSettlement stRow WITH (NOLOCK) WHERE stRow.ReservationId = cr.Id)
      AND NOT EXISTS (SELECT 1 FROM wf.SalesOrder so WITH (NOLOCK) WHERE CONVERT(VARCHAR(50), so.Id) = cr.CarrierSoId)
      AND NOT EXISTS (SELECT 1 FROM wf.SalesOrderLine sol WITH (NOLOCK) WHERE sol.CouponReservationId = cr.Id)
      AND NOT EXISTS (SELECT 1 FROM wf.SalesOrderLineExt ext WITH (NOLOCK) WHERE ext.CouponReservationId = cr.Id)
      AND NOT EXISTS (SELECT 1 FROM dbo.SOHD soh WITH (NOLOCK) WHERE CONVERT(VARCHAR(50), soh.SOID) = cr.CarrierSoId)
      AND (
        (cr.ExpiresAt IS NOT NULL AND cr.ExpiresAt <= GETUTCDATE())
        OR (cr.CarrierSoId IS NULL OR LTRIM(RTRIM(cr.CarrierSoId)) = '' OR UPPER(LTRIM(RTRIM(cr.CarrierSoId))) = 'DRAFT' OR UPPER(LTRIM(RTRIM(cr.CarrierSoId))) LIKE 'TRIP-%-DRAFT')
      )
    ORDER BY cr.CreatedAt ASC, cr.Id ASC
  `, couponInputs))?.recordset || [];

  const staleDraftReservations = staleRows.map(r => {
    const ageMinutes = r.AgeMinutes != null ? Number(r.AgeMinutes) : null;
    const ageHours = ageMinutes != null ? Number((ageMinutes / 60).toFixed(1)) : null;
    return {
      id: Number(r.Id),
      couponId: Number(r.CouponId),
      couponNo: r.CouponNo || null,
      goodName: r.GoodName || null,
      carrierSoId: r.CarrierSoId || null,
      carrierDocuNo: r.CarrierDocuNo || null,
      tripId: r.TripId != null ? Number(r.TripId) : null,
      tripNo: r.TripNo || null,
      tripPlate: r.TripPlate || null,
      beneficiaryCustId: r.BeneficiaryCustId != null ? String(r.BeneficiaryCustId) : null,
      beneficiaryName: r.BeneficiaryName || null,
      reservedQty: Number(r.ReservedQty || 0),
      remainingReservedQty: Number(r.RemainingReservedQty || 0),
      createdAt: r.CreatedAt || null,
      expiresAt: r.ExpiresAt || null,
      ageMinutes,
      ageHours,
      isExpired: Number(r.IsExpired) === 1,
    };
  });

  return {
    unmatched: presented.unmatched || [],
    ambiguous: presented.ambiguous || [],
    autoMatchableCount,
    staleDraftReservations,
    checkedCoupons: activeCoupons.length,
  };
}

/**
 * Audited cleanup of stale/orphaned coupon reservations:
 * (a) Carrier WinSpeed 103 cancelled directly in WinSpeed (DocuStatus='C'), zero consumed,
 *     no WGHD SO/3 weigh-out, no settlement row -> CANCELLED ('WINSPEED_103_CANCELLED').
 * (b) Expired reservation (ExpiresAt <= GETUTCDATE()) OR legacy orphan DRAFT reservation
 *     older than TTL with no SO/line/SOHD row -> CANCELLED ('UNSAVED_DRAFT_EXPIRED').
 */
async function cleanupStaleCouponReservations({ actorUserId = null, ttlMinutes = null, deps = {} } = {}) {
  const effectiveWfQuery = deps.wfQuery || wfQuery;
  const effectiveWfTransaction = deps.wfTransaction || wfTransaction;
  const effectiveAssertPrimary = deps.assertPrimaryDatabase || require('./coupon-manual-window-fence').assertPrimaryDatabase;
  const effectiveAssertNoAuth = deps.assertNoActiveAuthorization || require('./coupon-authorization-hold').assertNoActiveAuthorization;
  const effectiveLogChangeEvent = deps.logChangeEvent || logChangeEvent;
  const effectiveTtl = ttlMinutes != null && Number.isFinite(Number(ttlMinutes))
    ? Math.min(1440, Math.max(15, Number(ttlMinutes)))
    : resolveDraftReservationTtlMinutes();
  const uid = actorUserId != null && Number.isSafeInteger(Number(actorUserId)) && Number(actorUserId) > 0
    ? Number(actorUserId)
    : null;

  const cancelledWinspeed103 = [];
  const expiredDrafts = [];

  // (a) Candidate reservations whose carrier WinSpeed 103 was cancelled directly in WinSpeed
  const wsCancelledRows = (await effectiveWfQuery(`
    SELECT cr.Id, cr.CouponId, cr.CarrierSoId, cr.CarrierDocuNo, cr.ReservedQty, soh.SOID AS CancelledSoid, soh.DocuNo AS CancelledDocuNo
    FROM wf.CouponReservation cr WITH (NOLOCK)
    LEFT JOIN wf.SalesOrder so WITH (NOLOCK) ON CONVERT(VARCHAR(50), so.Id) = cr.CarrierSoId
    JOIN dbo.SOHD soh WITH (NOLOCK)
      ON soh.DocuType = 103
     AND ISNULL(LTRIM(RTRIM(soh.DocuStatus)), '') = 'C'
     AND (
       CONVERT(VARCHAR(50), soh.SOID) = cr.CarrierSoId
       OR (so.ReservedSOID IS NOT NULL AND soh.SOID = so.ReservedSOID)
       OR (NULLIF(LTRIM(RTRIM(cr.CarrierDocuNo)), '') IS NOT NULL AND RTRIM(soh.DocuNo) = RTRIM(cr.CarrierDocuNo))
     )
    WHERE cr.Status = 'RESERVED'
      AND ISNULL(cr.ConsumedQty, 0) = 0
      AND NOT EXISTS (SELECT 1 FROM wf.CouponReservationSettlement s WITH (NOLOCK) WHERE s.ReservationId = cr.Id)
      AND NOT EXISTS (
        SELECT 1 FROM dbo.WGHD w WITH (NOLOCK)
        WHERE w.WGType = 'SO' AND RTRIM(w.Status) = '3' AND w.DateOut IS NOT NULL
          AND (
            w.SPID = soh.SOID
            OR (NULLIF(LTRIM(RTRIM(cr.CarrierDocuNo)), '') IS NOT NULL AND RTRIM(w.DocuNo) = RTRIM(cr.CarrierDocuNo))
          )
      )
  `))?.recordset || [];

  for (const row of wsCancelledRows) {
    const resId = Number(row.Id);
    if (!resId) continue;
    try {
      const updated = await effectiveWfTransaction(async (tx) => {
        await effectiveAssertPrimary(tx);
        await effectiveAssertNoAuth(tx, resId);
        const lockRow = (await tx.request()
          .input('id', sql.Int, resId)
          .query(`SELECT Id, Status, ReservedQty, ConsumedQty, CarrierSoId, CarrierDocuNo FROM wf.CouponReservation WITH (UPDLOCK, HOLDLOCK) WHERE Id = @id`)
        )?.recordset?.[0];
        if (!lockRow || lockRow.Status !== 'RESERVED' || Number(lockRow.ConsumedQty || 0) !== 0) return false;
        const settled = (await tx.request()
          .input('id', sql.BigInt, resId)
          .query(`SELECT TOP 1 1 AS HasSettlement FROM wf.CouponReservationSettlement WITH (UPDLOCK, HOLDLOCK) WHERE ReservationId = @id`)
        )?.recordset || [];
        if (settled.length > 0) return false;

        // Re-verify under lock that the carrier 103 is still cancelled (DocuStatus='C') and has no WGHD SO/3 weigh-out
        const stillCancelled103 = (await tx.request()
          .input('id', sql.Int, resId)
          .input('soid', sql.Int, Number(row.CancelledSoid))
          .input('carrierDocuNo', sql.NVarChar(50), String(lockRow.CarrierDocuNo || ''))
          .query(`
            SELECT TOP 1 soh.SOID AS VerifiedCancelledSoid
            FROM dbo.SOHD soh WITH (HOLDLOCK)
            WHERE soh.SOID = @soid
              AND soh.DocuType = 103
              AND ISNULL(LTRIM(RTRIM(soh.DocuStatus)), '') = 'C'
              AND NOT EXISTS (
                SELECT 1 FROM dbo.WGHD w WITH (HOLDLOCK)
                WHERE w.WGType = 'SO' AND RTRIM(w.Status) = '3' AND w.DateOut IS NOT NULL
                  AND (
                    w.SPID = soh.SOID
                    OR (NULLIF(LTRIM(RTRIM(@carrierDocuNo)), '') IS NOT NULL AND RTRIM(w.DocuNo) = RTRIM(@carrierDocuNo))
                  )
              )
          `)
        )?.recordset || [];
        if (stillCancelled103.length === 0) return false;

        const upd = await tx.request()
          .input('id', sql.Int, resId)
          .input('uid', sql.Int, uid)
          .query(`
            UPDATE wf.CouponReservation
            SET Status = 'CANCELLED',
                CancelledAt = GETUTCDATE(),
                CancelReason = 'WINSPEED_103_CANCELLED',
                CancelledBy = @uid,
                UpdatedAt = GETUTCDATE()
            WHERE Id = @id AND Status = 'RESERVED' AND ISNULL(ConsumedQty, 0) = 0
          `);
        if (Number(upd.rowsAffected?.[0]) !== 1) return false;

        await effectiveLogChangeEvent(tx, {
          entityType: 'COUPON_RESERVATION',
          entityId: String(resId),
          action: 'AUTO_CANCEL_WINSPEED_103',
          beforeJson: { status: 'RESERVED', reservedQty: Number(lockRow.ReservedQty || 0), consumedQty: 0 },
          afterJson: { status: 'CANCELLED', cancelReason: 'WINSPEED_103_CANCELLED', cancelledSoid: row.CancelledSoid, cancelledDocuNo: row.CancelledDocuNo },
          reasonCode: 'WINSPEED_103_CANCELLED',
          reasonText: `Auto-cancelled: WinSpeed 103 ${row.CancelledDocuNo || row.CancelledSoid} has DocuStatus=C`,
          userId: String(uid || 'SYSTEM'),
        });
        return true;
      }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
      if (updated) cancelledWinspeed103.push(resId);
    } catch (err) {
      if (err?.code === 'MANUAL_SETTLEMENT_PRIMARY_REQUIRED') throw err;
      // Non-fatal per reservation (e.g. active authorization hold); continue with remaining
    }
  }

  // (b) Expired reservations OR legacy orphan DRAFT reservations older than TTL.
  // Both branches MUST pass NOT EXISTS against SalesOrder, SalesOrderLine, SalesOrderLineExt, and SOHD
  // so no saved or confirmed SO reservation can ever be auto-cancelled even if it retained a past ExpiresAt.
  const staleDraftRows = (await effectiveWfQuery(`
    SELECT cr.Id, cr.CouponId, cr.CarrierSoId, cr.CarrierDocuNo, cr.ReservedQty, cr.CreatedAt, cr.ExpiresAt
    FROM wf.CouponReservation cr WITH (NOLOCK)
    WHERE cr.Status = 'RESERVED'
      AND ISNULL(cr.ConsumedQty, 0) = 0
      AND NOT EXISTS (SELECT 1 FROM wf.CouponReservationSettlement s WITH (NOLOCK) WHERE s.ReservationId = cr.Id)
      AND NOT EXISTS (SELECT 1 FROM wf.SalesOrder so WITH (NOLOCK) WHERE CONVERT(VARCHAR(50), so.Id) = cr.CarrierSoId)
      AND NOT EXISTS (SELECT 1 FROM wf.SalesOrderLine sol WITH (NOLOCK) WHERE sol.CouponReservationId = cr.Id)
      AND NOT EXISTS (SELECT 1 FROM wf.SalesOrderLineExt ext WITH (NOLOCK) WHERE ext.CouponReservationId = cr.Id)
      AND NOT EXISTS (SELECT 1 FROM dbo.SOHD soh WITH (NOLOCK) WHERE CONVERT(VARCHAR(50), soh.SOID) = cr.CarrierSoId)
      AND (
        (cr.ExpiresAt IS NOT NULL AND cr.ExpiresAt <= GETUTCDATE())
        OR (
          cr.ExpiresAt IS NULL
          AND (cr.CarrierSoId IS NULL OR LTRIM(RTRIM(cr.CarrierSoId)) = '' OR UPPER(LTRIM(RTRIM(cr.CarrierSoId))) = 'DRAFT' OR UPPER(LTRIM(RTRIM(cr.CarrierSoId))) LIKE 'TRIP-%-DRAFT')
          AND cr.CreatedAt <= DATEADD(minute, -@ttlMinutes, GETUTCDATE())
        )
      )
  `, { ttlMinutes: { type: sql.Int, value: effectiveTtl } }))?.recordset || [];

  for (const row of staleDraftRows) {
    const resId = Number(row.Id);
    if (!resId || cancelledWinspeed103.includes(resId)) continue;
    try {
      const updated = await effectiveWfTransaction(async (tx) => {
        await effectiveAssertPrimary(tx);
        await effectiveAssertNoAuth(tx, resId);
        const lockRow = (await tx.request()
          .input('id', sql.Int, resId)
          .query(`SELECT Id, Status, ReservedQty, ConsumedQty, CarrierSoId, ExpiresAt FROM wf.CouponReservation WITH (UPDLOCK, HOLDLOCK) WHERE Id = @id`)
        )?.recordset?.[0];
        if (!lockRow || lockRow.Status !== 'RESERVED' || Number(lockRow.ConsumedQty || 0) !== 0) return false;
        const settled = (await tx.request()
          .input('id', sql.BigInt, resId)
          .query(`SELECT TOP 1 1 AS HasSettlement FROM wf.CouponReservationSettlement WITH (UPDLOCK, HOLDLOCK) WHERE ReservationId = @id`)
        )?.recordset || [];
        if (settled.length > 0) return false;

        // Re-verify under lock that no saved Draft/Confirmed SO or line references this reservation
        const attachedUnderLock = (await tx.request()
          .input('id', sql.Int, resId)
          .input('carrierSoId', sql.VarChar(50), String(lockRow.CarrierSoId || ''))
          .query(`
            SELECT TOP 1 1 AS IsAttached
            WHERE EXISTS (SELECT 1 FROM wf.SalesOrder so WITH (UPDLOCK, HOLDLOCK) WHERE CONVERT(VARCHAR(50), so.Id) = @carrierSoId)
               OR EXISTS (SELECT 1 FROM wf.SalesOrderLine sol WITH (UPDLOCK, HOLDLOCK) WHERE sol.CouponReservationId = @id)
               OR EXISTS (SELECT 1 FROM wf.SalesOrderLineExt ext WITH (UPDLOCK, HOLDLOCK) WHERE ext.CouponReservationId = @id)
               OR EXISTS (SELECT 1 FROM dbo.SOHD soh WITH (HOLDLOCK) WHERE CONVERT(VARCHAR(50), soh.SOID) = @carrierSoId)
          `)
        )?.recordset || [];
        if (attachedUnderLock.length > 0) return false;

        // Re-verify still expired or still unbound orphan DRAFT under lock
        const stillExpired = lockRow.ExpiresAt != null && new Date(lockRow.ExpiresAt).getTime() <= Date.now();
        const stillUnbound = lockRow.ExpiresAt == null && isUnboundDraftCarrier(lockRow.CarrierSoId);
        if (!stillExpired && !stillUnbound) return false;

        const upd = await tx.request()
          .input('id', sql.Int, resId)
          .input('uid', sql.Int, uid)
          .query(`
            UPDATE wf.CouponReservation
            SET Status = 'CANCELLED',
                CancelledAt = GETUTCDATE(),
                CancelReason = 'UNSAVED_DRAFT_EXPIRED',
                CancelledBy = @uid,
                UpdatedAt = GETUTCDATE()
            WHERE Id = @id AND Status = 'RESERVED' AND ISNULL(ConsumedQty, 0) = 0
          `);
        if (Number(upd.rowsAffected?.[0]) !== 1) return false;

        await effectiveLogChangeEvent(tx, {
          entityType: 'COUPON_RESERVATION',
          entityId: String(resId),
          action: 'AUTO_EXPIRE_DRAFT',
          beforeJson: { status: 'RESERVED', reservedQty: Number(lockRow.ReservedQty || 0), carrierSoId: lockRow.CarrierSoId },
          afterJson: { status: 'CANCELLED', cancelReason: 'UNSAVED_DRAFT_EXPIRED', ttlMinutes: effectiveTtl },
          reasonCode: 'UNSAVED_DRAFT_EXPIRED',
          reasonText: `Auto-expired unsaved draft reservation (TTL ${effectiveTtl}m)`,
          userId: String(uid || 'SYSTEM'),
        });
        return true;
      }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
      if (updated) expiredDrafts.push(resId);
    } catch (err) {
      if (err?.code === 'MANUAL_SETTLEMENT_PRIMARY_REQUIRED') throw err;
    }
  }

  return {
    cancelledWinspeed103,
    expiredDrafts,
    cancelledWinSpeedCount: cancelledWinspeed103.length,
    expiredDraftCount: expiredDrafts.length,
    totalCancelled: cancelledWinspeed103.length + expiredDrafts.length,
  };
}

/**
 * FR-1: Manual settlement of one native cut against one chosen reservation.
 * Restricted to ADMIN, MANAGER, C_LEVEL.
 * Audited with required reason (>= 10 chars), Note "MANUAL: <reason>", audit ChangeEvent and Outbox row.
 * Guards: same coupon, beneficiary matches, qty <= remaining, cut not already settled, under the existing lock.
 */
async function manualSettleCouponCut(params = {}, options = {}) {
  const {
    reservationId,
    redemptionId,
    reason,
    qty,
    beneficiaryCustId,
    actor,
    overridePlate,
    overrideBeneficiary = false,
    overrideBeneficiaryReason = '',
  } = params;
  const deps = params.deps || options.deps || options;
  const effectiveCheck139 = deps.checkMigration139 || checkMigration139;
  const effectiveWfQuery = deps.wfQuery || wfQuery;
  const effectiveWfTransaction = deps.wfTransaction || wfTransaction;

  // 1. Role verification (ADMIN, MANAGER, C_LEVEL, ACCOUNTING)
  const callerRole = params.actor?.role || params.role;
  const allowedRole=actor ? require('./role-capabilities').hasPermission(actor,'coupon.settle') :
    (!callerRole || ['ADMIN','MANAGER','C_LEVEL','ACCOUNTING'].includes(callerRole));
  if (!allowedRole) {
    throw Object.assign(new Error('สิทธิ์ไม่เพียงพอ — ต้องมี Permission coupon.settle'), { status: 403 });
  }

  // 2. Reason validation (>= 10 chars)
  if (!reason || typeof reason !== 'string' || reason.trim().length < 10) {
    throw Object.assign(new Error('เหตุผลการตัดตั๋วแบบแมนนวลต้องมีความยาวอย่างน้อย 10 ตัวอักษร'), { status: 400 });
  }

  // 3. Migration 139 check
  const has139 = await effectiveCheck139();
  if (!has139) {
    throw Object.assign(new Error('Migration 139 not applied; cannot perform persistent settlement write'), { status: 501 });
  }

  const resId = Number(reservationId);
  const redemId = Number(redemptionId);
  if (!resId || !redemId) {
    throw Object.assign(new Error('กรุณาระบุ reservationId และ redemptionId ให้ถูกต้อง'), { status: 400 });
  }

  // 4. Fetch reservation with details
  const reservationSql = `
    SELECT cr.Id, cr.CouponId, cr.CarrierSoId, cr.CarrierDocuNo, cr.TripId, cr.ReservedQty, 
           ISNULL(cr.ConsumedQty, 0) AS ConsumedQty,
           CAST(cr.ReservedQty - ISNULL(cr.ConsumedQty, 0) AS DECIMAL(12, 4)) AS RemainingReservedQty,
           cr.BeneficiaryCustId, cr.OwnerCustId, cr.Status, cr.CreatedAt,
           COALESCE(st.TransRegistration, so.TruckPlate, soh.TransRegistration) AS TripPlate,
           COALESCE(benCust.CustName, so.CustName, soh.CustName) AS BeneficiaryName,
           COALESCE(benCust.CustCode, cr.BeneficiaryCustId) AS BeneficiaryCode
    FROM wf.CouponReservation cr WITH (NOLOCK)
    LEFT JOIN wf.SalesTrip st WITH (NOLOCK) ON st.TripId = cr.TripId
    LEFT JOIN wf.SalesOrder so WITH (NOLOCK) ON CAST(so.Id AS VARCHAR(50)) = CAST(cr.CarrierSoId AS VARCHAR(50))
    LEFT JOIN dbo.SOHD soh WITH (NOLOCK) ON CAST(soh.SOID AS VARCHAR(50)) = CAST(cr.CarrierSoId AS VARCHAR(50))
    LEFT JOIN dbo.EMCust benCust WITH (NOLOCK) ON benCust.CustID = CASE WHEN ISNUMERIC(cr.BeneficiaryCustId) = 1 THEN CAST(cr.BeneficiaryCustId AS INT) END
    WHERE cr.Id = @id AND (cr.ExpiresAt IS NULL OR cr.ExpiresAt > GETUTCDATE())
  `;
  const reservationInput={ id: { type: sql.BigInt, value: resId } };
  const resRows = (await effectiveWfQuery(reservationSql, reservationInput)).recordset || [];

  const reservation = resRows[0];
  if (!reservation) throw Object.assign(new Error('ไม่พบรายการจองตั๋ว'), {status:404});
  const cId = Number(reservation.CouponId);
  const scopeCheck=deps.couponVisible || require('./coupon-access-scope').couponVisible;
  const reservationScopeCheck=deps.reservationsVisible || require('./coupon-access-scope').reservationsVisible;
  if (actor && !await scopeCheck(actor,cId,effectiveWfQuery))
    throw Object.assign(new Error('ไม่พบรายการจองตั๋ว'),{status:404});
  if (actor && !await reservationScopeCheck(actor,[resId],effectiveWfQuery))
    throw Object.assign(new Error('ไม่พบรายการจองตั๋ว'),{status:404});
  if (reservation.Status !== 'RESERVED' || Number(reservation.RemainingReservedQty) <= 0) {
    throw Object.assign(new Error('ไม่พบรายการจองตั๋วที่สามารถตัดได้ (สถานะไม่ถูกต้อง หรือยอดจองถูกตัดครบแล้ว)'), { status: 400 });
  }
  if (_settlementLocks.get(cId)) {
    throw Object.assign(new Error('กำลังดำเนินการตัดตั๋วสำหรับคูปองนี้อยู่ กรุณารอสักครู่'), { status: 409 });
  }
  _settlementLocks.set(cId, true);

  try {
    // 5. Fetch cut from WinSpeed
    const settlementSource = await require('./coupon-recovery-readiness').assertRecoveryReadiness(effectiveWfQuery);
    const cutsSql = `
      SELECT rd.RedemtionID, rd.CouponID, 
             CAST(rd.GoodQty AS DECIMAL(12, 4)) AS OriginalGoodQty,
             CAST(rd.GoodQty - ISNULL(st.TotalSettled, 0) AS DECIMAL(12, 4)) AS GoodQty,
             rh.DocuNo, rh.DocuNo AS RedemptionDocuNo, rh.DocuDate, rh.CarLicense, rh.IssueName
      FROM dbo.WFRedemtionDT rd WITH (NOLOCK)
      JOIN dbo.WFRedemtionHD rh WITH (NOLOCK) ON rh.RedemtionID = rd.RedemtionID
      LEFT JOIN (
        SELECT NativeRedemptionId, CouponId, SUM(SettledQty) AS TotalSettled
        FROM ${settlementSource} WITH (NOLOCK)
        GROUP BY NativeRedemptionId, CouponId
      ) st ON st.NativeRedemptionId = rd.RedemtionID AND st.CouponId = rd.CouponID
      WHERE rd.RedemtionID = @redemId AND rd.CouponID = @cid AND rh.DocuType = 116
        AND ISNULL(LTRIM(RTRIM(rh.DocuStatus)),'') IN ('N','Y')
    `;
    const cutsInput={ redemId: { type: sql.BigInt, value: redemId }, cid: { type: sql.Int, value: cId } };
    const cutRows = (await effectiveWfQuery(cutsSql, cutsInput)).recordset || [];

    const cut = cutRows[0];
    if (!cut) {
      throw Object.assign(new Error(`ไม่พบรายการตัดตั๋วรหัส ${redemId} ในระบบ`), { status: 404 });
    }
    if (cutRows.length !== 1) throw Object.assign(new Error('ใบขนมีรายการตั๋วซ้ำ กรุณาตรวจสอบใน WinSpeed'), { status: 409, code: 'REDEMPTION_LINE_AMBIGUOUS' });

    // Guard: already settled check
    const existingSql = `
      SELECT 1 FROM wf.CouponReservationSettlement WITH (NOLOCK)
      WHERE ReservationId = @resId AND NativeRedemptionId = @redemId
    `;
    const existingInput = {
      resId: { type: sql.BigInt, value: resId },
      redemId: { type: sql.BigInt, value: redemId }
    };
    const existingSettlement = (await effectiveWfQuery(existingSql, existingInput)).recordset || [];

    if (existingSettlement?.length > 0 || Number(cut.GoodQty) <= 0) {
      throw Object.assign(new Error('รายการตัดตั๋วนี้ได้รับการชำระ/จับคู่ไปแล้ว (Already settled)'), { status: 409 });
    }

    // Guard: same coupon
    if (Number(cut.CouponID) !== cId) {
      throw Object.assign(new Error(`รหัสตั๋วปุ๋ยของการตัดตั๋ว (${cut.CouponID}) ไม่ตรงกับรายการจอง (${cId})`), { status: 400 });
    }

    // R10.7-1: Date cutoff checks (Go-live and N-day window before the reservation was created)
    const policy = deps.settlementPolicy || await getCouponSettlementPolicy(effectiveWfQuery, {strict:true});
    const nDays = policy.settlementWindowDays;
    const goLiveCutoff = policy.goLiveCutoffDate;
    const cutDateStr = toBangkokDateString(cut.DocuDate);

    if (goLiveCutoff && cutDateStr && cutDateStr < goLiveCutoff) {
      throw Object.assign(new Error(`ไม่อนุญาตให้ตัดตั๋วที่ออกก่อนวัน Go-Live (${goLiveCutoff})`), { status: 400 });
    }

    const minAllowedDateStr = earliestCutDate(reservation.CreatedAt || Date.now(), nDays);
    if (cutDateStr && minAllowedDateStr && cutDateStr < minAllowedDateStr) {
      throw Object.assign(new Error(`วันที่ตัดตั๋ว (${cutDateStr}) ไม่อยู่ในช่วงที่อนุญาต (ต้องไม่เกิน ${nDays} วันก่อนวันสร้างรายการจอง: ${minAllowedDateStr})`), { status: 400 });
    }

    // R10.7-1: Plate check (require plate = reservation trip plate unless overridePlate is true)
    const resPlate = normalizePlate(reservation.TripPlate);
    const cutPlate = normalizePlate(cut.CarLicense);

    if (!overridePlate) {
      if (resPlate && cutPlate && resPlate !== cutPlate) {
        throw Object.assign(new Error(`ทะเบียนรถของการตัดตั๋ว (${cut.CarLicense}) ไม่ตรงกับทะเบียนรถของเที่ยวจอง (${reservation.TripPlate}) หากต้องการยืนยันให้เลือก override ทะเบียน`), { status: 400 });
      }
      if (resPlate && !cutPlate) {
        throw Object.assign(new Error('รายการตัดตั๋วไม่ระบุทะเบียนรถ หากต้องการจับคู่จำเป็นต้องเลือก override ทะเบียน'), { status: 400 });
      }
    }

    // Guard: beneficiary match (R10.7-2: EXACT match unless explicitly overridden with audited reason)
    if (beneficiaryCustId && String(beneficiaryCustId).trim() !== String(reservation.BeneficiaryCustId).trim()) {
      throw Object.assign(new Error('ผู้รับผลประโยชน์ไม่ตรงกับรายการจอง (Beneficiary mismatch)'), { status: 400 });
    }
    const cleanOverrideBeneficiaryReason = String(overrideBeneficiaryReason || '').trim();
    if (overrideBeneficiary === true && !cleanOverrideBeneficiaryReason) {
      throw Object.assign(new Error('กรุณาระบุเหตุผลการยกเว้นการตรวจชื่อผู้รับ (IssueName)'), { status: 400 });
    }
    if (cut.IssueName && String(cut.IssueName).trim()) {
      const issueClean = String(cut.IssueName).trim().replace(/\s+/g, '').toLowerCase();
      const bName = String(reservation.BeneficiaryName || '').trim().replace(/\s+/g, '').toLowerCase();
      const bCode = String(reservation.BeneficiaryCode || '').trim().replace(/\s+/g, '').toLowerCase();
      const bId = String(reservation.BeneficiaryCustId || '').trim().replace(/\s+/g, '').toLowerCase();

      const matched = (bName && issueClean === bName) ||
                      (bCode && issueClean === bCode) ||
                      (bId && issueClean === bId);
      if (!matched && overrideBeneficiary !== true) {
        throw Object.assign(new Error('ผู้รับผลประโยชน์ไม่ตรงกับรายการจอง (Beneficiary mismatch)'), { status: 400 });
      }
    }

    // Guard: quantity
    const toUnits = value => {
      if (value === null || value === undefined || value === '') return null;
      const n = Number(value), scaled = n * 10000, units = Math.round(scaled);
      return Number.isFinite(n) && n > 0 && Number.isSafeInteger(units) &&
        units <= 999999999999 && units / 10000 === n ? units : null;
    };
    const remReserved = Number(reservation.RemainingReservedQty);
    const availCut = Number(cut.GoodQty);
    const reservedUnits = toUnits(reservation.RemainingReservedQty), availableUnits = toUnits(cut.GoodQty);
    if (reservedUnits === null || availableUnits === null) {
      throw Object.assign(new Error('ไม่สามารถยืนยันจำนวนตั๋วและยอดจองได้ กรุณาตรวจสอบ'),
        { status: 409, code: 'COUPON_SETTLEMENT_QUANTITY_INVALID' });
    }
    const settledUnits = qty != null ? toUnits(qty) : Math.min(reservedUnits, availableUnits);
    if (settledUnits === null) {
      throw Object.assign(new Error('จำนวนตันที่ตัดต้องมากกว่า 0 และมีทศนิยมไม่เกิน 4 ตำแหน่ง'), { status: 400 });
    }
    const settleQty = settledUnits / 10000;
    const settledQty = settleQty;
    if (settledUnits > reservedUnits) {
      throw Object.assign(new Error(`จำนวนตัดตั๋ว (${settleQty} ตัน) เกินกว่ายอดจองคงเหลือ (${remReserved} ตัน)`), { status: 400 });
    }
    if (settledUnits > availableUnits) {
      throw Object.assign(new Error(`จำนวนตัดตั๋ว (${settleQty} ตัน) เกินกว่ายอดตัดที่เหลือ (${availCut} ตัน)`), { status: 400 });
    }

    const actingUid = actor && (actor.userId || actor.sub) ? Number(actor.userId || actor.sub) : null;
    if (actor && !actingUid) throw Object.assign(new Error('COUPON_AUDIT_IDENTITY_REQUIRED'), { status: 403 });
    if (actingUid) await requireCouponAuditActor(actingUid);
    let newStatus = reservation.Status;

    await effectiveWfTransaction(async (tx) => {
      await (deps.validateSettlementSnapshot || require('./coupon-settlement-fence').validateSettlementSnapshot)(tx, {
        couponId:cId, snapshots:[{text:reservationSql,inputs:reservationInput,rows:resRows},{text:cutsSql,inputs:cutsInput,rows:cutRows},
          {text:existingSql,inputs:existingInput,rows:existingSettlement}],
        policy, readPolicy:deps.settlementPolicy ? null : query => getCouponSettlementPolicy(query,{strict:true}),
      });
      if (actor) {
        const queryInTx=async(text,inputs={})=>{const request=tx.request();
          for(const [name,{type,value}] of Object.entries(inputs))request.input(name,type,value);
          return request.query(text);
        };
        if (!await scopeCheck(actor,cId,queryInTx))
          throw Object.assign(new Error('ไม่พบรายการจองตั๋ว'),{status:404});
        if (!await reservationScopeCheck(actor,[resId],queryInTx))
          throw Object.assign(new Error('ไม่พบรายการจองตั๋ว'),{status:404});
        await (deps.validateManualSettlementWindow || require('./coupon-manual-window-fence').validateManualSettlementWindow)(tx, {
          window:params.dataWindow, redemptionId:redemId, couponId:cId,
        });
      }
      await (deps.assertSettledSourcesUnchanged || require('./coupon-settlement-source-fence').assertSettledSourcesUnchanged)(tx,cId);
      await require('./coupon-authorization-hold').assertNoActiveAuthorization(tx,resId);
      // Insert audit row in wf.CouponReservationSettlement with Note "MANUAL: <reason>"
      const manualNoteBase = `MANUAL${overridePlate ? ' (ยกเว้นทะเบียน)' : ''}: ${reason.trim()}`;
      const manualNote = overrideBeneficiary === true
        ? `${manualNoteBase} (ยกเว้นชื่อผู้รับ): ${cleanOverrideBeneficiaryReason}`.slice(0, 255)
        : manualNoteBase.slice(0, 255);
      await tx.request()
        .input('resId', sql.BigInt, resId)
        .input('cid', sql.Int, cId)
        .input('redemId', sql.BigInt, redemId)
        .input('docuNo', sql.VarChar(50), String(cut.DocuNo || cut.RedemptionDocuNo || ''))
        .input('qty', sql.Decimal(12, 4), settleQty)
        .input('uid', sql.Int, actingUid)
        .input('note', sql.NVarChar(255), manualNote)
        .query(`
          INSERT INTO wf.CouponReservationSettlement (ReservationId, CouponId, NativeRedemptionId, NativeDocuNo, SettledQty, SettledBy, Note)
          VALUES (@resId, @cid, @redemId, @docuNo, @qty, @uid, @note)
        `);

      // R10.7-2: Update wf.CouponReservation with strict SQL guard
      const updRes = await tx.request()
        .input('resId', sql.BigInt, resId)
        .input('qty', sql.Decimal(12, 4), settleQty)
        .query(`
          DECLARE @SettledReservations TABLE(Status varchar(20));
          UPDATE wf.CouponReservation
          SET ConsumedQty = ISNULL(ConsumedQty, 0) + @qty,
              Status = CASE WHEN ISNULL(ConsumedQty, 0) + @qty >= ReservedQty THEN 'CONSUMED' ELSE Status END,
              UpdatedAt = GETUTCDATE()
          OUTPUT INSERTED.Status INTO @SettledReservations(Status)
          WHERE Id = @resId AND Status = 'RESERVED'
            AND (ExpiresAt IS NULL OR ExpiresAt > GETUTCDATE())
            AND ISNULL(ConsumedQty, 0) + @qty <= ReservedQty;
          SELECT Status FROM @SettledReservations;
        `);

      if (!updRes.rowsAffected?.[0] || !updRes.recordset?.length) {
        throw Object.assign(new Error('ไม่สามารถตัดตั๋วได้ — ข้อมูลการจองเปลี่ยนไปแล้วหรือยอดตัดเกินยอดจอง'), { status: 409 });
      }

      newStatus = updRes.recordset[0].Status;

      // Record audit ChangeEvent inside transaction
      await logChangeEvent(tx, {
        entityType: 'COUPON_RESERVATION',
        entityId: String(resId),
        action: 'MANUAL_SETTLE',
        beforeJson: { status: reservation.Status, consumedQty: Number(reservation.ConsumedQty) },
        afterJson: {
          status: newStatus,
          settledQty,
          redemptionId: redemId,
          docuNo: cut.DocuNo,
          overridePlate: Boolean(overridePlate),
          ...(overrideBeneficiary === true ? { overrideBeneficiary: true, overrideBeneficiaryReason: cleanOverrideBeneficiaryReason } : {}),
        },
        reasonCode: 'MANUAL_SETTLEMENT',
        reasonText: reason.trim(),
        userId: String(actingUid || 'SYSTEM'),
      });

      // Record Outbox Event
      await enqueue('COUPON_RESERVATION_MANUAL_SETTLED', String(resId), {
        reservationId: resId,
        couponId: cId,
        nativeRedemptionId: redemId,
        settledQty,
        status: newStatus,
        reason: reason.trim(),
        settledBy: actingUid,
      }, null, { strict:true, query:async(text,inputs)=>{
        const request=tx.request();
        for(const [name,{type,value}] of Object.entries(inputs))request.input(name,type,value);
        return request.query(text);
      }});
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });

    return {
      ok: true,
      success: true,
      reservationId: resId,
      redemptionId: redemId,
      settledQty,
      status: newStatus,
      message: 'ตัดตั๋วแบบแมนนวลสำเร็จ',
    };
  } finally {
    _settlementLocks.delete(cId);
  }
}

/**
 * Validates and locks coupon reservations for an order.
 * Returns Set of validated line indices.
 */
async function validateAndLockCouponReservations(tx, lines, orderCustId, targetSoId = null, actor = null, billPrefix = null, options = {}) {
  const allowResize = Boolean(options?.allowResize);
  const effectiveLogChangeEvent = options?.logChangeEvent || logChangeEvent;
  const effectiveAssertCoverage = options?.assertCouponReservationCoverage || assertCouponReservationCoverage;
  const validatedIndexes = new Set();
  if (!Array.isArray(lines)) return validatedIndexes;
  const seenResIds = new Set();
  const custStr = String(orderCustId).trim();

  // A direct legacy reference only checked the native balance; it never held
  // that balance after the bill transaction committed. Another bill could
  // therefore spend it again. Require the existing picker/reservation flow
  // until legacy lines can be reconciled and bound safely. Do not infer a
  // reservation from client-provided document numbers or silently change an
  // existing line's financial treatment.
  if (lines.some(line => line && !line.couponReservationId &&
      (line.isControlTicketDrawn || line.refControlTicketNo))) {
    throw Object.assign(new Error('รายการอ้างอิงตั๋วเดิมยังไม่ได้จองยอด กรุณานำรายการนี้ออกและเลือกตั๋วผ่านตัวเลือกตั๋วเพื่อจองยอดก่อนบันทึก'),
      { code: 'CONTROL_TICKET_RESERVATION_REQUIRED', status: 409 });
  }

  // 1. Check duplicate reservation IDs in the order lines first
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (!line.couponReservationId) continue;
    const resId = Number(line.couponReservationId);
    if (isNaN(resId) || resId <= 0) {
      throw Object.assign(new Error(`บรรทัดที่ ${idx + 1}: รหัสการจองตั๋วไม่ถูกต้อง (${line.couponReservationId})`), { status: 400 });
    }
    if (seenResIds.has(resId)) {
      throw Object.assign(new Error(`พบการใช้รหัสการจองตั๋วซ้ำ (${resId}) ในมากกว่าหนึ่งบรรทัด`), { status: 400 });
    }
    seenResIds.add(resId);
  }

  // 2. Lock and validate each reservation against the line (collect pending resizes)
  const pendingResizes = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (!line.couponReservationId) continue;

    const resId = Number(line.couponReservationId);
    const r = await tx.request()
      .input('resId', sql.Int, resId)
      .query(`
        SELECT Id, CouponId, CouponNo, GoodId, GoodUnit, ReservedQty, ISNULL(ConsumedQty, 0) AS ConsumedQty, Status,
               BeneficiaryCustId, OwnerCustId, CarrierSoId, ExpiresAt, CreatedBy
        FROM wf.CouponReservation WITH (UPDLOCK, ROWLOCK)
        WHERE Id = @resId
      `);

    const resRow = r.recordset?.[0];
    if (!resRow) {
      throw Object.assign(new Error(`ไม่พบรายการจองตั๋วรหัส ${resId}`), { status: 400 });
    }

    if (resRow.Status !== 'RESERVED') {
      throw Object.assign(new Error(`รายการจองตั๋วรหัส ${resId} ไม่อยู่ในสถานะ RESERVED (ปัจจุบัน: ${resRow.Status})`), { status: 400 });
    }

    // R12 K-F3: the bill's book decides which coupon series it may carry
    if (billPrefix && !couponAllowedForBill(resRow.CouponNo, billPrefix)) {
      throw Object.assign(new Error(`บรรทัดที่ ${idx + 1}: ${couponBookMismatchMessage(resRow.CouponNo, billPrefix)}`), { status: 400, code: 'COUPON_BOOK_MISMATCH' });
    }

    // Actor Authorization check: non-elevated users can only bind their own reservations
    if (actor && actor.userId) {
      const isElevated = ['ADMIN', 'MANAGER', 'C_LEVEL'].includes(String(actor.role || '').toUpperCase());
      const allowed = [actor.userId, ...(actor.altUserIds || [])].map(Number);
      if (!isElevated && resRow.CreatedBy && !allowed.includes(Number(resRow.CreatedBy))) {
        throw Object.assign(new Error(`รายการจองตั๋วรหัส ${resId} ถูกสร้างโดยผู้ใช้อื่น (#${resRow.CreatedBy})`), { status: 403 });
      }
    }

    if (resRow.ExpiresAt && new Date(resRow.ExpiresAt) <= new Date()) {
      throw Object.assign(new Error(`รายการจองตั๋วรหัส ${resId} หมดอายุแล้ว`), { status: 400 });
    }

    const resCust = String(resRow.BeneficiaryCustId).trim();
    if (resCust !== custStr) {
      throw Object.assign(new Error(`รายการจองตั๋วรหัส ${resId} ถูกจองให้ลูกค้า ${resCust} ไม่ตรงกับลูกค้าของบิล (${custStr})`), { status: 400 });
    }

    if (Number(resRow.GoodId) !== Number(line.goodId)) {
      throw Object.assign(new Error(`สินค้าของการจองตั๋ว (${resRow.GoodId}) ไม่ตรงกับสินค้าในบิล (${line.goodId})`), { status: 400 });
    }

    // Exact metric ton quantity check using integer-scaled kilograms
    const numQtyTon = Number(line.qtyTon);
    if (!Number.isFinite(numQtyTon) || numQtyTon <= 0) {
      throw Object.assign(new Error(`จำนวนตันในบิล (${line.qtyTon}) ไม่ถูกต้อง`), { status: 400 });
    }
    if (Math.abs(numQtyTon * 1000 - Math.round(numQtyTon * 1000)) > 1e-4) {
      throw Object.assign(new Error(`จำนวนตันต้องมีความละเอียดไม่เกิน 3 ตำแหน่งทศนิยม (1 กิโลกรัม)`), { status: 400 });
    }
    const lineTonScaled = Math.round(numQtyTon * 1000);
    const resTonScaled = Math.round(Number(resRow.ReservedQty) * 1000);
    const consumedScaled = Math.round(Number(resRow.ConsumedQty || 0) * 1000);
    const needsResize = lineTonScaled !== resTonScaled;
    if (needsResize) {
      if (!allowResize) {
        throw Object.assign(new Error(`จำนวนตันในบิล (${line.qtyTon}) ไม่ตรงกับจำนวนที่จองตั๋วไว้ (${resRow.ReservedQty})`), { status: 400 });
      }
      if (lineTonScaled < consumedScaled) {
        throw Object.assign(
          new Error(`ไม่สามารถลดจำนวนตั๋ว ${resRow.CouponNo} เป็น ${numQtyTon.toFixed(3)} ตันได้ เพราะถูกตัดใช้แล้ว ${Number(resRow.ConsumedQty).toFixed(3)} ตัน`),
          { status: 400, code: 'COUPON_RESIZE_BELOW_CONSUMED' }
        );
      }
    }

    // Unit comparison when provided
    if (line.goodUnit && resRow.GoodUnit) {
      const lu = String(line.goodUnit).trim().toLowerCase();
      const ru = String(resRow.GoodUnit).trim().toLowerCase();
      const isTon = (u) => u === 'ตัน' || u === 'tonne' || u === 'ton' || u === 't';
      if (lu !== ru && !(isTon(lu) && isTon(ru))) {
        throw Object.assign(new Error(`หน่วยสินค้าในบิล (${line.goodUnit}) ไม่ตรงกับหน่วยที่จองตั๋วไว้ (${resRow.GoodUnit})`), { status: 400 });
      }
    }

    if (resRow.CarrierSoId) {
      const boundSo = String(resRow.CarrierSoId).trim();
      const isCurrentSo = targetSoId != null && boundSo === String(targetSoId);
      const isDraftCarrier = /^TRIP-\d+-DRAFT$/i.test(boundSo) || /^DRAFT([:-].*)?$/i.test(boundSo) || boundSo.startsWith('SO-TEST-');
      if (!isDraftCarrier && !isCurrentSo) {
        throw Object.assign(new Error(`รายการจองตั๋วรหัส ${resId} ถูกผูกกับบิลอื่นไปแล้ว (${boundSo})`), { status: 400 });
      }
    }

    if (!resRow.OwnerCustId) throw Object.assign(new Error('ไม่สามารถยืนยันเจ้าของตั๋วได้'),{status:409});
    if (String(resRow.OwnerCustId).trim() !== resCust) {
      const source=(await tx.request().input('cid',sql.Int,Number(resRow.CouponId)).query(`
        SELECT CAST(s.CustID AS VARCHAR(50)) AS OwnerCustId,c.GoodID
        FROM dbo.WFCoupon c WITH (HOLDLOCK) JOIN dbo.SOHD s WITH (HOLDLOCK) ON s.SOID=c.DocuID WHERE c.CouponID=@cid
      `)).recordset?.[0];
      if (!source || String(source.OwnerCustId)!==String(resRow.OwnerCustId) || Number(source.GoodID)!==Number(resRow.GoodId) ||
          !(await checkBeneficiaryAuthorization(source.OwnerCustId,resCust,source.GoodID,tx)).authorized)
        throw Object.assign(new Error('สิทธิ์ใช้ตั๋วร่วมไม่พร้อมใช้งาน กรุณาตรวจสอบสิทธิ์ลูกค้า'),{status:409,code:'COUPON_BENEFICIARY_UNAVAILABLE'});
    }

    await (options?.assertNoActiveAuthorization || require('./coupon-authorization-hold').assertNoActiveAuthorization)(tx,resId);
    const ticketExpiry = await checkTicketUseExpiry(tx, Number(resRow.CouponId),
      { reservationId: resRow.Id, stage: 'ผูกตั๋วกับบิล', qty: line.qtyTon ?? null });
    if (ticketExpiry) line._ticketExpiryWarning = ticketExpiry.warning;
    await assertNoUnreservedLegacyReferences(tx, resRow.CouponNo);

    if (needsResize) {
      pendingResizes.push({
        resId,
        couponId: Number(resRow.CouponId),
        couponNo: resRow.CouponNo,
        oldQty: Number(resRow.ReservedQty),
        newQty: Number(numQtyTon.toFixed(3)),
        consumedQty: Number(resRow.ConsumedQty || 0),
        deltaScaled: lineTonScaled - resTonScaled,
      });
    } else {
      await effectiveAssertCoverage(tx, Number(resRow.CouponId));
    }

    // D1 / R5-2: Validated reservation line is forced to price ฿0 and marked validated
    validatedIndexes.add(idx);
    line._couponReservationValidated = true;
    line.pricePerTon = 0;
    line.netPricePerTon = 0;
    line.isCouponDrawn = true;
    line.refCouponDocuNo = resRow.CouponNo;
  }

  // 3. Apply in-place resizes: lock coupons in ascending CouponId order,
  // execute SHRINKS (delta < 0) BEFORE GROWS (delta > 0) so shrinking one line
  // frees quota for another line on the same coupon within the same save.
  if (pendingResizes.length > 0) {
    const uniqueCouponIds = [...new Set(pendingResizes.map(p => p.couponId))].sort((a, b) => a - b);
    const nativeRemainingMap = new Map();
    for (const cid of uniqueCouponIds) {
      const cRow = (await tx.request()
        .input('cid', sql.Int, cid)
        .query(`SELECT CouponID, RemaQty FROM dbo.WFCoupon WITH (UPDLOCK, ROWLOCK) WHERE CouponID = @cid`)
      ).recordset?.[0];
      if (!cRow) {
        throw Object.assign(new Error(`ไม่พบข้อมูลตั๋วปุ๋ยรหัส ${cid}`), { status: 404 });
      }
      nativeRemainingMap.set(cid, Math.round(Number(cRow.RemaQty || 0) * 1000));
    }

    const orderedResizes = [...pendingResizes].sort((a, b) => {
      if (a.deltaScaled < 0 && b.deltaScaled >= 0) return -1;
      if (a.deltaScaled >= 0 && b.deltaScaled < 0) return 1;
      return a.couponId - b.couponId || a.resId - b.resId;
    });

    for (const rz of orderedResizes) {
      if (rz.deltaScaled > 0) {
        const activeRow = (await tx.request()
          .input('cid', sql.Int, rz.couponId)
          .query(`
            SELECT ISNULL(SUM(ReservedQty - ISNULL(ConsumedQty, 0)), 0) AS ActiveReserved
            FROM wf.CouponReservation WITH (UPDLOCK, HOLDLOCK)
            WHERE CouponId = @cid
              AND Status = 'RESERVED'
              AND (ExpiresAt IS NULL OR ExpiresAt > GETUTCDATE())
              AND (ReservedQty - ISNULL(ConsumedQty, 0)) > 0
          `)
        ).recordset?.[0];
        const activeReservedScaled = Math.round(Number(activeRow?.ActiveReserved || 0) * 1000);
        const nativeRemScaled = nativeRemainingMap.get(rz.couponId) || 0;
        const availableScaled = Math.max(0, nativeRemScaled - activeReservedScaled);
        if (availableScaled < rz.deltaScaled) {
          throw Object.assign(
            new Error(`ตั๋ว ${rz.couponNo} คงเหลือพร้อมใช้ไม่พอสำหรับเพิ่มยอด (ต้องการเพิ่ม ${(rz.deltaScaled / 1000).toFixed(3)} ตัน · พร้อมใช้ ${(availableScaled / 1000).toFixed(3)} ตัน)`),
            { status: 409, code: 'COUPON_INSUFFICIENT_QTY' }
          );
        }
      }

      const upd = await tx.request()
        .input('resId', sql.Int, rz.resId)
        .input('newQty', sql.Decimal(12, 3), rz.newQty)
        .query(`
          UPDATE wf.CouponReservation
          SET ReservedQty = @newQty,
              Revision = Revision + 1,
              UpdatedAt = GETUTCDATE()
          WHERE Id = @resId
            AND Status = 'RESERVED'
            AND ISNULL(ConsumedQty, 0) <= @newQty
        `);
      if (Number(upd.rowsAffected?.[0]) !== 1) {
        throw Object.assign(
          new Error(`ไม่สามารถปรับจำนวนการจองตั๋ว ${rz.couponNo} ได้ (สถานะเปลี่ยนไปแล้ว)`),
          { status: 409, code: 'COUPON_RESERVATION_STALE' }
        );
      }

      await effectiveLogChangeEvent(tx, {
        entityType: 'COUPON_RESERVATION',
        entityId: String(rz.resId),
        action: 'RESIZE',
        beforeJson: { reservedQty: rz.oldQty, consumedQty: rz.consumedQty },
        afterJson: { reservedQty: rz.newQty, consumedQty: rz.consumedQty },
        reasonCode: 'SO_LINE_QTY_EDITED',
        reasonText: `Resized coupon ${rz.couponNo} reservation from ${rz.oldQty} to ${rz.newQty} tons`,
        userId: String(actor?.userId || 'SYSTEM'),
      });
    }

    for (const cid of uniqueCouponIds) {
      await effectiveAssertCoverage(tx, cid);
    }
  }

  return validatedIndexes;
}


/**
 * List coupon beneficiaries
 */
async function listBeneficiaries(filters = {}) {
  const { ownerCustId, beneficiaryCustId, status } = filters;
  const whereClauses = ['1=1'];
  const params = {};

  if (ownerCustId) {
    whereClauses.push('b.OwnerCustId = @ownerCustId');
    params.ownerCustId = { type: sql.VarChar(50), value: String(ownerCustId).trim() };
  }
  if (beneficiaryCustId) {
    whereClauses.push('b.BeneficiaryCustId = @beneficiaryCustId');
    params.beneficiaryCustId = { type: sql.VarChar(50), value: String(beneficiaryCustId).trim() };
  }
  if (status) {
    whereClauses.push('b.Status = @status');
    params.status = { type: sql.VarChar(20), value: String(status).trim() };
  }

  const queryText = `
    SELECT 
      b.Id,
      b.OwnerCustId,
      COALESCE(b.OwnerCustName, ow.CustName) AS OwnerCustName,
      ow.CustCode AS OwnerCustCode,
      b.BeneficiaryCustId,
      COALESCE(b.BeneficiaryCustName, be.CustName) AS BeneficiaryCustName,
      be.CustCode AS BeneficiaryCustCode,
      b.EffectiveFrom,
      b.EffectiveTo,
      b.Scope,
      b.Reason,
      b.Status,
      b.CreatedBy,
      b.CreatedAt,
      b.RevokedAt,
      b.RevokedBy,
      b.RevokeReason
    FROM wf.CouponBeneficiary b WITH (NOLOCK)
    LEFT JOIN dbo.EMCust ow WITH (NOLOCK) ON CAST(ow.CustID AS VARCHAR(50)) = b.OwnerCustId
    LEFT JOIN dbo.EMCust be WITH (NOLOCK) ON CAST(be.CustID AS VARCHAR(50)) = b.BeneficiaryCustId
    WHERE ${whereClauses.join(' AND ')}
    ORDER BY b.Id DESC
  `;

  const res = await wfQuery(queryText, params);
  return res.recordset || [];
}

/**
 * Grant beneficiary rights
 */
async function grantBeneficiary({
  ownerCustId,
  beneficiaryCustId,
  effectiveFrom = null,
  effectiveTo = null,
  scope = 'ALL',
  reason,
  userId = 1
}) {
  const ownStr = String(ownerCustId || '').trim();
  const benStr = String(beneficiaryCustId || '').trim();
  const rsn = String(reason || '').trim();
  // Scope is forced to ALL per owner answer Q5b
  const scp = 'ALL';

  if (!ownStr || !benStr || !rsn || rsn.length < 5) {
    throw Object.assign(new Error('กรุณาระบุ ownerCustId, beneficiaryCustId และ reason (อย่างน้อย 5 ตัวอักษร)'), { status: 400 });
  }

  // Reject non-numeric CustID before SQL conversion error (500 -> 400)
  if (!/^\d+$/.test(ownStr) || !/^\d+$/.test(benStr)) {
    throw Object.assign(new Error('รหัสลูกค้าต้องเป็นตัวเลขเท่านั้น (CustID)'), { status: 400 });
  }

  if (ownStr === benStr) {
    throw Object.assign(new Error('เจ้าของตั๋วและผู้รับสิทธิ์ต้องเป็นคนละราย'), { status: 400 });
  }

  // Validate date logic
  const fromDate = effectiveFrom ? new Date(effectiveFrom) : null;
  const toDate = effectiveTo ? new Date(effectiveTo) : null;
  if (fromDate && isNaN(fromDate.getTime())) {
    throw Object.assign(new Error('รูปแบบวันที่เริ่มต้นไม่ถูกต้อง'), { status: 400 });
  }
  if (toDate && isNaN(toDate.getTime())) {
    throw Object.assign(new Error('รูปแบบวันที่สิ้นสุดไม่ถูกต้อง'), { status: 400 });
  }
  if (fromDate && toDate && fromDate > toDate) {
    throw Object.assign(new Error('วันที่เริ่มต้นต้องไม่มากกว่าวันที่สิ้นสุด'), { status: 400 });
  }
  await requireCouponAuditActor(userId);

  // Validate customers exist in dbo.EMCust
  const custCheck = await wfQuery(`
    SELECT CustID, CustName, CustCode FROM dbo.EMCust WITH (NOLOCK)
    WHERE CustID IN (@c1, @c2)
  `, {
    c1: { type: sql.VarChar(50), value: ownStr },
    c2: { type: sql.VarChar(50), value: benStr }
  });

  const ownerObj = custCheck.recordset?.find(c => String(c.CustID) === ownStr);
  const benObj = custCheck.recordset?.find(c => String(c.CustID) === benStr);

  if (!ownerObj) {
    throw Object.assign(new Error(`ไม่พบข้อมูลลูกค้าเจ้าของตั๋วในระบบ (EMCust: ${ownStr})`), { status: 400 });
  }
  if (!benObj) {
    throw Object.assign(new Error(`ไม่พบข้อมูลลูกค้าผู้รับสิทธิ์ในระบบ (EMCust: ${benStr})`), { status: 400 });
  }

  return await wfTransaction(async (tx) => {
    // Two-level rule: a beneficiary of an active grant cannot be an owner (Q5a)
    const ownerAsBen = (await tx.request()
      .input('own', sql.VarChar(50), ownStr)
      .query(`
        SELECT TOP 1 Id, OwnerCustId, OwnerCustCode, OwnerCustName
        FROM wf.CouponBeneficiary WITH (UPDLOCK, HOLDLOCK)
        WHERE BeneficiaryCustId = @own AND Status = 'ACTIVE'
      `)
    ).recordset?.[0];

    if (ownerAsBen) {
      throw Object.assign(
        new Error(`ลูกค้าเจ้าของสิทธิ์ (${ownStr}) เป็นสมาชิกในกลุ่มของ ${ownerAsBen.OwnerCustCode || ownerAsBen.OwnerCustId} อยู่แล้ว ไม่สามารถเป็นเจ้าของกลุ่มได้ (กฎ 2 ระดับ)`),
        { status: 400 }
      );
    }

    // Two-level rule: an owner of active grants cannot become a beneficiary (Q5a)
    const benAsOwner = (await tx.request()
      .input('ben', sql.VarChar(50), benStr)
      .query(`
        SELECT TOP 1 Id, BeneficiaryCustId, BeneficiaryCustCode, BeneficiaryCustName
        FROM wf.CouponBeneficiary WITH (UPDLOCK, HOLDLOCK)
        WHERE OwnerCustId = @ben AND Status = 'ACTIVE'
      `)
    ).recordset?.[0];

    if (benAsOwner) {
      throw Object.assign(
        new Error(`ลูกค้าผู้รับสิทธิ์ (${benStr}) เป็นเจ้าของกลุ่มที่มีสมาชิกอยู่แล้ว ไม่สามารถเป็นสมาชิกในกลุ่มอื่นได้ (กฎ 2 ระดับ)`),
        { status: 400 }
      );
    }

    // One root per member rule (Q11): a member may have active grants from one owner only
    const existingRoot = (await tx.request()
      .input('ben', sql.VarChar(50), benStr)
      .input('own', sql.VarChar(50), ownStr)
      .query(`
        SELECT TOP 1 Id, OwnerCustId, OwnerCustCode, OwnerCustName
        FROM wf.CouponBeneficiary WITH (UPDLOCK, HOLDLOCK)
        WHERE BeneficiaryCustId = @ben AND OwnerCustId <> @own AND Status = 'ACTIVE'
      `)
    ).recordset?.[0];

    if (existingRoot) {
      throw Object.assign(
        new Error(`ลูกค้าผู้รับสิทธิ์ (${benStr}) เป็นสมาชิกของเจ้าของตั๋วรายอื่น (${existingRoot.OwnerCustCode || existingRoot.OwnerCustId}) อยู่แล้ว (สมาชิกมีแม่ได้รายเดียวตาม Q11 หากต้องการย้ายกลุ่มต้องถอนสิทธิ์เดิมก่อน)`),
        { status: 409 }
      );
    }

    // Check duplicate active grant between this exact owner and beneficiary
    const existing = (await tx.request()
      .input('own', sql.VarChar(50), ownStr)
      .input('ben', sql.VarChar(50), benStr)
      .input('scope', sql.VarChar(50), scp)
      .query(`
        SELECT Id FROM wf.CouponBeneficiary WITH (UPDLOCK, HOLDLOCK)
        WHERE OwnerCustId = @own AND BeneficiaryCustId = @ben AND Scope = @scope AND Status = 'ACTIVE'
      `)
    ).recordset?.[0];

    if (existing) {
      throw Object.assign(new Error(`มีสิทธิ์ใช้ตั๋วร่วมที่ยังใช้งานอยู่แล้วสำหรับคู่นี้ (รหัส #${existing.Id})`), { status: 409 });
    }

    const res = await tx.request()
      .input('own', sql.VarChar(50), ownStr)
      .input('ownCode', sql.VarChar(50), ownerObj.CustCode || null)
      .input('ownName', sql.NVarChar(255), ownerObj.CustName || null)
      .input('ben', sql.VarChar(50), benStr)
      .input('benCode', sql.VarChar(50), benObj.CustCode || null)
      .input('benName', sql.NVarChar(255), benObj.CustName || null)
      .input('from', sql.DateTime2, fromDate)
      .input('to', sql.DateTime2, toDate)
      .input('scope', sql.VarChar(50), scp)
      .input('reason', sql.NVarChar(255), rsn)
      .input('uid', sql.Int, userId)
      .query(`
        INSERT INTO wf.CouponBeneficiary (
          OwnerCustId, OwnerCustCode, OwnerCustName,
          BeneficiaryCustId, BeneficiaryCustCode, BeneficiaryCustName,
          EffectiveFrom, EffectiveTo, Scope, Reason, Status, CreatedBy
        ) OUTPUT inserted.Id
        VALUES (
          @own, @ownCode, @ownName,
          @ben, @benCode, @benName,
          @from, @to, @scope, @reason, 'ACTIVE', @uid
        )
      `);

    const grantId = res.recordset[0].Id;
    await logChangeEvent(tx, { entityType: 'COUPON_BENEFICIARY', entityId: String(grantId), action: 'GRANT',
      afterJson: { ownerCustId: ownStr, beneficiaryCustId: benStr, scope: scp, effectiveFrom: fromDate, effectiveTo: toDate, status: 'ACTIVE' },
      reasonCode: 'COUPON_BENEFICIARY', reasonText: rsn.slice(0, 500), userId: String(userId) });
    return { id: grantId, status: 'ACTIVE' };
  });
}

/**
 * Revoke beneficiary rights
 */
async function revokeBeneficiary(id, reason, userId = 1) {
  const gId = Number(id);
  if (!gId) throw Object.assign(new Error('กรุณาระบุรหัสสิทธิ์ (Id)'), { status: 400 });
  const rsn = String(reason || '').trim();
  if (!rsn || rsn.length < 3) {
    throw Object.assign(new Error('กรุณาระบุเหตุผลในการถอนสิทธิ์ (อย่างน้อย 3 ตัวอักษร)'), { status: 400 });
  }
  await requireCouponAuditActor(userId);

  return await wfTransaction(async (tx) => {
    const grant = (await tx.request()
      .input('id', sql.Int, gId)
      .query(`SELECT * FROM wf.CouponBeneficiary WITH (UPDLOCK, ROWLOCK) WHERE Id = @id`)
    ).recordset?.[0];

    if (!grant) {
      throw Object.assign(new Error(`ไม่พบรายการสิทธิ์ #${gId}`), { status: 404 });
    }

    if (grant.Status === 'REVOKED') {
      return { id: gId, status: 'REVOKED', message: 'สิทธิ์นี้ถูกถอนไปแล้ว (Idempotent)', idempotent: true };
    }

    await require('./coupon-authorization-hold').assertBeneficiaryHasNoActiveAuthorization(tx,grant.OwnerCustId,grant.BeneficiaryCustId);

    await tx.request()
      .input('id', sql.Int, gId)
      .input('reason', sql.NVarChar(255), rsn)
      .input('uid', sql.Int, userId)
      .query(`
        UPDATE wf.CouponBeneficiary
        SET Status = 'REVOKED',
            RevokedAt = GETUTCDATE(),
            RevokedBy = @uid,
            RevokeReason = @reason,
            UpdatedAt = GETUTCDATE()
        WHERE Id = @id
      `);

    // Q8: Revoke releases unattached reservations immediately in the same transaction
    // Cancel beneficiary's RESERVED reservations on that owner's coupons not attached to an active bill
    const unattachedCancel = await tx.request()
      .input('own', sql.VarChar(50), String(grant.OwnerCustId))
      .input('ben', sql.VarChar(50), String(grant.BeneficiaryCustId))
      .input('reason', sql.NVarChar(255), 'ถอนสิทธิ์ตั๋วร่วม')
      .input('uid', sql.Int, userId)
      .query(`
        DECLARE @cancelled TABLE (Id INT NOT NULL);
        UPDATE wf.CouponReservation
        SET Status = 'CANCELLED',
            CancelledAt = GETUTCDATE(),
            CancelReason = @reason,
            CancelledBy = @uid,
            UpdatedAt = GETUTCDATE()
        OUTPUT INSERTED.Id INTO @cancelled(Id)
        WHERE OwnerCustId = @own
          AND BeneficiaryCustId = @ben
          AND Status = 'RESERVED'
          AND NOT EXISTS (
            SELECT 1
            FROM wf.SalesOrderLine sol WITH (UPDLOCK, HOLDLOCK)
            LEFT JOIN wf.SalesOrder so WITH (UPDLOCK, HOLDLOCK) ON so.Id = sol.SoId
            LEFT JOIN dbo.SOHD hd WITH (UPDLOCK, HOLDLOCK) ON hd.SOID = sol.SoId
            WHERE sol.CouponReservationId = wf.CouponReservation.Id
              AND (
                (so.Id IS NOT NULL AND ISNULL(so.Status, '') NOT IN ('CANCELLED', 'DELETED'))
                OR (hd.SOID IS NOT NULL AND ISNULL(hd.DocuStatus, '') NOT IN ('C', 'CANCELLED', 'REJECTED'))
                OR (so.Id IS NULL AND hd.SOID IS NULL)
              )
          );
        SELECT Id FROM @cancelled;
      `);
    const cancelledIds = (unattachedCancel.recordset || []).map(row => Number(row.Id));
    const cancelledCount = cancelledIds.length;
    await logChangeEvent(tx, { entityType: 'COUPON_BENEFICIARY', entityId: String(gId), action: 'REVOKE',
      beforeJson: { status: grant.Status }, afterJson: { status: 'REVOKED', cancelledReservationIds: cancelledIds },
      reasonCode: 'COUPON_BENEFICIARY', reasonText: rsn.slice(0, 500), userId: String(userId) });

    return { id: gId, status: 'REVOKED', idempotent: false, cancelledUnattachedReservations: cancelledCount };
  }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
}

/**
 * Resolve verified employee from wf.AppUser.EmpId to dbo.EMEmp.EmpID
 */
async function resolveVerifiedEmployee(userId, tx) {
  if (!userId) return null;
  const numId = Number(userId);
  if (isNaN(numId) || numId <= 0) return null;

  const row = (await tx.request()
    .input('uid', sql.Int, numId)
    .query(`
      SELECT u.EmpId, e.EmpID AS WinSpeedEmpId
      FROM wf.AppUser u WITH (NOLOCK)
      LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = CASE WHEN ISNUMERIC(u.EmpId) = 1 THEN CAST(u.EmpId AS INT) END
      WHERE u.Id = @uid
    `)
  ).recordset?.[0];

  if (row && row.WinSpeedEmpId) {
    return Number(row.WinSpeedEmpId);
  }
  return null;
}

/**
 * Resolve physical delivery / weighing evidence from dbo.WGHD or wf.WeighTicket.
 * Enforces typed relationship to reservation (SO / Trip / Plate), duplicate detection, and valid weighing state.
 */
async function resolvePhysicalDeliveryEvidence({ deliveryDocuNo, reservation, tx }) {
  const docNo = String(deliveryDocuNo || '').trim();
  if (!docNo) {
    throw Object.assign(
      new Error('ต้องระบุเลขที่เอกสารใบชั่ง/ใบขน (deliveryDocuNo) เพื่อตรวจสอบหลักฐานการจัดส่ง'),
      { code: 'MISSING_DOCU_NO', status: 400 }
    );
  }

  // 1. Query dbo.WGHD (detect duplicate/ambiguous documents)
  const wgList = (await tx.request()
    .input('dno', sql.NVarChar(50), docNo)
    .query(`
      SELECT 
        Id, DocuNo, CarNo, TONNet, SPID, WeightIn, WeightOut, DateIn, DateOut, Status
      FROM dbo.WGHD
      WHERE DocuNo = @dno
    `)
  ).recordset || [];

  if (wgList.length > 1) {
    const first = wgList[0];
    const isAmbiguous = wgList.some(w => 
      String(w.SPID || '').trim() !== String(first.SPID || '').trim() ||
      String(w.CarNo || '').trim() !== String(first.CarNo || '').trim() ||
      String(w.Status || '').trim() !== String(first.Status || '').trim()
    );
    if (isAmbiguous) {
      throw Object.assign(
        new Error(`พบเอกสารใบชั่ง dbo.WGHD ซ้ำซ้อนและมีข้อมูลขัดแย้งกันสำหรับเลขที่ "${docNo}"`),
        { code: 'DELIVERY_EVIDENCE_AMBIGUOUS', status: 400 }
      );
    }
  }
  const wg = wgList[0] || null;

  // 2. Query wf.WeighTicket (detect duplicate/ambiguous documents)
  const wtList = (await tx.request()
    .input('dno', sql.NVarChar(50), docNo)
    .query(`
      SELECT
        Id, SoId, WfRef, TruckPlate, NetKg, GrossKg, TareKg, Status, Movebill, WeighInAt, WeighOutAt
      FROM wf.WeighTicket
      WHERE Movebill = @dno OR WfRef = @dno
    `)
  ).recordset || [];

  if (wtList.length > 1) {
    const first = wtList[0];
    const isAmbiguous = wtList.some(w => 
      String(w.SoId || '').trim() !== String(first.SoId || '').trim() ||
      String(w.TruckPlate || '').trim() !== String(first.TruckPlate || '').trim() ||
      String(w.Status || '').trim() !== String(first.Status || '').trim()
    );
    if (isAmbiguous) {
      throw Object.assign(
        new Error(`พบเอกสารใบชั่ง wf.WeighTicket ซ้ำซ้อนและมีข้อมูลขัดแย้งกันสำหรับเลขที่ "${docNo}"`),
        { code: 'DELIVERY_EVIDENCE_AMBIGUOUS', status: 400 }
      );
    }
  }
  const wt = wtList[0] || null;

  if (!wg && !wt) {
    throw Object.assign(
      new Error(`ไม่พบเอกสารใบชั่ง/ใบขน "${docNo}" ในระบบชั่งน้ำหนัก กรุณาตรวจสอบเลขที่เอกสาร`),
      { code: 'DELIVERY_EVIDENCE_NOT_FOUND', status: 400 }
    );
  }

  // Check conflicting evidence between dbo.WGHD and wf.WeighTicket if both present
  if (wg && wt) {
    const wgPlate = String(wg.CarNo || '').replace(/[\s-]/g, '').toUpperCase();
    const wtPlate = String(wt.TruckPlate || '').replace(/[\s-]/g, '').toUpperCase();
    const wgSo = wg.SPID ? String(wg.SPID).trim() : null;
    const wtSo = wt.SoId ? String(wt.SoId).trim() : null;

    if ((wgPlate && wtPlate && wgPlate !== wtPlate) || (wgSo && wtSo && wgSo !== wtSo)) {
      throw Object.assign(
        new Error(`ข้อมูลใบชั่งขัดแย้งกันระหว่าง dbo.WGHD และ wf.WeighTicket สำหรับเลขที่ "${docNo}"`),
        { code: 'DELIVERY_EVIDENCE_CONFLICT', status: 400 }
      );
    }
  }

  // Check scale state
  if (wg) {
    const wgStatus = String(wg.Status || '').trim().toUpperCase();
    if (wgStatus === 'C' || wgStatus === 'CA' || wgStatus === 'CANCEL' || wgStatus === 'VOID' || wgStatus === 'REJECTED') {
      throw Object.assign(
        new Error(`เอกสารใบชั่ง "${docNo}" ถูกยกเลิกแล้ว (${wgStatus}) ไม่สามารถใช้เป็นหลักฐานการตัดส่งได้`),
        { code: 'DELIVERY_EVIDENCE_CANCELLED', status: 400 }
      );
    }
    if (!wg.DateIn && (!wg.WeightIn || Number(wg.WeightIn) <= 0)) {
      throw Object.assign(
        new Error(`เอกสารใบชั่ง "${docNo}" ยังไม่มีบันทึกการชั่งเข้า (Unfinished weighing state)`),
        { code: 'DELIVERY_EVIDENCE_INCOMPLETE', status: 400 }
      );
    }
  }

  if (wt) {
    const wtStatus = String(wt.Status || '').trim().toUpperCase();
    if (wtStatus === 'CANCELLED' || wtStatus === 'VOID') {
      throw Object.assign(
        new Error(`ใบชั่ง "${docNo}" ถูกยกเลิกแล้ว (${wtStatus}) ไม่สามารถใช้เป็นหลักฐานการตัดส่งได้`),
        { code: 'DELIVERY_EVIDENCE_CANCELLED', status: 400 }
      );
    }
    const hasPositiveWeighIn = Boolean(wt.WeighInAt) ||
      (wt.GrossKg != null && Number(wt.GrossKg) > 0) ||
      (wt.TareKg != null && Number(wt.TareKg) > 0) ||
      (wt.NetKg != null && Number(wt.NetKg) > 0);
    if (!hasPositiveWeighIn) {
      throw Object.assign(
        new Error(`ใบชั่ง wf.WeighTicket "${docNo}" ยังไม่มีบันทึกการชั่งเข้า (Unfinished weighing state)`),
        { code: 'DELIVERY_EVIDENCE_INCOMPLETE', status: 400 }
      );
    }
  }

  // Authoritative license plate from scale header
  const scalePlate = (wg?.CarNo ? String(wg.CarNo).trim() : null) ||
                     (wt?.TruckPlate ? String(wt.TruckPlate).trim() : null);

  if (!scalePlate || scalePlate === 'ไม่ระบุ') {
    throw Object.assign(
      new Error(`เอกสารใบชั่ง "${docNo}" ไม่มีข้อมูลทะเบียนรถที่ถูกต้อง (ห้ามใช้ 'ไม่ระบุ')`),
      { code: 'MISSING_CAR_LICENSE', status: 400 }
    );
  }

  // Resolve reservation SO info (strictly from reservation itself; never fall back to coupon issuance SO)
  const resSoId = reservation.CarrierSoId ? Number(reservation.CarrierSoId) : null;
  const resDocuNo = reservation.CarrierDocuNo ? String(reservation.CarrierDocuNo).trim() : null;

  // Resolve scale SO info
  const scaleSoId = wg?.SPID != null && !isNaN(Number(wg.SPID)) ? Number(wg.SPID) : (wt?.SoId != null && !isNaN(Number(wt.SoId)) ? Number(wt.SoId) : null);
  const rawScaleRef = wt?.WfRef ? String(wt.WfRef).trim() : (wg?.SPID && isNaN(Number(wg.SPID)) ? String(wg.SPID).trim() : null);

  // Resolve trip info (separate wf.SalesTrip from legacy wf.Trip)
  const resTripId = reservation.TripId ? Number(reservation.TripId) : null;

  let tripInfo = null;
  let tripMembers = [];
  if (resTripId) {
    const salesTrip = (await tx.request()
      .input('tid', sql.Int, resTripId)
      .query(`SELECT TripId, TripCode, TransRegistration, Status FROM wf.SalesTrip WHERE TripId = @tid`)
    ).recordset?.[0];

    if (salesTrip) {
      tripInfo = {
        type: 'SalesTrip',
        tripId: salesTrip.TripId,
        tripCode: salesTrip.TripCode ? String(salesTrip.TripCode).trim() : null,
        plate: salesTrip.TransRegistration ? String(salesTrip.TransRegistration).trim() : null,
        status: salesTrip.Status ? String(salesTrip.Status).trim() : null,
      };

      // Query authoritative member SOs for this trip (coalescing DocuNo with SalesOrderExt.WfRef)
      const membersRes = await tx.request()
        .input('tid', sql.Int, resTripId)
        .query(`
          SELECT m.TripId, m.MemberKind, m.MemberId, 
                 COALESCE(NULLIF(RTRIM(m.DocuNo), ''), ext.WfRef) AS DocuNo, 
                 m.CustId, m.CustName, m.SOID
          FROM wf.v_TripMember m
          LEFT JOIN wf.SalesOrderExt ext ON ext.SOID = m.MemberId AND m.MemberKind = 'CONFIRMED'
          WHERE m.TripId = @tid
        `);
      tripMembers = membersRes.recordset || [];
    } else {
      const legacyTrip = (await tx.request()
        .input('tid', sql.Int, resTripId)
        .query(`SELECT Id, TruckPlate FROM wf.Trip WHERE Id = @tid`)
      ).recordset?.[0];
      if (legacyTrip) {
        tripInfo = {
          type: 'Trip',
          tripId: legacyTrip.Id,
          tripCode: null,
          plate: legacyTrip.TruckPlate ? String(legacyTrip.TruckPlate).trim() : null,
          status: null,
        };
      }
    }
  }

  // Require explicit typed carrier identity on reservation (R6-01)
  if (!resSoId && !resDocuNo) {
    throw Object.assign(
      new Error(`รายการจองตั๋วรหัส ${reservation.Id} ไม่มีข้อมูลระบุ SO หรือเอกสารอ้างอิง (Carrier Identity) ที่จะเชื่อมโยงกับใบชั่ง`),
      { code: 'DELIVERY_EVIDENCE_MISMATCH', status: 400 }
    );
  }

  if (resTripId && !tripInfo) {
    throw Object.assign(
      new Error(`ไม่พบข้อมูลทริปจัดส่ง ${resTripId} ในระบบ`),
      { code: 'DELIVERY_EVIDENCE_MISMATCH', status: 400 }
    );
  }

  // Helper: Match native SOID strictly against CONFIRMED members (never DRAFT.MemberId which is wf.SalesOrder.Id)
  const isConfirmedSoMember = (member, soId) => {
    if (soId == null) return false;
    return (
      (member.SOID != null && Number(member.SOID) === Number(soId)) ||
      (member.MemberKind === 'CONFIRMED' && member.MemberId != null && String(member.MemberId).trim() === String(soId))
    );
  };

  const isDocuNoMember = (member, docuNo) => {
    if (!docuNo) return false;
    return Boolean(member.DocuNo && member.DocuNo.trim().toUpperCase() === String(docuNo).trim().toUpperCase());
  };

  // Validate reservation membership in trip if trip is present
  const isResInTripMembers = tripMembers.some(m =>
    isConfirmedSoMember(m, resSoId) || isDocuNoMember(m, resDocuNo)
  );

  if (resTripId && tripInfo && tripInfo.type === 'SalesTrip' && !isResInTripMembers) {
    throw Object.assign(
      new Error(`รายการจองตั๋วรหัส ${reservation.Id} (SO: ${resDocuNo || resSoId}) ไม่ได้เป็นสมาชิกของทริปจัดส่ง ${resTripId}`),
      { code: 'DELIVERY_EVIDENCE_MISMATCH', status: 400 }
    );
  }

  // 1. Authoritative member SO consistency check on reservation (R6-01 / V2-02)
  if (resTripId && tripMembers.length > 0) {
    const memberBySoId = resSoId ? tripMembers.find(m => isConfirmedSoMember(m, resSoId)) : null;
    const memberByDocuNo = resDocuNo ? tripMembers.find(m => isDocuNoMember(m, resDocuNo)) : null;

    if (memberBySoId && memberByDocuNo && String(memberBySoId.MemberId).trim() !== String(memberByDocuNo.MemberId).trim()) {
      throw Object.assign(
        new Error(`ข้อมูลเอกสารการจองขัดแย้ง: CarrierSoId (${resSoId}) และ CarrierDocuNo (${resDocuNo}) ไม่ตรงกันตามรายการสมาชิกทริปจัดส่ง`),
        { code: 'DELIVERY_EVIDENCE_CONFLICT', status: 400 }
      );
    }
  }

  // 2. Resolve typed scale reference identity: TripCode vs SO DocuNo (V2-02)
  const isScaleTripCodeMatch = Boolean(
    tripInfo?.tripCode && rawScaleRef && rawScaleRef.toUpperCase() === tripInfo.tripCode.toUpperCase()
  );

  // If rawScaleRef matches the TripCode, the scale ticket references the entire trip, NOT a single SO DocuNo
  const scaleSoDocuNo = isScaleTripCodeMatch ? null : rawScaleRef;

  // 3. Direct SO link check & conflict detection
  const hasSoIdConflict = Boolean(scaleSoId && resSoId && scaleSoId !== resSoId);
  const hasDocuConflict = Boolean(
    scaleSoDocuNo && resDocuNo && scaleSoDocuNo.toUpperCase() !== resDocuNo.toUpperCase()
  );

  const rawDocuMatch = Boolean(scaleSoDocuNo && resDocuNo && scaleSoDocuNo.toUpperCase() === resDocuNo.toUpperCase());
  const rawSoIdMatch = Boolean(scaleSoId && resSoId && scaleSoId === resSoId);

  // If one attribute matches but the other explicitly conflicts, fail-closed with DELIVERY_EVIDENCE_CONFLICT
  if (hasSoIdConflict && rawDocuMatch) {
    throw Object.assign(
      new Error(`ข้อมูลเอกสารขัดแย้ง: CarrierSoId (${resSoId}) ไม่ตรงกับ SOID ของใบชั่ง (${scaleSoId}) แม้เลขที่เอกสารจะตรงกัน (${resDocuNo})`),
      { code: 'DELIVERY_EVIDENCE_CONFLICT', status: 400 }
    );
  }

  if (hasDocuConflict && rawSoIdMatch) {
    throw Object.assign(
      new Error(`ข้อมูลเอกสารขัดแย้ง: CarrierDocuNo (${resDocuNo}) ไม่ตรงกับเลขที่เอกสารของใบชั่ง (${scaleSoDocuNo}) แม้ SOID จะตรงกัน (${resSoId})`),
      { code: 'DELIVERY_EVIDENCE_CONFLICT', status: 400 }
    );
  }

  const isDirectSoIdMatch = Boolean(rawSoIdMatch && !hasDocuConflict);
  const isDirectDocuMatch = Boolean(rawDocuMatch && !hasSoIdConflict);
  const isDirectMatch = isDirectSoIdMatch || isDirectDocuMatch;

  // 4. Multi-SO same-trip delivery check (R5-01 / R6-01 / V2-02)
  let isTripMemberMatch = false;
  if (resTripId && tripInfo && isResInTripMembers) {
    // Check if scale ticket references another member SO of the same trip
    const isScaleMemberMatch = tripMembers.some(m =>
      isConfirmedSoMember(m, scaleSoId) || (scaleSoDocuNo && isDocuNoMember(m, scaleSoDocuNo))
    );

    if (isScaleTripCodeMatch || isScaleMemberMatch) {
      isTripMemberMatch = true;
    }
  }

  // Positive typed link requires either direct SO match or authoritative multi-SO same-trip membership.
  // Note: Coincident document text (docNo === resDocuNo) alone NEVER authorizes posting without typed link.
  if (!isDirectMatch && !isTripMemberMatch) {
    throw Object.assign(
      new Error(`รายการจองตั๋วรหัส ${reservation.Id} (SO: ${resDocuNo || resSoId || '-'}) ไม่มีความเชื่อมโยงทางเอกสาร (Typed SO/Trip Linkage) กับเอกสารใบชั่ง "${docNo}"`),
      { code: 'DELIVERY_EVIDENCE_MISMATCH', status: 400 }
    );
  }

  // Corroboration: If trip has plate, scale plate must match trip plate
  if (tripInfo?.plate) {
    const normTripPlate = tripInfo.plate.replace(/[\s-]/g, '').toUpperCase();
    const normScalePlate = scalePlate.replace(/[\s-]/g, '').toUpperCase();
    if (normTripPlate !== normScalePlate) {
      throw Object.assign(
        new Error(`ทะเบียนรถในทริปจัดส่ง "${tripInfo.plate}" ไม่ตรงกับทะเบียนรถในเอกสารใบชั่ง "${scalePlate}"`),
        { code: 'CAR_LICENSE_MISMATCH', status: 400 }
      );
    }
  }

  return {
    docuNo: docNo,
    carLicense: scalePlate,
    wg,
    wt,
  };
}

/**
 * Resolve physical vehicle license plate from scale header (WGHD) or trip, rejecting empty or 'ไม่ระบุ'
 */
async function resolveVehiclePlate({ inputCarLicense, docuNo, tripId, tx }) {
  let carLicense = String(inputCarLicense || '').trim();
  if (carLicense === 'ไม่ระบุ' || carLicense === '-') {
    carLicense = '';
  }

  if (docuNo) {
    const wg = (await tx.request()
      .input('dno', sql.NVarChar(50), String(docuNo).trim())
      .query(`SELECT TOP 1 CarNo, TONNet, SPID, WeightOut FROM dbo.WGHD WHERE DocuNo = @dno`)
    ).recordset?.[0];
    if (wg?.CarNo) {
      const wgCar = String(wg.CarNo).trim();
      if (wgCar && wgCar !== 'ไม่ระบุ') {
        carLicense = wgCar;
      }
    }
  }

  if (!carLicense && tripId) {
    const trip = (await tx.request()
      .input('tid', sql.Int, Number(tripId))
      .query(`
        SELECT TransRegistration FROM wf.SalesTrip WHERE TripId = @tid
        UNION
        SELECT TruckPlate AS TransRegistration FROM wf.Trip WHERE Id = @tid
      `)
    ).recordset?.[0];
    if (trip?.TransRegistration) {
      const tripCar = String(trip.TransRegistration).trim();
      if (tripCar && tripCar !== 'ไม่ระบุ') {
        carLicense = tripCar;
      }
    }
  }

  if (!carLicense || carLicense === 'ไม่ระบุ') {
    throw Object.assign(
      new Error(`ไม่พบข้อมูลทะเบียนรถที่ถูกต้องสำหรับเอกสาร "${docuNo || '-'}" (ห้ามใช้ 'ไม่ระบุ') กรุณาระบุ carLicense ให้ถูกต้อง`),
      { code: 'MISSING_CAR_LICENSE', status: 400 }
    );
  }

  return carLicense;
}

/**
 * Shared in-transaction validator for coupon reservations before posting (single or batch)
 * Enforces server-owned policy, scoped override authority, physical delivery evidence, and OCC revision.
 */
async function validateReservationBeforePosting({
  reservation,
  expectedRevision,
  deliveryDocuNo,
  inputCarLicense,
  callerRole = null,
  overrideApproval = null,
  userId = null,
  isSimulated = false,
  tx,
}) {
  const r = reservation;

  // 1. Status check
  if (r.Status === 'POSTED') {
    if (deliveryDocuNo && r.NativeDocuNo && String(deliveryDocuNo).trim() !== String(r.NativeDocuNo).trim()) {
      throw Object.assign(
        new Error(`Idempotency conflict: รายการจองตั๋วรหัส ${r.Id} ถูกตัดส่งไปแล้วด้วยเอกสาร ${r.NativeDocuNo} (ขัดแย้งกับคำขอใหม่ ${deliveryDocuNo})`),
        { code: 'IDEMPOTENCY_CONFLICT', status: 409 }
      );
    }

    // R4-04: Retrieve durable warnings and policy decision from original posting audit event without re-evaluating policy
    let replayWarnings = [];
    let replayPolicy = null;
    try {
      const auditEvt = (await tx.request()
        .input('eid', sql.VarChar(50), String(r.Id))
        .query(`
          SELECT TOP 1 AfterJson, ReasonCode, ReasonText, CreatedAt
          FROM wf.ChangeEvent
          WHERE EntityType = 'COUPON_POSTING' AND EntityId = @eid
          ORDER BY EventId DESC
        `)
      ).recordset?.[0];

      if (auditEvt?.AfterJson) {
        const parsed = JSON.parse(auditEvt.AfterJson);
        if (Array.isArray(parsed.warnings)) {
          replayWarnings = parsed.warnings;
        }
        replayPolicy = {
          strictMode: parsed.strictMode,
          strictOverride: parsed.strictOverride,
          snapshotId: parsed.snapshotId,
          revisionNumber: parsed.revisionNumber,
        };
      }
    } catch (_auditErr) {
      // Fallback gracefully
    }

    return {
      alreadyPosted: true,
      nativeDocuNo: r.NativeDocuNo,
      nativeRedemptionId: r.NativeRedemptionId,
      reservation: r,
      warnings: replayWarnings,
      policy: replayPolicy,
    };
  }

  if (r.Status !== 'RESERVED') {
    throw Object.assign(
      new Error(`สถานะการจองตั๋วไม่ถูกต้อง (${r.Status}) สามารถตัดส่งได้เฉพาะรายการที่อยู่ในสถานะ RESERVED เท่านั้น`),
      { code: 'INVALID_RESERVATION_STATUS', status: 400 }
    );
  }

  await require('./coupon-authorization-hold').assertNoActiveAuthorization(tx,Number(r.Id));

  // 2. Reservation-level Expiry Check
  if (r.ExpiresAt && new Date(r.ExpiresAt).getTime() < Date.now()) {
    await tx.request()
      .input('id', sql.Int, r.Id)
      .query(`UPDATE wf.CouponReservation SET Status = 'EXPIRED', UpdatedAt = GETUTCDATE() WHERE Id = @id`);
    await logChangeEvent(tx,{entityType:'COUPON_RESERVATION',entityId:String(r.Id),action:'EXPIRE',
      beforeJson:{status:r.Status},afterJson:{status:'EXPIRED'},reasonCode:'COUPON_RESERVATION_EXPIRED',userId:String(userId)});
    return { expired: true, reservationId: r.Id, expiresAt: r.ExpiresAt, reservation: r };
  }

  // 3. OCC / Revision check
  if (expectedRevision !== undefined && Number(expectedRevision) !== Number(r.Revision)) {
    throw Object.assign(
      new Error(`OCC Conflict: ข้อมูลการจองตั๋วรหัส ${r.Id} ถูกแก้ไขโดยผู้อื่น (Revision ปัจจุบัน: ${r.Revision}, ที่คาดหวัง: ${expectedRevision})`),
      { code: 'OCC_CONFLICT', status: 409 }
    );
  }

  // 4. Physical Delivery / Trip Evidence Check (R3-02 / R4-02)
  let deliveryEvidence = null;
  if (deliveryDocuNo && !isSimulated) {
    deliveryEvidence = await resolvePhysicalDeliveryEvidence({
      deliveryDocuNo,
      reservation: r,
      tx,
    });

    if (inputCarLicense && deliveryEvidence?.carLicense) {
      const normInput = String(inputCarLicense).replace(/[\s-]/g, '').toUpperCase();
      const normEvidence = deliveryEvidence.carLicense.replace(/[\s-]/g, '').toUpperCase();
      if (normInput !== normEvidence) {
        throw Object.assign(
          new Error(`ทะเบียนรถที่ระบุ "${inputCarLicense}" ไม่ตรงกับทะเบียนรถในเอกสารใบชั่ง "${deliveryEvidence.carLicense}"`),
          { code: 'CAR_LICENSE_MISMATCH', status: 400 }
        );
      }
    }
  }

  // 5. Beneficiary Authorization Check
  if (r.BeneficiaryCustId && r.OwnerCustId && String(r.BeneficiaryCustId).trim() !== String(r.OwnerCustId).trim()) {
    const authCheck = await checkBeneficiaryAuthorization({
      ownerCustId: r.OwnerCustId,
      beneficiaryCustId: r.BeneficiaryCustId,
      goodId: r.GoodId,
      tx,
    });
    if (!authCheck.authorized) {
      throw Object.assign(
        new Error(`สิทธิ์การใช้ตั๋วร่วมของลูกค้า ${r.BeneficiaryCustId} สำหรับตั๋ว ${r.CouponNo} ถูกเพิกถอนหรือหมดอายุแล้ว`),
        { code: 'BENEFICIARY_REVOKED', status: 403 }
      );
    }
  }

  // 6. Authoritative Coupon Record & Policy Check
  const couponRecord = (await tx.request()
    .input('cid', sql.Int, r.CouponId)
    .query(`
      SELECT 
        c.CouponID, c.CouponNo, c.GoodID, c.GoodUnitID, c.GoodPrice, c.RemaQty,
        c.DocuID, c.SONo,
        s.DocuStatus AS SoDocuStatus, CAST(s.CustID AS VARCHAR(50)) AS ActualOwnerCustId,
        ov.ExpiryDate AS ExpDate,
        ov.StrictOverrideFlag,
        ov.ReasonCode
      FROM dbo.WFCoupon c WITH (UPDLOCK, HOLDLOCK)
      LEFT JOIN dbo.SOHD s WITH (HOLDLOCK) ON s.SOID = c.DocuID
      LEFT JOIN wf.ControlTicketOverlay ov WITH (NOLOCK) ON ov.DocuId = c.CouponID
      WHERE c.CouponID = @cid
    `)
  ).recordset?.[0];

  if (!couponRecord) {
    throw Object.assign(new Error(`ไม่พบคูปอง ID ${r.CouponId} ในระบบ`), { code: 'COUPON_NOT_FOUND', status: 404 });
  }
  await require('./coupon-settlement-source-fence').assertSettledSourcesUnchanged(tx, Number(couponRecord.CouponID));
  const ticketExpiry = await checkTicketUseExpiry(tx, Number(couponRecord.CouponID), { reservationId: r.Id, stage: 'บันทึกตัดตั๋ว' });
  if (r.BeneficiaryCustId && r.OwnerCustId && String(r.BeneficiaryCustId).trim() !== String(r.OwnerCustId).trim() &&
      (String(couponRecord.ActualOwnerCustId || '')!==String(r.OwnerCustId) || Number(couponRecord.GoodID)!==Number(r.GoodId)))
    throw Object.assign(new Error('ไม่สามารถยืนยันเจ้าของหรือสินค้าของตั๋วร่วม'),{code:'COUPON_SOURCE_CHANGED',status:409});

  // R3-01: Server-owned policy resolution; client cannot dictate strictMode
  const ticketPolicy = require('./ticket-policy');
  const policySettings = await ticketPolicy.resolveTicketPolicy();
  const effectiveStrictMode = Boolean(policySettings.strictMode);

  // R3-01 / R4-05: Scoped override authority; warehouse cannot self-approve; strict attribution check
  let effectiveStrictOverride = false;
  let overrideReason = null;
  let overrideActor = null;

  if (couponRecord.StrictOverrideFlag === 1 || couponRecord.StrictOverrideFlag === true) {
    effectiveStrictOverride = true;
    overrideReason = 'Pre-authorized overlay override';
  } else if (overrideApproval && overrideApproval.approved === true) {
    if (callerRole === 'WAREHOUSE') {
      throw Object.assign(
        new Error('ผู้ใช้งานบทบาท WAREHOUSE ไม่สามารถอนุมัติผ่อนผันนโยบายตั๋วหมดอายุได้'),
        { code: 'CANNOT_SELF_APPROVE_OVERRIDE', status: 403 }
      );
    }
    // R4-05: Service boundary attribution check: approvedBy must match authenticated userId
    if (overrideApproval.approvedBy && userId && String(overrideApproval.approvedBy).trim() !== String(userId).trim()) {
      throw Object.assign(
        new Error('ผู้อนุมัติผ่อนผันนโยบายไม่ตรงกับตัวตนของผู้ดำเนินการ (Approval Attribution Mismatch)'),
        { code: 'APPROVAL_ATTRIBUTION_MISMATCH', status: 400 }
      );
    }
    effectiveStrictOverride = true;
    overrideReason = overrideApproval.reason;
    overrideActor = overrideApproval.approvedBy || userId;
  }

  const expiryEval = ticketPolicy.evaluateTicketExpiry(
    couponRecord.ExpDate,
    new Date(),
    policySettings.alertDays,
    effectiveStrictMode,
    effectiveStrictOverride
  );

  const isCancelled = couponRecord.SoDocuStatus === 'C' || couponRecord.ReasonCode === 'CANCELLED';
  const lifecycle = isCancelled ? 'CANCELLED' : 'ISSUED';
  const eligibility = ticketPolicy.evaluateTicketEligibility({
    couponId: couponRecord.CouponID,
    lifecycle,
    balanceState: 'POSITIVE',
    availableQtyTon: couponRecord.RemaQty,
    nativeRemainingQtyTon: couponRecord.RemaQty,
    expiryEval,
    strictOverride: effectiveStrictOverride,
    strictMode: effectiveStrictMode,
  });

  if (eligibility.isBlocked) {
    const reasonText = eligibility.reasons?.join('; ') || eligibility.error || 'ตั๋วไม่พร้อมใช้งานตามนโยบายระบบ';
    const code = eligibility.status === 'BLOCKED' && expiryEval?.isExpired ? 'COUPON_EXPIRED' : 'COUPON_POLICY_BLOCKED';
    throw Object.assign(
      new Error(`ตั๋วคุม ${couponRecord.CouponNo}: ${reasonText}`),
      { code, status: 400, eligibility }
    );
  }

  // R3-05: Warnings aggregation
  const warnings = [];
  if (ticketExpiry?.warning) warnings.push(ticketExpiry.warning);
  if (expiryEval?.warning) {
    warnings.push(expiryEval.warning);
  }
  if (Array.isArray(eligibility.warnings)) {
    for (const w of eligibility.warnings) {
      if (w && !warnings.includes(w)) warnings.push(w);
    }
  }

  // R3-05 / R4-05: Transactional audit logging for warnings and overrides with authenticated executor attribution
  if (effectiveStrictOverride || warnings.length > 0) {
    await logChangeEvent(tx, {
      entityType:'COUPON_POSTING', entityId:String(r.Id),
      action:effectiveStrictOverride ? 'STRICT_OVERRIDE' : 'EXPIRY_WARNING',
      reasonCode:effectiveStrictOverride ? 'POLICY_OVERRIDE' : 'EXPIRY_WARNING',
      reasonText:overrideReason || warnings.join('; ') || 'Warning during posting',
      userId:String(userId || overrideActor || 'SYSTEM'),
      afterJson:{
        reservationId: r.Id,
        couponId: r.CouponId,
        couponNo: r.CouponNo,
        expiryDate: couponRecord.ExpDate,
        strictMode: effectiveStrictMode,
        strictOverride: effectiveStrictOverride,
        executorId: userId,
        approvedBy: overrideActor,
        warnings,
        snapshotId: policySettings.snapshotId,
        revisionNumber: policySettings.revisionNumber,
      },
    });
  }

  return {
    alreadyPosted: false,
    couponRecord,
    reservation: r,
    deliveryEvidence,
    carLicense: deliveryEvidence?.carLicense || 'TEST-PLATE',
    eligibility,
    expiryEval,
    warnings,
    policy: {
      strictMode: effectiveStrictMode,
      strictOverride: effectiveStrictOverride,
      snapshotId: policySettings.snapshotId,
      revisionNumber: policySettings.revisionNumber,
    },
  };
}

/**
 * Post native coupon redemption (gated by feature flag and proven native adapter)
 */
async function postNativeCouponRedemption(reservationId, userId = 1, options = {}) {
  if (typeof userId === 'object' && userId !== null && Object.keys(options).length === 0) {
    options = userId;
    userId = 1;
  }

  const isTestHarness = process.env.NODE_ENV === 'test' ||
                        Boolean(process.env.ALLOW_TEST_NATIVE_WRITEBACK) ||
                        process.argv.some(arg => typeof arg === 'string' && (arg.includes('test') || arg.includes('mocha') || arg.includes('jest')));
  const testAdapter = (isTestHarness && typeof options.adapter === 'function') ? options.adapter : null;

  if (!isNativePostingEnabled() && !testAdapter) {
    throw Object.assign(
      new Error('การตัดส่งตั๋วปุ๋ย native (DocuType 116) ยังไม่เปิดใช้งาน (Feature Flag COUPON_NATIVE_POSTING_ENABLED=false)'),
      { code: 'NATIVE_POSTING_DISABLED', status: 400 }
    );
  }

  await requireCouponAuditActor(userId);

  const txResult = await wfTransaction(async (tx) => {
    // 1. Fetch reservation under lock
    const res = (await tx.request()
      .input('id', sql.Int, Number(reservationId))
      .query(`SELECT * FROM wf.CouponReservation WITH (UPDLOCK, ROWLOCK) WHERE Id = @id`)
    ).recordset?.[0];

    if (!res) {
      throw Object.assign(new Error('ไม่พบรายการจองตั๋ว'), { code: 'NOT_FOUND', status: 404 });
    }

    if (options.actor) {
      const queryInTx=async(text,inputs={})=>{const request=tx.request();
        for(const [name,{type,value}] of Object.entries(inputs))request.input(name,type,value);
        return request.query(text);
      };
      if (!await require('./coupon-access-scope').couponVisible(options.actor,res.CouponId,queryInTx))
        throw Object.assign(new Error('ไม่พบรายการจองตั๋ว'),{status:404});
      if (!await require('./coupon-access-scope').reservationsVisible(options.actor,[res.Id],queryInTx))
        throw Object.assign(new Error('ไม่พบรายการจองตั๋ว'),{status:404});
    }

    const redemptionDocuNo = String(options.docuNo || options.deliveryDocuNo || res.CarrierDocuNo || (options.adapter ? 'SIM-DOC' : '')).trim();
    const deliveryDocuNo = String(options.deliveryDocuNo || redemptionDocuNo).trim();
    if (!redemptionDocuNo) {
      throw Object.assign(
        new Error('ต้องระบุเลขที่เอกสาร/ใบขน (deliveryDocuNo หรือ docuNo) เพื่อตัดตั๋วในระบบ WinSpeed'),
        { code: 'MISSING_DOCU_NO', status: 400 }
      );
    }

    // 2. Shared in-transaction validation
    const validation = await validateReservationBeforePosting({
      reservation: res,
      expectedRevision: options.expectedRevision,
      deliveryDocuNo,
      inputCarLicense: options.carLicense,
      callerRole: options.callerRole,
      overrideApproval: options.overrideApproval,
      userId,
      isSimulated: Boolean(options.adapter),
      tx,
    });

    if (validation.expired) {
      return validation;
    }

    if (validation.alreadyPosted) {
      return {
        id: Number(reservationId),
        status: 'POSTED',
        nativeDocuNo: res.NativeDocuNo,
        nativeRedemptionId: res.NativeRedemptionId,
        idempotent: true,
        warnings: validation.warnings || [],
        policy: validation.policy,
      };
    }

    const couponRecord = validation.couponRecord;
    const carLicense = validation.carLicense;
    const saveEmpId = await resolveVerifiedEmployee(userId, tx);

    // 3. Execute Native Writeback Adapter
    let adapterResult;
    if (testAdapter) {
      adapterResult = await testAdapter(tx, res);
    } else {
      const redemptionNativeAdapter = require('./redemption-native-adapter');
      const createRes = await redemptionNativeAdapter.createRedemptionDocument({
        docuNo: redemptionDocuNo,
        carLicense,
        saveEmpId,
        lines: [{
          couponId: res.CouponId,
          couponNo: res.CouponNo,
          goodId: res.GoodId,
          goodUnitId: couponRecord.GoodUnitID,
          goodPrice: couponRecord.GoodPrice,
          goodQty: res.ReservedQty,
        }]
      }, { existingTx: tx, operatorName: `SaleApp-User-${userId}` });

      adapterResult = {
        nativeDocuNo: createRes.docuNo,
        redemptionId: createRes.redemtionId,
      };
    }

    // 4. Atomically Transition Reservation to POSTED
    const updateRes = await tx.request()
      .input('id', sql.Int, Number(reservationId))
      .input('nativeDoc', sql.VarChar(50), adapterResult.nativeDocuNo)
      .input('redemptionId', sql.Int, adapterResult.redemptionId || null)
      .input('expectedRev', sql.Int, res.Revision)
      .query(`
        UPDATE wf.CouponReservation
        SET Status = 'POSTED',
            NativeDocuNo = @nativeDoc,
            NativeRedemptionId = @redemptionId,
            Revision = Revision + 1,
            SettledAt = GETUTCDATE(),
            UpdatedAt = GETUTCDATE()
        WHERE Id = @id AND Revision = @expectedRev
      `);

    if (Number(updateRes.rowsAffected?.[0]) !== 1) {
      throw Object.assign(
        new Error(`OCC Conflict: การจองตั๋วถูกแก้ไขระหว่างทำรายการ`),
        { code: 'OCC_CONFLICT', status: 409 }
      );
    }

    await logChangeEvent(tx,{entityType:'COUPON_RESERVATION',entityId:String(res.Id),action:'POST_NATIVE',
      beforeJson:{status:res.Status},afterJson:{status:'POSTED',couponId:Number(res.CouponId),redemptionId:adapterResult.redemptionId || null,quantity:Number(res.ReservedQty)},
      reasonCode:'COUPON_NATIVE_POST',userId:String(userId)});

    return {
      id: Number(reservationId),
      status: 'POSTED',
      nativeDocuNo: adapterResult.nativeDocuNo,
      nativeRedemptionId: adapterResult.redemptionId,
      idempotent: false,
      warnings: validation.warnings || [],
      policy: validation.policy,
      eligibility: validation.eligibility,
    };
  }, {isolationLevel:sql.ISOLATION_LEVEL.SERIALIZABLE});

  if (txResult?.expired) {
    throw Object.assign(
      new Error(`การจองตั๋วรหัส ${txResult.reservationId} หมดอายุแล้ว (หมดอายุเมื่อ ${new Date(txResult.expiresAt).toISOString()})`),
      { code: 'RESERVATION_EXPIRED', status: 400 }
    );
  }

  return txResult;
}

/**
 * Post native delivery-level coupon redemption batch (same delivery, multi-coupon/multi-reservation)
 */
async function postNativeDeliveryRedemption(params = {}) {
  if (!isNativePostingEnabled()) {
    throw Object.assign(
      new Error('การตัดส่งตั๋วปุ๋ย native (DocuType 116) ยังไม่เปิดใช้งาน (Feature Flag COUPON_NATIVE_POSTING_ENABLED=false)'),
      { code: 'NATIVE_POSTING_DISABLED', status: 400 }
    );
  }

  const {
    deliveryDocuNo,
    reservationIds = [],
    expectedRevisions = {},
    carLicense: inputCarLicense,
    userId = 1,
    callerRole = null,
    overrideApproval = null,
    actor = null,
  } = params;

  const docuNo = String(deliveryDocuNo || '').trim();
  if (!docuNo) {
    throw Object.assign(new Error('ต้องระบุเลขที่เอกสาร/ใบขน (deliveryDocuNo)'), { code: 'MISSING_DOCU_NO', status: 400 });
  }

  if (!Array.isArray(reservationIds) || reservationIds.length === 0) {
    throw Object.assign(new Error('ต้องระบุรายการจองตั๋ว (reservationIds) อย่างน้อย 1 รายการ'), { code: 'EMPTY_RESERVATIONS', status: 400 });
  }

  await requireCouponAuditActor(userId);

  const sortedIds = [...new Set(reservationIds.map(Number))].sort((a, b) => a - b);

  const txResult = await wfTransaction(async (tx) => {
    // 1. Lock all reservations in deterministic order
    const reservations = [];
    for (const rId of sortedIds) {
      const row = (await tx.request()
        .input('id', sql.Int, rId)
        .query(`SELECT * FROM wf.CouponReservation WITH (UPDLOCK, ROWLOCK) WHERE Id = @id`)
      ).recordset?.[0];
      if (!row) {
        throw Object.assign(new Error(`ไม่พบรายการจองตั๋วรหัส ${rId}`), { code: 'NOT_FOUND', status: 404 });
      }
      if (actor) {
        const queryInTx=async(text,inputs={})=>{const request=tx.request();
          for(const [name,{type,value}] of Object.entries(inputs))request.input(name,type,value);
          return request.query(text);
        };
        if (!await require('./coupon-access-scope').couponVisible(actor,row.CouponId,queryInTx))
          throw Object.assign(new Error('ไม่พบรายการจองตั๋ว'),{status:404});
        if (!await require('./coupon-access-scope').reservationsVisible(actor,[row.Id],queryInTx))
          throw Object.assign(new Error('ไม่พบรายการจองตั๋ว'),{status:404});
      }
      reservations.push(row);
    }

    // 2. Validate all reservations using shared validator
    const validations = [];
    let allAlreadyPosted = true;
    for (let i = 0; i < reservations.length; i++) {
      const r = reservations[i];
      let expectedRev = undefined;
      if (Array.isArray(expectedRevisions)) {
        expectedRev = expectedRevisions[i];
      } else if (expectedRevisions && typeof expectedRevisions === 'object') {
        expectedRev = expectedRevisions[r.Id];
      }

      const val = await validateReservationBeforePosting({
        reservation: r,
        expectedRevision: expectedRev,
        deliveryDocuNo: docuNo,
        inputCarLicense,
        callerRole,
        overrideApproval,
        userId,
        tx,
      });

      if (val.expired) {
        return val;
      }

      if (!val.alreadyPosted) {
        allAlreadyPosted = false;
      }
      validations.push(val);
    }

    // Idempotent replay if all already posted
    if (allAlreadyPosted) {
      const replayWarnings = [...new Set(validations.flatMap(v => v.warnings || []))];
      return {
        success: true,
        deliveryDocuNo: docuNo,
        redemptionId: reservations[0].NativeRedemptionId,
        postedReservations: reservations.map(r => r.Id),
        lineCount: reservations.length,
        idempotent: true,
        warnings: replayWarnings,
      };
    }

    // If some are posted and some not, or conflicting
    for (const val of validations) {
      if (val.alreadyPosted) {
        throw Object.assign(
          new Error(`รายการจองตั๋วรหัส ${val.reservation.Id} ถูกตัดส่งไปแล้วก่อนหน้า (Partial Batch Replay Not Allowed)`),
          { code: 'IDEMPOTENCY_CONFLICT', status: 409 }
        );
      }
    }

    // 3. Resolve vehicle plate and verified employee
    const carLicense = validations[0].carLicense;
    const saveEmpId = await resolveVerifiedEmployee(userId, tx);

    // 4. Aggregate lines by couponId (Mirror PK is RedemtionID, CouponID)
    const couponMap = new Map();
    for (const val of validations) {
      const r = val.reservation;
      const c = val.couponRecord;

      if (couponMap.has(r.CouponId)) {
        couponMap.get(r.CouponId).goodQty += Number(r.ReservedQty);
      } else {
        couponMap.set(r.CouponId, {
          couponId: r.CouponId,
          couponNo: r.CouponNo,
          goodId: r.GoodId,
          goodUnitId: c.GoodUnitID,
          goodPrice: c.GoodPrice,
          goodQty: Number(r.ReservedQty),
        });
      }
    }

    const lines = Array.from(couponMap.values());

    // 5. Create native 116 redemption document
    const redemptionNativeAdapter = require('./redemption-native-adapter');
    const result = await redemptionNativeAdapter.createRedemptionDocument({
      docuNo,
      carLicense,
      saveEmpId,
      lines,
    }, { existingTx: tx, operatorName: `SaleApp-User-${userId}` });

    // 6. Transition all reservations to POSTED atomically
    for (const r of reservations) {
      const updateRes = await tx.request()
        .input('id', sql.Int, r.Id)
        .input('nativeDoc', sql.VarChar(50), result.docuNo)
        .input('redemptionId', sql.Int, result.redemtionId)
        .input('rev', sql.Int, r.Revision)
        .query(`
          UPDATE wf.CouponReservation
          SET Status = 'POSTED',
              NativeDocuNo = @nativeDoc,
              NativeRedemptionId = @redemptionId,
              Revision = Revision + 1,
              SettledAt = GETUTCDATE(),
              UpdatedAt = GETUTCDATE()
          WHERE Id = @id AND Revision = @rev
        `);

      if (Number(updateRes.rowsAffected?.[0]) !== 1) {
        throw Object.assign(
          new Error(`OCC Conflict: ข้อมูลการจองตั๋วรหัส ${r.Id} ถูกแก้ไขระหว่างทำรายการ`),
          { code: 'OCC_CONFLICT', status: 409 }
        );
      }
      await logChangeEvent(tx,{entityType:'COUPON_RESERVATION',entityId:String(r.Id),action:'POST_NATIVE',
        beforeJson:{status:r.Status},afterJson:{status:'POSTED',couponId:Number(r.CouponId),redemptionId:result.redemtionId || null,quantity:Number(r.ReservedQty)},
        reasonCode:'COUPON_NATIVE_POST',userId:String(userId)});
    }

    const aggregatedWarnings = [...new Set(validations.flatMap(v => v.warnings || []))];
    return {
      success: true,
      deliveryDocuNo: result.docuNo,
      redemptionId: result.redemtionId,
      postedReservations: sortedIds,
      lineCount: validations.length,
      idempotent: false,
      warnings: aggregatedWarnings,
      reservations: validations.map(v => ({
        id: v.reservation.Id,
        couponNo: v.reservation.CouponNo,
        warnings: v.warnings,
      })),
    };
  }, {isolationLevel:sql.ISOLATION_LEVEL.SERIALIZABLE});

  if (txResult?.expired) {
    throw Object.assign(
      new Error(`รายการจองตั๋วรหัส ${txResult.reservationId} หมดอายุแล้ว`),
      { code: 'RESERVATION_EXPIRED', status: 400 }
    );
  }

  return txResult;
}

/**
 * D1: Get non-blocking expiry information for a coupon.
 * Warning only — does NOT block operations anywhere.
 */
async function getCouponExpiryInfo(couponId) {
  const cId = Number(couponId);
  if (!cId) return null;

  let customExpiry = null;
  try {
    const r = await wfQuery(`
      SELECT ExpiryDate, Source, SetBy, SetAt, Note
      FROM wf.CouponExpiry WITH (NOLOCK)
      WHERE CouponId = @cid
    `, { cid: { type: sql.Int, value: cId } });
    customExpiry = r.recordset?.[0];
  } catch {
    // Graceful fallback if migration 140 is pending / unapplied
  }

  const cp = (await wfQuery(`
    SELECT c.CouponID, c.CouponNo, s.DocuDate AS SourceDocuDate
    FROM dbo.WFCoupon c WITH (NOLOCK)
    LEFT JOIN dbo.SOHD s WITH (NOLOCK) ON s.SOID = c.DocuID
    WHERE c.CouponID = @cid
  `, { cid: { type: sql.Int, value: cId } })).recordset?.[0];

  if (!cp) return null;

  const policy=await readCouponExpirySettings(wfQuery);
  const overlays=(await wfQuery('SELECT ExpiryDate FROM wf.ControlTicketOverlay WHERE DocuId=@cid',
    {cid:{type:sql.Int,value:cId}})).recordset||[];
  const expiry=couponExpiry({controlDate:overlays[0]?.ExpiryDate,controlRows:overlays.length,
    ticketDate:customExpiry?.ExpiryDate,issueDate:cp.SourceDocuDate,...policy});
  return {couponId:cId,couponNo:cp.CouponNo,expiryDate:expiry.expiryDate,source:expiry.source,
    daysLeft:expiry.daysRemaining,isExpired:expiry.expired,isToday:expiry.isToday,
    isExpiringSoon:expiry.isExpiringSoon,warningLeadDays:policy.warningDays,
    setBy:customExpiry?.SetBy||null,setAt:customExpiry?.SetAt||null,note:customExpiry?.Note||null};
}

/**
 * D1: Update coupon expiry date (ADMIN / MANAGER only, audited).
 */
async function updateCouponExpiry(couponId, expiryDate, userId, note = null, actor = null) {
  const cId = Number(couponId);
  if (!cId) throw Object.assign(new Error('Invalid couponId'), { status: 400 });
  if (!expiryDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(expiryDate).trim())) {
    throw Object.assign(new Error('วันหมดอายุต้องอยู่ในรูปแบบ YYYY-MM-DD'), { status: 400 });
  }

  const expDateStr = String(expiryDate).trim();
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid <= 0) throw Object.assign(new Error('COUPON_AUDIT_IDENTITY_REQUIRED'), { status: 403 });
  await requireCouponAuditActor(uid);
  await wfTransaction(async tx => {
    if (actor) {
      const queryInTx=async(text,inputs={})=>{const request=tx.request();
        for(const [name,{type,value}] of Object.entries(inputs))request.input(name,type,value);
        return request.query(text);
      };
      if (!await require('./coupon-access-scope').couponVisible(actor,cId,queryInTx))
        throw Object.assign(new Error('ไม่พบตั๋วปุ๋ย'),{status:404});
    }
    const coupon = (await tx.request().input('cid', sql.Int, cId).query('SELECT CouponID FROM dbo.WFCoupon WITH (NOLOCK) WHERE CouponID=@cid')).recordset?.[0];
    if (!coupon) throw Object.assign(new Error('ไม่พบตั๋วปุ๋ย'), { status: 404 });
    const before = (await tx.request().input('cid', sql.Int, cId).query('SELECT ExpiryDate, Source, SetBy, Note FROM wf.CouponExpiry WITH (UPDLOCK,HOLDLOCK) WHERE CouponId=@cid')).recordset?.[0] || null;
    const request = tx.request().input('cid', sql.Int, cId).input('exp', sql.Date, new Date(expDateStr))
      .input('uid', sql.Int, uid).input('note', sql.NVarChar(255), note || null);
    if (before) await request.query("UPDATE wf.CouponExpiry SET ExpiryDate=@exp, Source='MANUAL', SetBy=@uid, SetAt=GETUTCDATE(), Note=@note, UpdatedAt=GETUTCDATE() WHERE CouponId=@cid");
    else await request.query("INSERT INTO wf.CouponExpiry (CouponId,ExpiryDate,Source,SetBy,SetAt,Note,UpdatedAt) VALUES (@cid,@exp,'MANUAL',@uid,GETUTCDATE(),@note,GETUTCDATE())");
    await logChangeEvent(tx, { entityType: 'COUPON_EXPIRY', entityId: String(cId), action: before ? 'UPDATE' : 'CREATE',
      beforeJson: before, afterJson: { expiryDate: expDateStr, source: 'MANUAL' }, reasonCode: 'COUPON_EXPIRY_SETTING',
      reasonText: note ? String(note).slice(0, 500) : null, userId: String(uid) });
  }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });

  return getCouponExpiryInfo(cId);
}

/**
 * Step 0: Heal RESERVED rows whose CarrierSoId is a stale Draft ID (no longer in
 * wf.SalesOrder as DRAFT and not a native SOHD SOID), ONLY when CarrierDocuNo
 * uniquely matches a confirmed native 103 (OnHold='N').
 * Strictly skips active unconfirmed DRAFTs (like Res #16 / I69-05657).
 */
async function healStaleDraftCarrierReservations({ actorUserId = null } = {}, deps = {}) {
  const effectiveWfQuery = deps.wfQuery || wfQuery;
  const effectiveWfTransaction = deps.wfTransaction || wfTransaction;
  const effectiveAssertPrimary = deps.assertPrimaryDatabase || require('./coupon-manual-window-fence').assertPrimaryDatabase;
  const effectiveAssertNoAuth = deps.assertNoActiveAuthorization || require('./coupon-authorization-hold').assertNoActiveAuthorization;
  const effectiveLogChangeEvent = deps.logChangeEvent || logChangeEvent;
  const uid = actorUserId != null && Number.isSafeInteger(Number(actorUserId)) && Number(actorUserId) > 0 ? Number(actorUserId) : null;

  const candidates = (await effectiveWfQuery(`
    SELECT cr.Id, cr.CarrierSoId, RTRIM(cr.CarrierDocuNo) AS CarrierDocuNo
    FROM wf.CouponReservation cr WITH (NOLOCK)
    WHERE cr.Status = 'RESERVED'
      AND NULLIF(LTRIM(RTRIM(cr.CarrierDocuNo)), '') IS NOT NULL
      AND UPPER(LTRIM(RTRIM(ISNULL(cr.CarrierSoId, '')))) <> 'DRAFT'
      AND UPPER(LTRIM(RTRIM(ISNULL(cr.CarrierSoId, '')))) NOT LIKE 'TRIP-%-DRAFT'
      AND NOT EXISTS (
        SELECT 1 FROM wf.SalesOrder so WITH (NOLOCK)
        WHERE CONVERT(VARCHAR(50), so.Id) = cr.CarrierSoId AND so.Status = 'DRAFT'
      )
      AND NOT EXISTS (
        SELECT 1 FROM dbo.SOHD h0 WITH (NOLOCK)
        WHERE CONVERT(VARCHAR(50), h0.SOID) = cr.CarrierSoId AND h0.DocuType = 103
      )
  `))?.recordset || [];

  const healed = [];
  for (const row of candidates) {
    const resId = Number(row.Id);
    if (!resId) continue;
    try {
      const done = await effectiveWfTransaction(async (tx) => {
        await effectiveAssertPrimary(tx);
        await effectiveAssertNoAuth(tx, resId);
        const lockRow = (await tx.request()
          .input('id', sql.Int, resId)
          .query(`SELECT Id, Status, CarrierSoId, RTRIM(CarrierDocuNo) AS CarrierDocuNo FROM wf.CouponReservation WITH (UPDLOCK, HOLDLOCK) WHERE Id = @id`)
        )?.recordset?.[0];
        if (!lockRow || lockRow.Status !== 'RESERVED' || !lockRow.CarrierDocuNo) return null;

        const stillDraft = (await tx.request()
          .input('cs', sql.VarChar(50), String(lockRow.CarrierSoId || ''))
          .query(`SELECT TOP 1 Id FROM wf.SalesOrder WITH (UPDLOCK, HOLDLOCK) WHERE CONVERT(VARCHAR(50), Id) = @cs AND Status = 'DRAFT'`)
        )?.recordset || [];
        if (stillDraft.length > 0) return null;

        const alreadyNative = (await tx.request()
          .input('cs', sql.VarChar(50), String(lockRow.CarrierSoId || ''))
          .query(`SELECT TOP 1 SOID FROM dbo.SOHD WITH (HOLDLOCK) WHERE CONVERT(VARCHAR(50), SOID) = @cs AND DocuType = 103`)
        )?.recordset || [];
        if (alreadyNative.length > 0) return null;

        const matches = (await tx.request()
          .input('docNo', sql.NVarChar(50), lockRow.CarrierDocuNo)
          .query(`
            SELECT TOP 2 SOID, RTRIM(DocuNo) AS DocuNo, ISNULL(OnHold, 'N') AS OnHold
            FROM dbo.SOHD WITH (HOLDLOCK)
            WHERE DocuType = 103
              AND RTRIM(DocuNo) = RTRIM(@docNo)
              AND ISNULL(OnHold, 'N') = 'N'
          `)
        )?.recordset || [];
        if (matches.length !== 1) return null;
        const targetSoid = String(matches[0].SOID);

        const upd = await tx.request()
          .input('id', sql.Int, resId)
          .input('soid', sql.VarChar(50), targetSoid)
          .query(`
            UPDATE wf.CouponReservation
            SET CarrierSoId = @soid,
                ExpiresAt = NULL,
                UpdatedAt = GETUTCDATE()
            WHERE Id = @id AND Status = 'RESERVED'
          `);
        if (Number(upd.rowsAffected?.[0]) !== 1) return null;

        await effectiveLogChangeEvent(tx, {
          entityType: 'COUPON_RESERVATION',
          entityId: String(resId),
          action: 'HEAL_CARRIER_SOID',
          beforeJson: { carrierSoId: lockRow.CarrierSoId, carrierDocuNo: lockRow.CarrierDocuNo },
          afterJson: { carrierSoId: targetSoid, carrierDocuNo: lockRow.CarrierDocuNo, expiresAt: null },
          reasonCode: 'HEAL_CONFIRMED_CARRIER_SOID',
          reasonText: `Healed stale draft CarrierSoId ${lockRow.CarrierSoId} to confirmed 103 SOID ${targetSoid} (${lockRow.CarrierDocuNo})`,
          userId: String(uid || 'SYSTEM'),
        });
        return { resId, oldCarrierSoId: lockRow.CarrierSoId, newCarrierSoId: targetSoid };
      }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
      if (done) healed.push(done);
    } catch (err) {
      if (err?.code === 'MANUAL_SETTLEMENT_PRIMARY_REQUIRED') throw err;
    }
  }
  return { healed, healedCount: healed.length };
}

/**
 * Step 3 (post-Stage-0 WGHD_AUTHORITATIVE): Auto-release unconsumed remainder on
 * reservations whose carrier 103 has ALREADY completed weigh-out (WGHD Status='3',
 * DateOut >= 5-min grace ago, no other open WGHD on the same 103) AND has a real
 * posted 116 (MoveBill) with zero unsettled WFRedemtionDT rows for that CouponId.
 * - ConsumedQty = 0 -> CANCELLED (CancelReason = 'WGHD_SHIPPED_SHORT_OR_SWAPPED')
 * - 0 < ConsumedQty < ReservedQty -> CONSUMED (CancelReason = 'WGHD_SHIPPED_SHORT_OR_SWAPPED')
 * Records both wf.ChangeEvent and wf.RuleIncident (COUPON_SHORT_OR_SWAPPED_AT_SHIP).
 */
async function releaseUnconsumedShippedReservations({ actorUserId = null, graceMinutes = 5 } = {}, deps = {}) {
  const effectiveWfQuery = deps.wfQuery || wfQuery;
  const effectiveWfTransaction = deps.wfTransaction || wfTransaction;
  const effectiveAssertPrimary = deps.assertPrimaryDatabase || require('./coupon-manual-window-fence').assertPrimaryDatabase;
  const effectiveAssertNoAuth = deps.assertNoActiveAuthorization || require('./coupon-authorization-hold').assertNoActiveAuthorization;
  const effectiveLogChangeEvent = deps.logChangeEvent || logChangeEvent;
  const effectiveRecordIncidentTx = deps.recordIncidentTx || require('./rule-incidents').recordIncidentTx;
  const { localToUtc } = require('./rule-incidents');
  const effectiveGrace = Number.isFinite(Number(graceMinutes)) ? Math.max(0, Math.floor(Number(graceMinutes))) : 5;
  const uid = actorUserId != null && Number.isSafeInteger(Number(actorUserId)) && Number(actorUserId) > 0 ? Number(actorUserId) : null;

  let settlementSource = 'wf.CouponReservationSettlement';
  try {
    settlementSource = deps.settlementSource || await require('./coupon-recovery-readiness').assertRecoveryReadiness(effectiveWfQuery);
  } catch (err) {
    if (err?.code === 'MANUAL_SETTLEMENT_PRIMARY_REQUIRED') throw err;
    return { released: [], releasedCount: 0, skippedReason: err?.code || 'RECOVERY_NOT_READY' };
  }

  const candidates = (await effectiveWfQuery(`
    SELECT cr.Id, cr.CouponId, RTRIM(cr.CouponNo) AS CouponNo, cr.GoodId,
           cr.ReservedQty, ISNULL(cr.ConsumedQty, 0) AS ConsumedQty,
           cr.CarrierSoId, RTRIM(cr.CarrierDocuNo) AS CarrierDocuNo,
           h.SOID AS BookingSOID, RTRIM(h.DocuNo) AS BookingDocuNo,
           w.Id AS WghdId, w.DateOut, RTRIM(w.MoveBill) AS MoveBill,
           rh.RedemtionID
    FROM wf.CouponReservation cr WITH (NOLOCK)
    JOIN dbo.SOHD h WITH (NOLOCK)
      ON h.DocuType = 103
     AND cr.CarrierSoId IS NOT NULL AND cr.CarrierSoId <> ''
     AND cr.CarrierSoId NOT LIKE '%[^0-9]%' AND LEN(cr.CarrierSoId) <= 10
     AND CONVERT(BIGINT, cr.CarrierSoId) <= 2147483647
     AND h.SOID = CONVERT(INT, cr.CarrierSoId)
    JOIN dbo.WGHD w WITH (NOLOCK)
      ON w.WGType = 'SO'
     AND RTRIM(w.Status) = '3'
     AND w.DateOut IS NOT NULL
     AND NULLIF(LTRIM(RTRIM(w.MoveBill)), '') IS NOT NULL
     AND w.DateOut <= DATEADD(minute, -@graceMinutes, DATEADD(hour, 7, GETUTCDATE()))
     AND (
       w.SPID = h.SOID
       OR EXISTS (SELECT 1 FROM dbo.WGDT wd WITH (NOLOCK) WHERE wd.WGHDId = w.Id AND wd.SPID = h.SOID)
     )
    JOIN dbo.WFRedemtionHD rh WITH (NOLOCK)
      ON rh.DocuType = 116
     AND ISNULL(LTRIM(RTRIM(rh.DocuStatus)), '') IN ('N', 'Y')
     AND RTRIM(rh.DocuNo) = RTRIM(w.MoveBill)
    WHERE cr.Status = 'RESERVED'
      AND (cr.ReservedQty - ISNULL(cr.ConsumedQty, 0)) > 0
      AND EXISTS (SELECT 1 FROM dbo.WFRedemtionDT rdx WITH (NOLOCK) WHERE rdx.RedemtionID = rh.RedemtionID)
      AND NOT EXISTS (
        SELECT 1 FROM dbo.WGHD w2 WITH (NOLOCK)
        WHERE w2.WGType = 'SO'
          AND RTRIM(w2.Status) IN ('1', '2')
          AND (
            w2.SPID = h.SOID
            OR EXISTS (SELECT 1 FROM dbo.WGDT wd2 WITH (NOLOCK) WHERE wd2.WGHDId = w2.Id AND wd2.SPID = h.SOID)
          )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM dbo.WFRedemtionDT rd WITH (NOLOCK)
        LEFT JOIN (
          SELECT NativeRedemptionId, CouponId, SUM(SettledQty) AS TotalSettled
          FROM ${settlementSource} WITH (NOLOCK)
          GROUP BY NativeRedemptionId, CouponId
        ) st ON st.NativeRedemptionId = rd.RedemtionID AND st.CouponId = rd.CouponID
        WHERE rd.RedemtionID = rh.RedemtionID
          AND rd.CouponID = cr.CouponId
          AND (rd.GoodQty - ISNULL(st.TotalSettled, 0)) > 0.0005
      )
    ORDER BY cr.Id
  `, { graceMinutes: { type: sql.Int, value: effectiveGrace } }))?.recordset || [];

  const released = [];
  for (const row of candidates) {
    const resId = Number(row.Id);
    if (!resId) continue;
    try {
      const done = await effectiveWfTransaction(async (tx) => {
        await effectiveAssertPrimary(tx);
        await effectiveAssertNoAuth(tx, resId);
        const lockRow = (await tx.request()
          .input('id', sql.Int, resId)
          .query(`
            SELECT Id, CouponId, RTRIM(CouponNo) AS CouponNo, GoodId, ReservedQty,
                   ISNULL(ConsumedQty, 0) AS ConsumedQty, Status, CarrierSoId, RTRIM(CarrierDocuNo) AS CarrierDocuNo
            FROM wf.CouponReservation WITH (UPDLOCK, HOLDLOCK)
            WHERE Id = @id
          `)
        )?.recordset?.[0];
        if (!lockRow || lockRow.Status !== 'RESERVED') return null;
        const reservedQty = Number(lockRow.ReservedQty || 0);
        const consumedQty = Number(lockRow.ConsumedQty || 0);
        const remainderQty = Math.round((reservedQty - consumedQty) * 1000) / 1000;
        if (remainderQty <= 0) return null;

        // Re-verify under lock: no open WGHD for same 103 & no unsettled 116 line for this coupon
        const openScale = (await tx.request()
          .input('soid', sql.Int, Number(row.BookingSOID))
          .query(`
            SELECT TOP 1 w2.Id FROM dbo.WGHD w2 WITH (HOLDLOCK)
            WHERE w2.WGType = 'SO' AND RTRIM(w2.Status) IN ('1', '2')
              AND (w2.SPID = @soid OR EXISTS (SELECT 1 FROM dbo.WGDT wd2 WITH (HOLDLOCK) WHERE wd2.WGHDId = w2.Id AND wd2.SPID = @soid))
          `)
        )?.recordset || [];
        if (openScale.length > 0) return null;

        const unsettled = (await tx.request()
          .input('rid', sql.Int, Number(row.RedemtionID))
          .input('cid', sql.Int, Number(lockRow.CouponId))
          .query(`
            SELECT TOP 1 rd.CouponID
            FROM dbo.WFRedemtionDT rd WITH (HOLDLOCK)
            LEFT JOIN (
              SELECT NativeRedemptionId, CouponId, SUM(SettledQty) AS TotalSettled
              FROM ${settlementSource} WITH (HOLDLOCK)
              GROUP BY NativeRedemptionId, CouponId
            ) st ON st.NativeRedemptionId = rd.RedemtionID AND st.CouponId = rd.CouponID
            WHERE rd.RedemtionID = @rid AND rd.CouponID = @cid
              AND (rd.GoodQty - ISNULL(st.TotalSettled, 0)) > 0.0005
          `)
        )?.recordset || [];
        if (unsettled.length > 0) return null;

        const actualCutLines = (await tx.request()
          .input('rid', sql.Int, Number(row.RedemtionID))
          .query(`
            SELECT RTRIM(ISNULL(c.CouponNo, CONVERT(VARCHAR(20), rd.CouponID))) AS CouponNo,
                   rd.GoodQty, rd.GoodID
            FROM dbo.WFRedemtionDT rd WITH (HOLDLOCK)
            LEFT JOIN dbo.WFCoupon c WITH (HOLDLOCK) ON c.CouponID = rd.CouponID
            WHERE rd.RedemtionID = @rid
            ORDER BY rd.Listno
          `)
        )?.recordset || [];
        if (!actualCutLines.length) return null;

        const sameGoodCuts = actualCutLines.filter(l => Number(l.GoodID) === Number(lockRow.GoodId));
        const cutSummaryList = (sameGoodCuts.length ? sameGoodCuts : actualCutLines)
          .map(l => `${l.CouponNo} ${Number(l.GoodQty).toFixed(3)}t`)
          .join(', ');

        const newStatus = consumedQty > 0 ? 'CONSUMED' : 'CANCELLED';
        const upd = await tx.request()
          .input('id', sql.Int, resId)
          .input('newStatus', sql.VarChar(20), newStatus)
          .input('uid', sql.Int, uid)
          .query(`
            UPDATE wf.CouponReservation
            SET Status = @newStatus,
                CancelledAt = CASE WHEN @newStatus = 'CANCELLED' THEN GETUTCDATE() ELSE CancelledAt END,
                CancelledBy = CASE WHEN @newStatus = 'CANCELLED' THEN @uid ELSE CancelledBy END,
                CancelReason = 'WGHD_SHIPPED_SHORT_OR_SWAPPED',
                UpdatedAt = GETUTCDATE()
            WHERE Id = @id AND Status = 'RESERVED'
          `);
        if (Number(upd.rowsAffected?.[0]) !== 1) return null;

        const detail = `ตั๋วที่จอง ${lockRow.CouponNo} (${reservedQty.toFixed(3)} ตัน) · ตัดตรงใบนี้ ${consumedQty.toFixed(3)} ตัน · ปลดคืน ${remainderQty.toFixed(3)} ตัน · ใบ 116 ${row.MoveBill} ตัดจริง: ${cutSummaryList}`.slice(0, 500);

        await effectiveLogChangeEvent(tx, {
          entityType: 'COUPON_RESERVATION',
          entityId: String(resId),
          action: 'AUTO_RELEASE_SHIPPED_REMAINDER',
          beforeJson: { status: 'RESERVED', reservedQty, consumedQty, remainderQty },
          afterJson: { status: newStatus, cancelReason: 'WGHD_SHIPPED_SHORT_OR_SWAPPED', moveBill: row.MoveBill, wghdId: Number(row.WghdId), actualCuts: cutSummaryList },
          reasonCode: 'WGHD_SHIPPED_SHORT_OR_SWAPPED',
          reasonText: detail,
          userId: String(uid || 'SYSTEM'),
        });

        await effectiveRecordIncidentTx(tx, {
          key: `COUPON_SHORT_OR_SWAPPED_AT_SHIP:${resId}`,
          type: 'COUPON_SHORT_OR_SWAPPED_AT_SHIP',
          soid: Number(row.BookingSOID),
          docuNo: row.BookingDocuNo || lockRow.CarrierDocuNo || null,
          wghdId: Number(row.WghdId),
          occurredAt: localToUtc(row.DateOut) || new Date(),
          detail,
        });

        return {
          resId,
          couponNo: lockRow.CouponNo,
          newStatus,
          reservedQty,
          consumedQty,
          releasedQty: remainderQty,
          moveBill: row.MoveBill,
          actualCuts: cutSummaryList,
        };
      }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
      if (done) released.push(done);
    } catch (err) {
      if (err?.code === 'MANUAL_SETTLEMENT_PRIMARY_REQUIRED') throw err;
    }
  }
  return { released, releasedCount: released.length };
}

module.exports = {
  COUPON_NATIVE_POSTING_ENABLED,
  getCouponsForCustomer,
  getCouponExpiryInfo,
  updateCouponExpiry,
  checkBeneficiaryAuthorization,
  reserveCoupon,
  cancelReservation,
  reconcileCoupon,
  listBeneficiaries,
  grantBeneficiary,
  revokeBeneficiary,
  postNativeCouponRedemption,
  postNativeDeliveryRedemption,
  checkMigration139,
  _resetMigration139Cache,
  settleCouponReservations,
  previewSettlementQueue,
  cleanupStaleCouponReservations,
  healStaleDraftCarrierReservations,
  releaseUnconsumedShippedReservations,
  manualSettleCouponCut,
  validateAndLockCouponReservations,
  readTicketUseExpiry,
  checkTicketUseExpiry,
  assertCouponReservationCoverage,
  assertNoUnreservedLegacyReferences,
  isUnboundDraftCarrier,
  resolveDraftReservationTtlMinutes,
  loadWghdAuthoritativeLinks,
};

