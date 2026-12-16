/**
 * quotation.js - wf.Quotation + native WINSpeed Sale Quotation.
 *
 * Native WINSpeed mapping verified from local documents:
 *   QU6907-00001 = dbo.SOHD/SODT DocuType 102, AppvFlag W, DocuStatus N
 *   QU6907-00002 = dbo.SOHD/SODT DocuType 102, AppvFlag Y, DocuStatus Y
 *   QC69-00002   = dbo.SOHD/SODT DocuType 113, RefNo = QU6907-00002
 */
const router = require('express').Router();
const { sql, wfQuery, wfTransaction, pools, getTarget } = require('../db');
const { requireAuth, requireRole, requireCapability } = require('../middleware/auth');
const { getVisibleScope, scopeFilter, inScope, ENTER_FOR_OTHERS_ROLES } = require('../services/visible-scope');
const { resolveCustomerBillPrefix } = require('../services/customer-bill-type');
const { broadcast } = require('../services/socket');
const { advanceRunCounter, RUN_CODE_BY_DOC_KIND } = require('../services/winspeed-counter');
const { toBangkokDateString } = require('../services/coupon-settlement-matcher');
const { getSettingValue, logChangeEvent } = require('../services/policy-contract');
const { businessIds } = require('../services/business-identity');
const { currentActorId, hasColumn } = require('../services/request-context');
const { resolveTraceStamp, resolveActorIfDifferent } = require('../services/record-trace');
const { hasAttributionColumns, resolveSalesAttribution, logSalesAttribution } = require('../services/sales-attribution');
const { resolveAuthoritativePrice } = require('../services/price-authority');
const { assertPricesAboveCost, assertPriceBookLinesSellable, evaluateSellingPriceFloor } = require('../services/cost-authority');

const MAE_PUI_GOOD_GROUP_ID = 1004;

async function ensureQuotationAuditIdentity(user) {
  const ids = businessIds(user);
  if (!ids.actor || !ids.effective) throw Object.assign(new Error('ไม่สามารถยืนยันตัวตนผู้บันทึกได้'), { statusCode: 401 });
  if (ids.actor !== ids.effective && (currentActorId() !== ids.actor || !await hasColumn(wfQuery, 'wf.ChangeEvent', 'ActorUserId'))) {
    throw Object.assign(new Error('ไม่สามารถบันทึกตัวตนผู้ทำรายการแทนได้'), { statusCode: 503 });
  }
  return ids;
}

async function auditQuotation(tx, req, id, action, before, after) {
  const ids = await ensureQuotationAuditIdentity(req.user);
  await logChangeEvent(tx, { entityType: 'QUOTATION', entityId: String(id), action,
    beforeJson: before, afterJson: after, userId: ids.effective, ipAddress: req.ip });
}

function isMaePuiGroup(row) {
  if (!row) return false;
  const gid = Number(row.GoodGroupID ?? row.goodGroupId ?? 0);
  const gname = String(row.GoodGroupName ?? row.goodGroupName ?? '');
  return gid === MAE_PUI_GOOD_GROUP_ID || gname.includes('แม่ปุ๋ย');
}

function addBangkokDaysDateStr(baseDateStr, days) {
  const d = new Date(String(baseDateStr).slice(0, 10) + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + Number(days));
  return d.toISOString().slice(0, 10);
}

async function getMaePuiMaxValidDays() {
  try {
    const n = Number(await getSettingValue('QUOTATION_MAE_PUI_MAX_VALID_DAYS'));
    return Number.isInteger(n) && n >= 1 ? n : 3;
  } catch {
    return 3;
  }
}

async function inspectMaePuiGoods(lines) {
  const activeLines = (lines || []).filter(l => !(l.isGiveaway || l.IsGiveaway));
  const intIds = [...new Set(
    activeLines
      .map(l => String(l.goodId ?? l.GoodId ?? '').trim())
      .filter(v => /^\d+$/.test(v))
      .map(Number)
  )];
  const codes = [...new Set(
    activeLines
      .map(l => String(l.goodCode ?? l.GoodCode ?? '').trim())
      .filter(Boolean)
  )];
  if (!intIds.length && !codes.length) {
    return { hasMaePui: false, groupByGoodKey: new Map(), maePuiGoods: [] };
  }
  const inputs = {};
  const conds = [];
  if (intIds.length) {
    const ph = intIds.map((id, idx) => { inputs[`gid${idx}`] = { type: sql.Int, value: id }; return `@gid${idx}`; });
    conds.push(`g.GoodID IN (${ph.join(',')})`);
  }
  if (codes.length) {
    const ph = codes.map((c, idx) => { inputs[`gc${idx}`] = { type: sql.NVarChar(50), value: c }; return `@gc${idx}`; });
    conds.push(`g.GoodCode IN (${ph.join(',')})`);
  }
  const r = await wfQuery(`
    SELECT g.GoodID, g.GoodCode, g.GoodName1, g.GoodGroupID, gg.GoodGroupName
    FROM dbo.EMGood g WITH (NOLOCK)
    LEFT JOIN dbo.EMGoodGroup gg WITH (NOLOCK) ON gg.GoodGroupID = g.GoodGroupID
    WHERE ${conds.join(' OR ')}
  `, inputs);
  const rows = r.recordset || [];
  const groupByGoodKey = new Map();
  const maePuiGoods = [];
  for (const row of rows) {
    const info = {
      goodId: String(row.GoodID),
      goodCode: row.GoodCode || '',
      goodName: row.GoodName1 || '',
      goodGroupId: row.GoodGroupID != null ? Number(row.GoodGroupID) : null,
      goodGroupName: row.GoodGroupName || null,
      isMaePui: isMaePuiGroup(row),
    };
    groupByGoodKey.set(info.goodId, info);
    if (info.goodCode) groupByGoodKey.set(`code:${info.goodCode}`, info);
    if (info.isMaePui) maePuiGoods.push(info);
  }
  return {
    hasMaePui: maePuiGoods.length > 0,
    groupByGoodKey,
    maePuiGoods,
  };
}

function enrichLinesWithGroupInfo(lines, groupByGoodKey) {
  return (lines || []).map(l => {
    const keyId = String(l.GoodId ?? l.goodId ?? '').trim();
    const keyCode = String(l.GoodCode ?? l.goodCode ?? '').trim();
    const info = groupByGoodKey.get(keyId) || (keyCode ? groupByGoodKey.get(`code:${keyCode}`) : null);
    return {
      ...l,
      GoodGroupID: info?.goodGroupId ?? l.GoodGroupID ?? null,
      GoodGroupName: info?.goodGroupName ?? l.GoodGroupName ?? null,
      IsMaePui: info ? info.isMaePui : Boolean(l.IsMaePui),
    };
  });
}

router.use(requireAuth);

async function hasQuoteSourceTable() {
  const r = await wfQuery(`SELECT CASE WHEN OBJECT_ID('wf.QuotationSourceSO', 'U') IS NULL THEN 0 ELSE 1 END AS HasTable`);
  return Number(r.recordset?.[0]?.HasTable || 0) === 1;
}

async function hasQuoteLineGiveawayColumn() {
  const r = await wfQuery(`SELECT CASE WHEN COL_LENGTH('wf.QuotationLine', 'IsGiveaway') IS NULL THEN 0 ELSE 1 END AS HasColumn`);
  return Number(r.recordset?.[0]?.HasColumn || 0) === 1;
}

async function hasQuoteSoPrefixColumn() {
  const r = await wfQuery(`SELECT CASE WHEN COL_LENGTH('wf.Quotation', 'SoPrefix') IS NULL THEN 0 ELSE 1 END AS HasColumn`);
  return Number(r.recordset?.[0]?.HasColumn || 0) === 1;
}

async function lookupCustomerBillType(queryFn, custId) {
  const raw = String(custId || '').trim();
  if (!/^\d+$/.test(raw)) {
    return { CustTypeID: null, CustTypeCode: null, CustTypeName: null, DefaultBillPrefix: null };
  }
  try {
    const r = await queryFn(`
      SELECT c.CustTypeID, ct.CustTypeCode, ct.CustTypeName
      FROM dbo.EMCust c WITH (NOLOCK)
      LEFT JOIN dbo.EMCustType ct WITH (NOLOCK) ON ct.CustTypeID = c.CustTypeID
      WHERE c.CustID = @cid
    `, { cid: { type: sql.Int, value: Number(raw) } });
    const row = r?.recordset?.[0] || null;
    if (!row) return { CustTypeID: null, CustTypeCode: null, CustTypeName: null, DefaultBillPrefix: null };
    return {
      CustTypeID: row.CustTypeID ?? null,
      CustTypeCode: row.CustTypeCode ?? null,
      CustTypeName: row.CustTypeName ?? null,
      DefaultBillPrefix: resolveCustomerBillPrefix(row),
    };
  } catch {
    return { CustTypeID: null, CustTypeCode: null, CustTypeName: null, DefaultBillPrefix: null };
  }
}

async function getNativeQuotationReadiness() {
  const target = getTarget();
  const r = await wfQuery(`
    SELECT
      CASE WHEN OBJECT_ID('dbo.SOHD', 'U') IS NOT NULL
             AND OBJECT_ID('dbo.SODT', 'U') IS NOT NULL
             AND OBJECT_ID('dbo.SOHDRemark', 'U') IS NOT NULL
           THEN 1 ELSE 0 END AS HasNativeTables,
      CASE WHEN COL_LENGTH('wf.Quotation', 'WinspeedQuoteSOID') IS NOT NULL
             AND COL_LENGTH('wf.Quotation', 'WinspeedQuoteNo') IS NOT NULL
             AND COL_LENGTH('wf.Quotation', 'WinspeedQuoteSyncedAt') IS NOT NULL
             AND COL_LENGTH('wf.Quotation', 'WinspeedConfirmSOID') IS NOT NULL
             AND COL_LENGTH('wf.Quotation', 'WinspeedConfirmNo') IS NOT NULL
             AND COL_LENGTH('wf.Quotation', 'WinspeedConfirmSyncedAt') IS NOT NULL
           THEN 1 ELSE 0 END AS HasLinkColumns
  `);
  const row = r.recordset?.[0] || {};
  const value = {
    target,
    hasNativeTables: Number(row.HasNativeTables || 0) === 1,
    hasLinkColumns: Number(row.HasLinkColumns || 0) === 1,
  };
  return value;
}

async function assertNativeQuotationReady() {
  const ready = await getNativeQuotationReadiness();
  if (!ready.hasNativeTables) {
    const err = new Error(`ไม่พบตาราง WINSpeed Sale Quotation ใน DB ${ready.target}: dbo.SOHD/SODT/SOHDRemark`);
    err.statusCode = 400;
    throw err;
  }
  if (!ready.hasLinkColumns) {
    const err = new Error(`ยังไม่ได้ apply migration 044_winspeed_native_quotation_link.sql ใน DB ${ready.target}`);
    err.statusCode = 400;
    throw err;
  }
}

// A date-only value at UTC midnight so sql.Date stores exactly that day. The business day is Bangkok's:
// before 07:00 local time UTC is still on the previous day, which made "+45 days" one day short (UAT SO-21).
function normalizeValidUntil(validUntil, validDays, { defaultDays = 15, strictValidDays = false } = {}) {
  if (validUntil) {
    const raw = String(validUntil).slice(0, 10);
    const d = new Date(raw + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) {
      const err = new Error('รูปแบบวันยืนราคาไม่ถูกต้อง');
      err.statusCode = 400;
      throw err;
    }
    return d;
  }
  const allowed = [7, 15, 20, 30, 45];
  let days = defaultDays;
  if (validDays !== undefined && validDays !== null && String(validDays).trim() !== '') {
    const n = Number(validDays);
    if (strictValidDays) {
      if (!Number.isInteger(n) || n < 1) {
        const err = new Error('จำนวนวันยืนราคาต้องเป็นจำนวนเต็มบวก');
        err.statusCode = 400;
        throw err;
      }
      days = n;
    } else if (allowed.includes(n) || (Number.isInteger(n) && n >= 1 && n <= 90)) {
      days = n;
    }
  }
  const d = new Date(toBangkokDateString(new Date()) + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

function assertMaePuiValidityAllowed({ hasMaePui, validUntilDate, requestedValidDays, maxDays, todayStr }) {
  const today = todayStr || toBangkokDateString(new Date());
  const vuStr = validUntilDate.toISOString().slice(0, 10);
  if (vuStr < today) {
    const err = new Error('วันยืนราคาต้องไม่ก่อนวันนี้');
    err.statusCode = 400;
    throw err;
  }
  if (!hasMaePui) return;
  const maxAllowedStr = addBangkokDaysDateStr(today, maxDays);
  const reqDaysNum = requestedValidDays !== undefined && requestedValidDays !== null && String(requestedValidDays).trim() !== ''
    ? Number(requestedValidDays)
    : null;
  if (vuStr > maxAllowedStr || (reqDaysNum !== null && reqDaysNum > maxDays)) {
    const err = new Error(
      `ใบเสนอราคาที่มีสินค้ากลุ่ม "แม่ปุ๋ย" ยืนราคาและขอขยายเวลาได้สูงสุดครั้งละ ${maxDays} วันเท่านั้น (ไม่เกินวันที่ ${maxAllowedStr})`
    );
    err.statusCode = 400;
    err.code = 'MAE_PUI_MAX_VALIDITY_EXCEEDED';
    throw err;
  }
}

router.assertMaePuiValidityForTest = assertMaePuiValidityAllowed;
router.normalizeValidUntilForTest = normalizeValidUntil;
router.isMaePuiGroupForTest = isMaePuiGroup;

/** an open quotation past its validity, on the Bangkok business date */
function isPastValidity(q) {
  if (!q?.ValidUntil || !['DRAFT', 'SENT', 'ACCEPTED'].includes(q.Status)) return false;
  return String(new Date(q.ValidUntil).toISOString()).slice(0, 10) < toBangkokDateString(new Date());
}
router.isPastValidityForTest = isPastValidity;

function addIds(request, ids) {
  const names = [];
  ids.forEach((id, idx) => {
    const name = `id${idx}`;
    names.push(`@${name}`);
    request.input(name, sql.Int, Number(id));
  });
  return names.join(',');
}

function addTextValues(request, values, prefix = 'txt') {
  const names = [];
  values.forEach((value, idx) => {
    const name = `${prefix}${idx}`;
    names.push(`@${name}`);
    request.input(name, sql.NVarChar(100), String(value));
  });
  return names.join(',');
}

async function ownerRequest() {
  const pl = pools();
  await pl.ready;
  return pl.ownerPool.request();
}

function toIntOrNull(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function cleanText(value, max) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.slice(0, max);
}

function bracketIdent(name) {
  return `[${String(name).replace(/]/g, ']]')}]`;
}

async function getTableColumnSet(tx, tableName) {
  const r = await tx.request()
    .input('tableName', sql.NVarChar(128), tableName)
    .query(`
      SELECT c.name
      FROM sys.columns c WITH (NOLOCK)
      WHERE c.object_id = OBJECT_ID(@tableName)
    `);
  return new Set((r.recordset || []).map(row => String(row.name).toLowerCase()));
}

function optionalColumnExpr(columnSet, candidates, alias, fallbackSql) {
  const column = candidates.find(name => columnSet.has(String(name).toLowerCase()));
  return column
    ? `c.${bracketIdent(column)} AS ${bracketIdent(alias)}`
    : `${fallbackSql} AS ${bracketIdent(alias)}`;
}

function buildInsertParts(columnSet, pairs) {
  const active = pairs.filter(([column]) => columnSet.has(String(column).toLowerCase()));
  return {
    columns: active.map(([column]) => bracketIdent(column)).join(',\n        '),
    values: active.map(([, valueSql]) => valueSql).join(',\n        '),
  };
}

function validDaysBetween(fromDate, toDate) {
  const to = toDate ? new Date(toDate) : normalizeValidUntil(null, 15);
  const from = fromDate ? new Date(fromDate) : new Date();
  const days = Math.ceil((to.getTime() - from.getTime()) / 86400000);
  return Math.max(1, Math.min(32767, Number.isFinite(days) ? days : 15));
}

async function keepNativeIdIfExists(tx, tableName, columnName, value) {
  const id = toIntOrNull(value);
  if (!id) return null;
  const r = await tx.request()
    .input('id', sql.Int, id)
    .query(`SELECT TOP 1 ${columnName} AS IdValue FROM ${tableName} WHERE ${columnName}=@id`);
  return r.recordset?.length ? id : null;
}

function nativeDocPrefix(kind, date = new Date()) {
  const yy = String(date.getFullYear() + 543 - 2500).slice(-2);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  return kind === 'QC' ? `QC${yy}-` : `QU${yy}${mm}-`;
}

function matchesNativeDocNo(kind, docNo) {
  const pattern = kind === 'QC' ? /^QC\d{2}-\d{5}$/i : /^QU\d{4}-\d{5}$/i;
  return pattern.test(String(docNo || ''));
}

async function nextWinspeedSoid(tx) {
  const r = await tx.request().query(`
    SELECT ISNULL(MAX(CASE WHEN ISNUMERIC(CONVERT(VARCHAR(50), SOID)) = 1
                           THEN CAST(SOID AS INT) ELSE 0 END), 1000) + 1 AS NextId
    FROM dbo.SOHD WITH (UPDLOCK, HOLDLOCK)
  `);
  return Number(r.recordset?.[0]?.NextId || 1001);
}

// R11 U-3: native QU/QC writes go through wf procedures (migration 142) when present,
// because the app login has no INSERT on dbo.SOHD. Without the migration the old
// direct SQL still runs (and fails with a clear message where the grant is missing).
let quotationProcsAvailable = null;
async function hasQuotationProcs(tx) {
  if (quotationProcsAvailable !== null) return quotationProcsAvailable;
  const r = await tx.request().query(`SELECT CASE WHEN OBJECT_ID('wf.sp_QuotationInsertNativeHeader', 'P') IS NOT NULL AND OBJECT_ID('wf.sp_QuotationConfirmNative', 'P') IS NOT NULL THEN 1 ELSE 0 END AS HasProcs`);
  quotationProcsAvailable = Number(r.recordset?.[0]?.HasProcs || 0) === 1;
  return quotationProcsAvailable;
}

function execProc(tx, name, inputs) {
  const r = tx.request();
  for (const [k, type, value] of inputs) r.input(k, type, value);
  return r.execute(name);
}

function nativeWriteError(err) {
  if (err?.message && /permission was denied/i.test(err.message)) {
    return new Error('ไม่สามารถบันทึกใบเสนอราคาลง WINSpeed ได้: ผู้ใช้ฐานข้อมูลไม่มีสิทธิ์เขียน dbo.SOHD โดยตรง — ต้อง apply migration 142_quotation_stored_procedure.sql');
  }
  return err;
}

// (sqlText, inputs) runner bound to the open transaction, for services/winspeed-counter.js
function txQueryFn(tx) {
  return (text, inputs = {}) => {
    const r = tx.request();
    for (const [name, p] of Object.entries(inputs)) r.input(name, p.type, p.value);
    return r.query(text);
  };
}

/**
 * Next QU / QC number, then WINSpeed's own counter for it (R12 live finding QT-F1).
 * WINSpeed numbers quotations from dbo.EMRunBrch (102 QUyymm-00000, 113 QCyy-00000); the app used
 * MAX+1 only and left that counter behind, so WINSpeed's next quotation would reuse the app's number.
 * The counter now counts as a used number and is advanced in the same transaction.
 */
async function nextNativeDocNo(tx, kind) {
  const prefix = nativeDocPrefix(kind);
  const runCode = RUN_CODE_BY_DOC_KIND[kind];
  const r = await tx.request()
    .input('prefix', sql.NVarChar(20), prefix)
    .input('rc', sql.VarChar(30), runCode)
    .query(`
      SELECT ISNULL(MAX(SeqNo), 0) + 1 AS NextSeq
      FROM (
        SELECT CASE WHEN ISNUMERIC(RIGHT(RTRIM(LastNo), 5)) = 1 THEN CAST(RIGHT(RTRIM(LastNo), 5) AS INT) ELSE 0 END AS SeqNo
        FROM dbo.EMRunBrch WITH (UPDLOCK, HOLDLOCK)
        WHERE RunCode = @rc AND BrchID = 1 AND LastNo LIKE @prefix + '%'
        UNION ALL
        SELECT CASE WHEN ISNUMERIC(RIGHT(DocuNo, 5)) = 1 THEN CAST(RIGHT(DocuNo, 5) AS INT) ELSE 0 END AS SeqNo
        FROM dbo.SOHD WITH (UPDLOCK, HOLDLOCK)
        WHERE DocuNo LIKE @prefix + '%'
        UNION ALL
        SELECT CASE WHEN ISNUMERIC(RIGHT(QuoteNo, 5)) = 1 THEN CAST(RIGHT(QuoteNo, 5) AS INT) ELSE 0 END
        FROM wf.Quotation WITH (UPDLOCK, HOLDLOCK)
        WHERE QuoteNo LIKE @prefix + '%'
        UNION ALL
        SELECT CASE WHEN ISNUMERIC(RIGHT(WinspeedQuoteNo, 5)) = 1 THEN CAST(RIGHT(WinspeedQuoteNo, 5) AS INT) ELSE 0 END
        FROM wf.Quotation WITH (UPDLOCK, HOLDLOCK)
        WHERE WinspeedQuoteNo LIKE @prefix + '%'
        UNION ALL
        SELECT CASE WHEN ISNUMERIC(RIGHT(WinspeedConfirmNo, 5)) = 1 THEN CAST(RIGHT(WinspeedConfirmNo, 5) AS INT) ELSE 0 END
        FROM wf.Quotation WITH (UPDLOCK, HOLDLOCK)
        WHERE WinspeedConfirmNo LIKE @prefix + '%'
      ) s
    `);
  const docNo = `${prefix}${String(r.recordset?.[0]?.NextSeq || 1).padStart(5, '0')}`;
  await advanceRunCounter(runCode, docNo, { query: txQueryFn(tx), strict: true });
  return docNo;
}

async function loadQuotationNativeContext(tx, quoteId, hasGiveaway) {
  const q = (await tx.request()
    .input('id', sql.Int, Number(quoteId))
    .query(`
      SELECT q.*, u.EmpId AS SalesEmpId
      FROM wf.Quotation q
      LEFT JOIN wf.AppUser u ON u.Id = q.SalesUserId
      WHERE q.Id=@id
    `)).recordset?.[0];
  if (!q) throw new Error('ไม่พบใบเสนอราคาสำหรับ sync เข้า WINSpeed');

  const sourceSoRows = (await tx.request()
    .input('id', sql.Int, Number(quoteId))
    .query(`
      SELECT TOP 1 so.CreditDays, so.TruckPlate, so.Remark, so.TruckRemark, so.BillRemark, so.TranspId, so.IsOwnTruck
      FROM wf.QuotationSourceSO src
      INNER JOIN wf.SalesOrder so ON so.Id = src.SoId
      WHERE src.QuoteId=@id
      ORDER BY so.Id ASC
    `)).recordset || [];
  const sourceSo = sourceSoRows[0] || null;

  const lineRows = (await tx.request()
    .input('id', sql.Int, Number(quoteId))
    .query(`
      SELECT LineNum, GoodId, GoodCode, GoodName, QtyTon, PricePerTon, NetPricePerTon,
             ${hasGiveaway ? 'ISNULL(IsGiveaway, 0)' : 'CAST(0 AS bit)'} AS IsGiveaway
      FROM wf.QuotationLine
      WHERE QuoteId=@id
      ORDER BY LineNum
    `)).recordset || [];
  const lines = lineRows.filter(l => !l.IsGiveaway);
  if (!lines.length) throw new Error('ไม่พบรายการขายจริงสำหรับเขียนใบเสนอราคาเข้า WINSpeed');

  const custId = toIntOrNull(q.CustId);
  if (!custId) throw new Error(`CustId ${q.CustId || ''} ไม่ใช่รหัสลูกค้า WINSpeed ที่ถูกต้อง`);
  const custColumns = await getTableColumnSet(tx, 'dbo.EMCust');
  const custSelect = [
    'c.CustID',
    'c.CustName',
    optionalColumnExpr(custColumns, ['SaleAreaID'], 'SaleAreaID', 'CAST(NULL AS INT)'),
    optionalColumnExpr(custColumns, ['CreditDays'], 'CreditDays', 'CAST(NULL AS INT)'),
    optionalColumnExpr(custColumns, ['VATGroupID', 'VatGroupID'], 'VATGroupID', 'CAST(NULL AS INT)'),
    optionalColumnExpr(custColumns, ['VatType', 'VATType'], 'VatType', `CAST(NULL AS NVARCHAR(10))`),
    optionalColumnExpr(custColumns, ['BillAddr1', 'ShipToAddr1', 'Addr1', 'Address1'], 'BillAddr1', `CAST(NULL AS NVARCHAR(255))`),
    optionalColumnExpr(custColumns, ['BillAddr2', 'ShipToAddr2', 'Addr2', 'Address2'], 'BillAddr2', `CAST(NULL AS NVARCHAR(255))`),
    optionalColumnExpr(custColumns, ['District'], 'District', `CAST(NULL AS NVARCHAR(100))`),
    optionalColumnExpr(custColumns, ['Amphur', 'Amphoe'], 'Amphur', `CAST(NULL AS NVARCHAR(100))`),
    optionalColumnExpr(custColumns, ['Province'], 'Province', `CAST(NULL AS NVARCHAR(100))`),
    optionalColumnExpr(custColumns, ['PostCode', 'ZipCode'], 'PostCode', `CAST(NULL AS NVARCHAR(20))`),
    optionalColumnExpr(custColumns, ['Tel', 'ContTel', 'ContTel1', 'Mobile'], 'Tel', `CAST(NULL AS NVARCHAR(100))`),
    optionalColumnExpr(custColumns, ['Fax', 'ContFax'], 'Fax', `CAST(NULL AS NVARCHAR(100))`),
  ].join(',\n             ');
  const cust = (await tx.request()
    .input('custId', sql.Int, custId)
    .query(`
      SELECT TOP 1 ${custSelect}
      FROM dbo.EMCust c WITH (NOLOCK)
      WHERE c.CustID=@custId
    `)).recordset?.[0];
  if (!cust) throw new Error(`ไม่พบลูกค้า WINSpeed CustID=${custId}`);

  const defaults = (await tx.request().query(`
    SELECT
      (SELECT TOP 1 BrchID FROM dbo.EMBrch WITH (NOLOCK) ORDER BY BrchID) AS BrchID,
      (SELECT TOP 1 VATGroupID FROM dbo.EMVATGroup WITH (NOLOCK) ORDER BY VATGroupID) AS VATGroupID,
      (SELECT TOP 1 InveID FROM dbo.EMLoca WITH (NOLOCK) ORDER BY LocaID) AS InveID,
      (SELECT TOP 1 LocaID FROM dbo.EMLoca WITH (NOLOCK) ORDER BY LocaID) AS LocaID
  `)).recordset?.[0] || {};
  if (!defaults.BrchID) throw new Error('ไม่พบ dbo.EMBrch สำหรับสร้าง WINSpeed Quotation');
  if (!defaults.InveID || !defaults.LocaID) throw new Error('ไม่พบ dbo.EMLoca สำหรับสร้างรายการ WINSpeed Quotation');

  return { q, lines, cust, defaults, custId, sourceSo };
}

async function syncNativeQuotation(tx, quoteId, sourceRefs = [], opts = {}) {
  const hasGiveaway = opts.hasGiveawayColumn === true;
  const { q, lines, cust, defaults, custId, sourceSo } = await loadQuotationNativeContext(tx, quoteId, hasGiveaway);
  if (q.WinspeedQuoteSOID) {
    return { quoteSoid: q.WinspeedQuoteSOID, quoteNo: q.WinspeedQuoteNo };
  }

  const queryTx = (text, inputs = {}) => {
    const r = tx.request();
    for (const [k, v] of Object.entries(inputs)) r.input(k, v.type, v.value);
    return r.query(text);
  };
  const attribution = opts.attribution || await resolveSalesAttribution(queryTx, {
    custId,
    req: opts.req || { user: { sub: q.EnteredByUserId ?? q.SalesUserId, actorSub: q.EnteredActorUserId } },
    explicitSalesUserId: q.SalesUserId,
  });
  const quoteSoid = await nextWinspeedSoid(tx);
  const quoteNo = matchesNativeDocNo('QU', q.QuoteNo) ? cleanText(q.QuoteNo, 30) : await nextNativeDocNo(tx, 'QU');
  const docDate = new Date();
  const expireDate = q.ValidUntil ? new Date(q.ValidUntil) : normalizeValidUntil(null, 15);
  const validDays = validDaysBetween(docDate, expireDate);
  const totalAmount = lines.reduce((sum, l) => sum + (Number(l.QtyTon || 0) * Number(l.PricePerTon || 0)), 0);
  const vatGroupId = await keepNativeIdIfExists(tx, 'dbo.EMVATGroup', 'VATGroupID', cust.VATGroupID) || Number(defaults.VATGroupID || 0) || null;
  const saleAreaId = await keepNativeIdIfExists(tx, 'dbo.EMSaleArea', 'SaleAreaID', cust.SaleAreaID);
  const candidateEmpId = attribution.resolvedEmpId ?? q.ResolvedEmpId ?? q.SalesEmpId;
  const empId = await keepNativeIdIfExists(tx, 'dbo.EMSales', 'EmpID', candidateEmpId);
  const empDeptRow = empId
    ? (await tx.request().input('eid', sql.Int, Number(empId)).query(`SELECT TOP 1 DeptID FROM dbo.EMEmp WITH (NOLOCK) WHERE EmpID=@eid`)).recordset?.[0]
    : null;
  const resolvedDeptId = attribution.resolvedDeptId ?? (empDeptRow?.DeptID ? Number(empDeptRow.DeptID) : null);
  const deptId = resolvedDeptId || 1000;
  const vatType = cleanText(cust.VatType || cust.VATType || '3', 1) || '3';
  const creditDays = sourceSo?.CreditDays != null ? Number(sourceSo.CreditDays) : (cust.CreditDays != null ? Number(cust.CreditDays) : 30);
  const transpId = sourceSo?.TranspId != null ? await keepNativeIdIfExists(tx, 'dbo.EMTransp', 'TranspID', sourceSo.TranspId) : null;
  const truckRemark = sourceSo?.TruckRemark || null;
  const billRemark = sourceSo?.BillRemark || null;
  const truckPlate = sourceSo?.TruckPlate || null;
  
  const sohdColumns = await getTableColumnSet(tx, 'dbo.SOHD');
  const headerInsert = buildInsertParts(sohdColumns, [
    ['SOID', '@SOID'],
    ['SaleAreaID', '@SaleAreaID'],
    ['DeptID', '@DeptID'],
    ['DocuNo', '@DocuNo'],
    ['CustID', '@CustID'],
    ['CustName', '@CustName'],
    ['DocuDate', '@DocuDate'],
    ['ValidDays', '@ValidDays'],
    ['ExpireDate', '@ExpireDate'],
    ['ShipDate', '@ShipDate'],
    ['CreditDays', '@CreditDays'],
    ['NetAmnt', '@NetAmnt'],
    ['TranspID', '@TranspID'],
    ['Desc1', '@Desc1'],
    ['Desc2', '@Desc2'],
    ['TransRegistration', '@TransRegistration'],
    ['AppvFlag', `'W'`],
    ['PkgStatus', `'N'`],
    ['clearflag', `'N'`],
    ['EmpID', '@EmpID'],
    ['BrchID', '@BrchID'],
    ['DocuType', `'102'`],
    ['OnHold', `'N'`],
    ['VatRate', '@VATRate'],
    ['VatType', '@VATType'],
    ['VATGroupID', '@VATGroupID'],
    ['GoodType', `'1'`],
    ['ExchRate', '1'],
    ['ShipToAddr1', '@BillAddr1'],
    ['ShipToAddr2', '@BillAddr2'],
    ['District', '@District'],
    ['Amphur', '@Amphur'],
    ['Province', '@Province'],
    ['Tel', '@Tel'],
    ['PostCode', '@PostCode'],
    ['Fax', '@Fax'],
    ['SumIncludeAmnt', '0'],
    ['SumExcludeAmnt', '0'],
    ['SumGoodAmnt', '@NetAmnt'],
    ['BaseDiscAmnt', '0'],
    ['BillDiscFormula', `''`],
    ['BillDiscAmnt', '0'],
    ['BillAftrDiscAmnt', '@NetAmnt'],
    ['TotaExcludeAmnt', '0'],
    ['TotaBaseAmnt', '0'],
    ['VATAmnt', '0'],
    ['CustPONo', `''`],
    ['CommissionAmnt', '0'],
    ['MiscChargAmnt', '0'],
    ['ResvAmnt1', '0'],
    ['ResvAmnt2', '0'],
    ['ResvAmnt3', '0'],
    ['ResvAmnt4', '0'],
    ['ShipToCode', `''`],
    ['ContactnameShip', `''`],
    ['ClearSO', `'N'`],
    ['MultiCurrency', `'N'`],
    ['DocuStatus', `'N'`],
    ['AlertFlag', `'N'`],
    ['QuotStatus', '@QuotStatus'],
    ['Refeflag', `'N'`],
    ['CouponFlag', `'N'`],
    ['BeginningFlag', `'N'`],
    ['Remark', '@Remark'],
    ['StatusRemark', `''`],
  ]);

  const useProcs = await hasQuotationProcs(tx);
  if (useProcs) {
    await execProc(tx, 'wf.sp_QuotationInsertNativeHeader', [
      ['SOID', sql.Int, Number(quoteSoid)],
      ['SaleAreaID', sql.Int, saleAreaId],
      ['DeptID', sql.Int, deptId],
      ['DocuNo', sql.NVarChar(30), quoteNo],
      ['CustID', sql.Int, custId],
      ['CustName', sql.NVarChar(200), cleanText(q.CustName || cust.CustName, 200)],
      ['DocuDate', sql.DateTime, docDate],
      ['ValidDays', sql.SmallInt, validDays],
      ['ExpireDate', sql.DateTime, expireDate],
      ['ShipDate', sql.DateTime, docDate],
      ['CreditDays', sql.SmallInt, Number.isFinite(creditDays) ? creditDays : 30],
      ['NetAmnt', sql.Decimal(18, 2), totalAmount],
      ['TranspID', sql.Int, transpId],
      ['Desc1', sql.NVarChar(500), cleanText(truckRemark, 500)],
      ['Desc2', sql.NVarChar(500), cleanText(billRemark, 500)],
      ['TransRegistration', sql.NVarChar(30), cleanText(truckPlate, 30)],
      ['EmpID', sql.Int, empId ?? null],
      ['BrchID', sql.Int, Number(defaults.BrchID)],
      ['VATRate', sql.Float, 0],
      ['VATType', sql.VarChar(1), vatType],
      ['VATGroupID', sql.Int, vatGroupId],
      ['BillAddr1', sql.NVarChar(255), cleanText(cust.BillAddr1, 255)],
      ['BillAddr2', sql.NVarChar(255), cleanText(cust.BillAddr2, 255)],
      ['District', sql.NVarChar(100), cleanText(cust.District, 100)],
      ['Amphur', sql.NVarChar(100), cleanText(cust.Amphur, 100)],
      ['Province', sql.NVarChar(100), cleanText(cust.Province, 100)],
      ['PostCode', sql.VarChar(20), cleanText(cust.PostCode, 20)],
      ['Tel', sql.NVarChar(100), cleanText(cust.Tel, 100)],
      ['Fax', sql.NVarChar(100), cleanText(cust.Fax, 100)],
      ['Remark', sql.NVarChar(255), cleanText(q.Remark, 255)],
      ['QuotStatus', sql.NVarChar(100), 'รอผู้ใหญ่ตัดสินใจ'],
    ]);
  } else await tx.request()
    .input('SOID', sql.VarChar(50), String(quoteSoid))
    .input('SaleAreaID', sql.Int, saleAreaId)
    .input('DeptID', sql.Int, deptId)
    .input('DocuNo', sql.NVarChar(30), quoteNo)
    .input('CustID', sql.Int, custId)
    .input('CustName', sql.NVarChar(200), cleanText(q.CustName || cust.CustName, 200))
    .input('DocuDate', sql.DateTime, docDate)
    .input('ValidDays', sql.SmallInt, validDays)
    .input('ExpireDate', sql.DateTime, expireDate)
    .input('ShipDate', sql.DateTime, docDate)
    .input('CreditDays', sql.SmallInt, Number.isFinite(creditDays) ? creditDays : 30)
    .input('NetAmnt', sql.Decimal(18, 2), totalAmount)
    .input('TranspID', sql.Int, transpId)
    .input('Desc1', sql.NVarChar(500), cleanText(truckRemark, 500))
    .input('Desc2', sql.NVarChar(500), cleanText(billRemark, 500))
    .input('TransRegistration', sql.NVarChar(30), cleanText(truckPlate, 30))
    .input('EmpID', sql.Int, empId ?? null)
    .input('BrchID', sql.Int, Number(defaults.BrchID))
    .input('VATRate', sql.Float, 0)
    .input('VATType', sql.VarChar(1), vatType)
    .input('VATGroupID', sql.Int, vatGroupId)
    .input('BillAddr1', sql.NVarChar(255), cleanText(cust.BillAddr1, 255))
    .input('BillAddr2', sql.NVarChar(255), cleanText(cust.BillAddr2, 255))
    .input('District', sql.NVarChar(100), cleanText(cust.District, 100))
    .input('Amphur', sql.NVarChar(100), cleanText(cust.Amphur, 100))
    .input('Province', sql.NVarChar(100), cleanText(cust.Province, 100))
    .input('PostCode', sql.VarChar(20), cleanText(cust.PostCode, 20))
    .input('Tel', sql.NVarChar(100), cleanText(cust.Tel, 100))
    .input('Fax', sql.NVarChar(100), cleanText(cust.Fax, 100))
    .input('Remark', sql.NVarChar(255), cleanText(q.Remark, 255))
    .input('QuotStatus', sql.NVarChar(100), 'รอผู้ใหญ่ตัดสินใจ')
    .query(`
      INSERT INTO dbo.SOHD (
        ${headerInsert.columns}
      )
      VALUES (
        ${headerInsert.values}
      )
    `).catch(insertErr => { throw nativeWriteError(insertErr); });

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const goodId = toIntOrNull(line.GoodId);
    if (!goodId) throw new Error(`GoodId ${line.GoodId || ''} ไม่ถูกต้อง`);
    const good = (await tx.request()
      .input('goodId', sql.Int, goodId)
      .query(`SELECT TOP 1 GoodID, GoodName1, MainGoodUnitID, VatType FROM dbo.EMGood WITH (NOLOCK) WHERE GoodID=@goodId`)).recordset?.[0];
    if (!good) throw new Error(`ไม่พบสินค้า WINSpeed GoodID=${line.GoodId || ''}`);
    const goodUnitId = await keepNativeIdIfExists(tx, 'dbo.EMGoodUnit', 'GoodUnitID', good.MainGoodUnitID) || 1002;
    const qty = Number(line.QtyTon || 0);
    const price = Number(line.PricePerTon || 0);
    if (useProcs) {
      await execProc(tx, 'wf.sp_QuotationInsertNativeLine', [
        ['SOID', sql.Int, Number(quoteSoid)],
        ['ListNo', sql.SmallInt, i + 1],
        ['GoodID', sql.Int, good.GoodID],
        ['GoodName', sql.NVarChar(255), cleanText(line.GoodName || good.GoodName1, 255)],
        ['InveID', sql.Int, Number(defaults.InveID)],
        ['LocaID', sql.Int, Number(defaults.LocaID)],
        ['GoodUnitID', sql.Int, goodUnitId],
        ['GoodQty2', sql.Decimal(18, 3), qty],
        ['GoodPrice2', sql.Decimal(18, 2), price],
        ['GoodAmnt', sql.Decimal(18, 2), qty * price],
        ['ShipDate', sql.DateTime, docDate],
        ['VatType', sql.VarChar(1), cleanText(good.VatType || vatType, 1) || vatType],
      ]);
      continue;
    }
    await tx.request()
      .input('SOID', sql.VarChar(50), String(quoteSoid))
      .input('ListNo', sql.SmallInt, i + 1)
      .input('GoodID', sql.Int, good.GoodID)
      .input('GoodName', sql.NVarChar(255), cleanText(line.GoodName || good.GoodName1, 255))
      .input('InveID', sql.Int, Number(defaults.InveID))
      .input('LocaID', sql.Int, Number(defaults.LocaID))
      .input('GoodUnitID', sql.Int, goodUnitId)
      .input('GoodQty2', sql.Decimal(18, 3), qty)
      .input('GoodPrice2', sql.Decimal(18, 2), price)
      .input('GoodAmnt', sql.Decimal(18, 2), qty * price)
      .input('ShipDate', sql.DateTime, docDate)
      .input('VatType', sql.VarChar(1), cleanText(good.VatType || vatType, 1) || vatType)
      .query(`
        INSERT INTO dbo.SODT (
          SOID, ListNo, GoodID, GoodName, InveID, LocaID,
          GoodUnitID1, GoodPrice1, GoodQty1, GoodUnitID2, GoodStockRate1, GoodQty2, GoodPrice2,
          GoodDiscAmnt, MiscChargAmnt, SumExcludeAmnt, GoodAmnt,
          GoodCompareQty, ShipDate, RemaBefoQty, ResvAmnt1, ResvAmnt2, MarkUpAmnt, CommisAmnt, AfterMarkupamnt,
          DocuType, LotFlag, SerialFlag, GoodType, VatType, StockFlag, GoodFlag,
          RemaQty, ReserveQty, FreeFlag, GoodStockRate2, GoodStockUnitID, GoodStockQty,
          GoodCost, GoodRemaQty1, GoodRemaQty2, POQty, RemaQtyPkg, Expireflag, Poststock,
          RemaGoodStockQty, remaamnt
        )
        VALUES (
          @SOID, @ListNo, @GoodID, @GoodName, @InveID, @LocaID,
          NULL, 0, 0, @GoodUnitID, 0, @GoodQty2, @GoodPrice2,
          0, 0, 0, @GoodAmnt,
          0, @ShipDate, 0, 0, 0, 0, 0, @GoodAmnt,
          '102', 'N', 'N', '1', @VatType, '0', 'G',
          @GoodQty2, 0, 'N', 1, @GoodUnitID, @GoodQty2,
          0, @GoodQty2, 0, @GoodQty2, @GoodQty2, 'N', 'N',
          0, @GoodAmnt
        )
      `);
  }

  const remarks = [
    q.Remark || null,
    sourceRefs.length ? `Source SO: ${sourceRefs.join(', ')}` : null,
  ].filter(Boolean).map(text => cleanText(text, 255));
  for (let i = 0; i < remarks.length; i++) {
    if (useProcs) {
      await execProc(tx, 'wf.sp_QuotationInsertNativeRemark', [
        ['SOID', sql.Int, Number(quoteSoid)],
        ['ListNo', sql.SmallInt, i + 1],
        ['Remark', sql.NVarChar(255), remarks[i]],
      ]);
      continue;
    }
    await tx.request()
      .input('SOID', sql.VarChar(50), String(quoteSoid))
      .input('ListNo', sql.SmallInt, i + 1)
      .input('Remark', sql.NVarChar(255), remarks[i])
      .query(`INSERT INTO dbo.SOHDRemark (SOID, ListNo, Remark) VALUES (@SOID, @ListNo, @Remark)`)
      .catch(err => { throw nativeWriteError(err); });
  }

  await logSalesAttribution(queryTx, {
    entityType: 'QUOTATION',
    eventType: 'NATIVE_QUOTATION',
    quotationId: quoteId,
    soid: quoteSoid,
    docuNo: quoteNo,
    docuType: 102,
    custId,
    customerPrimaryEmpId: attribution.customerPrimaryEmpId ?? q.CustomerPrimaryEmpId ?? null,
    customerPrimarySalesUserId: attribution.customerPrimarySalesUserId ?? q.CustomerPrimarySalesUserId ?? null,
    resolvedEmpId: empId ?? null,
    resolvedDeptId: resolvedDeptId ?? null,
    resolvedSalesUserId: attribution.salesUserId ?? q.SalesUserId ?? null,
    effectiveUserId: attribution.effectiveUserId ?? q.EnteredByUserId ?? null,
    actorUserId: attribution.actorUserId ?? q.EnteredActorUserId ?? null,
    empIdSource: empId ? (attribution.empIdSource || q.EmpIdSource || 'SELF_SALES') : 'UNRESOLVED',
  });

  const syncStamp = resolveTraceStamp();
  await tx.request()
    .input('qid', sql.Int, Number(quoteId))
    .input('soid', sql.Int, quoteSoid)
    .input('docNo', sql.NVarChar(30), quoteNo)
    .input('updatedBy', sql.Int, syncStamp.userId)
    .input('updatedActor', sql.Int, syncStamp.actorUserId)
    .query(`
      UPDATE wf.Quotation
      SET WinspeedQuoteSOID=@soid,
          WinspeedQuoteNo=@docNo,
          WinspeedQuoteSyncedAt=SYSUTCDATETIME(),
          UpdatedBy=COALESCE(@updatedBy, UpdatedBy),
          UpdatedActorUserId=CASE WHEN @updatedBy IS NOT NULL THEN @updatedActor ELSE UpdatedActorUserId END,
          UpdatedAt=GETUTCDATE()
      WHERE Id=@qid
    `);

  return { quoteSoid, quoteNo };
}

async function confirmNativeQuotation(tx, quoteId, approvedByUserId) {
  let q = (await tx.request()
    .input('id', sql.Int, Number(quoteId))
    .query(`SELECT * FROM wf.Quotation WHERE Id=@id`)).recordset?.[0];
  if (!q) throw new Error('ไม่พบใบเสนอราคา');
  if (!q.WinspeedQuoteSOID) {
    await syncNativeQuotation(tx, quoteId, [], { hasGiveawayColumn: await hasQuoteLineGiveawayColumn() });
    q = (await tx.request()
      .input('id', sql.Int, Number(quoteId))
      .query(`SELECT * FROM wf.Quotation WHERE Id=@id`)).recordset?.[0];
  }
  if (q.WinspeedConfirmSOID) {
    return { confirmSoid: q.WinspeedConfirmSOID, confirmNo: q.WinspeedConfirmNo };
  }

  const quoteSoid = Number(q.WinspeedQuoteSOID);
  const quoteNo = cleanText(q.WinspeedQuoteNo || q.QuoteNo, 30);
  const existing = (await tx.request()
    .input('quoteNo', sql.NVarChar(30), quoteNo)
    .query(`
      SELECT TOP 1 SOID, DocuNo
      FROM dbo.SOHD WITH (NOLOCK)
      WHERE DocuType='113'
        AND RefNo=@quoteNo
        AND AppvFlag='Y'
        AND ISNULL(DocuStatus, 'N') <> 'C'
      ORDER BY SOID DESC
    `)).recordset?.[0];
  if (existing) {
    const stamp = resolveTraceStamp();
    await tx.request()
      .input('qid', sql.Int, Number(quoteId))
      .input('soid', sql.Int, Number(existing.SOID))
      .input('docNo', sql.NVarChar(30), existing.DocuNo)
      .input('updatedBy', sql.Int, stamp.userId || (approvedByUserId ? Number(approvedByUserId) : null))
      .input('updatedActor', sql.Int, stamp.actorUserId)
      .query(`
        UPDATE wf.Quotation
        SET Status='ACCEPTED',
            WinspeedConfirmSOID=@soid,
            WinspeedConfirmNo=@docNo,
            WinspeedConfirmSyncedAt=SYSUTCDATETIME(),
            UpdatedBy=COALESCE(@updatedBy, UpdatedBy),
            UpdatedActorUserId=CASE WHEN @updatedBy IS NOT NULL THEN @updatedActor ELSE UpdatedActorUserId END,
            UpdatedAt=GETUTCDATE()
        WHERE Id=@qid
      `);
    return { confirmSoid: Number(existing.SOID), confirmNo: existing.DocuNo };
  }

  const confirmSoid = await nextWinspeedSoid(tx);
  const confirmNo = await nextNativeDocNo(tx, 'QC');
  const approvedEmp = (await tx.request()
    .input('uid', sql.Int, Number(approvedByUserId || q.SalesUserId || 0))
    .query(`
      SELECT TOP 1 CASE WHEN ISNUMERIC(EmpId) = 1 THEN CAST(EmpId AS INT) ELSE NULL END AS EmpId
      FROM wf.AppUser
      WHERE Id=@uid
    `)).recordset?.[0]?.EmpId || null;
  if (await hasQuotationProcs(tx)) {
    await execProc(tx, 'wf.sp_QuotationConfirmNative', [
      ['QuoteSOID', sql.Int, quoteSoid],
      ['ConfirmSOID', sql.Int, Number(confirmSoid)],
      ['ConfirmNo', sql.NVarChar(30), confirmNo],
      ['QuoteNo', sql.NVarChar(30), quoteNo],
      ['AppvID', sql.Int, approvedEmp],
    ]);
    await markQuotationConfirmed(tx, quoteId, confirmSoid, confirmNo);
    return { confirmSoid, confirmNo };
  }

  const sohdColumns = await getTableColumnSet(tx, 'dbo.SOHD');
  const confirmHeaderInsert = buildInsertParts(sohdColumns, [
    ['SOID', '@confirmSoid'],
    ['SaleAreaID', 'SaleAreaID'],
    ['TranspID', 'TranspID'],
    ['DeptID', 'DeptID'],
    ['DocuNo', '@confirmNo'],
    ['CustID', 'CustID'],
    ['CustName', 'CustName'],
    ['DocuDate', 'DocuDate'],
    ['ValidDays', 'ValidDays'],
    ['ExpireDate', 'ExpireDate'],
    ['ShipDate', 'ShipDate'],
    ['CreditDays', 'CreditDays'],
    ['NetAmnt', 'NetAmnt'],
    ['AppvFlag', `'Y'`],
    ['PkgStatus', `'N'`],
    ['clearflag', `'N'`],
    ['EmpID', 'EmpID'],
    ['BrchID', 'BrchID'],
    ['DocuType', `'113'`],
    ['OnHold', 'OnHold'],
    ['VatRate', 'VatRate'],
    ['VatType', 'VatType'],
    ['VATGroupID', 'VATGroupID'],
    ['GoodType', 'GoodType'],
    ['ExchRate', 'ExchRate'],
    ['ShipToAddr1', 'ShipToAddr1'],
    ['ShipToAddr2', 'ShipToAddr2'],
    ['District', 'District'],
    ['Amphur', 'Amphur'],
    ['Province', 'Province'],
    ['Tel', 'Tel'],
    ['PostCode', 'PostCode'],
    ['Fax', 'Fax'],
    ['SumIncludeAmnt', 'SumIncludeAmnt'],
    ['SumExcludeAmnt', 'SumExcludeAmnt'],
    ['SumGoodAmnt', 'SumGoodAmnt'],
    ['BaseDiscAmnt', 'BaseDiscAmnt'],
    ['BillDiscFormula', 'BillDiscFormula'],
    ['BillDiscAmnt', 'BillDiscAmnt'],
    ['BillAftrDiscAmnt', 'BillAftrDiscAmnt'],
    ['TotaExcludeAmnt', 'TotaExcludeAmnt'],
    ['TotaBaseAmnt', 'TotaBaseAmnt'],
    ['VATAmnt', 'VATAmnt'],
    ['CustPONo', 'CustPONo'],
    ['CommissionAmnt', 'CommissionAmnt'],
    ['MiscChargAmnt', 'MiscChargAmnt'],
    ['ResvAmnt1', 'ResvAmnt1'],
    ['ResvAmnt2', 'ResvAmnt2'],
    ['ResvAmnt3', 'ResvAmnt3'],
    ['ResvAmnt4', 'ResvAmnt4'],
    ['ShipToCode', 'ShipToCode'],
    ['ContactnameShip', 'ContactnameShip'],
    ['ClearSO', 'ClearSO'],
    ['MultiCurrency', 'MultiCurrency'],
    ['DocuStatus', `'N'`],
    ['AlertFlag', 'AlertFlag'],
    ['QuotStatus', 'QuotStatus'],
    ['Refeflag', 'Refeflag'],
    ['CouponFlag', 'CouponFlag'],
    ['BeginningFlag', 'BeginningFlag'],
    ['RefNo', '@quoteNo'],
    ['RefDate', 'DocuDate'],
    ['FromFlag', `'102'`],
    ['Remark', 'Remark'],
    ['StatusRemark', 'StatusRemark'],
    ['Appvid', '@appvid'],
  ]);

  await tx.request()
    .input('quoteSoid', sql.VarChar(50), String(quoteSoid))
    .input('confirmSoid', sql.VarChar(50), String(confirmSoid))
    .input('confirmNo', sql.NVarChar(30), confirmNo)
    .input('quoteNo', sql.NVarChar(30), quoteNo)
    .input('appvid', sql.Int, approvedEmp)
    .query(`
      UPDATE dbo.SOHD
      SET AppvFlag='Y',
          DocuStatus='Y',
          RefNo=ISNULL(RefNo, ''),
          StatusRemark=ISNULL(StatusRemark, '')
      WHERE SOID=@quoteSoid AND DocuType='102';

      UPDATE dbo.SODT
      SET RemaQty=0
      WHERE SOID=@quoteSoid AND DocuType='102';

      INSERT INTO dbo.SOHD (
        ${confirmHeaderInsert.columns}
      )
      SELECT
        ${confirmHeaderInsert.values}
      FROM dbo.SOHD
      WHERE SOID=@quoteSoid AND DocuType='102';

      INSERT INTO dbo.SODT (
        SOID, RefSOID, ListNo, DocuType, Refno, RefListNo,
        GoodID, GoodName, InveID, LocaID,
        GoodUnitID1, GoodPrice1, GoodQty1, GoodUnitID2, GoodStockRate1, GoodQty2, GoodPrice2,
        GoodDiscAmnt, MiscChargAmnt, SumExcludeAmnt, GoodAmnt,
        GoodCompareQty, ShipDate, RemaBefoQty, ResvAmnt1, ResvAmnt2, MarkUpAmnt, CommisAmnt, AfterMarkupamnt,
        LotFlag, SerialFlag, GoodType, VatType, StockFlag, GoodFlag,
        RemaQty, ReserveQty, FreeFlag, GoodStockRate2, GoodStockUnitID, GoodStockQty,
        GoodCost, GoodRemaQty1, GoodRemaQty2, POQty, RemaQtyPkg, Expireflag, Poststock,
        RemaGoodStockQty, remaamnt
      )
      SELECT
        @confirmSoid, @quoteSoid, ListNo, '113', @quoteNo, ListNo,
        GoodID, GoodName, InveID, LocaID,
        GoodUnitID1, GoodPrice1, GoodQty1, GoodUnitID2, GoodStockRate1, GoodQty2, GoodPrice2,
        GoodDiscAmnt, MiscChargAmnt, SumExcludeAmnt, GoodAmnt,
        GoodCompareQty, ShipDate, RemaBefoQty, ResvAmnt1, ResvAmnt2, MarkUpAmnt, CommisAmnt, AfterMarkupamnt,
        LotFlag, SerialFlag, GoodType, VatType, StockFlag, GoodFlag,
        GoodQty2, ReserveQty, FreeFlag, GoodStockRate2, GoodStockUnitID, GoodStockQty,
        GoodCost, GoodRemaQty1, GoodRemaQty2, POQty, RemaQtyPkg, Expireflag, Poststock,
        RemaGoodStockQty, remaamnt
      FROM dbo.SODT
      WHERE SOID=@quoteSoid AND DocuType='102';

      INSERT INTO dbo.SOHDRemark (SOID, ListNo, Remark)
      SELECT @confirmSoid, ListNo, Remark
      FROM dbo.SOHDRemark
      WHERE SOID=@quoteSoid;
    `).catch(err => { throw nativeWriteError(err); });

  await markQuotationConfirmed(tx, quoteId, confirmSoid, confirmNo);
  return { confirmSoid, confirmNo };
}

async function markQuotationConfirmed(tx, quoteId, confirmSoid, confirmNo) {
  const stamp = resolveTraceStamp();
  await tx.request()
    .input('qid', sql.Int, Number(quoteId))
    .input('soid', sql.Int, confirmSoid)
    .input('docNo', sql.NVarChar(30), confirmNo)
    .input('updatedBy', sql.Int, stamp.userId)
    .input('updatedActor', sql.Int, stamp.actorUserId)
    .query(`
      UPDATE wf.Quotation
      SET Status='ACCEPTED',
          WinspeedConfirmSOID=@soid,
          WinspeedConfirmNo=@docNo,
          WinspeedConfirmSyncedAt=SYSUTCDATETIME(),
          UpdatedBy=COALESCE(@updatedBy, UpdatedBy),
          UpdatedActorUserId=CASE WHEN @updatedBy IS NOT NULL THEN @updatedActor ELSE UpdatedActorUserId END,
          UpdatedAt=GETUTCDATE()
      WHERE Id=@qid
    `);
}

async function updateNativeQuotationStatus(tx, quoteId, status) {
  if (status !== 'CANCELLED') return;
  const q = (await tx.request()
    .input('id', sql.Int, Number(quoteId))
    .query(`SELECT WinspeedQuoteSOID, WinspeedConfirmSOID FROM wf.Quotation WHERE Id=@id`)).recordset?.[0];
  if (!q?.WinspeedQuoteSOID) return;
  if (await hasQuotationProcs(tx)) {
    await execProc(tx, 'wf.sp_QuotationCancelNative', [
      ['QuoteSOID', sql.Int, Number(q.WinspeedQuoteSOID)],
      ['ConfirmSOID', sql.Int, q.WinspeedConfirmSOID ? Number(q.WinspeedConfirmSOID) : null],
      ['Remark', sql.NVarChar(255), 'Cancelled by WS-Sale-App'],
    ]);
    return;
  }
  await tx.request()
    .input('quoteSoid', sql.VarChar(50), String(q.WinspeedQuoteSOID))
    .input('confirmSoid', sql.VarChar(50), q.WinspeedConfirmSOID ? String(q.WinspeedConfirmSOID) : null)
    .input('remark', sql.NVarChar(255), 'Cancelled by WS-Sale-App')
    .query(`
      UPDATE dbo.SOHD
      SET DocuStatus='C',
          StatusRemark=@remark
      WHERE SOID=@quoteSoid AND DocuType='102';

      UPDATE dbo.SOHD
      SET DocuStatus='C',
          StatusRemark=@remark
      WHERE @confirmSoid IS NOT NULL AND SOID=@confirmSoid AND DocuType='113';
    `);
}

async function restoreSourceSalesOrdersToDraft(tx, quoteId) {
  const sourceRows = (await tx.request()
    .input('id', sql.Int, Number(quoteId))
    .query(`
      SELECT SoId, SourceWfRef
      FROM wf.QuotationSourceSO WITH (UPDLOCK, HOLDLOCK)
      WHERE QuoteId=@id
    `)).recordset || [];
  if (!sourceRows.length) return [];

  // Legacy rows carry a numeric ID but no source type. Do not restore an
  // unrelated APP/native order when independent ID sequences collide.
  const conflicting = (await tx.request().input('id', sql.Int, Number(quoteId)).query(`
    SELECT TOP 1 src.Id
    FROM wf.QuotationSourceSO src WITH (UPDLOCK, HOLDLOCK)
    LEFT JOIN wf.SalesOrder so WITH (UPDLOCK, HOLDLOCK) ON so.Id=src.SoId
    LEFT JOIN dbo.SOHD hd WITH (UPDLOCK, HOLDLOCK)
      ON CONVERT(VARCHAR(50),hd.SOID)=CONVERT(VARCHAR(50),src.SoId) AND hd.DocuType=103
    LEFT JOIN wf.SalesOrderExt ext WITH (UPDLOCK, HOLDLOCK)
      ON CONVERT(VARCHAR(50),ext.SOID)=CONVERT(VARCHAR(50),hd.SOID)
    WHERE src.QuoteId=@id AND (
      NULLIF(src.SourceWfRef,'') IS NULL
      OR (so.Id IS NULL AND hd.SOID IS NULL)
      OR (so.Id IS NOT NULL AND ISNULL(so.WfRef,'')<>src.SourceWfRef)
      OR (hd.SOID IS NOT NULL AND ISNULL(ext.WfRef,ISNULL(hd.DocuNo,''))<>src.SourceWfRef
          AND ISNULL(hd.DocuNo,'')<>src.SourceWfRef)
    )
  `)).recordset?.[0];
  if (conflicting) {
    throw Object.assign(new Error('ไม่สามารถยืนยันเอกสารต้นทางได้ กรุณาให้ผู้ดูแลตรวจสอบก่อนยกเลิก'), { statusCode: 409 });
  }

  const restoreStamp = resolveTraceStamp();
  await tx.request()
    .input('id', sql.Int, Number(quoteId))
    .input('updatedBy', sql.Int, restoreStamp.userId)
    .input('updatedActor', sql.Int, restoreStamp.actorUserId)
    .query(`
      UPDATE so
      SET Status='DRAFT',
          UpdatedBy=COALESCE(@updatedBy, so.UpdatedBy),
          UpdatedActorUserId=CASE WHEN @updatedBy IS NOT NULL THEN @updatedActor ELSE so.UpdatedActorUserId END,
          UpdatedAt=GETUTCDATE()
      FROM wf.SalesOrder so
      INNER JOIN wf.QuotationSourceSO src ON src.SoId = so.Id
      WHERE src.QuoteId=@id
        AND so.Status NOT IN ('CANCELLED', 'DELETED');

      UPDATE hd
      SET PkgStatus='N',
          DocuStatus='N'
      FROM dbo.SOHD hd
      INNER JOIN wf.QuotationSourceSO src
        ON src.SoId = CASE
            WHEN ISNUMERIC(CONVERT(VARCHAR(50), hd.SOID)) = 1 THEN CAST(hd.SOID AS INT)
            ELSE NULL
          END
      WHERE src.QuoteId=@id
        AND hd.DocuType = 103
        AND ISNULL(hd.DocuStatus, 'N') <> 'C';

      UPDATE ext
      SET IsUnlocked=1,
          UpdatedBy=COALESCE(@updatedBy, ext.UpdatedBy),
          UpdatedActorUserId=CASE WHEN @updatedBy IS NOT NULL THEN @updatedActor ELSE ext.UpdatedActorUserId END,
          UpdatedAt=GETUTCDATE()
      FROM wf.SalesOrderExt ext
      INNER JOIN wf.QuotationSourceSO src
        ON src.SoId = CASE
            WHEN ISNUMERIC(CONVERT(VARCHAR(50), ext.SOID)) = 1 THEN CAST(ext.SOID AS INT)
            ELSE NULL
          END
      INNER JOIN dbo.SOHD hd
        ON CONVERT(VARCHAR(50), hd.SOID) = CONVERT(VARCHAR(50), ext.SOID)
      WHERE src.QuoteId=@id
        AND hd.DocuType = 103
        AND ISNULL(hd.DocuStatus, 'N') <> 'C';
    `);

  return sourceRows;
}

async function updateNativeQuotationValidity(tx, quoteId, validUntil) {
  const q = (await tx.request()
    .input('id', sql.Int, Number(quoteId))
    .query(`SELECT WinspeedQuoteSOID, WinspeedConfirmSOID FROM wf.Quotation WHERE Id=@id`)).recordset?.[0];
  if (!q?.WinspeedQuoteSOID) return;
  if (await hasQuotationProcs(tx)) {
    await execProc(tx, 'wf.sp_QuotationSetNativeValidity', [
      ['QuoteSOID', sql.Int, Number(q.WinspeedQuoteSOID)],
      ['ConfirmSOID', sql.Int, q.WinspeedConfirmSOID ? Number(q.WinspeedConfirmSOID) : null],
      ['ValidUntil', sql.DateTime, validUntil],
    ]);
    return;
  }
  await tx.request()
    .input('quoteSoid', sql.VarChar(50), String(q.WinspeedQuoteSOID))
    .input('confirmSoid', sql.VarChar(50), q.WinspeedConfirmSOID ? String(q.WinspeedConfirmSOID) : null)
    .input('vu', sql.DateTime, validUntil)
    .query(`
      UPDATE dbo.SOHD
      SET ExpireDate=@vu,
          ValidDays=CASE
            WHEN DATEDIFF(day, DocuDate, @vu) < 1 THEN 1
            WHEN DATEDIFF(day, DocuDate, @vu) > 32767 THEN 32767
            ELSE DATEDIFF(day, DocuDate, @vu)
          END
      WHERE SOID IN (@quoteSoid, @confirmSoid)
        AND DocuType IN ('102', '113')
    `);
}

async function updateNativeQuotationPrices(tx, quoteId, updatedLines) {
  if (!updatedLines?.length) return;
  const q = (await tx.request()
    .input('id', sql.Int, Number(quoteId))
    .query(`SELECT WinspeedQuoteSOID, WinspeedConfirmSOID FROM wf.Quotation WHERE Id=@id`)).recordset?.[0];
  if (!q?.WinspeedQuoteSOID) return;
  const quoteSoid = Number(q.WinspeedQuoteSOID);
  const confirmSoid = q.WinspeedConfirmSOID ? Number(q.WinspeedConfirmSOID) : null;

  const procCheck = (await tx.request().query(`
    SELECT CASE
      WHEN OBJECT_ID('wf.sp_QuotationUpdateNativeLinePrice', 'P') IS NOT NULL
       AND OBJECT_ID('wf.sp_QuotationRecalcNativeTotal', 'P') IS NOT NULL
      THEN 1 ELSE 0 END AS HasPriceProcs
  `)).recordset?.[0];
  const usePriceProcs = Number(procCheck?.HasPriceProcs || 0) === 1;

  for (const item of updatedLines) {
    const goodId = toIntOrNull(item.goodId);
    if (!goodId) continue;
    const price = Number(item.newPrice);
    if (usePriceProcs) {
      await execProc(tx, 'wf.sp_QuotationUpdateNativeLinePrice', [
        ['QuoteSOID', sql.Int, quoteSoid],
        ['ConfirmSOID', sql.Int, confirmSoid],
        ['ListNo', sql.SmallInt, Number(item.lineNum)],
        ['GoodID', sql.Int, goodId],
        ['NewPrice', sql.Decimal(18, 2), price],
      ]);
    } else {
      await tx.request()
        .input('quoteSoid', sql.VarChar(50), String(quoteSoid))
        .input('confirmSoid', sql.VarChar(50), confirmSoid ? String(confirmSoid) : null)
        .input('listNo', sql.SmallInt, Number(item.lineNum))
        .input('goodId', sql.Int, goodId)
        .input('price', sql.Decimal(18, 2), price)
        .query(`
          UPDATE dbo.SODT
          SET GoodPrice2=@price,
              GoodAmnt=CAST(ISNULL(GoodQty2, 0) * @price AS DECIMAL(18, 2)),
              AfterMarkupamnt=CAST(ISNULL(GoodQty2, 0) * @price AS DECIMAL(18, 2)),
              remaamnt=CAST(ISNULL(GoodQty2, 0) * @price AS DECIMAL(18, 2))
          WHERE SOID IN (@quoteSoid, @confirmSoid)
            AND DocuType IN ('102', '113')
            AND ListNo=@listNo
            AND GoodID=@goodId
        `);
    }
  }

  if (usePriceProcs) {
    await execProc(tx, 'wf.sp_QuotationRecalcNativeTotal', [
      ['QuoteSOID', sql.Int, quoteSoid],
      ['ConfirmSOID', sql.Int, confirmSoid],
    ]);
  } else {
    await tx.request()
      .input('quoteSoid', sql.VarChar(50), String(quoteSoid))
      .input('confirmSoid', sql.VarChar(50), confirmSoid ? String(confirmSoid) : null)
      .query(`
        UPDATE h
        SET NetAmnt=ISNULL(t.SumAmnt, 0),
            SumGoodAmnt=ISNULL(t.SumAmnt, 0),
            BillAftrDiscAmnt=ISNULL(t.SumAmnt, 0)
        FROM dbo.SOHD h
        OUTER APPLY (
          SELECT SUM(ISNULL(d.GoodAmnt, 0)) AS SumAmnt
          FROM dbo.SODT d
          WHERE d.SOID = h.SOID
        ) t
        WHERE h.SOID IN (@quoteSoid, @confirmSoid)
          AND h.DocuType IN ('102', '113')
      `);
  }
}

function nativeQuoteStatusSql(alias = 'qu', qcAlias = 'qc') {
  return `
    CASE
      WHEN ${alias}.DocuStatus = 'C' THEN 'CANCELLED'
      WHEN ${qcAlias}.SOID IS NOT NULL THEN 'ACCEPTED'
      WHEN ${alias}.AppvFlag = 'Y' AND ${alias}.DocuStatus = 'Y' THEN 'ACCEPTED'
      WHEN ${alias}.ExpireDate IS NOT NULL AND CAST(${alias}.ExpireDate AS DATE) < CAST(GETDATE() AS DATE) THEN 'EXPIRED'
      ELSE 'SENT'
    END
  `;
}

/**
 * QT-09 (owner 2026-10-09): the printed quotation names the customer with address, phone and code, and the salesperson.
 * Same sources as the printed booking: the customer master, and the app user (or the WINSpeed employee of a native QU).
 */
async function quotationParty(custId, salesUserId, nativeSoid, traceIds = {}) {
  const enteredActorId = resolveActorIfDifferent(traceIds.enteredByUserId, traceIds.enteredActorUserId);
  const updatedActorId = resolveActorIfDifferent(traceIds.updatedBy, traceIds.updatedActorUserId);
  const p = (await wfQuery(`
    SELECT c.CustCode, c.CustAddr1, c.CustAddr2, c.Amphur, c.Province, c.PostCode, c.ContTel, c.ContTel1,
           LTRIM(RTRIM(CASE ISNULL(c.CustBillName,'') WHEN '' THEN ISNULL(NULLIF(RTRIM(c.CustTitle),'')+' ','')+ISNULL(c.CustName,'') ELSE c.CustBillName END)) AS CustDocName,
           COALESCE((SELECT TOP 1 DisplayName FROM wf.AppUser WHERE Id = @uid),
                    (SELECT TOP 1 e.EmpName FROM dbo.SOHD h WITH (NOLOCK) JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = h.EmpID
                     WHERE h.SOID = @nsoid)) AS SalesName,
           COALESCE((SELECT TOP 1 DisplayName FROM wf.AppUser WHERE Id = @primUid),
                    (SELECT TOP 1 NULLIF(LTRIM(RTRIM(e.EmpName)), N'') FROM dbo.EMEmp e WITH (NOLOCK) WHERE e.EmpID = @primEmpId)) AS CustomerPrimarySalesName,
           (SELECT TOP 1 DisplayName FROM wf.AppUser WHERE Id = @ebUid) AS CreatedByName,
           (SELECT TOP 1 DisplayName FROM wf.AppUser WHERE Id = @eaUid) AS CreatedByActorName,
           (SELECT TOP 1 DisplayName FROM wf.AppUser WHERE Id = @ubUid) AS UpdatedByName,
           (SELECT TOP 1 DisplayName FROM wf.AppUser WHERE Id = @uaUid) AS UpdatedByActorName
    FROM (SELECT 1 AS x) one
    LEFT JOIN dbo.EMCust c WITH (NOLOCK) ON c.CustID = @cid`, {
    uid: { type: sql.Int, value: salesUserId ? Number(salesUserId) : null },
    nsoid: { type: sql.Int, value: nativeSoid ? Number(nativeSoid) : null },
    primUid: { type: sql.Int, value: traceIds.customerPrimarySalesUserId ? Number(traceIds.customerPrimarySalesUserId) : null },
    primEmpId: { type: sql.Int, value: traceIds.customerPrimaryEmpId ? Number(traceIds.customerPrimaryEmpId) : null },
    cid: { type: sql.Int, value: /^\d+$/.test(String(custId || '').trim()) ? Number(custId) : null },
    ebUid: { type: sql.Int, value: traceIds.enteredByUserId ? Number(traceIds.enteredByUserId) : null },
    eaUid: { type: sql.Int, value: enteredActorId },
    ubUid: { type: sql.Int, value: traceIds.updatedBy ? Number(traceIds.updatedBy) : null },
    uaUid: { type: sql.Int, value: updatedActorId },
  })).recordset?.[0] || {};
  return {
    CustCode: p.CustCode || null,
    CustDocName: p.CustDocName || null,
    CustAddress: [p.CustAddr1, p.CustAddr2, p.Amphur, p.Province, p.PostCode]
      .map(v => String(v || '').trim()).filter(Boolean).join(' ') || null,
    CustTel: [p.ContTel1, p.ContTel].map(v => String(v || '').trim()).find(v => v && !/^tax/i.test(v)) || null,
    SalesName: p.SalesName || null,
    CustomerPrimarySalesName: p.CustomerPrimarySalesName || null,
    CreatedByName: p.CreatedByName || null,
    CreatedByActorName: enteredActorId ? (p.CreatedByActorName || null) : null,
    UpdatedByName: p.UpdatedByName || null,
    UpdatedByActorName: updatedActorId ? (p.UpdatedByActorName || null) : null,
  };
}

async function loadNativeQuotationBySoid(soid) {
  const r = await wfQuery(`
    SELECT TOP 1
      -CAST(qu.SOID AS INT) AS Id,
      CAST(1 AS BIT) AS IsNativeOnly,
      CAST(qu.SOID AS INT) AS NativeQuoteSOID,
      qu.DocuNo AS QuoteNo,
      CAST(qu.CustID AS NVARCHAR(20)) AS CustId,
      qu.CustName,
      CAST(qu.ExpireDate AS DATE) AS ValidUntil,
      ${nativeQuoteStatusSql('qu', 'qc')} AS Status,
      CAST(NULL AS INT) AS SalesUserId,
      CAST(NULL AS INT) AS ConvertedSoId,
      CAST(qu.Remark AS NVARCHAR(500)) AS Remark,
      CAST(qu.DocuDate AS DATETIME2) AS CreatedAt,
      CAST(qu.DocuDate AS DATETIME2) AS UpdatedAt,
      CAST(qu.SOID AS INT) AS WinspeedQuoteSOID,
      qu.DocuNo AS WinspeedQuoteNo,
      CAST(NULL AS DATETIME2) AS WinspeedQuoteSyncedAt,
      CAST(qc.SOID AS INT) AS WinspeedConfirmSOID,
      qc.DocuNo AS WinspeedConfirmNo,
      CAST(NULL AS DATETIME2) AS WinspeedConfirmSyncedAt,
      CAST(qu.SOID AS INT) AS WinspeedEstimateID,
      qu.DocuNo AS WinspeedEstimateNo,
      CAST(NULL AS DATETIME2) AS WinspeedEstimateSyncedAt,
      CAST(ISNULL(qc.SOID, qu.SOID) AS VARCHAR(50)) AS LineSourceSOID
    FROM dbo.SOHD qu WITH (NOLOCK)
    OUTER APPLY (
      SELECT TOP 1 qc2.SOID, qc2.DocuNo
      FROM dbo.SOHD qc2 WITH (NOLOCK)
      WHERE qc2.DocuType = '113'
        AND qc2.RefNo = qu.DocuNo
        AND ISNULL(qc2.DocuStatus, 'N') <> 'C'
      ORDER BY qc2.SOID DESC
    ) qc
    WHERE qu.DocuType = '102'
      AND ISNUMERIC(CONVERT(VARCHAR(50), qu.SOID)) = 1
      AND CAST(qu.SOID AS INT) = @soid
  `, { soid: { type: sql.Int, value: Number(soid) } });
  const q = r.recordset?.[0];
  if (!q) return null;

  const lines = (await wfQuery(`
    SELECT
      CAST(NULL AS INT) AS Id,
      d.ListNo AS LineNum,
      CAST(d.GoodID AS NVARCHAR(20)) AS GoodId,
      ISNULL(g.GoodCode, CAST(d.GoodID AS NVARCHAR(50))) AS GoodCode,
      ISNULL(NULLIF(d.GoodName, ''), g.GoodName1) AS GoodName,
      CAST(ISNULL(d.GoodQty2, 0) AS DECIMAL(12,3)) AS QtyTon,
      CAST(ISNULL(d.GoodPrice2, 0) AS DECIMAL(12,2)) AS PricePerTon,
      CAST(ISNULL(d.GoodPrice2, 0) AS DECIMAL(12,2)) AS NetPricePerTon,
      CAST(ISNULL(d.GoodAmnt, ISNULL(d.GoodQty2, 0) * ISNULL(d.GoodPrice2, 0)) AS DECIMAL(18,2)) AS LineAmount
    FROM dbo.SODT d WITH (NOLOCK)
    LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = d.GoodID
    WHERE CONVERT(VARCHAR(50), d.SOID) = @soid
    ORDER BY d.ListNo
  `, { soid: { type: sql.VarChar(50), value: String(q.LineSourceSOID) } })).recordset || [];

  const totalTon = lines.reduce((sum, line) => sum + Number(line.QtyTon || 0), 0);
  const totalAmount = lines.reduce((sum, line) => sum + Number(line.LineAmount || (Number(line.QtyTon || 0) * Number(line.PricePerTon || 0))), 0);
  return {
    ...q,
    lines,
    LineCount: lines.length,
    TotalTon: totalTon,
    TotalAmount: totalAmount,
    SourceSoCount: 0,
  };
}

// GET /api/quotation
router.get('/', async (req, res) => {
  try {
    const { status } = req.query;
    const hasSource = await hasQuoteSourceTable();
    const hasGiveaway = await hasQuoteLineGiveawayColumn();
    const hasAttrQuote = await hasAttributionColumns(wfQuery, 'wf.Quotation');
    const giveawayFilter = hasGiveaway ? 'AND ISNULL(l.IsGiveaway, 0) = 0' : '';
    const maePuiMaxValidDays = await getMaePuiMaxValidDays();
    // R12 O-4: own + team quotations only (ADMIN/C_LEVEL/ACCOUNTING and operational roles see all)
    const scope = await getVisibleScope(req.user);
    const conds = [];
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const inputs = { globalStartDate: { type: sql.Date, value: dataWindow.businessDate },
      globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } };
    if (status) { conds.push('q.Status = @st'); inputs.st = { type: sql.NVarChar(20), value: status }; }
    if (!scope.all) {
      const f = scopeFilter(scope, { userCol: 'q.SalesUserId', empCol: 'q.OwnerEmpId', prefix: 'qs' });
      conds.push(f.sql);
      Object.assign(inputs, f.inputs);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const r = await wfQuery(`
      WITH Rows AS (
        SELECT
          q.Id,
          CAST(0 AS BIT) AS IsNativeOnly,
          q.QuoteNo,
          q.CustId,
          q.CustName,
          q.ValidUntil,
          -- past its validity (Bangkok business date) an open quotation reads EXPIRED until it is extended;
          -- it used to stay open forever (UAT 2026-10-09, QT-07)
          CASE WHEN q.Status IN ('DRAFT', 'SENT', 'ACCEPTED') AND q.ValidUntil < CAST(DATEADD(hour, 7, GETUTCDATE()) AS DATE)
               THEN 'EXPIRED' ELSE q.Status END AS Status,
          q.SalesUserId,
          q.ConvertedSoId,
          -- the draft's number, or the booking's once the draft is confirmed (the draft row is then gone)
          COALESCE((SELECT TOP 1 d.WfRef FROM wf.SalesOrder d WHERE d.Id = q.ConvertedSoId),
                   (SELECT TOP 1 x.WfRef FROM wf.SalesOrderExt x WHERE x.SourceDraftId = q.ConvertedSoId)) AS ConvertedWfRef,
          q.Remark,
          q.CreatedAt,
          q.UpdatedAt,
          q.WinspeedQuoteSOID,
          q.WinspeedQuoteNo,
          q.WinspeedQuoteSyncedAt,
          q.WinspeedConfirmSOID,
          q.WinspeedConfirmNo,
          q.WinspeedConfirmSyncedAt,
          q.WinspeedQuoteSOID AS WinspeedEstimateID,
          q.WinspeedQuoteNo AS WinspeedEstimateNo,
          q.WinspeedQuoteSyncedAt AS WinspeedEstimateSyncedAt,
          COALESCE(u.DisplayName, NULLIF(LTRIM(RTRIM(eSale.EmpName)), '')) AS SalesName,
          ${hasAttrQuote ? 'q.CustomerPrimaryEmpId' : 'CAST(NULL AS INT)'} AS CustomerPrimaryEmpId,
          ${hasAttrQuote ? 'q.CustomerPrimarySalesUserId' : 'CAST(NULL AS INT)'} AS CustomerPrimarySalesUserId,
          ${hasAttrQuote ? "COALESCE(uPrim.DisplayName, NULLIF(LTRIM(RTRIM(ePrim.EmpName)), ''))" : 'CAST(NULL AS NVARCHAR(200))'} AS CustomerPrimarySalesName,
          ${hasAttrQuote ? 'COALESCE(q.ResolvedEmpId, qh.EmpID)' : 'qh.EmpID'} AS ResolvedEmpId,
          ${hasAttrQuote ? 'q.EmpIdSource' : 'CAST(NULL AS NVARCHAR(40))'} AS EmpIdSource,
          q.EnteredByUserId,
          q.EnteredActorUserId,
          uEnt.DisplayName AS CreatedByName,
          uEntAct.DisplayName AS CreatedByActorName,
          q.UpdatedBy,
          q.UpdatedActorUserId,
          uUpd.DisplayName AS UpdatedByName,
          uUpdAct.DisplayName AS UpdatedByActorName,
          CASE WHEN ISNULL(appAgg.LineCount, 0) > 0 THEN appAgg.LineCount ELSE ISNULL(nativeAgg.LineCount, 0) END AS LineCount,
          CASE WHEN ISNULL(appAgg.LineCount, 0) > 0 THEN ISNULL(appAgg.TotalTon, 0) ELSE ISNULL(nativeAgg.TotalTon, 0) END AS TotalTon,
          CASE WHEN ISNULL(appAgg.LineCount, 0) > 0 THEN ISNULL(appAgg.TotalAmount, 0) ELSE ISNULL(nativeAgg.TotalAmount, 0) END AS TotalAmount,
          ${hasSource ? `(SELECT COUNT(1) FROM wf.QuotationSourceSO src WHERE src.QuoteId = q.Id)` : `CAST(0 AS INT)`} AS SourceSoCount,
          CAST(u.EmpId AS VARCHAR(20)) AS OwnerEmpId,
          CAST(CASE WHEN EXISTS (
            SELECT 1
            FROM wf.QuotationLine l WITH (NOLOCK)
            JOIN dbo.EMGood g WITH (NOLOCK)
              ON (
                CASE WHEN l.GoodId NOT LIKE N'%[^0-9]%' AND LEN(l.GoodId) BETWEEN 1 AND 9
                     THEN CAST(l.GoodId AS INT) ELSE NULL END = g.GoodID
                OR (NULLIF(l.GoodCode, '') IS NOT NULL AND g.GoodCode = l.GoodCode)
              )
            LEFT JOIN dbo.EMGoodGroup gg WITH (NOLOCK) ON gg.GoodGroupID = g.GoodGroupID
            WHERE l.QuoteId = q.Id
              ${giveawayFilter}
              AND (g.GoodGroupID = 1004 OR gg.GoodGroupName LIKE N'%แม่ปุ๋ย%')
          ) OR (
            NOT EXISTS (SELECT 1 FROM wf.QuotationLine l2 WITH (NOLOCK) WHERE l2.QuoteId = q.Id)
            AND q.WinspeedQuoteSOID IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM dbo.SODT d WITH (NOLOCK)
              JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = d.GoodID
              LEFT JOIN dbo.EMGoodGroup gg WITH (NOLOCK) ON gg.GoodGroupID = g.GoodGroupID
              WHERE CONVERT(VARCHAR(50), d.SOID) = CONVERT(VARCHAR(50), q.WinspeedQuoteSOID)
                AND ISNULL(d.FreeFlag, 'N') <> 'Y'
                AND (g.GoodGroupID = 1004 OR gg.GoodGroupName LIKE N'%แม่ปุ๋ย%')
            )
          ) THEN 1 ELSE 0 END AS BIT) AS HasMaePui
        FROM wf.Quotation q WITH (NOLOCK)
        LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = q.SalesUserId
        LEFT JOIN dbo.SOHD qh WITH (NOLOCK) ON qh.SOID = q.WinspeedQuoteSOID
        LEFT JOIN dbo.EMEmp eSale WITH (NOLOCK) ON eSale.EmpID = COALESCE(
          CASE WHEN u.EmpId IS NOT NULL AND LTRIM(RTRIM(u.EmpId)) <> '' AND LTRIM(RTRIM(u.EmpId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(u.EmpId))) <= 9
               THEN CAST(LTRIM(RTRIM(u.EmpId)) AS INT) ELSE NULL END,
          qh.EmpID
        )
        LEFT JOIN wf.AppUser uEnt WITH (NOLOCK) ON uEnt.Id = q.EnteredByUserId
        LEFT JOIN wf.AppUser uEntAct WITH (NOLOCK) ON uEntAct.Id = q.EnteredActorUserId
        LEFT JOIN wf.AppUser uUpd WITH (NOLOCK) ON uUpd.Id = q.UpdatedBy
        LEFT JOIN wf.AppUser uUpdAct WITH (NOLOCK) ON uUpdAct.Id = q.UpdatedActorUserId
        ${hasAttrQuote ? 'LEFT JOIN wf.AppUser uPrim WITH (NOLOCK) ON uPrim.Id = q.CustomerPrimarySalesUserId LEFT JOIN dbo.EMEmp ePrim WITH (NOLOCK) ON ePrim.EmpID = q.CustomerPrimaryEmpId' : ''}
        OUTER APPLY (
          SELECT COUNT(1) AS LineCount,
                 SUM(CAST(ISNULL(l.QtyTon, 0) AS DECIMAL(18,3))) AS TotalTon,
                 SUM(CAST(ISNULL(l.QtyTon, 0) * ISNULL(l.PricePerTon, 0) AS DECIMAL(18,2))) AS TotalAmount
          FROM wf.QuotationLine l WITH (NOLOCK)
          WHERE l.QuoteId = q.Id
        ) appAgg
        OUTER APPLY (
          SELECT COUNT(1) AS LineCount,
                 SUM(CAST(ISNULL(d.GoodQty2, 0) AS DECIMAL(18,3))) AS TotalTon,
                 SUM(CAST(ISNULL(d.GoodAmnt, ISNULL(d.GoodQty2, 0) * ISNULL(d.GoodPrice2, 0)) AS DECIMAL(18,2))) AS TotalAmount
          FROM dbo.SODT d WITH (NOLOCK)
          WHERE q.WinspeedQuoteSOID IS NOT NULL
            AND CONVERT(VARCHAR(50), d.SOID) = CONVERT(VARCHAR(50), q.WinspeedQuoteSOID)
        ) nativeAgg
        WHERE q.CreatedAt >= @globalStartUtc

        UNION ALL

        SELECT
          -CAST(qu.SOID AS INT) AS Id,
          CAST(1 AS BIT) AS IsNativeOnly,
          qu.DocuNo AS QuoteNo,
          CAST(qu.CustID AS NVARCHAR(20)) AS CustId,
          qu.CustName,
          CAST(qu.ExpireDate AS DATE) AS ValidUntil,
          ${nativeQuoteStatusSql('qu', 'qc')} AS Status,
          CAST(NULL AS INT) AS SalesUserId,
          CAST(NULL AS INT) AS ConvertedSoId,
          CAST(NULL AS NVARCHAR(50)) AS ConvertedWfRef,
          CAST(qu.Remark AS NVARCHAR(500)) AS Remark,
          CAST(qu.DocuDate AS DATETIME2) AS CreatedAt,
          CAST(qu.DocuDate AS DATETIME2) AS UpdatedAt,
          CAST(qu.SOID AS INT) AS WinspeedQuoteSOID,
          qu.DocuNo AS WinspeedQuoteNo,
          CAST(NULL AS DATETIME2) AS WinspeedQuoteSyncedAt,
          CAST(qc.SOID AS INT) AS WinspeedConfirmSOID,
          qc.DocuNo AS WinspeedConfirmNo,
          CAST(NULL AS DATETIME2) AS WinspeedConfirmSyncedAt,
          CAST(qu.SOID AS INT) AS WinspeedEstimateID,
          qu.DocuNo AS WinspeedEstimateNo,
          CAST(NULL AS DATETIME2) AS WinspeedEstimateSyncedAt,
          NULLIF(LTRIM(RTRIM(eSale.EmpName)), '') AS SalesName,
          CAST(NULL AS INT) AS CustomerPrimaryEmpId,
          CAST(NULL AS INT) AS CustomerPrimarySalesUserId,
          CAST(NULL AS NVARCHAR(200)) AS CustomerPrimarySalesName,
          qu.EmpID AS ResolvedEmpId,
          CAST(NULL AS NVARCHAR(40)) AS EmpIdSource,
          CAST(NULL AS INT) AS EnteredByUserId,
          CAST(NULL AS INT) AS EnteredActorUserId,
          CAST(NULL AS NVARCHAR(100)) AS CreatedByName,
          CAST(NULL AS NVARCHAR(100)) AS CreatedByActorName,
          CAST(NULL AS INT) AS UpdatedBy,
          CAST(NULL AS INT) AS UpdatedActorUserId,
          CAST(NULL AS NVARCHAR(100)) AS UpdatedByName,
          CAST(NULL AS NVARCHAR(100)) AS UpdatedByActorName,
          ISNULL(agg.LineCount, 0) AS LineCount,
          ISNULL(agg.TotalTon, 0) AS TotalTon,
          ISNULL(agg.TotalAmount, 0) AS TotalAmount,
          CAST(0 AS INT) AS SourceSoCount,
          CAST(qu.EmpID AS VARCHAR(20)) AS OwnerEmpId,
          CAST(CASE WHEN EXISTS (
            SELECT 1
            FROM dbo.SODT d WITH (NOLOCK)
            JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = d.GoodID
            LEFT JOIN dbo.EMGoodGroup gg WITH (NOLOCK) ON gg.GoodGroupID = g.GoodGroupID
            WHERE CONVERT(VARCHAR(50), d.SOID) = CONVERT(VARCHAR(50), ISNULL(qc.SOID, qu.SOID))
              AND ISNULL(d.FreeFlag, 'N') <> 'Y'
              AND (g.GoodGroupID = 1004 OR gg.GoodGroupName LIKE N'%แม่ปุ๋ย%')
          ) THEN 1 ELSE 0 END AS BIT) AS HasMaePui
        FROM dbo.SOHD qu WITH (NOLOCK)
        LEFT JOIN dbo.EMEmp eSale WITH (NOLOCK) ON eSale.EmpID = qu.EmpID
        OUTER APPLY (
          SELECT TOP 1 qc2.SOID, qc2.DocuNo
          FROM dbo.SOHD qc2 WITH (NOLOCK)
          WHERE qc2.DocuType = '113'
            AND qc2.RefNo = qu.DocuNo
            AND ISNULL(qc2.DocuStatus, 'N') <> 'C'
          ORDER BY qc2.SOID DESC
        ) qc
        OUTER APPLY (
          SELECT COUNT(1) AS LineCount,
                 SUM(CAST(ISNULL(d.GoodQty2, 0) AS DECIMAL(18,3))) AS TotalTon,
                 SUM(CAST(ISNULL(d.GoodAmnt, ISNULL(d.GoodQty2, 0) * ISNULL(d.GoodPrice2, 0)) AS DECIMAL(18,2))) AS TotalAmount
          FROM dbo.SODT d WITH (NOLOCK)
          WHERE CONVERT(VARCHAR(50), d.SOID) = CONVERT(VARCHAR(50), ISNULL(qc.SOID, qu.SOID))
        ) agg
        WHERE qu.DocuType = '102' AND qu.DocuDate >= @globalStartDate
          AND ISNUMERIC(CONVERT(VARCHAR(50), qu.SOID)) = 1
          AND NOT EXISTS (
            SELECT 1
            FROM wf.Quotation q WITH (NOLOCK)
            WHERE q.WinspeedQuoteSOID = CAST(qu.SOID AS INT)
               OR q.WinspeedQuoteNo = qu.DocuNo
          )
      )
      SELECT q.*
      FROM Rows q
      ${where}
      ORDER BY q.CreatedAt DESC, q.Id DESC
    `, inputs);
    res.json((r.recordset || []).map(row => {
      const enteredActorId = resolveActorIfDifferent(row.EnteredByUserId, row.EnteredActorUserId);
      const updatedActorId = resolveActorIfDifferent(row.UpdatedBy, row.UpdatedActorUserId);
      return {
        ...row,
        EnteredActorUserId: enteredActorId,
        CreatedByActorName: enteredActorId ? (row.CreatedByActorName || null) : null,
        UpdatedActorUserId: updatedActorId,
        UpdatedByActorName: updatedActorId ? (row.UpdatedByActorName || null) : null,
        HasMaePui: !!row.HasMaePui,
        MaePuiMaxValidDays: maePuiMaxValidDays,
      };
    }));
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// A direct ID or mutation must not bypass the list's data-start boundary.
async function quotationInDataWindow(id) {
  const value = Number(id);
  if (!Number.isSafeInteger(value) || value === 0 || Math.abs(value) > 2147483647) return false;
  const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
  const native = value < 0;
  const result = await wfQuery(native
    ? `SELECT TOP 1 1 AS Visible FROM dbo.SOHD WHERE SOID=@id AND DocuType=102 AND DocuDate>=@cut`
    : `SELECT TOP 1 1 AS Visible FROM wf.Quotation WHERE Id=@id AND CreatedAt>=@cut`, {
      id: { type: sql.Int, value: Math.abs(value) },
      cut: { type: native ? sql.Date : sql.DateTime2, value: native ? dataWindow.businessDate : dataWindow.utcInstant },
    });
  return Boolean(result.recordset?.length);
}

// GET /api/quotation/:id
// R12 O-4: status / validity / convert act only on quotations inside the user's scope
async function requireQuotationInScope(req, res, next) {
  try {
    if (!(await quotationInDataWindow(req.params.id))) return res.status(404).json({ message: 'ไม่พบใบเสนอราคา' });
    const scope = await getVisibleScope(req.user);
    if (scope.all) return next();
    const q = (await wfQuery(`SELECT SalesUserId FROM wf.Quotation WHERE Id=@id`,
      { id: { type: sql.Int, value: Number(req.params.id) } })).recordset?.[0];
    if (!q || !inScope(scope, { userId: q.SalesUserId })) return res.status(404).json({ message: 'ไม่พบใบเสนอราคา' });
    next();
  } catch (e) { res.status(500).json({ message: e.message }); }
}

router.get('/:id/extend-preview', requireCapability('quotation.manage'), requireQuotationInScope, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ message: 'สามารถขยายเวลาได้เฉพาะใบเสนอราคาที่สร้างในระบบเท่านั้น' });
    }
    const q = (await wfQuery(`SELECT * FROM wf.Quotation WHERE Id=@id`, { id: { type: sql.Int, value: id } })).recordset?.[0];
    if (!q) return res.status(404).json({ message: 'ไม่พบใบเสนอราคา' });

    const hasGiveaway = await hasQuoteLineGiveawayColumn();
    let rawLines = (await wfQuery(
      `SELECT Id, LineNum, GoodId, GoodCode, GoodName, QtyTon, PricePerTon, NetPricePerTon${hasGiveaway ? ', IsGiveaway' : ''} FROM wf.QuotationLine WHERE QuoteId=@id ORDER BY LineNum`,
      { id: { type: sql.Int, value: q.Id } }
    )).recordset || [];
    if (!rawLines.length && q.WinspeedQuoteSOID) {
      const native = await loadNativeQuotationBySoid(q.WinspeedQuoteSOID);
      rawLines = native?.lines || [];
    }

    const maePuiInfo = await inspectMaePuiGoods(rawLines);
    const maxDays = await getMaePuiMaxValidDays();
    const today = toBangkokDateString(new Date());
    const maxValidUntil = maePuiInfo.hasMaePui ? addBangkokDaysDateStr(today, maxDays) : null;

    const linesWithGroups = enrichLinesWithGroupInfo(rawLines, maePuiInfo.groupByGoodKey);
    const coverage = await evaluateSellingPriceFloor({
      lines: linesWithGroups.map(line => ({ ...line, pricePerTon: Number(line.PricePerTon ?? 0) })),
      asOfDate: today,
    });
    const missingCost = new Set((coverage.missingCost || []).map(item => item.lineIndex));
    const enrichedLines = [];
    for (const [lineIndex, line] of linesWithGroups.entries()) {
      let currentAnnouncedPrice = null;
      let priceStatus = 'UNKNOWN';
      if (!line.IsGiveaway) {
        try {
          const auth = await resolveAuthoritativePrice({
            custId: q.CustId,
            goodId: line.GoodId,
            goodCode: line.GoodCode,
            asOfDate: today,
          });
          if (auth?.hasAnnouncedPrice && auth.announcedPrice != null) {
            currentAnnouncedPrice = Number(auth.announcedPrice);
            priceStatus = auth.priceStatus || 'ACTIVE';
          }
        } catch (err) { if (err.code === 'AMBIGUOUS_CUSTOMER_ID') throw err; /* keep null if price lookup fails */ }
      }
      const oldPrice = Number(line.PricePerTon || 0);
      enrichedLines.push({
        ...line,
        PricePerTon: oldPrice,
        CurrentAnnouncedPrice: currentAnnouncedPrice,
        PriceDiff: currentAnnouncedPrice != null ? Number((oldPrice - currentAnnouncedPrice).toFixed(2)) : null,
        PriceStatus: priceStatus,
        MissingCost: missingCost.has(lineIndex),
      });
    }

    res.json({
      id: q.Id,
      quoteNo: q.QuoteNo,
      custId: q.CustId,
      custName: q.CustName,
      status: isPastValidity(q) ? 'EXPIRED' : q.Status,
      currentValidUntil: q.ValidUntil ? String(new Date(q.ValidUntil).toISOString()).slice(0, 10) : null,
      today,
      hasMaePui: maePuiInfo.hasMaePui,
      maxValidDays: maePuiInfo.hasMaePui ? maxDays : null,
      maePuiMaxValidDays: maxDays,
      maxValidUntil,
      requiresPriceReview: maePuiInfo.hasMaePui,
      lines: enrichedLines,
    });
  } catch (e) { res.status(e.statusCode || 500).json({ message: e.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    const hasSource = await hasQuoteSourceTable();
    const id = Number(req.params.id);
    if (!(await quotationInDataWindow(id))) return res.status(404).json({ message: 'ไม่พบใบเสนอราคา' });
    const scope = await getVisibleScope(req.user);
    const maePuiMaxValidDays = await getMaePuiMaxValidDays();
    if (Number.isInteger(id) && id < 0) {
      const native = await loadNativeQuotationBySoid(Math.abs(id));
      if (!native) return res.status(404).json({ message: 'quotation not found' });
      if (!scope.all) {
        const owner = (await wfQuery(`SELECT CAST(EmpID AS VARCHAR(20)) AS EmpID FROM dbo.SOHD WITH (NOLOCK) WHERE SOID=@sid`, { sid: { type: sql.Int, value: Math.abs(id) } })).recordset?.[0];
        if (!inScope(scope, { empId: owner?.EmpID })) return res.status(404).json({ message: 'quotation not found' });
      }
      const nativeMaePui = await inspectMaePuiGoods(native.lines);
      const nativeLines = enrichLinesWithGroupInfo(native.lines, nativeMaePui.groupByGoodKey);
      const custBillType = await lookupCustomerBillType(wfQuery, native.CustId);
      const resolvedPrefix = custBillType.DefaultBillPrefix || 'I';
      return res.json({
        ...native,
        ...(await quotationParty(native.CustId, null, Math.abs(id))),
        ...custBillType,
        EnteredByUserId: null,
        EnteredActorUserId: null,
        CreatedByName: null,
        CreatedByActorName: null,
        UpdatedBy: null,
        UpdatedActorUserId: null,
        UpdatedByName: null,
        UpdatedByActorName: null,
        SoPrefix: resolvedPrefix,
        lines: nativeLines,
        HasMaePui: nativeMaePui.hasMaePui,
        MaePuiMaxValidDays: maePuiMaxValidDays,
      });
    }

    const q = (await wfQuery(`SELECT * FROM wf.Quotation WHERE Id=@id`, { id: { type: sql.Int, value: id } })).recordset?.[0];
    if (!q || !inScope(scope, { userId: q.SalesUserId })) return res.status(404).json({ message: 'ไม่พบใบเสนอราคา' });
    if (isPastValidity(q)) q.Status = 'EXPIRED';
    let lines = (await wfQuery(`SELECT * FROM wf.QuotationLine WHERE QuoteId=@id ORDER BY LineNum`, { id: { type: sql.Int, value: q.Id } })).recordset || [];
    if (!lines.length && q.WinspeedQuoteSOID) {
      const native = await loadNativeQuotationBySoid(q.WinspeedQuoteSOID);
      lines = native?.lines || [];
    }
    const sourceSos = hasSource
      ? (await wfQuery(`
          SELECT src.SoId, src.SourceWfRef, so.Status, so.SoPrefix, so.CustId, so.CustName, so.TruckPlate, so.TranspId, so.CreditDays, so.IsOwnTruck, so.NoTruckRequired, so.PSling, so.DeliveryDate, so.TruckRemark, so.BillRemark
          FROM wf.QuotationSourceSO src
          LEFT JOIN wf.SalesOrder so ON so.Id = src.SoId
          WHERE src.QuoteId=@id
          ORDER BY src.Id
        `, { id: { type: sql.Int, value: q.Id } })).recordset || []
      : [];
      
    // A quotation made directly has no source bill, so its bill takes the customer's own credit terms.
    if (!sourceSos.length && /^\d+$/.test(String(q.CustId || '').trim())) {
      const cust = (await wfQuery(`SELECT CreditDays FROM dbo.EMCust WITH (NOLOCK) WHERE CustID=@cid`, {
        cid: { type: sql.Int, value: Number(q.CustId) },
      })).recordset?.[0];
      q.CreditDays = cust?.CreditDays ?? 0;
    }

    const custBillType = await lookupCustomerBillType(wfQuery, q.CustId);

    if (sourceSos.length > 0) {
      const firstSo = sourceSos[0];
      q.TruckPlate = firstSo.TruckPlate;
      q.TranspId = firstSo.TranspId;
      q.CreditDays = firstSo.CreditDays;
      q.IsOwnTruck = !!firstSo.IsOwnTruck;
      q.NoTruckRequired = !!firstSo.NoTruckRequired;
      q.PSling = !!firstSo.PSling;
      q.DeliveryDate = firstSo.DeliveryDate;
      q.TruckRemark = firstSo.TruckRemark;
      q.BillRemark = firstSo.BillRemark;

      const soIds = sourceSos.map(s => Number(s.SoId)).filter(n => Number.isInteger(n));
      if (soIds.length > 0) {
        const sourceLines = (await wfQuery(`
          SELECT GoodId, MasterQty, ChildQty, LoadSequence
          FROM wf.SalesOrderLine
          WHERE SoId IN (${soIds.join(',')})
        `)).recordset || [];
        for (const line of lines) {
          const match = sourceLines.find(sl => String(sl.GoodId) === String(line.GoodId));
          if (match) {
            line.MasterQty = match.MasterQty;
            line.ChildQty = match.ChildQty;
            line.LoadSequence = match.LoadSequence;
          }
        }
      }
    }

    const maePuiInfo = await inspectMaePuiGoods(lines);
    const enrichedLines = enrichLinesWithGroupInfo(lines, maePuiInfo.groupByGoodKey);
    const totalTon = enrichedLines.reduce((sum, line) => sum + Number(line.QtyTon || 0), 0);
    const totalAmount = enrichedLines.reduce((sum, line) => sum + Number(line.LineAmount || (Number(line.QtyTon || 0) * Number(line.PricePerTon || 0))), 0);
    const party = await quotationParty(q.CustId, q.SalesUserId, q.WinspeedQuoteSOID, {
      enteredByUserId: q.EnteredByUserId,
      enteredActorUserId: q.EnteredActorUserId,
      updatedBy: q.UpdatedBy,
      updatedActorUserId: q.UpdatedActorUserId,
      customerPrimaryEmpId: q.CustomerPrimaryEmpId ?? null,
      customerPrimarySalesUserId: q.CustomerPrimarySalesUserId ?? null,
    });
    const resolvedPrefix = custBillType.DefaultBillPrefix || q.SoPrefix || sourceSos[0]?.SoPrefix || 'I';
    const enteredActorId = resolveActorIfDifferent(q.EnteredByUserId, q.EnteredActorUserId);
    const updatedActorId = resolveActorIfDifferent(q.UpdatedBy, q.UpdatedActorUserId);
    res.json({
      ...q,
      ...party,
      ...custBillType,
      EnteredActorUserId: enteredActorId,
      UpdatedActorUserId: updatedActorId,
      SoPrefix: resolvedPrefix,
      lines: enrichedLines,
      sourceSos,
      LineCount: enrichedLines.length,
      TotalTon: totalTon,
      TotalAmount: totalAmount,
      HasMaePui: maePuiInfo.hasMaePui,
      MaePuiMaxValidDays: maePuiMaxValidDays,
    });
  } catch (e) { res.status(e.statusCode || 500).json({ message: e.message }); }
});

// Read-only preview: return only line indexes, never cost amounts. Mutations
// still apply their own price-floor check when saved.
router.post('/price-coverage', requireCapability('quotation.create'), async (req, res) => {
  try {
    const lines = req.body?.lines;
    if (!Array.isArray(lines) || lines.length > 100) return res.status(400).json({ message: 'รายการสินค้าไม่ถูกต้อง' });
    const coverage = await evaluateSellingPriceFloor({ lines, asOfDate: toBangkokDateString(new Date()) });
    return res.json({ missingCostLineIndexes: (coverage.missingCost || []).map(item => item.lineIndex) });
  } catch (e) {
    return res.status(e.status || 500).json({ message: 'ไม่สามารถตรวจเกณฑ์ราคาได้' });
  }
});

// POST /api/quotation
router.post('/', requireCapability('quotation.create'), async (req, res) => {
  try {
    await assertNativeQuotationReady();
    const { custId, custName, validUntil, validDays, remark, lines, salesUserId: impersonatedId, soPrefix: rawSoPrefix } = req.body;
    if (!custId || !lines?.length) return res.status(400).json({ message: 'custId และ lines จำเป็น' });
    const hasGiveaway = await hasQuoteLineGiveawayColumn();
    const hasSoPrefixCol = await hasQuoteSoPrefixColumn();
    const actorRole = String(req.user.role || '').toUpperCase();
    let actualSalesUserId = req.user.sub;
    if (impersonatedId && Number(impersonatedId) !== Number(req.user.sub) && ENTER_FOR_OTHERS_ROLES.includes(actorRole)) {
      const scope = await getVisibleScope(req.user);
      if (!inScope(scope, { userId: Number(impersonatedId) })) {
        return res.status(403).json({ message: 'ผู้ขายอยู่นอกสายงานที่มีสิทธิ์' });
      }
      actualSalesUserId = Number(impersonatedId);
    }
    const custBillType = await lookupCustomerBillType(wfQuery, custId);
    const requestedPrefix = ['I', 'K'].includes(String(rawSoPrefix || '').trim().toUpperCase())
      ? String(rawSoPrefix).trim().toUpperCase()
      : 'I';
    const effectiveSoPrefix = custBillType.DefaultBillPrefix || requestedPrefix;
    const maePuiInfo = await inspectMaePuiGoods(lines);
    const maxDays = await getMaePuiMaxValidDays();
    const normalizedValidUntil = normalizeValidUntil(validUntil, validDays, {
      defaultDays: maePuiInfo.hasMaePui ? maxDays : 15,
      strictValidDays: maePuiInfo.hasMaePui,
    });
    assertMaePuiValidityAllowed({
      hasMaePui: maePuiInfo.hasMaePui,
      validUntilDate: normalizedValidUntil,
      requestedValidDays: validDays,
      maxDays,
    });
    const todayStr = toBangkokDateString(new Date());
    await assertPriceBookLinesSellable({ lines, asOfDate: todayStr });
    const coverage = await assertPricesAboveCost({ lines, asOfDate: todayStr });

    const createStamp = resolveTraceStamp(req.user);
    const result = await wfTransaction(async tx => {
      const queryTx = (text, inputs = {}) => {
        const r = tx.request();
        for (const [k, v] of Object.entries(inputs)) r.input(k, v.type, v.value);
        return r.query(text);
      };
      const attribution = await resolveSalesAttribution(queryTx, {
        custId,
        req,
        explicitSalesUserId: actualSalesUserId,
      });
      const resolvedSalesUserId = attribution.salesUserId ?? actualSalesUserId;
      const hasAttrQuoteCols = await hasAttributionColumns(queryTx, 'wf.Quotation');
      const quoteNo = await nextNativeDocNo(tx, 'QU');
      const qr = tx.request();
      qr.input('no', sql.NVarChar(30), quoteNo);
      qr.input('cid', sql.NVarChar(20), String(custId || ''));
      qr.input('cnm', sql.NVarChar(200), String(custName || ''));
      qr.input('vu', sql.Date, normalizedValidUntil);
      qr.input('rm', sql.NVarChar(500), remark || null);
      qr.input('su', sql.Int, resolvedSalesUserId);
      qr.input('eb', sql.Int, createStamp.userId);
      qr.input('ea', sql.Int, createStamp.actorUserId);
      if (hasSoPrefixCol) qr.input('sp', sql.NVarChar(5), effectiveSoPrefix);
      if (hasAttrQuoteCols) {
        qr.input('cpe', sql.Int, attribution.customerPrimaryEmpId ?? null);
        qr.input('cps', sql.Int, attribution.customerPrimarySalesUserId ?? null);
        qr.input('rei', sql.Int, attribution.resolvedEmpId ?? null);
        qr.input('eis', sql.NVarChar(40), attribution.empIdSource ?? null);
      }
      const qres = await qr.query(`
        INSERT INTO wf.Quotation (QuoteNo, CustId, CustName, ValidUntil, Remark, SalesUserId, EnteredByUserId, EnteredActorUserId, Status${hasSoPrefixCol ? ', SoPrefix' : ''}${hasAttrQuoteCols ? ', CustomerPrimaryEmpId, CustomerPrimarySalesUserId, ResolvedEmpId, EmpIdSource' : ''})
        OUTPUT inserted.Id VALUES (@no, @cid, @cnm, @vu, @rm, @su, @eb, @ea, 'DRAFT'${hasSoPrefixCol ? ', @sp' : ''}${hasAttrQuoteCols ? ', @cpe, @cps, @rei, @eis' : ''})`);
      const qid = qres.recordset[0].Id;
      await logSalesAttribution(queryTx, {
        entityType: 'QUOTATION',
        eventType: 'CREATE',
        quotationId: qid,
        docuNo: quoteNo,
        custId,
        customerPrimaryEmpId: attribution.customerPrimaryEmpId,
        customerPrimarySalesUserId: attribution.customerPrimarySalesUserId,
        resolvedEmpId: attribution.resolvedEmpId,
        resolvedDeptId: attribution.resolvedDeptId,
        resolvedSalesUserId,
        effectiveUserId: attribution.effectiveUserId ?? createStamp.userId,
        actorUserId: attribution.actorUserId ?? createStamp.actorUserId,
        empIdSource: attribution.empIdSource,
      });
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i]; const lr = tx.request();
        lr.input('q', sql.Int, qid); lr.input('n', sql.Int, i + 1);
        lr.input('gid', sql.NVarChar(20), String(l.goodId)); lr.input('gc', sql.NVarChar(50), l.goodCode || '');
        lr.input('gn', sql.NVarChar(200), l.goodName || '');
        lr.input('qt', sql.Decimal(12,3), Number(l.qtyTon));
        lr.input('pp', sql.Decimal(12,2), Number(l.pricePerTon));
        lr.input('np', sql.Decimal(12,2), Number(l.netPricePerTon) || 0);
        if (hasGiveaway) lr.input('ig', sql.Bit, l.isGiveaway ? 1 : 0);
        await lr.query(`INSERT INTO wf.QuotationLine (QuoteId, LineNum, GoodId, GoodCode, GoodName, QtyTon, PricePerTon, NetPricePerTon${hasGiveaway ? ', IsGiveaway' : ''})
          VALUES (@q,@n,@gid,@gc,@gn,@qt,@pp,@np${hasGiveaway ? ',@ig' : ''})`);
      }
      const native = await syncNativeQuotation(tx, qid, [], { hasGiveawayColumn: hasGiveaway, req, attribution });
      await auditQuotation(tx, req, qid, 'CREATE', null, { status: 'DRAFT', lineCount: lines.length, soPrefix: effectiveSoPrefix });
      return { id: qid, quoteNo, native, soPrefix: effectiveSoPrefix };
    });
    res.json({
      id: result.id,
      quoteNo: result.quoteNo,
      soPrefix: result.soPrefix,
      missingCost: Boolean(coverage?.missingCost?.length),
      winspeedQuoteSoid: result.native?.quoteSoid,
      winspeedQuoteNo: result.native?.quoteNo,
      winspeedEstimateId: result.native?.quoteSoid,
      winspeedEstimateNo: result.native?.quoteNo,
    });
  } catch (e) { console.error(e); res.status(e.statusCode || e.status || 500).json({ message: e.message, code: e.code }); }
});

// POST /api/quotation/from-so-trip
router.post('/from-so-trip', requireCapability('quotation.create'), async (req, res) => {
  try {
    const soIds = [...new Set(Array.isArray(req.body?.soIds)
      ? req.body.soIds.map(Number).filter(n => Number.isInteger(n) && n > 0)
      : [])];
    const sourceRefs = [...new Set(Array.isArray(req.body?.sourceRefs)
      ? req.body.sourceRefs.map(ref => String(ref || '').trim()).filter(Boolean)
      : [])];
    if (!soIds.length && !sourceRefs.length) return res.status(400).json({ message: 'ต้องเลือก SO อย่างน้อย 1 ใบ' });
    if (!(await hasQuoteSourceTable())) {
      return res.status(400).json({ message: 'ยังไม่ได้ apply migration 042_so_trip_quotation.sql' });
    }
    await assertNativeQuotationReady();

    const orderReq = await ownerRequest();
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const orderScope = await getVisibleScope(req.user);
    orderReq.input('quoteStartUtc', sql.DateTime2, dataWindow.utcInstant);
    orderReq.input('quoteStartDate', sql.Date, dataWindow.businessDate);
    const matchByRef = sourceRefs.length > 0;
    const orderMatch = matchByRef
      ? {
          app: `so.WfRef IN (${addTextValues(orderReq, sourceRefs, 'oref')})`,
          native: `(ISNULL(ext.WfRef, hd.DocuNo) IN (${sourceRefs.map((_, i) => `@oref${i}`).join(',')}) OR hd.DocuNo IN (${sourceRefs.map((_, i) => `@oref${i}`).join(',')}))`,
          expectedCount: sourceRefs.length,
        }
      : {
          app: `so.Id IN (${addIds(orderReq, soIds)})`,
          native: `ISNUMERIC(CONVERT(VARCHAR(50), hd.SOID)) = 1 AND CAST(hd.SOID AS INT) IN (${soIds.map((_, i) => `@id${i}`).join(',')})`,
          expectedCount: soIds.length,
        };
    const orderSql = `
      SELECT SourceKind, Id, WfRef, CustId, CustName, Status, SalesUserId, OwnerEmpId, TruckPlate, DeliveryDate
      FROM (
        SELECT
          'APP' AS SourceKind,
          CAST(so.Id AS INT) AS Id,
          so.WfRef,
          so.CustId,
          so.CustName,
          so.Status,
          so.SalesUserId,
          CAST(NULL AS VARCHAR(20)) AS OwnerEmpId,
          so.TruckPlate,
          so.DeliveryDate
        FROM wf.SalesOrder so WITH (NOLOCK)
        WHERE so.CreatedAt >= @quoteStartUtc AND ${orderMatch.app}

        UNION ALL

        SELECT
          'WINSPEED' AS SourceKind,
          CAST(hd.SOID AS INT) AS Id,
          ISNULL(ext.WfRef, hd.DocuNo) AS WfRef,
          CAST(hd.CustID AS NVARCHAR(20)) AS CustId,
          hd.CustName,
          CASE
            WHEN hd.DocuStatus = 'C' THEN 'CANCELLED'
            WHEN ext.WeighOutWeight IS NOT NULL THEN 'SHIPPED'
            WHEN hd.DocuType = 104 THEN 'IMPORTED'
            WHEN ext.IsLoaded = 1 THEN 'LOADED'
            WHEN hd.PkgStatus = 'Y' THEN 'PICKING'
            WHEN ext.IsUnlocked = 1 THEN 'DRAFT'
            ELSE 'CONFIRMED'
          END AS Status,
          ext.SalesUserId,
          CAST(hd.EmpID AS VARCHAR(20)) AS OwnerEmpId,
          hd.TransRegistration AS TruckPlate,
          ISNULL(ext.DeliveryDate, CAST(hd.DocuDate AS DATE)) AS DeliveryDate
        FROM dbo.SOHD hd WITH (NOLOCK)
        LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK)
          ON CONVERT(VARCHAR(50), ext.SOID) = CONVERT(VARCHAR(50), hd.SOID)
        WHERE hd.DocuType IN (103, 104)
          AND hd.DocuDate >= @quoteStartDate
          AND ISNUMERIC(CONVERT(VARCHAR(50), hd.SOID)) = 1
          AND ${orderMatch.native}
      ) src
      ORDER BY Id
    `;
    const orders = (await orderReq.query(orderSql)).recordset || [];

    if (orders.length !== orderMatch.expectedCount) return res.status(404).json({ message: 'พบ SO ไม่ครบตามที่เลือก' });
    if (orders.some(order => !inScope(orderScope, { userId: order.SalesUserId, empId: order.OwnerEmpId })))
      return res.status(404).json({ message: 'พบ SO ไม่ครบตามที่เลือก' });
    const nonDraft = orders.find(o => o.Status !== 'DRAFT');
    if (nonDraft) return res.status(400).json({ message: `SO ${nonDraft.WfRef || nonDraft.Id} ต้องเป็นสถานะร่างก่อนทำใบเสนอราคา` });

    const custId = String(orders[0].CustId || '');
    const differentCustomer = orders.find(o => String(o.CustId || '') !== custId);
    if (differentCustomer) return res.status(400).json({ message: 'สร้างใบเสนอราคาจากหลายลูกค้าในใบเดียวไม่ได้' });

    const sourceSoIds = orders.map(o => Number(o.Id)).filter(n => Number.isInteger(n) && n > 0);
    // The legacy source table stores only SoId; refuse ambiguous APP/native IDs.
    if (new Set(sourceSoIds).size !== sourceSoIds.length) return res.status(409).json({ message: 'รหัส SO ต้นทางซ้ำกัน กรุณาเลือกใหม่' });
    const existingReq = await ownerRequest();
    const existingIn = addIds(existingReq, sourceSoIds);
    const existingSql = `
      SELECT TOP 1 q.QuoteNo, q.Status, src.SourceWfRef
      FROM wf.QuotationSourceSO src
      INNER JOIN wf.Quotation q ON q.Id = src.QuoteId
      WHERE src.SoId IN (${existingIn})
        AND q.Status IN ('DRAFT', 'SENT', 'ACCEPTED')
      ORDER BY q.Id DESC
    `;
    const existing = (await existingReq.query(existingSql)).recordset?.[0];
    if (existing) {
      return res.status(400).json({ message: `SO ${existing.SourceWfRef || ''} ถูกผูกกับใบเสนอราคา ${existing.QuoteNo} (${existing.Status}) อยู่แล้ว` });
    }

    const lineReq = await ownerRequest();
    const appIds = orders.filter(o => o.SourceKind === 'APP').map(o => Number(o.Id));
    const winspeedIds = orders.filter(o => o.SourceKind === 'WINSPEED').map(o => String(o.Id));
    const appLineWhere = appIds.length ? `WHERE sol.SoId IN (${addIds(lineReq, appIds)})` : 'WHERE 1 = 0';
    const winspeedLineWhere = winspeedIds.length ? `WHERE CONVERT(VARCHAR(50), dt.SOID) IN (${addTextValues(lineReq, winspeedIds, 'wid')})` : 'WHERE 1 = 0';
    const lineSql = `
      SELECT
        CAST(sol.GoodId AS NVARCHAR(20)) AS GoodId,
        sol.GoodCode,
        sol.GoodName,
        sol.QtyTon,
        sol.PricePerTon,
        sol.NetPricePerTon,
        ISNULL(sol.IsGiveaway, 0) AS IsGiveaway
      FROM wf.SalesOrderLine sol WITH (NOLOCK)
      ${appLineWhere}

      UNION ALL

      SELECT
        CAST(dt.GoodID AS NVARCHAR(20)) AS GoodId,
        ISNULL(g.GoodCode, CAST(dt.GoodID AS NVARCHAR(50))) AS GoodCode,
        ISNULL(NULLIF(dt.GoodName, ''), g.GoodName1) AS GoodName,
        CAST(ISNULL(dt.GoodQty2, 0) AS DECIMAL(12,3)) AS QtyTon,
        CAST(ISNULL(dt.GoodPrice2, 0) AS DECIMAL(12,2)) AS PricePerTon,
        CAST(ISNULL(ext.NetPricePerTon, dt.GoodPrice2) AS DECIMAL(12,2)) AS NetPricePerTon,
        CAST(CASE WHEN ISNULL(ext.IsGiveaway, 0) = 1 OR ISNULL(dt.FreeFlag, 'N') = 'Y' THEN 1 ELSE 0 END AS BIT) AS IsGiveaway
      FROM dbo.SODT dt WITH (NOLOCK)
      LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = dt.GoodID
      LEFT JOIN wf.SalesOrderLineExt ext WITH (NOLOCK)
        ON CONVERT(VARCHAR(50), ext.SOID) = CONVERT(VARCHAR(50), dt.SOID)
       AND ext.ListNo = dt.ListNo
      ${winspeedLineWhere}
    `;
    const rawLines = (await lineReq.query(lineSql)).recordset || [];

    const merged = new Map();
    for (const l of rawLines) {
      if (l.IsGiveaway) continue;
      const key = [l.GoodId, l.GoodCode, l.GoodName, Number(l.PricePerTon || 0), Number(l.NetPricePerTon || 0)].join('|');
      if (!merged.has(key)) {
        merged.set(key, {
          goodId: String(l.GoodId || ''),
          goodCode: String(l.GoodCode || ''),
          goodName: String(l.GoodName || ''),
          qtyTon: 0,
          pricePerTon: Number(l.PricePerTon || 0),
          netPricePerTon: Number(l.NetPricePerTon || 0),
        });
      }
      merged.get(key).qtyTon += Number(l.QtyTon || 0);
    }
    const quoteLines = Array.from(merged.values()).filter(l => l.qtyTon > 0);
    if (!quoteLines.length) return res.status(400).json({ message: 'ไม่พบรายการขายจริงสำหรับทำใบเสนอราคา (ของแถมจะไม่ถูกนำไปเสนอราคา)' });

    const maePuiInfo = await inspectMaePuiGoods(quoteLines);
    const maxDays = await getMaePuiMaxValidDays();
    const validUntil = normalizeValidUntil(req.body?.validUntil, req.body?.validDays, {
      defaultDays: maePuiInfo.hasMaePui ? maxDays : 15,
      strictValidDays: maePuiInfo.hasMaePui,
    });
    assertMaePuiValidityAllowed({
      hasMaePui: maePuiInfo.hasMaePui,
      validUntilDate: validUntil,
      requestedValidDays: req.body?.validDays,
      maxDays,
    });
    const todayStr = toBangkokDateString(new Date());
    await assertPriceBookLinesSellable({ lines: quoteLines, asOfDate: todayStr });
    const coverage = await assertPricesAboveCost({ lines: quoteLines, asOfDate: todayStr });
    const remark = req.body?.remark || `สร้างจาก Sale Trip: ${orders.map(o => o.WfRef).join(', ')}`;
    const salesUserId = (req.user.role === 'ADMIN' && req.body?.salesUserId) ? Number(req.body.salesUserId) : (orders[0].SalesUserId || req.user.sub);

    const result = await wfTransaction(async tx => {
      // Re-read the complete source under serializable locks before any write.
      // The preliminary reads are for validation only and may have raced.
      const lockedOrderReq = tx.request()
        .input('quoteStartUtc', sql.DateTime2, dataWindow.utcInstant)
        .input('quoteStartDate', sql.Date, dataWindow.businessDate);
      if (matchByRef) addTextValues(lockedOrderReq, sourceRefs, 'oref');
      else addIds(lockedOrderReq, soIds);
      const lockedOrders = (await lockedOrderReq.query(orderSql.replaceAll('WITH (NOLOCK)', 'WITH (UPDLOCK, HOLDLOCK)'))).recordset || [];
      const snapshot = rows => rows.map(row => JSON.stringify(row)).sort();
      if (JSON.stringify(snapshot(lockedOrders)) !== JSON.stringify(snapshot(orders))) {
        throw Object.assign(new Error('ข้อมูล SO ต้นทางเปลี่ยนแปลง กรุณาตรวจสอบและลองใหม่'), { statusCode: 409 });
      }
      const lockedExistingReq = tx.request();
      addIds(lockedExistingReq, sourceSoIds);
      const lockedExistingSql = existingSql.replace('wf.QuotationSourceSO src', 'wf.QuotationSourceSO src WITH (UPDLOCK, HOLDLOCK)')
        .replace('wf.Quotation q ON', 'wf.Quotation q WITH (UPDLOCK, HOLDLOCK) ON');
      if ((await lockedExistingReq.query(lockedExistingSql)).recordset?.length) {
        throw Object.assign(new Error('SO ต้นทางถูกผูกกับใบเสนอราคาแล้ว กรุณาตรวจสอบและลองใหม่'), { statusCode: 409 });
      }
      const lockedLineReq = tx.request();
      if (appIds.length) addIds(lockedLineReq, appIds);
      if (winspeedIds.length) addTextValues(lockedLineReq, winspeedIds, 'wid');
      const lockedLines = (await lockedLineReq.query(lineSql.replaceAll('WITH (NOLOCK)', 'WITH (UPDLOCK, HOLDLOCK)'))).recordset || [];
      if (JSON.stringify(snapshot(lockedLines)) !== JSON.stringify(snapshot(rawLines))) {
        throw Object.assign(new Error('รายการสินค้าใน SO ต้นทางเปลี่ยนแปลง กรุณาตรวจสอบและลองใหม่'), { statusCode: 409 });
      }
      const quoteNo = await nextNativeDocNo(tx, 'QU');
      const fromTripStamp = resolveTraceStamp(req.user);
      const queryTx = (text, inputs = {}) => {
        const r = tx.request();
        for (const [k, v] of Object.entries(inputs)) r.input(k, v.type, v.value);
        return r.query(text);
      };
      const attribution = await resolveSalesAttribution(queryTx, {
        custId,
        req,
        explicitSalesUserId: salesUserId,
      });
      const resolvedSalesUserId = attribution.salesUserId ?? salesUserId;
      const hasAttrQuoteCols = await hasAttributionColumns(queryTx, 'wf.Quotation');
      const qr = tx.request();
      qr.input('no', sql.NVarChar(30), quoteNo);
      qr.input('cid', sql.NVarChar(20), custId);
      qr.input('cnm', sql.NVarChar(200), orders[0].CustName || '');
      qr.input('vu', sql.Date, validUntil);
      qr.input('rm', sql.NVarChar(500), remark);
      qr.input('su', sql.Int, resolvedSalesUserId);
      qr.input('eb', sql.Int, fromTripStamp.userId);
      qr.input('ea', sql.Int, fromTripStamp.actorUserId);
      if (hasAttrQuoteCols) {
        qr.input('cpe', sql.Int, attribution.customerPrimaryEmpId ?? null);
        qr.input('cps', sql.Int, attribution.customerPrimarySalesUserId ?? null);
        qr.input('rei', sql.Int, attribution.resolvedEmpId ?? null);
        qr.input('eis', sql.NVarChar(40), attribution.empIdSource ?? null);
      }
      const qres = await qr.query(`
        INSERT INTO wf.Quotation (QuoteNo, CustId, CustName, ValidUntil, Remark, SalesUserId, EnteredByUserId, EnteredActorUserId, Status${hasAttrQuoteCols ? ', CustomerPrimaryEmpId, CustomerPrimarySalesUserId, ResolvedEmpId, EmpIdSource' : ''})
        OUTPUT inserted.Id
        VALUES (@no, @cid, @cnm, @vu, @rm, @su, @eb, @ea, 'DRAFT'${hasAttrQuoteCols ? ', @cpe, @cps, @rei, @eis' : ''})
      `);
      const qid = qres.recordset[0].Id;
      await logSalesAttribution(queryTx, {
        entityType: 'QUOTATION',
        eventType: 'CREATE',
        quotationId: qid,
        docuNo: quoteNo,
        custId,
        customerPrimaryEmpId: attribution.customerPrimaryEmpId,
        customerPrimarySalesUserId: attribution.customerPrimarySalesUserId,
        resolvedEmpId: attribution.resolvedEmpId,
        resolvedDeptId: attribution.resolvedDeptId,
        resolvedSalesUserId,
        effectiveUserId: attribution.effectiveUserId ?? fromTripStamp.userId,
        actorUserId: attribution.actorUserId ?? fromTripStamp.actorUserId,
        empIdSource: attribution.empIdSource,
      });

      for (let i = 0; i < quoteLines.length; i++) {
        const l = quoteLines[i];
        await tx.request()
          .input('q', sql.Int, qid)
          .input('n', sql.Int, i + 1)
          .input('gid', sql.NVarChar(20), String(l.goodId))
          .input('gc', sql.NVarChar(50), l.goodCode)
          .input('gn', sql.NVarChar(200), l.goodName)
          .input('qt', sql.Decimal(12, 3), l.qtyTon)
          .input('pp', sql.Decimal(12, 2), l.pricePerTon)
          .input('np', sql.Decimal(12, 2), l.netPricePerTon)
          .query(`INSERT INTO wf.QuotationLine (QuoteId, LineNum, GoodId, GoodCode, GoodName, QtyTon, PricePerTon, NetPricePerTon)
                  VALUES (@q,@n,@gid,@gc,@gn,@qt,@pp,@np)`);
      }

      for (const o of orders) {
        await tx.request()
          .input('q', sql.Int, qid)
          .input('s', sql.Int, o.Id)
          .input('ref', sql.NVarChar(30), o.WfRef || null)
          .query(`INSERT INTO wf.QuotationSourceSO (QuoteId, SoId, SourceWfRef) VALUES (@q,@s,@ref)`);
      }

      // Lock original draft SOs to QUOTATION status
      // Native SOID values are not wf.SalesOrder IDs, even if the numbers match.
      if (appIds.length > 0) {
        const changed = await tx.request()
          .input('updatedBy', sql.Int, fromTripStamp.userId)
          .input('updatedActor', sql.Int, fromTripStamp.actorUserId)
          .query(`
          UPDATE wf.SalesOrder
          SET Status='QUOTATION', UpdatedBy=@updatedBy, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE()
          WHERE Status='DRAFT' AND Id IN (${appIds.join(',')})
        `);
        if (changed.rowsAffected?.[0] !== appIds.length) {
          throw Object.assign(new Error('สถานะ SO ต้นทางเปลี่ยนแปลง กรุณาตรวจสอบและลองใหม่'), { statusCode: 409 });
        }
      }

      const native = await syncNativeQuotation(tx, qid, orders.map(o => o.WfRef).filter(Boolean), { hasGiveawayColumn: false, req, attribution });
      await auditQuotation(tx, req, qid, 'CREATE_FROM_TRIP', null, { status: 'DRAFT', sourceCount: orders.length, lineCount: quoteLines.length });
      return { id: qid, quoteNo, native };
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });

    res.json({
      id: result.id,
      quoteNo: result.quoteNo,
      winspeedQuoteSoid: result.native?.quoteSoid,
      winspeedQuoteNo: result.native?.quoteNo,
      winspeedEstimateId: result.native?.quoteSoid,
      winspeedEstimateNo: result.native?.quoteNo,
      sourceSoIds: orders.map(o => o.Id),
      sourceWfRefs: orders.map(o => o.WfRef),
      lineCount: quoteLines.length,
      missingCost: Boolean(coverage?.missingCost?.length),
      validUntil: validUntil.toISOString().slice(0, 10),
    });
  } catch (e) { console.error(e); res.status(e.statusCode || e.status || 500).json({ message: e.message, code: e.code }); }
});

// PATCH /api/quotation/:id/status
router.patch('/:id/status', requireCapability('quotation.manage'), requireQuotationInScope, async (req, res) => {
  try {
    const { status } = req.body;
    if (!['DRAFT', 'SENT', 'ACCEPTED', 'EXPIRED', 'CANCELLED'].includes(status))
      return res.status(400).json({ message: 'status ไม่ถูกต้อง' });

    if (status === 'SENT' || status === 'ACCEPTED') {
      const cur = (await wfQuery(`SELECT Status, ValidUntil, QuoteNo FROM wf.Quotation WHERE Id=@id`,
        { id: { type: sql.Int, value: Number(req.params.id) } })).recordset?.[0];
      if (cur && isPastValidity(cur)) {
        const { formatThaiBeDate } = require('../services/thai-format');
        return res.status(409).json({ message: `ใบเสนอราคา ${cur.QuoteNo} หมดอายุแล้ว (ยืนราคาถึง ${formatThaiBeDate(cur.ValidUntil, false)}) กรุณาต่ออายุก่อน` });
      }
    }

    let native = null;
    let restoredSources = [];
    if (status === 'ACCEPTED') {
      await assertNativeQuotationReady();
      native = await wfTransaction(async tx => {
        const q = (await tx.request()
          .input('id', sql.Int, Number(req.params.id))
          .query(`SELECT WinspeedQuoteSOID, Status FROM wf.Quotation WITH (UPDLOCK,HOLDLOCK) WHERE Id=@id`)).recordset?.[0];
        if (!q) {
          const err = new Error('ไม่พบใบเสนอราคา');
          err.statusCode = 404;
          throw err;
        }
        if (!q.WinspeedQuoteSOID) {
          await syncNativeQuotation(tx, Number(req.params.id), [], { hasGiveawayColumn: await hasQuoteLineGiveawayColumn() });
        }
        const confirmed = await confirmNativeQuotation(tx, Number(req.params.id), businessIds(req.user).effective);
        await auditQuotation(tx, req, Number(req.params.id), 'STATUS', { status: q.Status }, { status });
        return confirmed;
      });
    } else {
      const ready = await getNativeQuotationReadiness();
      restoredSources = await wfTransaction(async tx => {
        const before = (await tx.request().input('id', sql.Int, Number(req.params.id))
          .query(`SELECT Status FROM wf.Quotation WITH (UPDLOCK,HOLDLOCK) WHERE Id=@id`)).recordset?.[0];
        if (!before) throw Object.assign(new Error('ไม่พบใบเสนอราคา'), { statusCode: 404 });
        const statusStamp = resolveTraceStamp(req.user);
        await tx.request()
          .input('s', sql.NVarChar(20), status)
          .input('id', sql.Int, Number(req.params.id))
          .input('updatedBy', sql.Int, statusStamp.userId)
          .input('updatedActor', sql.Int, statusStamp.actorUserId)
          .query(`UPDATE wf.Quotation SET Status=@s, UpdatedBy=@updatedBy, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE() WHERE Id=@id`);
        if (ready.hasNativeTables && ready.hasLinkColumns) {
          await updateNativeQuotationStatus(tx, Number(req.params.id), status);
        }
        const restored = status === 'CANCELLED' && await hasQuoteSourceTable()
          ? await restoreSourceSalesOrdersToDraft(tx, Number(req.params.id)) : [];
        await auditQuotation(tx, req, Number(req.params.id), 'STATUS', { status: before.Status }, { status, restoredSourceCount: restored.length });
        return restored;
      });
    }

    if (status === 'CANCELLED' && restoredSources.length) {
      for (const src of restoredSources) {
        broadcast('so_updated', { id: src.SoId, wfRef: src.SourceWfRef, action: 'quotation_cancelled_restore_draft' });
      }
    }

    let sourceSoCount = 0;
    if (status === 'CANCELLED' && await hasQuoteSourceTable()) {
      const r = await wfQuery(`SELECT COUNT(1) AS Cnt FROM wf.QuotationSourceSO WHERE QuoteId=@id`,
        { id: { type: sql.Int, value: Number(req.params.id) } });
      sourceSoCount = Number(r.recordset?.[0]?.Cnt || 0);
    }
    res.json({ id: Number(req.params.id), status, sourceSoCount, restoredSoCount: restoredSources.length, ...native });
  } catch (e) { res.status(e.statusCode || 500).json({ message: e.message }); }
});

// PATCH /api/quotation/:id/valid-until
router.patch('/:id/valid-until', requireCapability('quotation.manage'), requireQuotationInScope, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ message: 'รหัสใบเสนอราคาไม่ถูกต้อง' });
    }
    const existingQuote = (await wfQuery(`SELECT * FROM wf.Quotation WHERE Id=@id`, {
      id: { type: sql.Int, value: id },
    })).recordset?.[0];
    if (!existingQuote) {
      return res.status(404).json({ message: 'ไม่พบใบเสนอราคาที่ระบุ' });
    }
    if (['CONVERTED', 'CANCELLED'].includes(existingQuote.Status)) {
      return res.status(409).json({ message: 'ไม่สามารถขยายอายุใบเสนอราคาที่แปลงเป็น SO หรือยกเลิกแล้วได้' });
    }

    const hasGiveaway = await hasQuoteLineGiveawayColumn();
    let existingLines = (await wfQuery(
      `SELECT Id, LineNum, GoodId, GoodCode, GoodName, QtyTon, PricePerTon, NetPricePerTon${hasGiveaway ? ', IsGiveaway' : ''} FROM wf.QuotationLine WHERE QuoteId=@id ORDER BY LineNum`,
      { id: { type: sql.Int, value: id } }
    )).recordset || [];
    if (!existingLines.length && existingQuote.WinspeedQuoteSOID) {
      const native = await loadNativeQuotationBySoid(existingQuote.WinspeedQuoteSOID);
      existingLines = native?.lines || [];
    }

    const maePuiInfo = await inspectMaePuiGoods(existingLines);
    const maxDays = await getMaePuiMaxValidDays();
    const validUntil = normalizeValidUntil(req.body?.validUntil, req.body?.validDays, {
      defaultDays: maePuiInfo.hasMaePui ? maxDays : 15,
      strictValidDays: maePuiInfo.hasMaePui,
    });
    assertMaePuiValidityAllowed({
      hasMaePui: maePuiInfo.hasMaePui,
      validUntilDate: validUntil,
      requestedValidDays: req.body?.validDays,
      maxDays,
    });

    const priceReviewed = req.body?.priceReviewed === true;
    if (maePuiInfo.hasMaePui && !priceReviewed) {
      return res.status(400).json({
        message: 'ใบเสนอราคาที่มีสินค้ากลุ่ม "แม่ปุ๋ย" ต้องทบทวนราคาก่อนขอขยายเวลาทุกครั้ง',
        code: 'MAE_PUI_PRICE_REVIEW_REQUIRED',
        hasMaePui: true,
        maxValidDays: maxDays,
      });
    }

    const today = toBangkokDateString(new Date());
    const submittedLines = Array.isArray(req.body?.lines) ? req.body.lines : [];
    const priceUpdates = [];
    for (const item of submittedLines) {
      const matched = existingLines.find(l =>
        (item.lineNum != null && Number(l.LineNum) === Number(item.lineNum)) ||
        (item.id != null && l.Id != null && Number(l.Id) === Number(item.id)) ||
        (item.goodId != null && String(l.GoodId) === String(item.goodId))
      );
      if (!matched || matched.IsGiveaway) continue;
      const newPrice = Number(item.pricePerTon ?? item.PricePerTon);
      if (!Number.isFinite(newPrice) || newPrice < 0) {
        return res.status(400).json({ message: `ราคาต่อตันของสินค้า ${matched.GoodName || matched.GoodId} ไม่ถูกต้อง` });
      }
      const oldPrice = Number(matched.PricePerTon || 0);
      let nextNetPrice = Number(matched.NetPricePerTon || 0);
      try {
        const auth = await resolveAuthoritativePrice({
          custId: existingQuote.CustId,
          goodId: matched.GoodId,
          goodCode: matched.GoodCode,
          asOfDate: today,
        });
        if (auth?.hasAnnouncedPrice && auth.announcedPrice != null) {
          nextNetPrice = Number(auth.announcedPrice);
        }
      } catch (err) { if (err.code === 'AMBIGUOUS_CUSTOMER_ID') throw err; /* fallback to previous NetPricePerTon */ }
      if (newPrice !== oldPrice || nextNetPrice !== Number(matched.NetPricePerTon || 0)) {
        priceUpdates.push({
          lineId: matched.Id || null,
          lineNum: Number(matched.LineNum),
          goodId: matched.GoodId,
          goodCode: matched.GoodCode,
          goodName: matched.GoodName,
          oldPrice,
          newPrice,
          netPricePerTon: nextNetPrice,
        });
      }
    }

    const effectiveLinesToCheck = existingLines.map(l => {
      const upd = priceUpdates.find(u => Number(u.lineNum) === Number(l.LineNum));
      return {
        goodId: l.GoodId,
        goodCode: l.GoodCode,
        goodName: l.GoodName,
        qtyTon: Number(l.QtyTon || 0),
        pricePerTon: upd ? upd.newPrice : Number(l.PricePerTon || 0),
        isGiveaway: Boolean(l.IsGiveaway),
      };
    });
    await assertPriceBookLinesSellable({ lines: effectiveLinesToCheck, asOfDate: today });
    const coverage = await assertPricesAboveCost({ lines: effectiveLinesToCheck, asOfDate: today });

    const ready = await getNativeQuotationReadiness();
    const validStamp = resolveTraceStamp(req.user);
    await wfTransaction(async tx => {
      const r = await tx.request()
        .input('vu', sql.Date, validUntil)
        .input('id', sql.Int, id)
        .input('updatedBy', sql.Int, validStamp.userId)
        .input('updatedActor', sql.Int, validStamp.actorUserId)
        .query(`
          UPDATE wf.Quotation
          SET ValidUntil=@vu,
              Status=CASE WHEN Status='EXPIRED' THEN 'SENT' ELSE Status END,
              UpdatedBy=@updatedBy,
              UpdatedActorUserId=@updatedActor,
              UpdatedAt=GETUTCDATE()
          WHERE Id=@id
        `);
      // ต้องตรวจในทรานแซกชัน เพื่อให้การอัปเดตฝั่ง native ถูกยกเลิกไปด้วยเมื่อไม่พบใบเสนอราคา
      if (!r.rowsAffected[0]) { const err = new Error('ไม่พบใบเสนอราคาที่ระบุ'); err.statusCode = 404; throw err; }

      for (const u of priceUpdates) {
        await tx.request()
          .input('qid', sql.Int, id)
          .input('ln', sql.Int, u.lineNum)
          .input('pp', sql.Decimal(12, 2), u.newPrice)
          .input('np', sql.Decimal(12, 2), u.netPricePerTon)
          .query(`UPDATE wf.QuotationLine SET PricePerTon=@pp, NetPricePerTon=@np WHERE QuoteId=@qid AND LineNum=@ln`);
      }

      if (ready.hasNativeTables && ready.hasLinkColumns) {
        if (priceUpdates.length > 0) {
          await updateNativeQuotationPrices(tx, id, priceUpdates);
        }
        await updateNativeQuotationValidity(tx, id, validUntil);
      }

      await ensureQuotationAuditIdentity(req.user);
      await logChangeEvent(tx, {
            entityType: 'QUOTATION',
            entityId: String(id),
            action: 'EXTEND_VALIDITY',
            beforeJson: {
              validUntil: existingQuote.ValidUntil ? String(new Date(existingQuote.ValidUntil).toISOString()).slice(0, 10) : null,
              lines: existingLines.map(l => ({ lineNum: l.LineNum, goodId: l.GoodId, pricePerTon: Number(l.PricePerTon || 0) })),
            },
            afterJson: {
              validUntil: validUntil.toISOString().slice(0, 10),
              priceReviewed,
              updatedPrices: priceUpdates,
            },
            reasonCode: maePuiInfo.hasMaePui ? 'MAE_PUI_PRICE_REVIEW' : 'EXTEND_VALIDITY',
            reasonText: maePuiInfo.hasMaePui
              ? `ทบทวนราคาและขยายอายุใบเสนอราคากลุ่มแม่ปุ๋ย (${priceUpdates.length} รายการปรับราคา)`
              : `ขยายอายุใบเสนอราคา`,
            userId: businessIds(req.user).effective,
            ipAddress: req.ip,
          });
    });

    res.json({
      id,
      validUntil: validUntil.toISOString().slice(0, 10),
      hasMaePui: maePuiInfo.hasMaePui,
      priceReviewed,
      updatedPriceCount: priceUpdates.length,
      missingCost: Boolean(coverage?.missingCost?.length),
    });
  } catch (e) { res.status(e.statusCode || 500).json({ message: e.message, code: e.code }); }
});

// POST /api/quotation/:id/convert — retired (UAT 2026-10-09). It made a draft straight from the quotation lines: no
// price check against the announced price, no price approval, the quotation's NET copied as is and 20 bags a ton for
// every line. The "แปลง SO" button opens the bill editor instead, which saves through POST /api/so with
// convertFromQuoteId and the same checks as any new bill.
router.post('/:id/convert', requireCapability('quotation.manage'), (req, res) => {
  res.status(410).json({ message: 'แปลงใบเสนอราคาผ่านปุ่ม "แปลง SO" (เปิดหน้าบิลเพื่อตรวจราคา) เท่านั้น' });
});

module.exports = router;
