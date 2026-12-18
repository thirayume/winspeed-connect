'use strict';

const crypto = require('crypto');
const { sql, wfQuery } = require('../db');
const { getSettingValue } = require('./policy-contract');
const { resolveApprovalPolicy } = require('./approval');
const { ROLE_RANK } = require('./role-capabilities');
const { actorPerspective } = require('./business-identity');
const {
  MANAGER_PLUS_ROLES,
  hasAnyRoleSingle,
  isManagerOrAbove,
  isExecutiveApprover,
  readApprovalEscalationSettings,
} = require('./approval-authority');

const TRIP_APPROVER_ROLES = MANAGER_PLUS_ROLES;

function readField(row, pascal, camel) {
  if (!row) return undefined;
  return row[pascal] !== undefined ? row[pascal] : row[camel];
}

function camelizeApprovalRow(row) {
  if (!row) return null;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k.charAt(0).toLowerCase() + k.slice(1)] = v;
  }
  if (typeof out.customerIdsJson === 'string') {
    try { out.customerIds = JSON.parse(out.customerIdsJson); } catch { out.customerIds = []; }
  }
  return out;
}

/**
 * Extract root customer code before the first "-" so branches/sub-accounts
 * such as "0462002" and "0462002-1" represent the SAME customer ("0462002").
 */
function getBaseCustCode(custCode) {
  const raw = String(custCode || '').trim().toUpperCase();
  if (!raw) return '';
  const dashIdx = raw.indexOf('-');
  const prefix = dashIdx >= 0 ? raw.slice(0, dashIdx).trim() : raw;
  return prefix || raw;
}

/**
 * Canonical grouping key for a trip member:
 * - Uses root CustCode prefix ("CODE:<baseCode>") when CustCode is available
 * - Falls back to CustId (or "NAME:<custName>") for unmapped/legacy rows
 */
function getCustomerGroupKey(member) {
  const rawCustCode = String(readField(member, 'CustCode', 'custCode', 'FallbackCustCode', 'fallbackCustCode') || '').trim();
  const baseCode = getBaseCustCode(rawCustCode);
  if (baseCode) return `CODE:${baseCode}`;

  const rawCustId = String(readField(member, 'CustId', 'custId') || '').trim();
  if (rawCustId) return rawCustId;

  const rawCustName = String(readField(member, 'CustName', 'custName') || '').trim();
  return rawCustName ? `NAME:${rawCustName}` : '';
}

/**
 * Compute deterministic distinct-customer snapshot for a Sale Trip's active members.
 * Multiple bills for the same customer or same base CustCode prefix (before "-") count as 1 customer.
 */
function computeTripCustomerSnapshot(members = []) {
  const byCustomer = new Map();

  for (const m of (members || [])) {
    const status = String(readField(m, 'Status', 'status') || '').toUpperCase();
    if (status === 'CANCELLED' || status === 'DELETED') continue;

    const rawCustId = String(readField(m, 'CustId', 'custId') || '').trim();
    const rawCustCode = String(readField(m, 'CustCode', 'custCode', 'FallbackCustCode', 'fallbackCustCode') || '').trim().toUpperCase();
    const baseCustCode = getBaseCustCode(rawCustCode);
    const rawCustName = String(readField(m, 'CustName', 'custName') || '').trim();
    const custKey = getCustomerGroupKey(m);
    if (!custKey) continue;

    const docuNo = String(
      readField(m, 'DocuNo', 'docuNo') ||
      readField(m, 'WfRef', 'wfRef') ||
      readField(m, 'MemberId', 'memberId') ||
      readField(m, 'Id', 'id') ||
      ''
    ).trim();

    const isPrimaryBranch = !!baseCustCode && rawCustCode === baseCustCode;
    if (!byCustomer.has(custKey)) {
      byCustomer.set(custKey, {
        custId: custKey,
        baseCustCode: baseCustCode || null,
        custIds: rawCustId ? [rawCustId] : [],
        custCodes: rawCustCode ? [rawCustCode] : [],
        custName: rawCustName || baseCustCode || rawCustId || custKey,
        _hasPrimaryName: isPrimaryBranch && !!rawCustName,
        orderCount: 0,
        docuNos: [],
      });
    }
    const entry = byCustomer.get(custKey);
    if (rawCustId && !entry.custIds.includes(rawCustId)) {
      entry.custIds.push(rawCustId);
    }
    if (rawCustCode && !entry.custCodes.includes(rawCustCode)) {
      entry.custCodes.push(rawCustCode);
    }
    // Prefer the root customer's name (without "-" suffix) over sub-account labels
    if (isPrimaryBranch && rawCustName && !entry._hasPrimaryName) {
      entry.custName = rawCustName;
      entry._hasPrimaryName = true;
    }
    entry.orderCount += 1;
    if (docuNo && !entry.docuNos.includes(docuNo)) {
      entry.docuNos.push(docuNo);
    }
  }

  const customers = Array.from(byCustomer.values())
    .map(({ _hasPrimaryName, ...rest }) => rest)
    .sort((a, b) => String(a.custId).localeCompare(String(b.custId)));
  const customerIds = customers.map(c => String(c.custId));
  const customerFingerprint = crypto
    .createHash('sha256')
    .update(JSON.stringify(customerIds))
    .digest('hex');

  const rawSummary = customers
    .map(c => `${c.custName}${c.docuNos.length ? ` (${c.docuNos.join(', ')})` : ''}`)
    .join(' · ');
  const customerSummary = rawSummary.length > 980 ? `${rawSummary.slice(0, 977)}...` : rawSummary;

  return {
    customerIds,
    customerCount: customerIds.length,
    customerFingerprint,
    customers,
    customerSummary,
  };
}

async function getMinCustomersThreshold() {
  const raw = await getSettingValue('TRIP_MULTI_CUST_APPROVAL_MIN_CUSTOMERS');
  const n = parseInt(String(raw ?? 2), 10);
  return Number.isInteger(n) && n >= 2 ? Math.min(n, 50) : 2;
}

async function canUserApproveMultiCustTrip(user, totalAmount = null, { customerCount = null } = {}) {
  if (!user || (!user.role && !(Array.isArray(user.roles) && user.roles.length))) {
    return {
      allowed: false,
      requiredRole: 'MANAGER',
      approvalTier: 'MANAGER',
      requiredPositions: null,
      reason: 'ไม่พบสิทธิ์ผู้ใช้งาน',
    };
  }
  if (!isManagerOrAbove(user)) {
    return {
      allowed: false,
      requiredRole: 'MANAGER',
      approvalTier: 'MANAGER',
      requiredPositions: null,
      reason: 'ต้องให้ผู้มีอำนาจอนุมัติระดับผู้จัดการ (MANAGER) ขึ้นไปเป็นผู้พิจารณาอนุมัติทริปหลายลูกค้า',
    };
  }

  const esc = await readApprovalEscalationSettings();
  const maxMgrCust = Number(esc?.tripManagerMaxCustomers || 0);
  const custCnt = Number(customerCount || 0);
  if (maxMgrCust > 0 && custCnt > maxMgrCust) {
    const reqPos = Array.isArray(esc?.executivePositions) && esc.executivePositions.length
      ? esc.executivePositions.join(',')
      : 'EXEC-SALE,EXEC';
    if (!isExecutiveApprover(user, esc.executivePositions)) {
      return {
        allowed: false,
        requiredRole: 'C_LEVEL',
        approvalTier: 'EXECUTIVE',
        requiredPositions: reqPos,
        reason: `ทริปมีลูกค้า ${custCnt} ราย เกินเพดานผู้จัดการ (${maxMgrCust} ราย) ต้องได้รับอนุมัติจากกรรมการบริหาร (${reqPos}) ขึ้นไปเท่านั้น`,
      };
    }
    return {
      allowed: true,
      requiredRole: 'C_LEVEL',
      approvalTier: 'EXECUTIVE',
      requiredPositions: reqPos,
    };
  }

  const policy = await resolveApprovalPolicy('MULTI_CUST_TRIP', totalAmount);
  const policyRole = String(policy?.RequiredRole || 'MANAGER').toUpperCase();
  const effectiveRequiredRole = ['C_LEVEL', 'ADMIN'].includes(policyRole) ? policyRole : 'MANAGER';
  if (effectiveRequiredRole === 'C_LEVEL' || effectiveRequiredRole === 'ADMIN') {
    const actor = actorPerspective(user);
    const allowedHigher = effectiveRequiredRole === 'ADMIN' ? ['ADMIN'] : ['C_LEVEL', 'ADMIN'];
    if (!hasAnyRoleSingle(user, allowedHigher) || !hasAnyRoleSingle(actor, allowedHigher)) {
      return {
        allowed: false,
        requiredRole: effectiveRequiredRole,
        approvalTier: 'MANAGER',
        requiredPositions: null,
        reason: `ต้องให้ผู้มีอำนาจอนุมัติระดับ ${effectiveRequiredRole} ขึ้นไปเป็นผู้พิจารณาอนุมัติทริปหลายลูกค้า`,
      };
    }
  }
  return {
    allowed: true,
    requiredRole: effectiveRequiredRole,
    approvalTier: 'MANAGER',
    requiredPositions: null,
  };
}

function buildMultiCustTripSummary({ members = [], approvalRows = [], minCustomers = 2 }) {
  const snapshot = computeTripCustomerSnapshot(members);
  const threshold = Number.isInteger(Number(minCustomers)) && Number(minCustomers) >= 2
    ? Math.min(Number(minCustomers), 50)
    : 2;
  const requiresApproval = snapshot.customerCount >= threshold;

  const activeRows = (approvalRows || []).filter(r => String(r.Status || '').toUpperCase() !== 'CANCELLED');
  const latest = activeRows[0] || null;

  let approvalStatus = 'NOT_REQUIRED';
  let isApproved = true;
  let isStale = false;

  if (requiresApproval) {
    if (!latest) {
      approvalStatus = 'REQUIRED';
      isApproved = false;
    } else if (String(latest.CustomerFingerprint || '').trim() !== snapshot.customerFingerprint) {
      approvalStatus = 'REQUIRED';
      isApproved = false;
      isStale = true;
    } else if (latest.Status === 'SUPERSEDED') {
      approvalStatus = 'REQUIRED';
      isApproved = false;
      isStale = true;
    } else {
      approvalStatus = latest.Status;
      isApproved = latest.Status === 'APPROVED';
    }
  }

  return {
    minCustomers: threshold,
    customerCount: snapshot.customerCount,
    customerIds: snapshot.customerIds,
    customerFingerprint: snapshot.customerFingerprint,
    customers: snapshot.customers,
    customerSummary: snapshot.customerSummary,
    requiresApproval,
    approvalStatus,
    isApproved,
    isStale,
    latestApproval: latest ? camelizeApprovalRow(latest) : null,
  };
}

async function fetchTripMultiCustStatus({ tripId, members, minCustomers = null, queryFn = wfQuery, dataWindow = null }) {
  const window = dataWindow || await require('./global-data-window-store').readGlobalDataWindow();
  const threshold = minCustomers ?? await getMinCustomersThreshold();
  let rows = [];
  if (tripId && Number(tripId) > 0) {
    try {
      const r = await queryFn(`
        SELECT TOP 5 a.*, CASE WHEN a.CreatedAt >= @globalStartUtc THEN 1 ELSE 0 END AS WindowEligible,
               ru.DisplayName AS RequestedByName,
               au.DisplayName AS ApprovedByName
        FROM wf.TripMultiCustomerApproval a
        LEFT JOIN wf.AppUser ru ON ru.Id = a.RequestedBy
        LEFT JOIN wf.AppUser au ON au.Id = a.ApprovedBy
        WHERE a.TripId = @tripId
        ORDER BY a.Id DESC
      `, { tripId: { type: sql.Int, value: Number(tripId) }, globalStartUtc:{type:sql.DateTime2,value:window.utcInstant} });
      rows = r.recordset || [];
    } catch (e) {
      // Allow pre-migration or legacy unit mocks that do not mount wf.TripMultiCustomerApproval
      if (!/Invalid object name/i.test(String(e.message || ''))) throw e;
    }
  }
  const result=buildMultiCustTripSummary({ members, approvalRows: rows, minCustomers: threshold });
  const latest=rows.find(r=>String(r.Status || '').toUpperCase()!=='CANCELLED');
  // The current approval still governs the trip even if recorded before the
  // reporting window; only its historical details are hidden.
  if (latest && Number(latest.WindowEligible)!==1) {
    result.latestApproval=null;
    result.approvalHistoryHidden=true;
  } else if (result.latestApproval) {
    delete result.latestApproval.windowEligible;
    result.approvalHistoryHidden=false;
  }
  return result;
}

async function assertTripMultiCustApprovedForConfirm({ tx, tripId, resultingMembers }) {
  const threshold = await getMinCustomersThreshold();
  const snapshot = computeTripCustomerSnapshot(resultingMembers);
  if (snapshot.customerCount < threshold) {
    return {
      requiresApproval: false,
      isApproved: true,
      minCustomers: threshold,
      customerCount: snapshot.customerCount,
    };
  }

  const r = await tx.request()
    .input('tripId', sql.Int, Number(tripId))
    .query(`
      SELECT TOP 1 *
      FROM wf.TripMultiCustomerApproval WITH (UPDLOCK, HOLDLOCK)
      WHERE TripId = @tripId AND Status <> 'CANCELLED'
      ORDER BY Id DESC
    `);
  const summary = buildMultiCustTripSummary({
    members: resultingMembers,
    approvalRows: r.recordset || [],
    minCustomers: threshold,
  });

  if (summary.isApproved) {
    return summary;
  }

  let code = 'MULTI_CUST_TRIP_APPROVAL_REQUIRED';
  let message = `ทริปนี้มีลูกค้า ${summary.customerCount} ราย (ตั้งแต่ ${summary.minCustomers} รายขึ้นไป) ต้องส่งขออนุมัติจากผู้มีอำนาจอนุมัติก่อนยืนยันการสั่งซื้อ`;
  if (summary.approvalStatus === 'PENDING') {
    code = 'MULTI_CUST_TRIP_APPROVAL_PENDING';
    message = `คำขออนุมัติทริปหลายลูกค้า (${summary.customerCount} ราย) ยังรอผู้มีอำนาจอนุมัติตรวจสอบ`;
  } else if (summary.approvalStatus === 'REJECTED') {
    code = 'MULTI_CUST_TRIP_APPROVAL_REJECTED';
    message = `คำขออนุมัติทริปหลายลูกค้าถูกปฏิเสธ (${summary.latestApproval?.approvalNote || '-'}) กรุณาปรับแก้ไขหรือส่งขออนุมัติใหม่`;
  } else if (summary.isStale) {
    code = 'MULTI_CUST_TRIP_APPROVAL_STALE';
    message = `รายชื่อลูกค้าในทริปเปลี่ยนแปลงหลังจากส่งขออนุมัติเดิม กรุณาส่งขออนุมัติทริปหลายลูกค้าใหม่อีกครั้ง`;
  }

  throw Object.assign(new Error(message), {
    status: 409,
    code,
    multiCustApproval: summary,
  });
}

async function supersedeStaleTripApprovalsOnMembershipChange(txOrQueryFn, tripId) {
  const numericTripId = Number(tripId);
  if (!Number.isInteger(numericTripId) || numericTripId <= 0) return 0;

  const execQuery = async (text, inputs = {}) => {
    if (typeof txOrQueryFn === 'function') return txOrQueryFn(text, inputs);
    const req = txOrQueryFn.request();
    for (const [k, { type, value }] of Object.entries(inputs)) req.input(k, type, value);
    return req.query(text);
  };

  try {
    const membersRes = await execQuery(`
      SELECT MemberKind, MemberId, DocuNo, CustId, CustCode, CustName, Status
      FROM wf.v_TripMember
      WHERE TripId = @tripId
    `, { tripId: { type: sql.Int, value: numericTripId } });
    const snapshot = computeTripCustomerSnapshot(membersRes.recordset || []);

    const updRes = await execQuery(`
      UPDATE wf.TripMultiCustomerApproval
      SET Status = 'SUPERSEDED',
          UpdatedAt = SYSUTCDATETIME()
      WHERE TripId = @tripId
        AND Status IN ('PENDING', 'APPROVED')
        AND CustomerFingerprint <> @fp
    `, {
      tripId: { type: sql.Int, value: numericTripId },
      fp: { type: sql.VarChar(64), value: snapshot.customerFingerprint },
    });
    return Number(updRes?.rowsAffected?.[0] || 0);
  } catch (e) {
    if (/Invalid object name/i.test(String(e.message || ''))) return 0;
    throw e;
  }
}

module.exports = {
  TRIP_APPROVER_ROLES,
  camelizeApprovalRow,
  getBaseCustCode,
  getCustomerGroupKey,
  computeTripCustomerSnapshot,
  getMinCustomersThreshold,
  canUserApproveMultiCustTrip,
  buildMultiCustTripSummary,
  fetchTripMultiCustStatus,
  assertTripMultiCustApprovedForConfirm,
  supersedeStaleTripApprovalsOnMembershipChange,
};

