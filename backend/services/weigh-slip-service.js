'use strict';

/**
 * weigh-slip-service.js — Read-only Truckscale FM-WH-018 Rev.00 (8/10/2569) weigh slip builder.
 *
 * Strictly READ-ONLY against dbo.WGHD, dbo.WGDT, dbo.EMDriver, dbo.EMCust, dbo.EMSTOType, dbo.SOHD.
 * Zero dbo.* writes. SQL Server 2008 R2 compatible (compat level 80).
 *
 * Key data invariants (verified on PROD dbwins_worldfert9):
 * - WGHD stores Bangkok local wall-clock time in DateReg / DateIn / DateOut (never shift UTC+7).
 * - WGDT.GoodTon holds actual tons on both normal SO lines and coupon-cut lines (GoodQty2 is 0 on coupon lines).
 * - WGDT.STOCode / STOCode2 hold bay/conveyor codes (สB, คB, สH, คH, 01, 04, กส, ท่า).
 *   When STOCode2 is non-empty and GoodTon2 > 0 (~1.2% dual-bay split), displayRows expands into 2 sub-rows.
 * - EMDriver.FullName / EMDriver.Address / EMDriver.Tel supply the driver block on FM-WH-018.
 */

const db = require('../db');
const { sql } = db;
const { formatIsoEffectiveDateBE, formatIsoFormCode } = require('./iso-stamp-format');

const WEIGH_SLIP_REPORT_KEY = 'weigh-slip-fm-wh-018';
const DEFAULT_ISO_STAMP = Object.freeze({
  code: 'FM-WH-018',
  revision: '00',
  effectiveDate: '2026-10-08',
});
const FORM_CODE = 'FM-WH-018 Rev.00 (8/10/2569)';

async function resolveWeighSlipIsoStamp({ getCatalogConfig } = {}) {
  try {
    const reportsRoute = require('../routes/reports');
    const loader = typeof getCatalogConfig === 'function'
      ? getCatalogConfig
      : (reportsRoute.getReportCatalogConfig || reportsRoute.__testing?.getReportCatalogConfig);
    if (typeof loader !== 'function') return DEFAULT_ISO_STAMP;
    const config = await loader();
    if (config && config.isoStamps && Object.hasOwn(config.isoStamps, WEIGH_SLIP_REPORT_KEY)) {
      return config.isoStamps[WEIGH_SLIP_REPORT_KEY];
    }
    return DEFAULT_ISO_STAMP;
  } catch {
    return DEFAULT_ISO_STAMP;
  }
}

const STO_CODE_LABELS = Object.freeze({
  'สB': 'สายพาน(B/B)',
  'คB': 'คลัง(B/B)',
  'สH': 'สายพาน(H/P)',
  'คH': 'คลัง(H/P)',
  '01': 'โกดัง1',
  '04': 'โกดัง4',
  'กส': 'ห้องกระสอบ',
  'ท่า': 'ท่าน้ำ',
});

const WGHD_STATUS_LABELS = Object.freeze({
  1: 'รอเข้าชั่ง',
  2: 'ชั่งเข้าแล้ว',
  3: 'ชั่งออกแล้ว',
});

const isStubbedDb = () =>
  typeof db.wfQuery !== 'function' ||
  !String(db.wfQuery).includes('ownerPool') ||
  typeof db.pools !== 'function' ||
  String(db.pools).includes('route-harness');

const defaultReadQuery = (...args) =>
  !isStubbedDb() && typeof db.wfReadQuery === 'function'
    ? db.wfReadQuery(...args)
    : db.wfQuery(...args);

function trimStr(val) {
  return val == null ? '' : String(val).trim();
}

function toFiniteNumber(val, fallback = null) {
  if (val == null || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function resolveStoName(code, dbName = '') {
  const c = trimStr(code);
  const n = trimStr(dbName);
  if (n) return n;
  if (!c) return '';
  return STO_CODE_LABELS[c] || c;
}

/**
 * Format a raw WGHD header row and its WGDT item rows into the canonical FM-WH-018 payload.
 */
function formatWeighSlipRows(headerRow, itemRows = [], options = {}) {
  if (!headerRow) return null;

  const statusNum = Number(headerRow.Status);
  const statusStr = trimStr(headerRow.Status);
  const headerDocuNo = trimStr(headerRow.HeaderSoDocuNo) || trimStr(headerRow.DocuNo);

  const items = (itemRows || []).map((d, idx) => {
    const goodWeightRaw = toFiniteNumber(d.GoodWeight, null);
    const goodWeight = goodWeightRaw != null && goodWeightRaw > 0 ? goodWeightRaw : 50;
    const goodKasob = toFiniteNumber(d.GoodKasob, 0);
    const goodTon = toFiniteNumber(d.GoodTon, 0);
    const stoCode = trimStr(d.STOCode ?? d.StoreCode);
    const stoName = resolveStoName(stoCode, d.STOName ?? d.StoreName);
    const stoCode2 = trimStr(d.STOCode2 ?? d.StoreCode2);
    const stoName2 = resolveStoName(stoCode2, d.STOName2 ?? d.StoreName2);
    const goodKasob1 = toFiniteNumber(d.GoodKasob1, null);
    const goodTon1 = toFiniteNumber(d.GoodTon1, null);
    const goodKasob2 = toFiniteNumber(d.GoodKasob2, null);
    const goodTon2 = toFiniteNumber(d.GoodTon2, null);
    const soDocuNo = trimStr(d.SoDocuNo) || headerDocuNo;
    const couponNo = trimStr(d.CouponNo);

    return {
      id: toFiniteNumber(d.Id, null),
      listNo: toFiniteNumber(d.ListNo, idx + 1),
      spid: toFiniteNumber(d.SPID, null),
      goodId: toFiniteNumber(d.GoodID, null),
      goodName: trimStr(d.GoodName),
      goodWeight,
      goodKasob,
      goodTon,
      soDocuNo,
      couponNo,
      stoCode,
      stoName,
      stoCode2,
      stoName2,
      goodKasob1,
      goodTon1,
      goodKasob2,
      goodTon2,
    };
  });

  const displayRows = [];
  for (const item of items) {
    const hasSplitBay = item.stoCode2 !== '' && item.goodTon2 != null && item.goodTon2 > 0;
    if (hasSplitBay) {
      const ton2 = Number(item.goodTon2.toFixed(3));
      const ton1 = item.goodTon1 != null
        ? Number(item.goodTon1.toFixed(3))
        : Number(Math.max(0, item.goodTon - ton2).toFixed(3));
      const bagPerTon = item.goodWeight > 0 ? (1000 / item.goodWeight) : 20;
      const kasob2 = item.goodKasob2 != null ? item.goodKasob2 : Math.round(ton2 * bagPerTon);
      const kasob1 = item.goodKasob1 != null ? item.goodKasob1 : Math.max(0, item.goodKasob - kasob2);

      displayRows.push({
        rowKey: `${item.listNo}-1`,
        listNo: item.listNo,
        goodId: item.goodId,
        goodName: item.goodName,
        goodWeight: item.goodWeight,
        goodKasob: kasob1,
        kasob: kasob1,
        goodTon: ton1,
        ton: ton1,
        soDocuNo: item.soDocuNo,
        couponNo: item.couponNo,
        stoCode: item.stoCode,
        stoName: item.stoName,
        stoLabel: item.stoName,
        isSplitSubRow: true,
        splitPart: 1,
      });
      displayRows.push({
        rowKey: `${item.listNo}-2`,
        listNo: item.listNo,
        goodId: item.goodId,
        goodName: item.goodName,
        goodWeight: item.goodWeight,
        goodKasob: kasob2,
        kasob: kasob2,
        goodTon: ton2,
        ton: ton2,
        soDocuNo: item.soDocuNo,
        couponNo: item.couponNo,
        stoCode: item.stoCode2,
        stoName: item.stoName2,
        stoLabel: item.stoName2,
        isSplitSubRow: true,
        splitPart: 2,
      });
    } else {
      displayRows.push({
        rowKey: `${item.listNo}-0`,
        listNo: item.listNo,
        goodId: item.goodId,
        goodName: item.goodName,
        goodWeight: item.goodWeight,
        goodKasob: item.goodKasob,
        kasob: item.goodKasob,
        goodTon: item.goodTon,
        ton: item.goodTon,
        soDocuNo: item.soDocuNo,
        couponNo: item.couponNo,
        stoCode: item.stoCode,
        stoName: item.stoName,
        stoLabel: item.stoName,
        isSplitSubRow: false,
        splitPart: null,
      });
    }
  }

  const summedKasob = items.reduce((s, i) => s + Number(i.goodKasob || 0), 0);
  const summedTon = Number(items.reduce((s, i) => s + Number(i.goodTon || 0), 0).toFixed(3));
  const totalKasob = toFiniteNumber(headerRow.TotalKasob, null) ?? summedKasob;
  const totalTon = toFiniteNumber(headerRow.TotalTon, null) ?? summedTon;

  const effectiveIsoStamp = options.isoStamp !== undefined ? options.isoStamp : DEFAULT_ISO_STAMP;
  const formCode = formatIsoFormCode(effectiveIsoStamp);

  return {
    id: toFiniteNumber(headerRow.Id, null),
    moveBill: trimStr(headerRow.MoveBill) || null,
    wgType: trimStr(headerRow.WGType) || 'SO',
    status: statusStr,
    statusText: WGHD_STATUS_LABELS[statusNum] || trimStr(headerRow.StatusText) || 'ไม่ทราบสถานะ',
    customerCode: trimStr(headerRow.CVCode) || trimStr(headerRow.CustCode),
    customerName: trimStr(headerRow.CVName) || trimStr(headerRow.CustName),
    truckPlate: trimStr(headerRow.CarNo),
    docuNo: headerDocuNo,
    spid: toFiniteNumber(headerRow.SPID, null),
    driverId: toFiniteNumber(headerRow.EMDriverId, null),
    driverName: trimStr(headerRow.DriverName),
    driverAddress: trimStr(headerRow.DriverAddress),
    driverTel: trimStr(headerRow.DriverTel),
    dateRegText: trimStr(headerRow.DateRegText ?? headerRow.DateReg) || null,
    dateInText: trimStr(headerRow.DateInText ?? headerRow.DateInFull) || null,
    dateOutText: trimStr(headerRow.DateOutText ?? headerRow.DateOutFull) || null,
    weightIn: toFiniteNumber(headerRow.WeightIn, null),
    weightOut: toFiniteNumber(headerRow.WeightOut, null),
    weightNet: toFiniteNumber(headerRow.WeightNet, null),
    totalKasob,
    totalTon,
    remark: trimStr(headerRow.Remark),
    isoStamp: effectiveIsoStamp || null,
    formCode,
    items,
    displayRows,
  };
}

function normalizePositiveIntIds(ids = []) {
  return [...new Set(
    (Array.isArray(ids) ? ids : [ids])
      .map(v => Number(String(v ?? '').trim()))
      .filter(n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647)
  )];
}

async function loadItemsForWeighIds(weighIds, { globalStartDate = null, queryFn = defaultReadQuery } = {}) {
  const validIds = normalizePositiveIntIds(weighIds);
  if (!validIds.length) return new Map();

  const byWeighId = new Map();
  const chunkSize = 100;
  for (let offset = 0; offset < validIds.length; offset += chunkSize) {
    const chunk = validIds.slice(offset, offset + chunkSize);
    const inputs = {};
    const ph = chunk.map((id, i) => {
      inputs[`w${i}`] = { type: sql.Int, value: id };
      return `@w${i}`;
    }).join(',');
    if (globalStartDate) {
      inputs.globalStartDate = { type: sql.Date, value: globalStartDate };
    }
    const lineSoDateClause = globalStartDate ? ' AND lsoh.DocuDate >= @globalStartDate' : '';
    const res = await queryFn(`
      SELECT
        d.Id,
        d.WGHDId,
        d.ListNo,
        d.SPID,
        d.GoodID,
        RTRIM(ISNULL(d.GoodName, '')) AS GoodName,
        d.GoodWeight,
        d.GoodKasob,
        d.GoodTon,
        d.GoodKasob1,
        d.GoodTon1,
        d.GoodKasob2,
        d.GoodTon2,
        NULLIF(RTRIM(ISNULL(d.CouponNo, '')), '') AS CouponNo,
        RTRIM(ISNULL(d.STOCode, '')) AS STOCode,
        RTRIM(ISNULL(s1.STOName, '')) AS STOName,
        RTRIM(ISNULL(d.STOCode2, '')) AS STOCode2,
        RTRIM(ISNULL(s2.STOName, '')) AS STOName2,
        RTRIM(ISNULL(lsoh.DocuNo, '')) AS SoDocuNo
      FROM dbo.WGDT d WITH (NOLOCK)
      LEFT JOIN dbo.EMSTOType s1 WITH (NOLOCK) ON RTRIM(s1.STOCode) = RTRIM(d.STOCode)
      LEFT JOIN dbo.EMSTOType s2 WITH (NOLOCK) ON RTRIM(s2.STOCode) = RTRIM(d.STOCode2)
      LEFT JOIN dbo.SOHD lsoh WITH (NOLOCK) ON lsoh.SOID = d.SPID${lineSoDateClause}
      WHERE d.WGHDId IN (${ph})
      ORDER BY d.WGHDId ASC, d.ListNo ASC, d.Id ASC
    `, inputs);

    const rows = Array.isArray(res) ? res : (res?.recordset || []);
    for (const row of rows) {
      const wid = Number(row.WGHDId);
      if (!byWeighId.has(wid)) byWeighId.set(wid, []);
      byWeighId.get(wid).push(row);
    }
  }
  return byWeighId;
}

/**
 * Fetch all weighed-in / weighed-out (Status IN ('2', '3')) SO weigh slips matching any of the given SOIDs
 * (via WGHD.SPID or WGDT.SPID), ordered chronologically by DateIn ASC, Id ASC.
 */
async function fetchWeighSlipsBySoIds(soIds = [], { globalStartDate = null, queryFn = defaultReadQuery, isoStamp, getCatalogConfig } = {}) {
  const validSoIds = normalizePositiveIntIds(soIds);
  if (!validSoIds.length) return [];

  const headerMap = new Map();
  const chunkSize = 100;
  for (let offset = 0; offset < validSoIds.length; offset += chunkSize) {
    const chunk = validSoIds.slice(offset, offset + chunkSize);
    const inputs = {};
    const ph = chunk.map((id, i) => {
      inputs[`so${i}`] = { type: sql.Int, value: id };
      return `@so${i}`;
    }).join(',');
    if (globalStartDate) {
      inputs.globalStartDate = { type: sql.Date, value: globalStartDate };
    }

    const res = await queryFn(`
      SELECT
        w.Id,
        RTRIM(ISNULL(w.MoveBill, '')) AS MoveBill,
        RTRIM(ISNULL(w.WGType, 'SO')) AS WGType,
        RTRIM(ISNULL(w.Status, '')) AS Status,
        w.CVID,
        RTRIM(ISNULL(w.CVCode, '')) AS CVCode,
        RTRIM(ISNULL(w.CVName, '')) AS CVName,
        RTRIM(ISNULL(c.CustCode, '')) AS CustCode,
        RTRIM(ISNULL(c.CustName, '')) AS CustName,
        RTRIM(ISNULL(w.CarNo, '')) AS CarNo,
        RTRIM(ISNULL(w.DocuNo, '')) AS DocuNo,
        w.SPID,
        RTRIM(ISNULL(hso.DocuNo, '')) AS HeaderSoDocuNo,
        w.EMDriverId,
        RTRIM(ISNULL(drv.FullName, '')) AS DriverName,
        RTRIM(ISNULL(drv.Address, '')) AS DriverAddress,
        RTRIM(ISNULL(drv.Tel, '')) AS DriverTel,
        CONVERT(VARCHAR(19), w.DateReg, 120) AS DateRegText,
        CONVERT(VARCHAR(19), w.DateIn, 120) AS DateInText,
        CONVERT(VARCHAR(19), w.DateOut, 120) AS DateOutText,
        w.WeightIn,
        w.WeightOut,
        w.WeightNet,
        w.TotalKasob,
        w.TotalTon,
        RTRIM(ISNULL(w.Remark, N'')) AS Remark
      FROM dbo.WGHD w WITH (NOLOCK)
      LEFT JOIN dbo.EMDriver drv WITH (NOLOCK) ON drv.Id = w.EMDriverId
      LEFT JOIN dbo.EMCust c WITH (NOLOCK) ON c.CustID = w.CVID
      LEFT JOIN dbo.SOHD hso WITH (NOLOCK) ON hso.SOID = w.SPID${globalStartDate ? ' AND hso.DocuDate >= @globalStartDate' : ''}
      WHERE w.WGType = 'SO'
        AND RTRIM(w.Status) IN ('2', '3')
        ${globalStartDate ? 'AND w.DateReg >= @globalStartDate' : ''}
        AND (
          w.SPID IN (${ph})
          OR EXISTS (
            SELECT 1
            FROM dbo.WGDT d WITH (NOLOCK)
            WHERE d.WGHDId = w.Id
              AND d.SPID IN (${ph})
          )
        )
      ORDER BY w.DateIn ASC, w.Id ASC
    `, inputs);

    const rows = Array.isArray(res) ? res : (res?.recordset || []);
    for (const row of rows) {
      const wid = Number(row.Id);
      if (Number.isSafeInteger(wid) && wid > 0 && !headerMap.has(wid)) {
        headerMap.set(wid, row);
      }
    }
  }

  const headers = Array.from(headerMap.values()).sort((a, b) => {
    const aTime = String(a.DateInText || a.DateRegText || '');
    const bTime = String(b.DateInText || b.DateRegText || '');
    if (aTime !== bTime) return aTime < bTime ? -1 : 1;
    return Number(a.Id) - Number(b.Id);
  });

  if (!headers.length) return [];

  const itemsByWeighId = await loadItemsForWeighIds(
    headers.map(h => Number(h.Id)),
    { globalStartDate, queryFn }
  );

  const resolvedIsoStamp = isoStamp !== undefined ? isoStamp : await resolveWeighSlipIsoStamp({ getCatalogConfig });
  return headers.map(h => formatWeighSlipRows(h, itemsByWeighId.get(Number(h.Id)) || [], { isoStamp: resolvedIsoStamp }));
}

/**
 * Fetch a single weigh slip by WGHD.Id.
 */
async function fetchWeighSlipById(weighId, { globalStartDate = null, queryFn = defaultReadQuery, isoStamp, getCatalogConfig } = {}) {
  const id = Number(weighId);
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) return null;

  const inputs = { id: { type: sql.Int, value: id } };
  if (globalStartDate) {
    inputs.globalStartDate = { type: sql.Date, value: globalStartDate };
  }

  const res = await queryFn(`
    SELECT
      w.Id,
      RTRIM(ISNULL(w.MoveBill, '')) AS MoveBill,
      RTRIM(ISNULL(w.WGType, 'SO')) AS WGType,
      RTRIM(ISNULL(w.Status, '')) AS Status,
      w.CVID,
      RTRIM(ISNULL(w.CVCode, '')) AS CVCode,
      RTRIM(ISNULL(w.CVName, '')) AS CVName,
      RTRIM(ISNULL(c.CustCode, '')) AS CustCode,
      RTRIM(ISNULL(c.CustName, '')) AS CustName,
      RTRIM(ISNULL(w.CarNo, '')) AS CarNo,
      RTRIM(ISNULL(w.DocuNo, '')) AS DocuNo,
      w.SPID,
      RTRIM(ISNULL(hso.DocuNo, '')) AS HeaderSoDocuNo,
      w.EMDriverId,
      RTRIM(ISNULL(drv.FullName, '')) AS DriverName,
      RTRIM(ISNULL(drv.Address, '')) AS DriverAddress,
      RTRIM(ISNULL(drv.Tel, '')) AS DriverTel,
      CONVERT(VARCHAR(19), w.DateReg, 120) AS DateRegText,
      CONVERT(VARCHAR(19), w.DateIn, 120) AS DateInText,
      CONVERT(VARCHAR(19), w.DateOut, 120) AS DateOutText,
      w.WeightIn,
      w.WeightOut,
      w.WeightNet,
      w.TotalKasob,
      w.TotalTon,
      RTRIM(ISNULL(w.Remark, N'')) AS Remark
    FROM dbo.WGHD w WITH (NOLOCK)
    LEFT JOIN dbo.EMDriver drv WITH (NOLOCK) ON drv.Id = w.EMDriverId
    LEFT JOIN dbo.EMCust c WITH (NOLOCK) ON c.CustID = w.CVID
    LEFT JOIN dbo.SOHD hso WITH (NOLOCK) ON hso.SOID = w.SPID${globalStartDate ? ' AND hso.DocuDate >= @globalStartDate' : ''}
    WHERE w.Id = @id
      ${globalStartDate ? 'AND w.DateReg >= @globalStartDate' : ''}
  `, inputs);

  const rows = Array.isArray(res) ? res : (res?.recordset || []);
  const head = rows[0] || null;
  if (!head) return null;

  const resolvedIsoStamp = isoStamp !== undefined ? isoStamp : await resolveWeighSlipIsoStamp({ getCatalogConfig });
  const itemsByWeighId = await loadItemsForWeighIds([id], { globalStartDate, queryFn });
  return formatWeighSlipRows(head, itemsByWeighId.get(id) || [], { isoStamp: resolvedIsoStamp });
}

/**
 * Count distinct Truckscale weigh slips (dbo.WGHD Status 2/3, WGType='SO')
 * linked to any active order (SOID, ReservedSOID, or child 104) in a trip.
 * Strictly READ-ONLY (WITH (NOLOCK)).
 */
async function countTripWeighSlips(tripId, queryFn = defaultReadQuery, { globalStartDate = null } = {}) {
  const tid = Number(tripId);
  if (!Number.isSafeInteger(tid) || tid <= 0 || tid > 2147483647) return 0;

  const inputs = { id: { type: sql.Int, value: tid } };
  if (globalStartDate) {
    inputs.globalStartDate = { type: sql.Date, value: globalStartDate };
  }

  const safeSoidExpr = `CASE WHEN soe.SOID IS NOT NULL AND LTRIM(RTRIM(soe.SOID)) <> '' AND LTRIM(RTRIM(soe.SOID)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(soe.SOID))) <= 10 AND CONVERT(BIGINT, LTRIM(RTRIM(soe.SOID))) BETWEEN 1 AND 2147483647 THEN CONVERT(INT, LTRIM(RTRIM(soe.SOID))) ELSE NULL END`;

  const res = await queryFn(`
    SELECT COUNT(DISTINCT w.Id) AS SlipCount
    FROM dbo.WGHD w WITH (NOLOCK)
    WHERE w.WGType = 'SO'
      AND RTRIM(w.Status) IN ('2', '3')
      ${globalStartDate ? 'AND w.DateReg >= @globalStartDate' : ''}
      AND (
        w.SPID IN (
          SELECT ${safeSoidExpr}
          FROM wf.SalesOrderExt soe WITH (NOLOCK)
          JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = ${safeSoidExpr}
          WHERE soe.TripId = @id
            AND ISNULL(soe.IsDeleted, 0) = 0
            AND NOT (h.DocuType = 103 AND ISNULL(h.DocuStatus, '') = 'C')
          UNION
          SELECT o.ReservedSOID
          FROM wf.SalesOrder o WITH (NOLOCK)
          WHERE o.TripId = @id
            AND o.Status NOT IN ('CANCELLED', 'DELETED')
            AND o.ReservedSOID IS NOT NULL
          UNION
          SELECT s104.SOID
          FROM wf.SalesOrderExt soe WITH (NOLOCK)
          JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = ${safeSoidExpr} AND h.DocuType = 103
          JOIN dbo.SOHD s104 WITH (NOLOCK)
            ON s104.DocuType = 104
           AND ISNULL(s104.DocuStatus, '') <> 'C'
           AND s104.CustID = h.CustID
           AND s104.BrchID = h.BrchID
           AND s104.RefNo = COALESCE(NULLIF(RTRIM(h.AppvDocuNo), ''), h.DocuNo)
          WHERE soe.TripId = @id
            AND ISNULL(soe.IsDeleted, 0) = 0
            AND ISNULL(h.DocuStatus, '') <> 'C'
        )
        OR EXISTS (
          SELECT 1
          FROM dbo.WGDT d WITH (NOLOCK)
          WHERE d.WGHDId = w.Id
            AND d.SPID IN (
              SELECT ${safeSoidExpr}
              FROM wf.SalesOrderExt soe WITH (NOLOCK)
              JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = ${safeSoidExpr}
              WHERE soe.TripId = @id
                AND ISNULL(soe.IsDeleted, 0) = 0
                AND NOT (h.DocuType = 103 AND ISNULL(h.DocuStatus, '') = 'C')
              UNION
              SELECT o.ReservedSOID
              FROM wf.SalesOrder o WITH (NOLOCK)
              WHERE o.TripId = @id
                AND o.Status NOT IN ('CANCELLED', 'DELETED')
                AND o.ReservedSOID IS NOT NULL
              UNION
              SELECT s104.SOID
              FROM wf.SalesOrderExt soe WITH (NOLOCK)
              JOIN dbo.SOHD h WITH (NOLOCK) ON h.SOID = ${safeSoidExpr} AND h.DocuType = 103
              JOIN dbo.SOHD s104 WITH (NOLOCK)
                ON s104.DocuType = 104
               AND ISNULL(s104.DocuStatus, '') <> 'C'
               AND s104.CustID = h.CustID
               AND s104.BrchID = h.BrchID
               AND s104.RefNo = COALESCE(NULLIF(RTRIM(h.AppvDocuNo), ''), h.DocuNo)
              WHERE soe.TripId = @id
                AND ISNULL(soe.IsDeleted, 0) = 0
                AND ISNULL(h.DocuStatus, '') <> 'C'
            )
        )
      )
  `, inputs);

  const row = (Array.isArray(res) ? res[0] : res?.recordset?.[0]) || null;
  const count = Number(row?.SlipCount || 0);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

module.exports = {
  WEIGH_SLIP_REPORT_KEY,
  DEFAULT_ISO_STAMP,
  FORM_CODE,
  STO_CODE_LABELS,
  WGHD_STATUS_LABELS,
  formatIsoEffectiveDateBE,
  formatIsoFormCode,
  resolveWeighSlipIsoStamp,
  formatWeighSlipRows,
  fetchWeighSlipsBySoIds,
  fetchWeighSlipById,
  countTripWeighSlips,
};
