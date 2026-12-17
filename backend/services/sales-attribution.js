'use strict';

/**
 * sales-attribution.js — Canonical 3-party sales attribution and customer-primary resolution.
 *
 * Matches SQL Migration 318 (`wf.usp_ResolveCustomerPrimarySalesperson`,
 * `wf.usp_ResolveOrderSalesperson`, and `wf.SalesAttributionLog`):
 * 1. Customer Primary Salesperson (EMCustMultiEmp IsDefault='Y' -> EMCustMultiEmp -> wf.CustomerExt -> EMCust.BillEmp),
 *    strictly validated against `dbo.EMSales`.
 * 2. Effective / Access-As user (`EnteredByUserId`).
 * 3. Actual Operator / Actor (`EnteredActorUserId`).
 */

const { sql } = require('../db');
const { resolveTraceStamp } = require('./record-trace');

const ATTRIBUTION_TABLES = new Set(['wf.SalesOrder', 'wf.SalesOrderExt', 'wf.Quotation']);
const _attributionColsCache = new Set();
const _attributionLogTableCache = new Set();

function attributionSchemaCacheKey(extra = '') {
  const db = require('../db');
  return JSON.stringify([db.getTarget?.() || '', db.getDbName?.() || '', extra]);
}

function clearSalesAttributionSchemaCache() {
  _attributionColsCache.clear();
  _attributionLogTableCache.clear();
}

function toPositiveInt(val) {
  if (val == null || val === '') return null;
  const n = Number(val);
  return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : null;
}

function cleanStr(val) {
  if (val == null) return null;
  const s = String(val).trim();
  return s || null;
}

async function hasAttributionColumns(queryFn, tableName) {
  if (!ATTRIBUTION_TABLES.has(tableName)) return false;
  const cacheKey = attributionSchemaCacheKey(tableName);
  if (_attributionColsCache.has(cacheKey)) return true;
  try {
    const r = await queryFn(
      `SELECT CASE
         WHEN COL_LENGTH(@tbl, 'CustomerPrimaryEmpId') IS NOT NULL
          AND COL_LENGTH(@tbl, 'CustomerPrimarySalesUserId') IS NOT NULL
          AND COL_LENGTH(@tbl, 'ResolvedEmpId') IS NOT NULL
          AND COL_LENGTH(@tbl, 'EmpIdSource') IS NOT NULL
         THEN 1 ELSE 0
       END AS HasCols`,
      { tbl: { type: sql.NVarChar(128), value: tableName } }
    );
    const present = Number(r?.recordset?.[0]?.HasCols || 0) === 1;
    if (present) _attributionColsCache.add(cacheKey);
    return present;
  } catch {
    return false;
  }
}

async function hasSalesAttributionLogTable(queryFn) {
  const cacheKey = attributionSchemaCacheKey('wf.SalesAttributionLog');
  if (_attributionLogTableCache.has(cacheKey)) return true;
  try {
    const r = await queryFn(
      `SELECT CASE WHEN OBJECT_ID('wf.SalesAttributionLog', 'U') IS NOT NULL THEN 1 ELSE 0 END AS HasTbl`
    );
    const present = Number(r?.recordset?.[0]?.HasTbl || 0) === 1;
    if (present) _attributionLogTableCache.add(cacheKey);
    return present;
  } catch {
    return false;
  }
}

/**
 * Resolves the customer's primary salesperson in WinSpeed (`dbo.EMSales`-verified),
 * plus their `DeptID` and best matching active `wf.AppUser`.
 */
async function resolveCustomerPrimarySalesperson(queryFn, custId) {
  const cid = toPositiveInt(custId);
  if (!cid) return null;

  const row = (await queryFn(`
    SELECT TOP 1
      pick.EmpID AS EmpId,
      pick.Source AS PrimarySource,
      e.DeptID AS DeptId,
      RTRIM(e.EmpCode) AS EmpCode,
      NULLIF(LTRIM(RTRIM(e.EmpName)), N'') AS EmpName,
      u.Id AS UserId,
      NULLIF(LTRIM(RTRIM(u.DisplayName)), N'') AS DisplayName
    FROM (
      SELECT TOP 1 EmpID, Source
      FROM (
        SELECT 1 AS Priority, m.ListNo AS SortOrder, m.EmpID, N'EMCustMultiEmp_DEFAULT' AS Source
        FROM dbo.EMCustMultiEmp m WITH (NOLOCK)
        WHERE m.CustID = @cid
          AND ISNULL(m.IsDefault, 'N') = 'Y'
          AND m.EmpID IS NOT NULL
          AND EXISTS (SELECT 1 FROM dbo.EMSales s WITH (NOLOCK) WHERE s.EmpID = m.EmpID)
        UNION ALL
        SELECT 2 AS Priority, m.ListNo AS SortOrder, m.EmpID, N'EMCustMultiEmp' AS Source
        FROM dbo.EMCustMultiEmp m WITH (NOLOCK)
        WHERE m.CustID = @cid
          AND m.EmpID IS NOT NULL
          AND EXISTS (SELECT 1 FROM dbo.EMSales s WITH (NOLOCK) WHERE s.EmpID = m.EmpID)
        UNION ALL
        SELECT 3 AS Priority, 0 AS SortOrder,
          CAST(LTRIM(RTRIM(CONVERT(NVARCHAR(50), u.EmpId))) AS INT) AS EmpID,
          N'CustomerExt' AS Source
        FROM wf.CustomerExt ce WITH (NOLOCK)
        JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = ce.SalespersonUserId
        WHERE ce.CustId = CAST(@cid AS VARCHAR(20))
          AND u.EmpId IS NOT NULL
          AND LTRIM(RTRIM(CONVERT(NVARCHAR(50), u.EmpId))) <> N''
          AND LTRIM(RTRIM(CONVERT(NVARCHAR(50), u.EmpId))) NOT LIKE N'%[^0-9]%'
          AND LEN(LTRIM(RTRIM(CONVERT(NVARCHAR(50), u.EmpId)))) <= 9
          AND EXISTS (
            SELECT 1 FROM dbo.EMSales s WITH (NOLOCK)
            WHERE s.EmpID = CAST(LTRIM(RTRIM(CONVERT(NVARCHAR(50), u.EmpId))) AS INT)
          )
        UNION ALL
        SELECT 4 AS Priority, 0 AS SortOrder, c.BillEmp AS EmpID, N'EMCust_BillEmp' AS Source
        FROM dbo.EMCust c WITH (NOLOCK)
        WHERE c.CustID = @cid
          AND c.BillEmp IS NOT NULL
          AND EXISTS (SELECT 1 FROM dbo.EMSales s WITH (NOLOCK) WHERE s.EmpID = c.BillEmp)
      ) candidates
      ORDER BY Priority ASC, SortOrder ASC, EmpID ASC
    ) pick
    LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = pick.EmpID
    OUTER APPLY (
      SELECT TOP 1 u1.Id, u1.DisplayName
      FROM wf.AppUser u1 WITH (NOLOCK)
      WHERE u1.EmpId IS NOT NULL
        AND LTRIM(RTRIM(CONVERT(NVARCHAR(50), u1.EmpId))) <> N''
        AND LTRIM(RTRIM(CONVERT(NVARCHAR(50), u1.EmpId))) NOT LIKE N'%[^0-9]%'
        AND LEN(LTRIM(RTRIM(CONVERT(NVARCHAR(50), u1.EmpId)))) <= 9
        AND CAST(LTRIM(RTRIM(CONVERT(NVARCHAR(50), u1.EmpId))) AS INT) = pick.EmpID
      ORDER BY CASE WHEN ISNULL(u1.IsActive, 1) = 1 THEN 0 ELSE 1 END,
               CASE WHEN u1.Role = 'SALES' THEN 0 ELSE 1 END,
               u1.Id ASC
    ) u
  `, { cid: { type: sql.Int, value: cid } }))?.recordset?.[0];

  const empId = toPositiveInt(row?.EmpId);
  if (!empId) return null;

  return {
    empId,
    deptId: toPositiveInt(row?.DeptId),
    empCode: cleanStr(row?.EmpCode),
    empName: cleanStr(row?.EmpName),
    userId: toPositiveInt(row?.UserId),
    displayName: cleanStr(row?.DisplayName) || cleanStr(row?.EmpName),
    source: cleanStr(row?.PrimarySource),
  };
}

async function lookupUserSalesman(queryFn, userId) {
  const uid = toPositiveInt(userId);
  if (!uid) return null;

  const row = (await queryFn(`
    SELECT TOP 1
      u.Id AS UserId,
      NULLIF(LTRIM(RTRIM(u.DisplayName)), N'') AS DisplayName,
      NULLIF(LTRIM(RTRIM(u.Username)), N'') AS Username,
      u.Role,
      CASE
        WHEN u.EmpId IS NOT NULL
         AND LTRIM(RTRIM(CONVERT(NVARCHAR(50), u.EmpId))) <> N''
         AND LTRIM(RTRIM(CONVERT(NVARCHAR(50), u.EmpId))) NOT LIKE N'%[^0-9]%'
         AND LEN(LTRIM(RTRIM(CONVERT(NVARCHAR(50), u.EmpId)))) <= 9
        THEN CAST(LTRIM(RTRIM(CONVERT(NVARCHAR(50), u.EmpId))) AS INT)
        ELSE NULL
      END AS RawEmpId,
      CASE
        WHEN s.EmpID IS NOT NULL THEN s.EmpID
        ELSE NULL
      END AS ValidEmpId,
      e.DeptID AS DeptId,
      RTRIM(e.EmpCode) AS EmpCode,
      NULLIF(LTRIM(RTRIM(e.EmpName)), N'') AS EmpName
    FROM wf.AppUser u WITH (NOLOCK)
    LEFT JOIN dbo.EMSales s WITH (NOLOCK)
      ON s.EmpID = CASE
        WHEN u.EmpId IS NOT NULL
         AND LTRIM(RTRIM(CONVERT(NVARCHAR(50), u.EmpId))) <> N''
         AND LTRIM(RTRIM(CONVERT(NVARCHAR(50), u.EmpId))) NOT LIKE N'%[^0-9]%'
         AND LEN(LTRIM(RTRIM(CONVERT(NVARCHAR(50), u.EmpId)))) <= 9
        THEN CAST(LTRIM(RTRIM(CONVERT(NVARCHAR(50), u.EmpId))) AS INT)
        ELSE NULL
      END
    LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = s.EmpID
    WHERE u.Id = @uid
  `, { uid: { type: sql.Int, value: uid } }))?.recordset?.[0];

  if (!row) {
    return {
      userId: uid,
      displayName: null,
      username: null,
      role: null,
      rawEmpId: null,
      empId: null,
      deptId: null,
      empCode: null,
      empName: null,
      isRegisteredSalesman: false,
    };
  }

  const validEmpId = toPositiveInt(row.ValidEmpId);
  return {
    userId: toPositiveInt(row.UserId) ?? uid,
    displayName: cleanStr(row.DisplayName) || cleanStr(row.Username),
    username: cleanStr(row.Username),
    role: cleanStr(row.Role),
    rawEmpId: toPositiveInt(row.RawEmpId),
    empId: validEmpId,
    deptId: validEmpId ? toPositiveInt(row.DeptId) : null,
    empCode: validEmpId ? cleanStr(row.EmpCode) : null,
    empName: validEmpId ? cleanStr(row.EmpName) : null,
    isRegisteredSalesman: Boolean(validEmpId),
  };
}

function formatPersonLabel(person, fallbackLabel = 'ผู้ใช้ที่ทำรายการ') {
  if (!person) return fallbackLabel;
  return cleanStr(person.displayName) || cleanStr(person.empName) || cleanStr(person.username) || fallbackLabel;
}

/**
 * Canonical 3-party resolution for SO / Quotation creation & preview.
 */
async function resolveSalesAttribution(queryFn, { custId, req, explicitSalesUserId = null } = {}) {
  const stamp = resolveTraceStamp(req?.user);
  const effectiveUserId = stamp.userId ?? toPositiveInt(req?.user?.sub ?? req?.user?.id);
  const actorUserId = stamp.actorUserId;
  const requestedSalesUserId = toPositiveInt(explicitSalesUserId) ?? effectiveUserId;

  const isAccessAs = Boolean(actorUserId && effectiveUserId && actorUserId !== effectiveUserId);
  const isOnBehalf = Boolean(requestedSalesUserId && effectiveUserId && requestedSalesUserId !== effectiveUserId);

  // Execute strictly sequentially: callers frequently pass `txQueryFn(tx)` (single mssql.Transaction),
  // which owns one physical connection and rejects concurrent queries with `EREQINPROG`.
  const customerPrimary = await resolveCustomerPrimarySalesperson(queryFn, custId);
  const reqUser = await lookupUserSalesman(queryFn, requestedSalesUserId);
  const effUser = effectiveUserId && effectiveUserId !== requestedSalesUserId
    ? await lookupUserSalesman(queryFn, effectiveUserId)
    : null;
  const actorUser = actorUserId && actorUserId !== effectiveUserId && actorUserId !== requestedSalesUserId
    ? await lookupUserSalesman(queryFn, actorUserId)
    : null;

  const effectiveProfile = effectiveUserId === requestedSalesUserId ? reqUser : effUser;
  const actorProfile = actorUserId === requestedSalesUserId ? reqUser : actorUser;

  let resolvedSalesUserId = requestedSalesUserId ?? effectiveUserId ?? null;
  let resolvedEmpId = null;
  let resolvedDeptId = null;
  let resolvedEmpCode = null;
  let resolvedSalesName = null;
  let empIdSource = 'UNRESOLVED';

  // Direct Sales / registered salesperson keying for themselves
  if (!isAccessAs && !isOnBehalf && reqUser?.isRegisteredSalesman) {
    resolvedEmpId = reqUser.empId;
    resolvedDeptId = reqUser.deptId;
    resolvedEmpCode = reqUser.empCode;
    resolvedSalesName = formatPersonLabel(reqUser, null);
    resolvedSalesUserId = reqUser.userId ?? requestedSalesUserId ?? effectiveUserId ?? null;
    empIdSource = 'SELF_SALES';
  } else if (customerPrimary?.empId) {
    resolvedEmpId = customerPrimary.empId;
    resolvedDeptId = customerPrimary.deptId;
    resolvedEmpCode = customerPrimary.empCode;
    resolvedSalesName = formatPersonLabel(customerPrimary, null);
    resolvedSalesUserId = customerPrimary.userId ?? requestedSalesUserId ?? effectiveUserId ?? null;
    if ((isAccessAs || isOnBehalf) && reqUser?.isRegisteredSalesman) {
      empIdSource = reqUser.empId === customerPrimary.empId
        ? (isAccessAs ? 'ACCESS_AS_SALES' : 'ON_BEHALF_SALES')
        : 'CUSTOMER_PRIMARY_OVER_ACCESS_AS';
    } else {
      empIdSource = 'CUSTOMER_PRIMARY_FALLBACK';
    }
  } else if (reqUser?.isRegisteredSalesman) {
    resolvedEmpId = reqUser.empId;
    resolvedDeptId = reqUser.deptId;
    resolvedEmpCode = reqUser.empCode;
    resolvedSalesName = formatPersonLabel(reqUser, null);
    resolvedSalesUserId = reqUser.userId ?? requestedSalesUserId ?? effectiveUserId ?? null;
    empIdSource = isAccessAs ? 'ACCESS_AS_SALES_FALLBACK' : 'ON_BEHALF_SALES_FALLBACK';
  }

  const isOverAccessAs = empIdSource === 'CUSTOMER_PRIMARY_OVER_ACCESS_AS';
  const isFallback =
    empIdSource === 'CUSTOMER_PRIMARY_FALLBACK' ||
    empIdSource === 'ACCESS_AS_SALES_FALLBACK' ||
    empIdSource === 'ON_BEHALF_SALES_FALLBACK';
  const isUnresolved = empIdSource === 'UNRESOLVED';

  const primaryLabel = formatPersonLabel(customerPrimary, 'พนักงานขายประจำลูกค้า');
  const primaryRef = customerPrimary?.empCode || (customerPrimary?.empId ? String(customerPrimary.empId) : '');
  const reqLabel = formatPersonLabel(reqUser || effectiveProfile, 'ผู้ใช้ที่ทำรายการ');

  let warningMessage = null;
  if (isOverAccessAs) {
    warningMessage =
      `ระบบจะบันทึกพนักงานขายประจำลูกค้า "${primaryLabel}"` +
      (primaryRef ? ` (รหัส ${primaryRef})` : '') +
      ` ลงในเอกสาร WinSpeed แทน "${reqLabel}" พร้อมบันทึกประวัติทั้ง 3 ฝ่าย (พนักงานขายประจำลูกค้า / ผู้ถูกทำรายการแทน / ผู้คีย์จริง)`;
  } else if (empIdSource === 'CUSTOMER_PRIMARY_FALLBACK') {
    warningMessage =
      `บัญชี "${reqLabel}" ไม่ได้ขึ้นทะเบียนพนักงานขายใน WinSpeed (EMSales) ` +
      `ระบบจึงใช้พนักงานขายประจำลูกค้า "${primaryLabel}"` +
      (primaryRef ? ` (รหัส ${primaryRef})` : '') +
      ` ลงในเอกสาร WinSpeed พร้อมบันทึกประวัติทั้ง 3 ฝ่าย`;
  } else if (empIdSource === 'ACCESS_AS_SALES_FALLBACK' || empIdSource === 'ON_BEHALF_SALES_FALLBACK') {
    warningMessage =
      `ไม่พบพนักงานขายประจำลูกค้าในทะเบียน EMSales ระบบจึงใช้พนักงานขาย "${reqLabel}"` +
      (resolvedEmpCode ? ` (รหัส ${resolvedEmpCode})` : '') +
      ` ลงในเอกสาร WinSpeed พร้อมบันทึกประวัติทั้ง 3 ฝ่าย`;
  } else if (isUnresolved) {
    warningMessage =
      `ไม่พบพนักงานขายในทะเบียน EMSales ทั้งจาก "${reqLabel}" และจากข้อมูลลูกค้า — ระบบจะบันทึกประวัติผู้ทำรายการ แต่ WinSpeed อาจไม่มีรหัสพนักงานขาย`;
  }

  return {
    custId: toPositiveInt(custId),
    salesUserId: resolvedSalesUserId,
    resolvedSalesUserId,
    resolvedEmpId,
    resolvedDeptId,
    resolvedEmpCode,
    resolvedSalesName,
    customerPrimaryEmpId: customerPrimary?.empId ?? null,
    customerPrimarySalesUserId: customerPrimary?.userId ?? null,
    customerPrimaryEmpCode: customerPrimary?.empCode ?? null,
    customerPrimarySalesName: customerPrimary ? formatPersonLabel(customerPrimary, null) : null,
    customerPrimarySource: customerPrimary?.source ?? null,
    effectiveUserId,
    effectiveDisplayName: formatPersonLabel(effectiveProfile, null),
    actorUserId,
    actorDisplayName: formatPersonLabel(actorProfile, null),
    requestedSalesUserId,
    requestedSalesName: formatPersonLabel(reqUser, null),
    requestedEmpId: reqUser?.empId ?? null,
    empIdSource,
    isAccessAs,
    isOnBehalf,
    isFallback,
    isOverAccessAs,
    isUnresolved,
    warningMessage,
  };
}

/**
 * Inserts one immutable audit row into `wf.SalesAttributionLog` (if Migration 318 table exists).
 */
async function logSalesAttribution(queryFn, entry = {}) {
  const tableExists = await hasSalesAttributionLogTable(queryFn);
  if (!tableExists) return false;

  await queryFn(`
    INSERT INTO wf.SalesAttributionLog (
      EntityType, EventType, SalesOrderId, SOID, SOInvID, QuotationId,
      DocuNo, DocuType, CustId,
      CustomerPrimaryEmpId, CustomerPrimarySalesUserId,
      ResolvedEmpId, ResolvedDeptId, ResolvedSalesUserId,
      EffectiveUserId, ActorUserId, EmpIdSource, Note
    )
    VALUES (
      @entityType, @eventType, @salesOrderId, @soid, @soInvId, @quotationId,
      @docuNo, @docuType, @custId,
      @customerPrimaryEmpId, @customerPrimarySalesUserId,
      @resolvedEmpId, @resolvedDeptId, @resolvedSalesUserId,
      @effectiveUserId, @actorUserId, @empIdSource, @note
    )
  `, {
    entityType: { type: sql.VarChar(20), value: String(entry.entityType || 'SO_DRAFT').slice(0, 20) },
    eventType: { type: sql.VarChar(40), value: String(entry.eventType || 'CREATE').slice(0, 40) },
    salesOrderId: { type: sql.Int, value: toPositiveInt(entry.salesOrderId) },
    soid: { type: sql.Int, value: toPositiveInt(entry.soid) },
    soInvId: { type: sql.Int, value: toPositiveInt(entry.soInvId) },
    quotationId: { type: sql.Int, value: toPositiveInt(entry.quotationId) },
    docuNo: { type: sql.NVarChar(40), value: cleanStr(entry.docuNo)?.slice(0, 40) ?? null },
    docuType: { type: sql.Int, value: toPositiveInt(entry.docuType) },
    custId: { type: sql.Int, value: toPositiveInt(entry.custId) },
    customerPrimaryEmpId: { type: sql.Int, value: toPositiveInt(entry.customerPrimaryEmpId) },
    customerPrimarySalesUserId: { type: sql.Int, value: toPositiveInt(entry.customerPrimarySalesUserId) },
    resolvedEmpId: { type: sql.Int, value: toPositiveInt(entry.resolvedEmpId) },
    resolvedDeptId: { type: sql.Int, value: toPositiveInt(entry.resolvedDeptId) },
    resolvedSalesUserId: { type: sql.Int, value: toPositiveInt(entry.resolvedSalesUserId) },
    effectiveUserId: { type: sql.Int, value: toPositiveInt(entry.effectiveUserId) },
    actorUserId: { type: sql.Int, value: toPositiveInt(entry.actorUserId) },
    empIdSource: { type: sql.NVarChar(40), value: String(entry.empIdSource || 'UNRESOLVED').slice(0, 40) },
    note: { type: sql.NVarChar(500), value: cleanStr(entry.note)?.slice(0, 500) ?? null },
  });
  return true;
}

module.exports = {
  hasAttributionColumns,
  hasSalesAttributionLogTable,
  clearSalesAttributionSchemaCache,
  resolveCustomerPrimarySalesperson,
  resolveSalesAttribution,
  logSalesAttribution,
};
