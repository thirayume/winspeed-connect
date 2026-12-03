'use strict';

const db = require('../db');

const SORT_SQL_MAP = Object.freeze({
  'docuDate:desc': 'hd.DocuDate DESC, hd.SOID DESC',
  'docuDate:asc': 'hd.DocuDate ASC, hd.SOID ASC',
  'soId:desc': 'hd.SOID DESC',
  'soId:asc': 'hd.SOID ASC',
  'docuNo:asc': 'hd.DocuNo ASC, hd.SOID DESC',
  'docuNo:desc': 'hd.DocuNo DESC, hd.SOID DESC',
});

function httpError(status, code, message) {
  return Object.assign(new Error(message || code), { status, code });
}

function escapeLike(str) {
  return String(str || '').replace(/[\\%_[\]]/g, ch => `[${ch}]`);
}

function formatDateOnly(val) {
  if (!val) return null;
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    return val.toISOString().slice(0, 10);
  }
  const s = String(val).trim();
  return s ? s.slice(0, 10) : null;
}

function toNumberOrNull(val) {
  if (val === undefined || val === null) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseDateParam(val, fieldName) {
  if (val === undefined || val === null || String(val).trim() === '') return null;
  const s = String(val).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw httpError(400, 'INVALID_DATE_FORMAT', `${fieldName} must be YYYY-MM-DD`);
  }
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
    throw httpError(400, 'INVALID_DATE_FORMAT', `${fieldName} is not a valid calendar date`);
  }
  return s;
}

function addDaysYmd(ymd, deltaDays) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function diffDaysYmd(fromYmd, toYmd) {
  const a = new Date(`${fromYmd}T00:00:00Z`).getTime();
  const b = new Date(`${toYmd}T00:00:00Z`).getTime();
  return Math.round((b - a) / 86400000);
}

function todayBangkokYmd() {
  const now = new Date(Date.now() + 7 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

function resolvePermittedDocuTypes(scopes, requestedDocuType) {
  const granted = Array.isArray(scopes) ? scopes : [];
  const allow103 = granted.includes('orders:103:read');
  const allow104 = granted.includes('orders:104:read');

  if (requestedDocuType !== undefined && requestedDocuType !== null && String(requestedDocuType).trim() !== '') {
    const parts = String(requestedDocuType)
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    const parsed = [];
    for (const p of parts) {
      const num = Number(p);
      if (num !== 103 && num !== 104) {
        throw httpError(400, 'INVALID_DOCU_TYPE', 'docuType must be 103, 104, or 103,104');
      }
      if ((num === 103 && !allow103) || (num === 104 && !allow104)) {
        throw httpError(403, 'INSUFFICIENT_SCOPE', `Missing scope orders:${num}:read`);
      }
      if (!parsed.includes(num)) parsed.push(num);
    }
    if (parsed.length === 0) throw httpError(400, 'INVALID_DOCU_TYPE', 'docuType is empty');
    return parsed;
  }

  const defaults = [];
  if (allow103) defaults.push(103);
  if (allow104) defaults.push(104);
  if (defaults.length === 0) {
    throw httpError(403, 'INSUFFICIENT_SCOPE', 'Key lacks orders:103:read or orders:104:read scope');
  }
  return defaults;
}

function resolveDateWindow(params, apiClient) {
  const maxRange = Math.min(Math.max(Number(apiClient?.maxDateRangeDays || 90), 1), 366);
  const minDocuDate = apiClient?.minDocuDate ? formatDateOnly(apiClient.minDocuDate) : null;
  let from = parseDateParam(params.docuDateFrom, 'docuDateFrom');
  let to = parseDateParam(params.docuDateTo, 'docuDateTo');
  const hasDocuNo = Boolean(String(params.docuNo || '').trim());

  if (!from && !to && !hasDocuNo) {
    const today = todayBangkokYmd();
    to = today;
    from = addDaysYmd(today, -Math.min(30, maxRange - 1));
  } else if (from && !to) {
    to = addDaysYmd(from, maxRange - 1);
    const today = todayBangkokYmd();
    if (to > today) to = today;
    if (to < from) to = from;
  } else if (!from && to) {
    from = addDaysYmd(to, -Math.min(30, maxRange - 1));
  }

  if (from && to) {
    if (from > to) {
      throw httpError(400, 'INVALID_DATE_RANGE', 'docuDateFrom cannot be later than docuDateTo');
    }
    if (diffDaysYmd(from, to) > maxRange) {
      throw httpError(400, 'DATE_RANGE_EXCEEDED', `Date range cannot exceed ${maxRange} days`);
    }
  }

  if (minDocuDate && from && from < minDocuDate) {
    from = minDocuDate;
    if (to && to < from) {
      return { from, to, minDocuDate, emptyByMinDate: true };
    }
  }
  return { from, to, minDocuDate, emptyByMinDate: false };
}

function formatOrderLine(row, { includeAmounts = false } = {}) {
  const out = {
    lineNo: Number(row.ListNo),
    goodId: row.GoodID != null ? Number(row.GoodID) : null,
    goodCode: row.GoodCode ? String(row.GoodCode).trim() : null,
    goodName: row.GoodName ? String(row.GoodName).trim() : null,
    qtyTon: toNumberOrNull(row.GoodQty2) ?? 0,
    qtyBag: toNumberOrNull(row.GoodQty1) ?? 0,
    isFree: String(row.FreeFlag || '').trim().toUpperCase() === 'Y',
  };
  if (includeAmounts) {
    out.pricePerTon = toNumberOrNull(row.GoodPrice2) ?? 0;
    out.lineAmount = toNumberOrNull(row.GoodAmnt) ?? 0;
  }
  return out;
}

function formatOrderHeader(row, { includeAmounts = false, lines = undefined } = {}) {
  const docuType = Number(row.DocuType);
  const out = {
    soId: Number(row.SOID),
    docuType,
    docuTypeName: docuType === 103 ? 'BOOKING' : docuType === 104 ? 'SALES_ORDER' : String(docuType),
    docuNo: row.DocuNo ? String(row.DocuNo).trim() : null,
    wfRef: row.WfRef ? String(row.WfRef).trim() : null,
    docuDate: formatDateOnly(row.DocuDate),
    docuStatus: row.DocuStatus ? String(row.DocuStatus).trim() : 'N',
    appvFlag: row.AppvFlag ? String(row.AppvFlag).trim() : null,
    appvDocuNo: row.AppvDocuNo ? String(row.AppvDocuNo).trim() : null,
    custId: row.CustID != null ? Number(row.CustID) : null,
    custCode: row.CustCode ? String(row.CustCode).trim() : null,
    custName: row.CustName ? String(row.CustName).trim() : null,
    truckPlate: row.TransRegistration ? String(row.TransRegistration).trim() : null,
    deliveryDate: formatDateOnly(row.DeliveryDate),
    refSoId: row.RefSOID != null ? Number(row.RefSOID) : null,
    refNo: row.RefNo ? String(row.RefNo).trim() : null,
    totalQtyTon: toNumberOrNull(row.TotalQtyTon) ?? 0,
    totalQtyBag: toNumberOrNull(row.TotalQtyBag) ?? 0,
    remark: row.Remark ? String(row.Remark).trim() : null,
  };
  if (includeAmounts) {
    out.sumGoodAmount = toNumberOrNull(row.SumGoodAmnt) ?? 0;
    out.billAfterDiscountAmount = toNumberOrNull(row.BillAftrDiscAmnt) ?? 0;
    out.vatAmount = toNumberOrNull(row.VatAmnt) ?? 0;
    out.netAmount = toNumberOrNull(row.NetAmnt) ?? 0;
  }
  if (lines !== undefined) {
    out.lines = lines;
  }
  return out;
}

async function fetchLinesBySoIds(soIds, { includeAmounts = false, queryFn = db.query } = {}) {
  const cleanIds = [...new Set((soIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (cleanIds.length === 0) return new Map();

  const inputs = {};
  const placeholders = cleanIds.map((id, idx) => {
    const key = `soid_${idx}`;
    inputs[key] = { type: db.sql.Int, value: id };
    return `@${key}`;
  });

  const rows = await queryFn(
    `SELECT
       dt.SOID,
       dt.ListNo,
       dt.GoodID,
       RTRIM(ISNULL(g.GoodCode, CAST(dt.GoodID AS NVARCHAR(50)))) AS GoodCode,
       COALESCE(NULLIF(LTRIM(RTRIM(dt.GoodName)), N''), g.GoodName) AS GoodName,
       CAST(ISNULL(dt.GoodQty2, 0) AS DECIMAL(18,3)) AS GoodQty2,
       CAST(ISNULL(dt.GoodQty1, 0) AS DECIMAL(18,3)) AS GoodQty1,
       CAST(ISNULL(dt.GoodPrice2, 0) AS DECIMAL(18,2)) AS GoodPrice2,
       CAST(ISNULL(dt.GoodAmnt, 0) AS DECIMAL(18,2)) AS GoodAmnt,
       dt.FreeFlag
     FROM dbo.SODT dt WITH (NOLOCK)
     LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = dt.GoodID
     WHERE dt.SOID IN (${placeholders.join(', ')})
     ORDER BY dt.SOID ASC, dt.ListNo ASC`,
    inputs
  );

  const grouped = new Map();
  for (const row of rows || []) {
    const id = Number(row.SOID);
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id).push(formatOrderLine(row, { includeAmounts }));
  }
  return grouped;
}

function buildOrderHeaderSelectSql() {
  return `
    SELECT
      hd.SOID,
      hd.DocuType,
      RTRIM(hd.DocuNo) AS DocuNo,
      ext.WfRef,
      hd.DocuDate,
      ISNULL(NULLIF(LTRIM(RTRIM(hd.DocuStatus)), ''), 'N') AS DocuStatus,
      NULLIF(LTRIM(RTRIM(hd.AppvFlag)), '') AS AppvFlag,
      NULLIF(LTRIM(RTRIM(hd.AppvDocuNo)), '') AS AppvDocuNo,
      hd.CustID,
      RTRIM(c.CustCode) AS CustCode,
      COALESCE(NULLIF(LTRIM(RTRIM(c.CustName)), N''), LTRIM(RTRIM(hd.CustName))) AS CustName,
      NULLIF(LTRIM(RTRIM(hd.TransRegistration)), N'') AS TransRegistration,
      ext.DeliveryDate,
      (SELECT TOP 1 d.RefSOID FROM dbo.SODT d WITH (NOLOCK) WHERE d.SOID = hd.SOID AND d.RefSOID IS NOT NULL ORDER BY d.ListNo ASC) AS RefSOID,
      NULLIF(LTRIM(RTRIM(hd.RefNo)), N'') AS RefNo,
      ISNULL((SELECT SUM(ISNULL(d.GoodQty2, 0)) FROM dbo.SODT d WITH (NOLOCK) WHERE d.SOID = hd.SOID), 0) AS TotalQtyTon,
      ISNULL((SELECT SUM(ISNULL(d.GoodQty1, 0)) FROM dbo.SODT d WITH (NOLOCK) WHERE d.SOID = hd.SOID), 0) AS TotalQtyBag,
      NULLIF(LTRIM(RTRIM(hd.Remark)), N'') AS Remark,
      CAST(ISNULL(hd.SumGoodAmnt, 0) AS DECIMAL(18,2)) AS SumGoodAmnt,
      CAST(ISNULL(hd.BillAftrDiscAmnt, 0) AS DECIMAL(18,2)) AS BillAftrDiscAmnt,
      CAST(ISNULL(hd.VatAmnt, 0) AS DECIMAL(18,2)) AS VatAmnt,
      CAST(ISNULL(hd.NetAmnt, 0) AS DECIMAL(18,2)) AS NetAmnt`;
}

async function listOrders(params = {}, apiClient, { queryFn = db.query } = {}) {
  const scopes = Array.isArray(apiClient?.scopes) ? apiClient.scopes : [];
  const docuTypes = resolvePermittedDocuTypes(scopes, params.docuType);
  const includeLines = String(params.includeLines || '').toLowerCase() === 'true' || params.includeLines === '1';
  if (includeLines && !scopes.includes('orders:lines:read')) {
    throw httpError(403, 'INSUFFICIENT_SCOPE', 'Missing scope orders:lines:read to request includeLines=true');
  }
  const includeAmounts = scopes.includes('orders:amounts:read');
  const includeCancelledScope = scopes.includes('orders:cancelled:read');

  const page = params.page === undefined || params.page === '' ? 1 : Number(params.page);
  if (!Number.isInteger(page) || page < 1) {
    throw httpError(400, 'INVALID_PAGE', 'page must be an integer >= 1');
  }

  const keyMaxPage = Math.min(Math.max(Number(apiClient?.maxPageSize || 100), 1), 100);
  const effectiveMaxLimit = includeLines ? Math.min(keyMaxPage, 25) : keyMaxPage;
  const defaultLimit = Math.min(20, effectiveMaxLimit);
  const limit = params.limit === undefined || params.limit === '' ? defaultLimit : Number(params.limit);
  if (!Number.isInteger(limit) || limit < 1) {
    throw httpError(400, 'INVALID_LIMIT', 'limit must be a positive integer');
  }
  if (limit > effectiveMaxLimit) {
    throw httpError(
      400,
      'LIMIT_EXCEEDED',
      `limit cannot exceed ${effectiveMaxLimit}${includeLines ? ' when includeLines=true' : ''}`
    );
  }

  const sortKey = String(params.sort || 'docuDate:desc').trim();
  const orderBySql = SORT_SQL_MAP[sortKey];
  if (!orderBySql) {
    throw httpError(400, 'INVALID_SORT', `Unsupported sort parameter. Allowed: ${Object.keys(SORT_SQL_MAP).join(', ')}`);
  }

  const dateWindow = resolveDateWindow(params, apiClient);
  if (dateWindow.emptyByMinDate) {
    return {
      data: [],
      pagination: { page, limit, total: 0, totalPages: 0 },
    };
  }

  const whereClauses = [
    `hd.DocuType IN (${docuTypes.join(', ')})`,
    'ISNULL(ext.IsDeleted, 0) = 0',
  ];
  const inputs = {};

  const statusFilter = String(params.status || '').trim().toUpperCase();
  if (statusFilter === 'CANCELLED') {
    if (!includeCancelledScope) {
      throw httpError(403, 'INSUFFICIENT_SCOPE', 'Missing scope orders:cancelled:read');
    }
    whereClauses.push("hd.DocuStatus = 'C'");
  } else if (statusFilter === 'ACTIVE') {
    whereClauses.push("ISNULL(hd.DocuStatus, '') <> 'C'");
  } else if (statusFilter === 'APPROVED') {
    whereClauses.push("ISNULL(hd.DocuStatus, '') <> 'C'");
    whereClauses.push("(hd.AppvFlag = 'Y' OR NULLIF(LTRIM(RTRIM(ISNULL(hd.AppvDocuNo, ''))), '') IS NOT NULL)");
  } else if (statusFilter === 'PENDING') {
    whereClauses.push("ISNULL(hd.DocuStatus, '') <> 'C'");
    whereClauses.push("ISNULL(hd.AppvFlag, 'N') <> 'Y'");
    whereClauses.push("NULLIF(LTRIM(RTRIM(ISNULL(hd.AppvDocuNo, ''))), '') IS NULL");
  } else if (statusFilter !== '') {
    throw httpError(400, 'INVALID_STATUS', 'status must be ACTIVE, APPROVED, PENDING, or CANCELLED');
  } else if (!includeCancelledScope) {
    whereClauses.push("ISNULL(hd.DocuStatus, '') <> 'C'");
  }

  if (dateWindow.from) {
    whereClauses.push('hd.DocuDate >= CONVERT(datetime, @docuDateFrom, 120)');
    inputs.docuDateFrom = { type: db.sql.VarChar(10), value: dateWindow.from };
  }
  if (dateWindow.to) {
    whereClauses.push('hd.DocuDate < DATEADD(day, 1, CONVERT(datetime, @docuDateTo, 120))');
    inputs.docuDateTo = { type: db.sql.VarChar(10), value: dateWindow.to };
  }
  if (dateWindow.minDocuDate) {
    whereClauses.push('hd.DocuDate >= CONVERT(datetime, @minDocuDate, 120)');
    inputs.minDocuDate = { type: db.sql.VarChar(10), value: dateWindow.minDocuDate };
  }

  if (params.docuNo !== undefined && String(params.docuNo).trim() !== '') {
    const cleanDocuNo = String(params.docuNo).trim();
    if (cleanDocuNo.length > 60) throw httpError(400, 'INVALID_DOCU_NO', 'docuNo is too long');
    whereClauses.push('RTRIM(hd.DocuNo) LIKE @docuNoPrefix');
    inputs.docuNoPrefix = { type: db.sql.NVarChar(80), value: `${escapeLike(cleanDocuNo)}%` };
  }

  if (params.custId !== undefined && String(params.custId).trim() !== '') {
    const custId = Number(params.custId);
    if (!Number.isInteger(custId) || custId <= 0) throw httpError(400, 'INVALID_CUST_ID', 'custId must be a positive integer');
    whereClauses.push('hd.CustID = @custId');
    inputs.custId = { type: db.sql.Int, value: custId };
  }

  if (params.custCode !== undefined && String(params.custCode).trim() !== '') {
    const custCode = String(params.custCode).trim();
    if (custCode.length > 50) throw httpError(400, 'INVALID_CUST_CODE', 'custCode is too long');
    whereClauses.push('RTRIM(c.CustCode) = @custCode');
    inputs.custCode = { type: db.sql.NVarChar(50), value: custCode };
  }

  if (params.truckPlate !== undefined && String(params.truckPlate).trim() !== '') {
    const plate = String(params.truckPlate).trim();
    if (plate.length > 50) throw httpError(400, 'INVALID_TRUCK_PLATE', 'truckPlate is too long');
    whereClauses.push('hd.TransRegistration LIKE @truckPlateLike');
    inputs.truckPlateLike = { type: db.sql.NVarChar(80), value: `%${escapeLike(plate)}%` };
  }

  if (params.refSoId !== undefined && String(params.refSoId).trim() !== '') {
    const refSoId = Number(params.refSoId);
    if (!Number.isInteger(refSoId) || refSoId <= 0) throw httpError(400, 'INVALID_REF_SO_ID', 'refSoId must be a positive integer');
    whereClauses.push('EXISTS (SELECT 1 FROM dbo.SODT dref WITH (NOLOCK) WHERE dref.SOID = hd.SOID AND dref.RefSOID = @refSoId)');
    inputs.refSoId = { type: db.sql.Int, value: refSoId };
  }

  const startRow = ((page - 1) * limit) + 1;
  const endRow = page * limit;
  inputs.startRow = { type: db.sql.Int, value: startRow };
  inputs.endRow = { type: db.sql.Int, value: endRow };

  const fromWhereSql = `
    FROM dbo.SOHD hd WITH (NOLOCK)
    LEFT JOIN dbo.EMCust c WITH (NOLOCK) ON c.CustID = hd.CustID
    LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = CONVERT(VARCHAR(50), hd.SOID)
    WHERE ${whereClauses.join(' AND ')}`;

  const listSql = `
    WITH Ranked AS (
      SELECT
        hd.SOID,
        ROW_NUMBER() OVER (ORDER BY ${orderBySql}) AS _rn,
        COUNT_BIG(*) OVER () AS _total
      ${fromWhereSql}
    )
    ${buildOrderHeaderSelectSql()},
      r._total AS TotalCount
    FROM Ranked r
    JOIN dbo.SOHD hd WITH (NOLOCK) ON hd.SOID = r.SOID
    LEFT JOIN dbo.EMCust c WITH (NOLOCK) ON c.CustID = hd.CustID
    LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = CONVERT(VARCHAR(50), hd.SOID)
    WHERE r._rn BETWEEN @startRow AND @endRow
    ORDER BY r._rn ASC
    OPTION (RECOMPILE)`;

  const rows = await queryFn(listSql, inputs);
  let total = Number(rows?.[0]?.TotalCount || 0);

  if ((!rows || rows.length === 0) && page > 1) {
    const countRows = await queryFn(
      `SELECT COUNT_BIG(*) AS TotalCount ${fromWhereSql} OPTION (RECOMPILE)`,
      inputs
    );
    total = Number(countRows?.[0]?.TotalCount || 0);
  }

  let linesMap = new Map();
  if (includeLines && rows && rows.length > 0) {
    linesMap = await fetchLinesBySoIds(rows.map(r => r.SOID), { includeAmounts, queryFn });
  }

  const data = (rows || []).map(row => formatOrderHeader(row, {
    includeAmounts,
    lines: includeLines ? (linesMap.get(Number(row.SOID)) || []) : undefined,
  }));

  return {
    data,
    pagination: {
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    },
  };
}

async function getSingleOrder(whereSql, inputs, apiClient, { queryFn = db.query } = {}) {
  const scopes = Array.isArray(apiClient?.scopes) ? apiClient.scopes : [];
  const includeLines = scopes.includes('orders:lines:read');
  const includeAmounts = scopes.includes('orders:amounts:read');
  const includeCancelled = scopes.includes('orders:cancelled:read');
  const minDocuDate = apiClient?.minDocuDate ? formatDateOnly(apiClient.minDocuDate) : null;

  const extraClauses = ['ISNULL(ext.IsDeleted, 0) = 0'];
  const boundInputs = { ...inputs };
  if (minDocuDate) {
    extraClauses.push('hd.DocuDate >= CONVERT(datetime, @minDocuDate, 120)');
    boundInputs.minDocuDate = { type: db.sql.VarChar(10), value: minDocuDate };
  }

  const rows = await queryFn(
    `${buildOrderHeaderSelectSql().replace('SELECT', 'SELECT TOP 1')}
     FROM dbo.SOHD hd WITH (NOLOCK)
     LEFT JOIN dbo.EMCust c WITH (NOLOCK) ON c.CustID = hd.CustID
     LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = CONVERT(VARCHAR(50), hd.SOID)
     WHERE hd.DocuType IN (103, 104)
       AND ${whereSql}
       AND ${extraClauses.join(' AND ')}
     ORDER BY hd.SOID DESC
     OPTION (RECOMPILE)`,
    boundInputs
  );

  const row = rows?.[0];
  if (!row) {
    throw httpError(404, 'ORDER_NOT_FOUND', 'Order document not found');
  }

  const docuType = Number(row.DocuType);
  if ((docuType === 103 && !scopes.includes('orders:103:read')) ||
      (docuType === 104 && !scopes.includes('orders:104:read'))) {
    throw httpError(403, 'INSUFFICIENT_SCOPE', `Missing scope orders:${docuType}:read`);
  }
  if (String(row.DocuStatus || '').trim() === 'C' && !includeCancelled) {
    throw httpError(403, 'INSUFFICIENT_SCOPE', 'Missing scope orders:cancelled:read for cancelled document');
  }

  let lines;
  if (includeLines) {
    const linesMap = await fetchLinesBySoIds([row.SOID], { includeAmounts, queryFn });
    lines = linesMap.get(Number(row.SOID)) || [];
  }

  return formatOrderHeader(row, { includeAmounts, lines });
}

async function getOrderBySoid(soidParam, apiClient, opts = {}) {
  const soid = Number(soidParam);
  if (!Number.isInteger(soid) || soid <= 0) {
    throw httpError(400, 'INVALID_SOID', 'soid must be a positive integer');
  }
  return getSingleOrder(
    'hd.SOID = @soid',
    { soid: { type: db.sql.Int, value: soid } },
    apiClient,
    opts
  );
}

async function getOrderByDocuNo(docuNoParam, query = {}, apiClient, opts = {}) {
  const docuNo = String(docuNoParam || '').trim();
  if (!docuNo || docuNo.length > 60) {
    throw httpError(400, 'INVALID_DOCU_NO', 'docuNo must be 1..60 characters');
  }
  const scopes = Array.isArray(apiClient?.scopes) ? apiClient.scopes : [];
  const docuTypes = resolvePermittedDocuTypes(scopes, query.docuType);
  return getSingleOrder(
    `RTRIM(hd.DocuNo) = @docuNo AND hd.DocuType IN (${docuTypes.join(', ')})`,
    { docuNo: { type: db.sql.NVarChar(60), value: docuNo } },
    apiClient,
    opts
  );
}

module.exports = {
  SORT_SQL_MAP,
  resolvePermittedDocuTypes,
  resolveDateWindow,
  formatOrderHeader,
  formatOrderLine,
  listOrders,
  getOrderBySoid,
  getOrderByDocuNo,
};
