const { validateBookingNotes } = require('../services/booking-notes');
const { checkCustomerCreditAndAging, parseNullableAgingInput } = require('../services/credit-service');
/**
 * so.js — wf.SalesOrder state machine
 * DRAFT → CONFIRMED → PICKING → SHIPPED → IMPORTED | CANCELLED
 *
 * Native writes use reviewed WinSpeed procedures and scoped table permissions.
 */
const router = require('express').Router();
const db = require('../db');
const { sql, wfQuery, wfTransaction, getTarget } = db;
const isStubbedDb = () =>
  typeof db.wfQuery !== 'function' ||
  !String(db.wfQuery).includes('ownerPool') ||
  typeof db.pools !== 'function' ||
  String(db.pools).includes('route-harness');
const readQuery = (...args) => (!isStubbedDb() && typeof db.wfReadQuery === 'function' ? db.wfReadQuery(...args) : db.wfQuery(...args));
function invalidateBoardsAndStats() {
  try { statsCache.clear(); } catch { /* ignore before init */ }
  try { soListCache.clear(); } catch { /* ignore before init */ }
  try { require('./papertrail').invalidateBoardCache?.(); } catch { /* ignore */ }
  try { require('./trips').invalidateBoardCache?.(); } catch { /* ignore */ }
}
const {
  wghdStatusBySoSql,
  enrichNativeOrdersWithBookingPlateAndWghd,
  reconcileStatusWithWghd,
} = require('../services/native-plate-and-wghd');
const { toHttpError } = require('../services/error-adapter');
const { requireAuth, requireRole, requireCapability, requireRebateAmountAccess, canViewAllRebateAmounts } = require('../middleware/auth');
const { hasPermission, hasRole, canConfirmWithoutCounterVerify } = require('../services/role-capabilities');

// Rebate on bills (amounts, discount at create/edit): the roles the bill editor shows it to. SALES lost rebate
// visibility at go-live (frontend permissions.ts REBATE_OWN_ROLES = []); the API used the wider rebate-report rule
// and still accepted a SALES discount sent directly (UAT batch 4, SO-20).
const canViewRebateAmounts = canViewAllRebateAmounts;
const { generateImportFiles } = require('../services/winspeed-import.service');
const { broadcast: rawBroadcast } = require('../services/socket');
function broadcast(event, payload) {
  if (event === 'so_updated') invalidateBoardsAndStats();
  return rawBroadcast(event, payload);
}
const { enqueue } = require('../services/outbox');
const { writeAudit, auditUser, SCREEN } = require('../services/winspeed-audit');
const { evaluateLinePrice, readDiscountLimits, priceRuleError, PRICE_STEP_PER_TON, createPriceApprovalRequest, calculatePricingFingerprint, resolveAuthoritativePrice } = require('../services/price-authority');
const { isManagerOrAbove, readApprovalEscalationSettings } = require('../services/approval-authority');
const { normalizeRebatePricingMode } = require('../services/rebate-draft-mode');
const { evaluateSellingPriceFloor, evaluateFertilizerGiveawayCostSummary, assertPricesAboveCost, assertPriceBookLinesSellable } = require('../services/cost-authority');
const {initialBookingAi,aiHttpError,assertInitialAiShipmentReady}=require('../services/initial-booking-ai');
const {initialDelivery,deliveryHttpError}=require('../services/initial-delivery');
const { supersedeStaleTripApprovalsOnMembershipChange } = require('../services/trip-multi-cust-approval');
const {initialManualRedemption,manualRedemptionHttpError}=require('../services/initial-manual-redemption');
const { isControlTicketPlate, isPromoControlTicketPlate, resolvePromoZeroControlTicket, isPlaceholderPlate, stripCutTicketSuffix, isCutTicketLine, isMixedCutTicketLines, formatPlateForBillLines, isControlTicketPlateSql, notControlTicketPlateSql } = require('../services/plate-utils');
const { hasColumn } = require('../services/request-context');
const { resolveTraceStamp, resolveActorIfDifferent, extractTraceFields } = require('../services/record-trace');
const { hasAttributionColumns, resolveSalesAttribution, logSalesAttribution } = require('../services/sales-attribution');
const {initialInvoice,invoiceHttpError}=require('../services/initial-invoice');

const _has141Cache = new Set();
async function checkMigration141() {
  const db = require('../db');
  const key = JSON.stringify([db.getTarget?.() || '', db.getDbName?.() || '']);
  if (_has141Cache.has(key)) return true;
  try {
    const res = await wfQuery(`
      SELECT 1 FROM sys.columns 
      WHERE object_id = OBJECT_ID('wf.SalesOrder') AND name = 'AppliedRebateClaimId'
    `);
    const present = Boolean(res.recordset?.length > 0);
    if (present) _has141Cache.add(key);
    return present;
  } catch {
    return false;
  }
}

router.use(requireAuth);
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    res.on('finish', () => {
      if (res.statusCode < 400) invalidateBoardsAndStats();
    });
  }
  next();
});

function invoiceAction(operation){return async(req,res)=>{
 try{
  const result=await initialInvoice({operation,soid:req.params.id,user:req.user,
   requestId:req.body?.requestId,fingerprint:req.body?.fingerprint,invoiceDate:req.body?.invoiceDate});
  if(operation==='apply'&&!result.replayed)broadcast('so_updated',{id:req.params.id,action:'native_107_posted'});
  res.json(result);
 }catch(e){const x=invoiceHttpError(e);res.status(x.status).json({code:x.code,message:x.code});}
};}
router.get('/:id/native-invoice/preview',requireCapability('invoice.post-native'),invoiceAction('preview'));
router.post('/:id/native-invoice',requireCapability('invoice.post-native'),invoiceAction('apply'));

function manualRedemptionAction(operation){return async(req,res)=>{
 try{
  const result=await initialManualRedemption({operation,soid:req.params.id,user:req.user,
   requestId:req.params.requestId||req.body?.requestId,fingerprint:req.body?.fingerprint,
   reason:req.body?.reason,receiver:req.body?.receiver,plate:req.body?.plate,slipNo:req.body?.slipNo});
  if(operation==='apply'&&!result.replayed)broadcast('so_updated',{id:req.params.id,action:'native_116_created'});
  res.json(result);
 }catch(e){const x=manualRedemptionHttpError(e);res.status(x.status).json({code:x.code,message:x.code});}
};}
const requireCutRequest = (req,res,next) => requireCapability(hasPermission(req.user,'coupon.request116')?'coupon.request116':'coupon.manual116')(req,res,next);
router.get('/:id/native-redemption/preview',requireCutRequest,manualRedemptionAction('preview'));
router.post('/:id/native-redemption/requests',requireCutRequest,manualRedemptionAction('request'));
router.post('/:id/native-redemption/requests/:requestId/approve',requireCapability('coupon.manual116'),manualRedemptionAction('approve'));
router.post('/:id/native-redemption',requireCapability('coupon.manual116'),manualRedemptionAction('apply'));

// These routes are before /:id. Credit override is a separate Account decision;
// the AI self-approval capability never grants it.
function deliveryAction(operation) {
  return async(req,res)=>{
    try {
      const result=await initialDelivery({operation,soid:req.params.id,user:req.user,
        requestId:req.params.requestId||req.body?.requestId,fingerprint:req.body?.fingerprint,reason:req.body?.reason});
      if(operation==='apply'&&!result.replayed)broadcast('so_updated',{id:req.params.id,action:'native_104_created'});
      res.json(result);
    }catch(e){const x=deliveryHttpError(e);res.status(x.status).json({code:x.code,message:x.code});}
  };
}
router.get('/native-delivery/requests',requireCapability('credit.approve-native'),deliveryAction('list'));
router.get('/:id/native-delivery/preview',requireCapability('so.create-native-delivery'),deliveryAction('preview'));
router.post('/:id/native-delivery/requests',requireCapability('so.create-native-delivery'),deliveryAction('request'));
router.post('/:id/native-delivery/requests/:requestId/approve',requireCapability('credit.approve-native'),deliveryAction('approve'));
router.post('/:id/native-delivery',requireCapability('so.create-native-delivery'),deliveryAction('apply'));

// Typed native SOID only: never fall back from a draft ID or a non-unique DocuNo.
// The service rechecks current actors and source ownership under transaction locks.
router.get('/:id/native-ai/preview',requireCapability('so.approve-native'),async(req,res)=>{
  try { res.json(await initialBookingAi({soid:req.params.id,user:req.user,preview:true})); }
  catch(e){const x=aiHttpError(e);res.status(x.status).json({code:x.code,message:x.code});}
});
router.post('/:id/native-ai',requireCapability('so.approve-native'),async(req,res)=>{
  try {
    const result=await initialBookingAi({soid:req.params.id,user:req.user,fingerprint:req.body?.fingerprint,requestId:req.body?.requestId});
    if(!result.replayed)broadcast('so_updated',{id:req.params.id,action:'native_ai_approved'});
    res.json(result);
  }catch(e){const x=aiHttpError(e);res.status(x.status).json({code:x.code,message:x.code});}
});

// PascalCase → camelCase (DB คอลัมน์เป็น PascalCase, frontend type เป็น camelCase)
const camel = (s) => s.charAt(0).toLowerCase() + s.slice(1);
const camelizeRow = (row) => {
  if (!row) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) out[camel(k)] = v;
  if ('truckPlate' in out) {
    out.isControlTicket = Boolean(isControlTicketPlate(out.truckPlate) || out.isPromoZeroControlTicket);
  }
  if ('isPromoZeroControlTicket' in out) {
    out.isPromoZeroControlTicket = Boolean(out.isPromoZeroControlTicket);
  }
  return out;
};
const camelizeRows = (rows) => (rows || []).map(camelizeRow);

function normalizeRebateDiscount(req, value) {
  return canViewRebateAmounts(req.user) ? Number(value) || 0 : 0;
}

function toSqlDateTime(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function toBit(value) {
  return value ? 1 : 0;
}

// Keep workflow references compatible with WINSpeed DocuNo while avoiding
// collisions with both existing native documents and concurrent app drafts.
const {allocateWorkflowRef,confirmDraft,lockConfirmationResource}=require('../services/draft-confirmation');
const {syncDraftNative103,cancelDraftNative103}=require('../services/draft-native-103');
const {refreshBookingDescription}=require('../services/booking-description');

const _has292Cache = new Set();
async function checkMigration292(queryFn = wfQuery) {
  const db = require('../db');
  const key = JSON.stringify([db.getTarget?.() || '', db.getDbName?.() || '']);
  if (_has292Cache.has(key)) return true;
  try {
    const res = await queryFn(`
      SELECT 1 FROM sys.columns
      WHERE object_id = OBJECT_ID('wf.SalesOrder') AND name = 'ReservedSOID'
    `);
    const present = Boolean(res.recordset?.length > 0);
    if (present) _has292Cache.add(key);
    return present;
  } catch {
    return false;
  }
}

const giveawayApprovalColumns = new Map();
async function hasGiveawayApprovalColumns() {
  const db = require('../db');
  const key = JSON.stringify([db.getTarget?.() || '', db.getDbName?.() || '']);
  if (giveawayApprovalColumns.has(key)) return giveawayApprovalColumns.get(key);
  const r = await wfQuery(`
    SELECT CASE
      WHEN COL_LENGTH('wf.SalesOrderLine', 'GiveawayApprovalStatus') IS NULL THEN 0
      WHEN COL_LENGTH('wf.SalesOrderLineExt', 'GiveawayApprovalStatus') IS NULL THEN 0
      ELSE 1
    END AS HasColumns
  `);
  const present = Number(r.recordset?.[0]?.HasColumns || 0) === 1;
  giveawayApprovalColumns.set(key, present);
  return present;
}

const excludedCutTicketColumnsCache = new Map();
async function hasExcludedCutTicketColumns() {
  try {
    const db = require('../db');
    const key = JSON.stringify([db.getTarget?.() || '', db.getDbName?.() || '']);
    if (excludedCutTicketColumnsCache.has(key)) return excludedCutTicketColumnsCache.get(key);
    const r = await wfQuery(`
      SELECT CASE WHEN EXISTS (
        SELECT 1
        FROM sys.columns c
        JOIN sys.tables t ON t.object_id = c.object_id
        JOIN sys.schemas s ON s.schema_id = t.schema_id
        WHERE s.name = N'wf' AND t.name = N'SalesOrderLineExt' AND c.name = N'ExcludedGoodId'
      ) THEN 1 ELSE 0 END AS HasColumns
    `);
    const present = Number(r.recordset?.[0]?.HasColumns || 0) === 1;
    if (present) excludedCutTicketColumnsCache.set(key, true);
    return present;
  } catch {
    return false;
  }
}

const giveawayQtyTonColumnCache = new Map();
async function hasGiveawayQtyTonColumn() {
  try {
    const db = require('../db');
    const key = JSON.stringify([db.getTarget?.() || '', db.getDbName?.() || '']);
    if (giveawayQtyTonColumnCache.has(key)) return giveawayQtyTonColumnCache.get(key);
    const r = await wfQuery(`
      SELECT CASE WHEN EXISTS (
        SELECT 1
        FROM sys.columns c
        JOIN sys.tables t ON t.object_id = c.object_id
        JOIN sys.schemas s ON s.schema_id = t.schema_id
        WHERE s.name = N'wf' AND t.name = N'SalesOrderLineExt' AND c.name = N'GiveawayQtyTon'
      ) THEN 1 ELSE 0 END AS HasColumns
    `);
    const present = Number(r.recordset?.[0]?.HasColumns || 0) === 1;
    if (present) giveawayQtyTonColumnCache.set(key, true);
    return present;
  } catch {
    return false;
  }
}

function isFertGiveawayDraftLine(l) {
  if (!(l?.isGiveaway || l?.IsGiveaway)) return false;
  return Boolean(
    l?._isFertilizerGiveaway ||
    l?.isFertilizerGiveaway ||
    isFertilizerGiveawayGroup(l?._serverGoodGroupId ?? l?.goodGroupId ?? l?.GoodGroupId ?? l?.GoodGroupID)
  );
}

function assertMixedBillForFertilizerGiveaway(lines = [], isPromoZeroValidated = false) {
  if (isPromoZeroValidated) return;
  const hasFertGw = (lines || []).some(isFertGiveawayDraftLine);
  if (!hasFertGw) return;
  const hasPaidCommercial = (lines || []).some(l =>
    !(l?.isGiveaway || l?.IsGiveaway) &&
    !isCutTicketLine(l) &&
    !(l?.isRebateTicket || l?.IsRebateTicket) &&
    Number(l?.pricePerTon ?? l?.PricePerTon ?? 0) > 0
  );
  if (!hasPaidCommercial) {
    throw Object.assign(
      new Error('บิลแถมปุ๋ย (฿0) ต้องเป็นบิลผสมที่มีรายการขายปกติอย่างน้อย 1 รายการ กรุณาใช้ "ตั๋วคุม 0 บาท" สำหรับบิลแถมล้วน'),
      { status: 400, code: 'FERTILIZER_GIVEAWAY_REQUIRES_MIXED_BILL' }
    );
  }
}

function sortOrderLinesWithBuckets(lines, pairedItems = null) {
  const hasMixed = isMixedCutTicketLines(lines);
  const hasFertGw = (lines || []).some(isFertGiveawayDraftLine);
  if (!hasMixed && !hasFertGw) {
    return {
      lines: lines || [],
      paired: pairedItems ? [...pairedItems] : undefined,
    };
  }
  // 4-bucket order matching Migration 329 (wf.sp_ConfirmSalesOrder):
  //   0: paid commercial sale lines
  //   1: 1003/1004 fertilizer giveaway lines (approved ones enter dbo.SODT @ ฿0)
  //   2: excluded mixed cut-ticket lines
  //   3: 1005/1000 promo/bag giveaway lines
  const bucketOf = (l) => {
    if (l?.isGiveaway || l?.IsGiveaway) return isFertGiveawayDraftLine(l) ? 1 : 3;
    if (hasMixed && isCutTicketLine(l)) return 2;
    return 0;
  };
  const indexed = (lines || []).map((line, idx) => ({
    line,
    paired: pairedItems ? pairedItems[idx] : undefined,
    idx,
    bucket: bucketOf(line),
  }));
  indexed.sort((a, b) => (a.bucket !== b.bucket ? a.bucket - b.bucket : a.idx - b.idx));
  return {
    lines: indexed.map((item) => item.line),
    paired: pairedItems ? indexed.map((item) => item.paired) : undefined,
  };
}

const quoteSourceTableCache = new Map();
async function hasQuoteSourceTable() {
  const db = require('../db');
  const target = JSON.stringify([getTarget(), db.getDbName?.() || '']);
  if (quoteSourceTableCache.has(target)) return quoteSourceTableCache.get(target);
  const r = await wfQuery(`SELECT CASE WHEN OBJECT_ID('wf.QuotationSourceSO', 'U') IS NULL THEN 0 ELSE 1 END AS HasTable`);
  const value = Number(r.recordset?.[0]?.HasTable || 0) === 1;
  quoteSourceTableCache.set(target, value);
  return value;
}

function quoteSourceSoId(id) {
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

async function getPendingQuoteForSo(soId) {
  if (!(await hasQuoteSourceTable())) return null;
  const sourceSoId = quoteSourceSoId(soId);
  if (!sourceSoId) return null;
  const { utcInstant } = await require('../services/global-data-window-store').readGlobalDataWindow();
  const r = await readQuery(`
    SELECT TOP 1 q.Id, q.QuoteNo, q.Status, q.Remark, q.ValidUntil,
      CASE WHEN q.CreatedAt >= @globalStartUtc THEN 1 ELSE 0 END AS InDataWindow
    FROM wf.QuotationSourceSO src WITH (NOLOCK)
    INNER JOIN wf.Quotation q WITH (NOLOCK) ON q.Id = src.QuoteId
    WHERE src.SoId = @soId
      AND q.Status IN ('DRAFT', 'SENT', 'EXPIRED')
    ORDER BY q.Id DESC
  `, { soId: { type: sql.Int, value: sourceSoId }, globalStartUtc: { type: sql.DateTime2, value: utcInstant } });
  return r.recordset?.[0] || null;
}

function quoteVisibleInWindow(quote) { return Number(quote?.InDataWindow) === 1; }
function quoteLockDetails(quote, mode = 'action') {
  if (!quoteVisibleInWindow(quote)) return {
    message: 'บิลนี้มีใบเสนอราคาค้างก่อนวันเริ่มข้อมูล กรุณาติดต่อผู้ดูแลเพื่อตรวจสอบก่อนดำเนินการ',
    quoteId: null, quoteNo: null, quoteStatus: null,
  };
  return {
    message: `SO นี้ผูกกับใบเสนอราคา ${quote.QuoteNo} (${quote.Status}) ต้อง${mode === 'confirm' ? 'ยืนยันหรือยกเลิก' : 'ยกเลิก'}ใบเสนอราคาก่อน`,
    quoteId: quote.Id, quoteNo: quote.QuoteNo, quoteStatus: quote.Status,
  };
}

function giveawayApprovalStatusForLine(req, line) {
  if (!line?.isGiveaway) return null;
  if (
    line._isBagGiveaway ||
    Number(line._serverGoodGroupId) === 1000 ||
    (line._serverGoodGroupId === undefined && (line.isBagGiveaway || Number(line.goodGroupId ?? line.GoodGroupId) === 1000))
  ) {
    return 'APPROVED';
  }
  if (isManagerOrAbove(req.user) && line.giveawayApprovalStatus === 'APPROVED') return 'APPROVED';
  return 'PENDING';
}

function addGiveawayApprovalInputs(request, req, line, hasColumns) {
  if (!hasColumns) return;
  const status = giveawayApprovalStatusForLine(req, line);
  const autoBagNote = line?._isBagGiveaway ? 'กระสอบแถม (อนุมัติอัตโนมัติ)' : null;
  request.input('giveawayApprovalStatus', sql.NVarChar(20), status);
  request.input('giveawayApprovedBy', sql.Int, status === 'APPROVED' ? req.user.sub : null);
  request.input('giveawayApprovedAt', sql.DateTime2, status === 'APPROVED' ? new Date() : null);
  request.input('giveawayApprovalNote', sql.NVarChar(300), line.giveawayApprovalNote || autoBagNote || null);
}

function giveawayApprovalInsertColumns(hasColumns) {
  return hasColumns ? ', GiveawayApprovalStatus, GiveawayApprovedBy, GiveawayApprovedAt, GiveawayApprovalNote' : '';
}

function giveawayApprovalInsertValues(hasColumns) {
  return hasColumns ? ', @giveawayApprovalStatus, @giveawayApprovedBy, @giveawayApprovedAt, @giveawayApprovalNote' : '';
}

function redactRebateFields(row) {
  if (!row || canViewRebateAmounts({ role: row.__viewerRole })) return row;
  const out = { ...row };
  // the NET floor gives the rebate per ton away too (price − NET); owner 2026-10-09: salespeople see a colour only
  for (const key of ['RebatePerTon', 'RebateAmount', 'RemainingAmt', 'RebateDiscountAmt', 'SnapshotRebatePerTon', 'rebatePerTon', 'rebateAmount', 'remainingAmt', 'rebateDiscountAmt', 'snapshotRebatePerTon', 'NetPricePerTon', 'netPricePerTon']) {
    if (key in out) out[key] = null;
  }
  return out;
}

function redactSoForRole(req, so) {
  if (canViewRebateAmounts(req.user)) return so;
  const scrub = (row) => redactRebateFields({ ...row, __viewerRole: req.user?.role });
  const redacted = scrub(so);
  delete redacted.__viewerRole;
  if (Array.isArray(redacted.lines)) {
    redacted.lines = redacted.lines.map(line => {
      const clean = scrub(line);
      delete clean.__viewerRole;
      return clean;
    });
  }
  return redacted;
}

function firstAuditAt(auditRows, predicate) {
  const row = (auditRows || [])
    .slice()
    .sort((a, b) => new Date(a.CreatedAt).getTime() - new Date(b.CreatedAt).getTime())
    .find(predicate);
  return row?.CreatedAt || null;
}

function buildStatusTimeline(so, auditRows, weighTicket) {
  return [
    {
      status: 'DRAFT',
      label: 'สร้างบิล',
      at: firstAuditAt(auditRows, a => a.Action === 'CREATED') || so.CreatedAt,
    },
    {
      status: 'CONFIRMED',
      label: 'ยืนยันบิล',
      at: firstAuditAt(auditRows, a => a.ToStatus === 'CONFIRMED' || a.Action === 'CONFIRMED'),
    },
    {
      status: 'PICKING',
      label: 'เริ่มรับสินค้า',
      at: firstAuditAt(auditRows, a => a.ToStatus === 'PICKING' || a.Action === 'PICKING'),
    },
    {
      status: 'LOADED',
      label: 'โหลดสินค้า',
      at: firstAuditAt(auditRows, a => a.ToStatus === 'LOADED' || a.Action === 'LOADED'),
    },
    {
      status: 'SHIPPED',
      label: 'ส่งออก',
      at: weighTicket?.WeighOutAt || firstAuditAt(auditRows, a => a.ToStatus === 'SHIPPED' || a.Action === 'SHIPPED'),
      source: weighTicket?.WeighOutAt ? 'weigh_ticket' : 'audit',
    },
    {
      status: 'IMPORTED',
      label: 'นำเข้า WINSpeed',
      at: so.ImportedAt || firstAuditAt(auditRows, a => a.ToStatus === 'IMPORTED' || a.Action === 'IMPORTED'),
    },
    {
      status: 'CANCELLED',
      label: 'ยกเลิก',
      at: firstAuditAt(auditRows, a => a.ToStatus === 'CANCELLED' || a.Action === 'CANCELLED'),
    },
  ];
}

// ── helpers ──────────────────────────────────────────────────
const SO_FAST_NATIVE_SELECT = `
  SELECT
    CAST(hd.SOID AS VARCHAR(50)) AS Id,
    ISNULL(ext.WfRef, hd.DocuNo) AS WfRef,
    ISNULL(ext.SoPrefix, CASE WHEN LEFT(hd.DocuNo, 2) = 'AI' THEN 'AI' WHEN LEFT(hd.DocuNo, 1) IN ('I', 'K') THEN LEFT(hd.DocuNo, 1) ELSE 'W' END) AS SoPrefix,
    hd.CustID AS CustId,
    hd.CustName,
    hd.TransRegistration AS TruckPlate,
    ext.ControlTicketNo,
    ext.DeliveryDate,
    ext.RequestedAt,
    ISNULL(ext.IsOwnTruck, 0) AS IsOwnTruck,
    ISNULL(ext.NoTruckRequired, 0) AS NoTruckRequired,
    ISNULL(ext.PSling, 0) AS PSling,
    hd.Remark,
    CASE
      WHEN hd.DocuStatus = 'C' THEN 'CANCELLED'
      WHEN EXISTS (
        SELECT 1 FROM dbo.SOInvDT invdt WITH (NOLOCK)
        JOIN dbo.SOInvHD invhd WITH (NOLOCK) ON invhd.SOInvID = invdt.SOInvID
        WHERE invdt.RefID = hd.SOID AND invhd.DocuType IN (107, 202)
      ) OR EXISTS (
        SELECT 1 FROM dbo.SOInvHD invhd WITH (NOLOCK)
        WHERE invhd.SONo = hd.DocuNo AND invhd.DocuType IN (107, 202)
      ) THEN 'SHIPPED'
      WHEN ext.WeighOutWeight IS NOT NULL THEN 'SHIPPED'
      WHEN ext.IsLoaded = 1 THEN 'LOADED'
      WHEN hd.PkgStatus = 'Y' THEN 'PICKING'
      WHEN ext.IsUnlocked = 1 THEN 'DRAFT'
      WHEN hd.AppvFlag = 'W' AND hd.AppvDocuNo IS NULL THEN 'PENDING_APPROVAL'
      ELSE 'CONFIRMED'
    END AS Status,
    ext.SalesUserId,
    ext.ImportFilePath,
    hd.DocuNo AS ImportedDocuNo,
    ext.ImportedAt,
    ISNULL(ext.CreatedAt, hd.DocuDate) AS CreatedAt,
    ext.UpdatedAt,
    ISNULL(ext.RebateDiscountAmt, 0) AS RebateDiscountAmt,
    ISNULL(ext.IsLoaded, 0) AS IsLoaded,
    ext.WeighOutWeight,
    ISNULL(ext.CreditDays, hd.CreditDays) AS CreditDays,
    ISNULL(ext.TruckRemark, hd.Desc1) AS TruckRemark,
    ISNULL(ext.BillRemark, hd.Desc2) AS BillRemark,
    ISNULL(ext.TranspId, hd.TranspID) AS TranspId,
    ext.PickupDueDate,
    ext.PickupDueType,
    ext.ConfirmedAt,
    ext.PickupPolicySnapshotId,
    wg.DateIn AS ActualWeighInAt,
    wg.DateOut AS ActualWeighOutAt,
    wg.WeighStatus,
    wg.WeighId,
    ISNULL(wg.EventCount, 0) AS WeighEventCount`;

const SO_FAST_DRAFT_SELECT = `
  SELECT
    CAST(so_pk.Id AS VARCHAR(50)) AS Id,
    so_pk.WfRef,
    so_pk.SoPrefix,
    so_pk.CustId,
    so_pk.CustName,
    so_pk.TruckPlate,
    so_pk.ControlTicketNo,
    so_pk.DeliveryDate,
    so_pk.RequestedAt,
    so_pk.IsOwnTruck,
    so_pk.NoTruckRequired,
    so_pk.PSling,
    so_pk.Remark,
    so_pk.Status,
    so_pk.SalesUserId,
    so_pk.ImportFilePath,
    so_pk.ImportedDocuNo,
    so_pk.ImportedAt,
    so_pk.CreatedAt,
    so_pk.UpdatedAt,
    ISNULL(so_pk.RebateDiscountAmt, 0) AS RebateDiscountAmt,
    CAST(0 AS BIT) AS IsLoaded,
    CAST(NULL AS DECIMAL(10,2)) AS WeighOutWeight,
    so_pk.CreditDays,
    so_pk.TruckRemark,
    so_pk.BillRemark,
    so_pk.TranspId,
    so_pk.PickupDueDate,
    so_pk.PickupDueType,
    so_pk.ConfirmedAt,
    so_pk.PickupPolicySnapshotId,
    CAST(NULL AS DATETIME2) AS ActualWeighInAt,
    CAST(NULL AS DATETIME2) AS ActualWeighOutAt,
    CAST(NULL AS NVARCHAR(2)) AS WeighStatus,
    CAST(NULL AS INT) AS WeighId,
    CAST(0 AS INT) AS WeighEventCount
  FROM wf.SalesOrder so_pk WITH (NOLOCK)`;

async function getSoOrThrow(id, expectedStatus = null) {
  if (id === 'undefined' || id === null || id === undefined || String(id).trim() === '' || Number.isNaN(id)) {
    throw Object.assign(new Error(`Invalid SO id: ${id}`), { status: 400 });
  }
  const isString = typeof id === 'string' && isNaN(Number(id));
  const idValue = isString ? id : Number(id);
  const idStr = String(idValue).trim();
  const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
  const windowInputs = {
    globalStartDate: { type: sql.Date, value: dataWindow.businessDate },
    globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant },
  };

  let so = null;

  // Fast direct PK-seek path on underlying tables (avoids full-table ROW_NUMBER scan on wf.v_AllSalesOrders)
  const stubbed = isStubbedDb();
  if (!stubbed && !isString && Number.isInteger(idValue) && idValue > 0 && idValue <= 2147483647) {
    const fastRes = await readQuery(`
      /* SO_FAST_POINT_LOOKUP */
      ${SO_FAST_DRAFT_SELECT}
      WHERE so_pk.Id = @id AND so_pk.CreatedAt >= @globalStartUtc

      UNION ALL

      ${SO_FAST_NATIVE_SELECT}
      FROM dbo.SOHD hd WITH (NOLOCK)
      LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = @idStr
      LEFT JOIN (
        SELECT wg.SPID, COUNT(*) AS EventCount, MAX(wg.Id) AS WeighId,
               MAX(wg.DateIn) AS DateIn, MAX(wg.DateOut) AS DateOut, MAX(wg.Status) AS WeighStatus
        FROM dbo.WGHD wg WITH (NOLOCK)
        WHERE wg.SPID = @id
        GROUP BY wg.SPID
      ) wg ON wg.SPID = hd.SOID
      WHERE hd.SOID = @id
        AND hd.DocuType IN (103, 104)
        AND hd.DocuDate >= @globalStartDate
        AND NOT EXISTS (SELECT 1 FROM wf.SalesOrder dr WITH (NOLOCK) WHERE dr.ReservedSOID = hd.SOID)
        AND NOT EXISTS (
          SELECT 1 FROM dbo.SOHD dup WITH (NOLOCK)
          WHERE dup.DocuNo = hd.DocuNo AND dup.DocuType = hd.DocuType AND dup.SOID > hd.SOID
            AND NOT EXISTS (SELECT 1 FROM wf.SalesOrder dr2 WITH (NOLOCK) WHERE dr2.ReservedSOID = dup.SOID)
        )
    `, {
      id: { type: sql.Int, value: idValue },
      idStr: { type: sql.VarChar(50), value: idStr },
      ...windowInputs,
    });
    if ((fastRes.recordset?.length || 0) > 1) {
      throw Object.assign(new Error('เลขภายในเอกสารซ้ำ กรุณาให้ผู้ดูแลตรวจสอบ'), { status: 409, code: 'SO_SOURCE_ID_COLLISION' });
    }
    so = fastRes.recordset?.[0] || null;
  }

  // If not found, check if this numeric ID was deduplicated out and resolve its winning DocuNo via PK/index seek
  if (!stubbed && !so && !isString && Number.isInteger(idValue) && idValue > 0 && idValue <= 2147483647) {
    const docLookup = await readQuery(`
      SELECT DocuNo FROM dbo.SOHD WITH (NOLOCK) WHERE SOID = @id AND DocuDate >= @globalStartDate
      UNION
      SELECT ISNULL(ImportedDocuNo, WfRef) AS DocuNo FROM wf.SalesOrder WITH (NOLOCK) WHERE Id = @id AND CreatedAt >= @globalStartUtc
    `, { id: { type: sql.Int, value: idValue }, ...windowInputs });
    if ((docLookup.recordset?.length || 0) > 1) {
      throw Object.assign(new Error('เลขภายในเอกสารซ้ำ กรุณาให้ผู้ดูแลตรวจสอบ'), { status: 409, code: 'SO_SOURCE_ID_COLLISION' });
    }
    if (docLookup.recordset?.length > 0 && docLookup.recordset[0].DocuNo) {
      const docuNo = docLookup.recordset[0].DocuNo;
      const byDocRes = await readQuery(`
        /* SO_FAST_DOCUNO_LOOKUP */
        ${SO_FAST_DRAFT_SELECT}
        WHERE (so_pk.WfRef = @docuNo OR so_pk.ImportedDocuNo = @docuNo) AND so_pk.CreatedAt >= @globalStartUtc

        UNION ALL

        ${SO_FAST_NATIVE_SELECT}
        FROM (
          SELECT hd.*, ROW_NUMBER() OVER (PARTITION BY hd.DocuNo, hd.DocuType ORDER BY hd.SOID DESC) AS rn
          FROM dbo.SOHD hd WITH (NOLOCK)
          WHERE hd.DocuNo = @docuNo
            AND hd.DocuType IN (103, 104)
            AND hd.DocuDate >= @globalStartDate
            AND NOT EXISTS (SELECT 1 FROM wf.SalesOrder dr WITH (NOLOCK) WHERE dr.ReservedSOID = hd.SOID)
        ) hd
        LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = CONVERT(VARCHAR(50), hd.SOID)
        LEFT JOIN (
          SELECT wg.SPID, COUNT(*) AS EventCount, MAX(wg.Id) AS WeighId,
                 MAX(wg.DateIn) AS DateIn, MAX(wg.DateOut) AS DateOut, MAX(wg.Status) AS WeighStatus
          FROM dbo.WGHD wg WITH (NOLOCK)
          WHERE wg.SPID IN (
            SELECT h2.SOID FROM dbo.SOHD h2 WITH (NOLOCK)
            WHERE h2.DocuNo = @docuNo AND h2.DocuType IN (103, 104) AND h2.DocuDate >= @globalStartDate
          )
          GROUP BY wg.SPID
        ) wg ON wg.SPID = hd.SOID
        WHERE hd.rn = 1
      `, { docuNo: { type: sql.VarChar(50), value: docuNo }, ...windowInputs });
      if ((byDocRes.recordset?.length || 0) > 1) {
        throw Object.assign(new Error('เลขอ้างอิงเอกสารซ้ำ กรุณาให้ผู้ดูแลตรวจสอบ'), { status: 409, code: 'SO_SOURCE_ID_COLLISION' });
      }
      so = byDocRes.recordset?.[0] || null;
    }
  }

  // Fallback for non-numeric string IDs or offline route-harness DB stubs that match wf.v_AllSalesOrders
  if (!so && (isString || stubbed)) {
    const idCol = isString ? 'Id' : 'CAST(Id AS INT)';
    const idType = isString ? sql.VarChar(50) : sql.Int;
    const nativeMatch = `CONVERT(VARCHAR(50), h.SOID)=[wf].[v_AllSalesOrders].[Id]
      AND h.DocuNo=[wf].[v_AllSalesOrders].[ImportedDocuNo]`;
    const windowSql = `((EXISTS (SELECT 1 FROM dbo.SOHD h WHERE ${nativeMatch} AND h.DocuDate >= @globalStartDate))
      OR (NOT EXISTS (SELECT 1 FROM dbo.SOHD h WHERE ${nativeMatch}) AND EXISTS
        (SELECT 1 FROM wf.SalesOrder w WHERE CONVERT(VARCHAR(50),w.Id)=[wf].[v_AllSalesOrders].[Id] AND w.CreatedAt >= @globalStartUtc)))`;
    const r = await readQuery(
      `SELECT * FROM wf.v_AllSalesOrders WHERE ${idCol} = @id AND ${windowSql}`,
      { id: { type: idType, value: idValue }, ...windowInputs }
    );
    if ((r.recordset?.length || 0) > 1) {
      throw Object.assign(new Error('เลขภายในเอกสารซ้ำ กรุณาให้ผู้ดูแลตรวจสอบ'), { status: 409, code: 'SO_SOURCE_ID_COLLISION' });
    }
    so = r.recordset?.[0] || null;
    if (!so && !isString && Number.isInteger(idValue) && idValue > 0 && idValue <= 2147483647) {
      const docLookup = await readQuery(`
        SELECT DocuNo FROM dbo.SOHD WITH (NOLOCK) WHERE SOID = @id AND DocuDate >= @globalStartDate
        UNION
        SELECT ISNULL(ImportedDocuNo, WfRef) AS DocuNo FROM wf.SalesOrder WITH (NOLOCK) WHERE Id = @id AND CreatedAt >= @globalStartUtc
      `, { id: { type: sql.Int, value: idValue }, ...windowInputs });
      if ((docLookup.recordset?.length || 0) > 1) {
        throw Object.assign(new Error('เลขภายในเอกสารซ้ำ กรุณาให้ผู้ดูแลตรวจสอบ'), { status: 409, code: 'SO_SOURCE_ID_COLLISION' });
      }
      if (docLookup.recordset?.length > 0 && docLookup.recordset[0].DocuNo) {
        const docuNo = docLookup.recordset[0].DocuNo;
        const byDoc = await readQuery(
          `SELECT * FROM wf.v_AllSalesOrders WHERE (WfRef = @docuNo OR ImportedDocuNo = @docuNo) AND ${windowSql}`,
          { docuNo: { type: sql.VarChar(50), value: docuNo }, ...windowInputs }
        );
        so = byDoc.recordset?.[0] || null;
      }
    }
  }

  if (!so) throw Object.assign(new Error(`SO id ${id} ไม่พบ`), { status: 404 });
  if (expectedStatus) {
    const allowed = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
    if (!allowed.includes(so.Status)) {
      throw Object.assign(new Error(`SO ต้องอยู่ใน ${allowed.join(' หรือ ')} (ปัจจุบัน: ${so.Status})`), { status: 400 });
    }
  }
  return so;
}

/**
 * Validate and lock coupon reservations in transaction before writing SO lines.
 * Checks:
 * - Duplicate reservation IDs in the order lines (prevent reuse in multiple lines)
 * - Existence and Status = 'RESERVED'
 * - Active unexpired (ExpiresAt > NOW if set)
 * - BeneficiaryCustId matches order customer
 * - GoodId matches order line GoodId
 * - ReservedQty matches order line QtyTon
 * - CarrierSoId is either null, starts with 'DRAFT:', 'SO-TEST-', or matches current SO ID
 */
const { validateAndLockCouponReservations } = require('../services/coupon-service');
const {
  checkGiveawayQuota,
  quotaErrorMessage,
  linePieces,
  classifyGiveawayCatalogGood,
  findUncataloguedGiveawayLines,
  recordUncataloguedGiveawayIncidentsTx,
  isFertilizerGiveawayGroup,
  resolveGiveawayQuantities,
  resolveGiveawayDisplayMeta,
} = require('../services/giveaway-quota');

function requireSoManagerOrAbove(req, res, next) {
  if (!isManagerOrAbove(req.user)) {
    return res.status(403).json({ message: 'ต้องมีสิทธิ์ระดับผู้จัดการ (MANAGER) ขึ้นไปเท่านั้น' });
  }
  next();
}

/**
 * Classifies all giveaway lines server-side against dbo.EMGood:
 * - Marks GoodGroupID = 1000 ("กระสอบ (แถม)") with _isBagGiveaway = true (auto-approved, exempt from quota/incidents).
 * - Enforces 'so.giveaway-fertilizer' capability (effective + Access-As actor) for fertilizer-as-giveaway (GoodGroupID 1003/1004).
 */
async function classifyAndAuthorizeGiveawayLines(req, queryFn, lines = []) {
  for (const l of (lines || [])) {
    if (!l || !l.isGiveaway) continue;
    const cat = await classifyGiveawayCatalogGood(queryFn, l.goodId ?? l.GoodId);
    let goodGroupId = null;
    let isBagGiveaway = false;
    let isFertilizerGood = false;
    if (cat.found) {
      goodGroupId = cat.goodGroupId;
      isBagGiveaway = Boolean(cat.isBagGiveaway);
      isFertilizerGood = Boolean(cat.isFertilizerGood);
    } else {
      const fallbackGid = Number(l.goodGroupId ?? l.GoodGroupId);
      goodGroupId = Number.isFinite(fallbackGid) ? fallbackGid : null;
      isBagGiveaway = Boolean(l.isBagGiveaway || goodGroupId === 1000);
      isFertilizerGood = goodGroupId === 1003 || goodGroupId === 1004;
    }
    l._serverGoodGroupId = goodGroupId;
    l._isBagGiveaway = isBagGiveaway;
    l._isFertilizerGiveaway = isFertilizerGood;

    if (isFertilizerGood) {
      const actor = actorPerspective(req.user);
      if (!hasPermission(req.user, 'so.giveaway-fertilizer') || !hasPermission(actor, 'so.giveaway-fertilizer')) {
        throw Object.assign(
          new Error('บทบาทของท่านไม่ได้รับสิทธิ์แถมสินค้าปุ๋ยสูตร/แม่ปุ๋ยในบิลขาย (สามารถกำหนดสิทธิ์ได้ที่เมนู บทบาทและสิทธิ์)'),
          { status: 403, code: 'FERTILIZER_GIVEAWAY_FORBIDDEN' }
        );
      }
    }
  }
}

function validateCompartmentSplit(lines, splitSpecified) {
  const enforceSum = Boolean(splitSpecified);
  for (const l of (lines || [])) {
    const isGw = Boolean(l?.isGiveaway);
    const isTonGw = isGw && (
      Boolean(l?._isFertilizerGiveaway || l?.isFertilizerGiveaway) ||
      isFertilizerGiveawayGroup(l?._serverGoodGroupId ?? l?.goodGroupId ?? l?.GoodGroupId ?? l?.GoodGroupID)
    );
    const countsAsPhysical = !isGw || isTonGw;
    const master = l?.masterQty === undefined || l?.masterQty === null
      ? (countsAsPhysical ? Number(l?.qtyTon) : 0)
      : Number(l.masterQty);
    const child = l?.childQty === undefined || l?.childQty === null
      ? 0
      : Number(l.childQty);
    if (!Number.isFinite(master) || !Number.isFinite(child) || master < 0 || child < 0) {
      return 'จำนวนแม่/ลูก ต้องไม่ติดลบ';
    }
    if (enforceSum && countsAsPhysical) {
      const qtyTon = Number(l?.qtyTon || 0);
      if (Math.abs((master + child) - qtyTon) > 0.001) {
        const itemLabel = String(l?.goodName || l?.goodCode || l?.goodId || 'สินค้า').trim();
        return `รายการ ${itemLabel}: น้ำหนักตัวแม่ (${master}) + ตัวลูก (${child}) ต้องเท่ากับจำนวนรวม (${qtyTon} ตัน)`;
      }
    }
  }
  return null;
}
const { getVisibleScope, scopeFilter, inScope } = require('../services/visible-scope');
const { actorPerspective } = require('../services/business-identity');
const { legacyCutoffInput, legacyCutoffSql } = require('../services/legacy-cutoff');
const { nativeStatusSql, nativeDedupSql, findIssuedDelivery } = require('../services/native-status');
const { findScaleEvent } = require('../services/scale-events');

async function assertNoIssuedDelivery(so) {
  if (!so.ImportedDocuNo) return;
  const delivery = await findIssuedDelivery(so.Id);
  if (delivery) {
    throw Object.assign(new Error(`บิล ${so.WfRef || so.Id} ออกใบสั่งขาย ${delivery} ใน WinSpeed แล้ว แก้ไขหรือยกเลิกจาก Sale-App ไม่ได้ ต้องดำเนินการใน WinSpeed`),
      { status: 409, code: 'WINSPEED_DELIVERY_ISSUED' });
  }
}

async function assertDraftNotDriftedInWinSpeed(so, { queryFn = wfQuery, knownReservedSoid = undefined } = {}) {
  if (!so || so.Status !== 'DRAFT' || so.ImportedDocuNo) return null;
  let reservedSoid = knownReservedSoid !== undefined ? knownReservedSoid : so.ReservedSOID;
  if (reservedSoid === undefined) {
    const has292 = await checkMigration292(queryFn);
    if (!has292) return null;
    const draftId = Number(so.Id);
    if (!Number.isSafeInteger(draftId) || draftId <= 0) return null;
    const r = await queryFn(
      `SELECT TOP 1 ReservedSOID FROM wf.SalesOrder WITH (NOLOCK) WHERE Id = @id`,
      { id: { type: sql.Int, value: draftId } }
    );
    reservedSoid = r?.recordset?.[0]?.ReservedSOID ?? null;
  }
  if (!reservedSoid) return null;
  const {
    inspectReservedNativeState,
    sweepDriftedDrafts,
    DRAFT_DRIFTED_ERROR_CODE,
    DRAFT_DRIFTED_MESSAGE,
  } = require('../services/draft-auto-promote');
  const nativeState = await inspectReservedNativeState(queryFn, reservedSoid);
  if (nativeState?.isDrifted) {
    if (!isStubbedDb() && String(process.env.DISABLE_BACKGROUND_WORKERS || '').toLowerCase() !== 'true') {
      sweepDriftedDrafts({ limit: 5 }).catch(() => {});
    }
    throw Object.assign(new Error(DRAFT_DRIFTED_MESSAGE), {
      status: 409,
      code: DRAFT_DRIFTED_ERROR_CODE,
    });
  }
  return nativeState;
}

// R12 O-4: is this bill (draft or native) inside the user's own + team scope?
async function soVisibleTo(user, so, knownScope = null) {
  const scope = knownScope || await getVisibleScope(user);
  if (scope.all) return true;
  if (inScope(scope, { userId: so.SalesUserId })) return true;
  if (!so.ImportedDocuNo || !scope.empIds.length) return false;
  // The owner of a native bill is the EmpID of that very document (SOID). DocuNo is not unique:
  // a 103 booking and a 104 sales order can carry the same number for different salespeople
  // (live finding SR-6: I69-03697 is 7004's booking and 4000's sales order).
  const r = await wfQuery(
    `SELECT TOP 1 CAST(EmpID AS VARCHAR(20)) AS EmpID FROM dbo.SOHD WITH (NOLOCK)
     WHERE SOID = @soid AND DocuNo = @no AND DocuType IN (103, 104)`,
    {
      soid: { type: sql.Int, value: Number(so.Id) || 0 },
      no: { type: sql.NVarChar(30), value: String(so.ImportedDocuNo) },
    }
  );
  return inScope(scope, { empId: r.recordset?.[0]?.EmpID });
}

// R12 O-4: actions by id obey the detail view's scope — a bill outside the user's own + team
// scope answers 404 to edit / verify / confirm / cancel / approve just as it does to GET
async function requireSoInScope(req, res, next) {
  try {
    const scope = await getVisibleScope(req.user);
    if (scope.all&&actorPerspective(req.user)===req.user) return next();
    const so = await getSoOrThrow(req.params.id);
    if (!(await soVisibleTo(req.user, so, scope))) return res.status(404).json({ message: `SO id ${req.params.id} ไม่พบ` });
    next();
  } catch (e) {
    res.status(e.status || 500).json({ message: e.message });
  }
}

// (sqlText, inputs) runner bound to an open transaction, for services that take a query function
function txQueryFn(tx) {
  return (text, inputs = {}) => {
    const r = tx.request();
    for (const [k, v] of Object.entries(inputs)) r.input(k, v.type, v.value);
    return r.query(text);
  };
}

/**
 * R6-1: Sanitizes order lines at request boundary by removing any client-supplied _-prefixed fields.
 */
function stripPrivateLineFields(lines) {
  if (!Array.isArray(lines)) return;
  for (const l of lines) {
    if (l && typeof l === 'object') {
      for (const k of Object.keys(l)) {
        if (k.startsWith('_')) {
          delete l[k];
        }
      }
    }
  }
}
router.stripPrivateLineFields = stripPrivateLineFields;
router.validateAndLockCouponReservations = validateAndLockCouponReservations;


/**
 * สร้างแถว wf.SalesOrderExt ให้ใบที่เกิดใน WINSpeed ถ้ายังไม่มี
 *
 * ใบที่เปิดจากแอปได้แถวนี้มาจาก wf.sp_ConfirmSalesOrder ตอนกดยืนยัน
 * แต่ใบที่พนักงานคีย์ใน WINSpeed โดยตรง — ซึ่งเป็นใบ **ส่วนใหญ่ของระบบจริง** —
 * ไม่มีใครสร้างให้เลย
 *
 * ผลคือขั้นโหลดสินค้าสั่ง `UPDATE wf.SalesOrderExt SET IsLoaded=1` แล้วโดน 0 แถว
 * โดยไม่มี error ใด ๆ สถานะจึงค้างที่ PICKING ตลอดไป และขั้นชั่งออกซึ่งบังคับ
 * ให้อยู่ในสถานะ LOADED ก็ตอบ 400 ทุกครั้ง = ใบที่คีย์จาก WINSpeed เดินไม่จบสาย
 *
 * SalesUserId เทียบจาก dbo.SOHD.EmpID → wf.AppUser.EmpId เพื่อให้รีเบทเข้าของ
 * พนักงานขายเจ้าของใบ ไม่ใช่คนที่กดปุ่มชั่งออก (ดูหมายเหตุที่ขั้น SHIPPED)
 *
 * **อ่าน dbo อย่างเดียว** — คัดลอกค่าเริ่มต้นออกมา ไม่เขียนกลับแม้แต่คอลัมน์เดียว
 * ทำงานซ้ำได้ (idempotent): ถ้ามีแถวอยู่แล้วจะไม่แตะของเดิม
 */
async function ensureSalesOrderExt(soid, qFn = wfQuery) {
  const r = await qFn(`
    INSERT INTO wf.SalesOrderExt (SOID, WfRef, SoPrefix, SalesUserId, CreditDays, TruckRemark, BillRemark, TranspId)
    SELECT CONVERT(VARCHAR(50), hd.SOID),
           hd.DocuNo,
           CASE WHEN LEFT(hd.DocuNo, 2) = 'AI'          THEN 'AI'
                WHEN LEFT(hd.DocuNo, 1) IN ('I', 'K')   THEN LEFT(hd.DocuNo, 1)
                ELSE 'W' END,
           u.Id, hd.CreditDays, hd.Desc1, hd.Desc2, hd.TranspID
    FROM dbo.SOHD hd WITH (NOLOCK)
    OUTER APPLY (
      SELECT TOP 1 a.Id FROM wf.AppUser a
      WHERE RTRIM(a.EmpId) = RTRIM(CONVERT(NVARCHAR(20), hd.EmpID))
      ORDER BY a.IsActive DESC, a.Id
    ) u
    WHERE CONVERT(VARCHAR(50), hd.SOID) = @id
      AND NOT EXISTS (SELECT 1 FROM wf.SalesOrderExt e WHERE e.SOID = CONVERT(VARCHAR(50), hd.SOID))`,
    { id: { type: sql.VarChar(50), value: String(soid) } }
  ).catch(err => {
    // คำขอสองรายการพร้อมกันอาจ insert ชนกันที่ primary key — ถือว่าสำเร็จ
    if (/PRIMARY KEY|duplicate key/i.test(err.message)) return { rowsAffected: [0] };
    throw err;
  });
  const created = (r.rowsAffected?.[0] || 0) > 0;
  if (created) console.log(`[so] สร้าง wf.SalesOrderExt ให้ใบที่คีย์จาก WINSpeed (SOID ${soid})`);

  // ผู้เรียกมักถือ so ที่อ่านมาก่อนแถวนี้จะเกิด ค่า SalesUserId ในมือจึงเป็น null
  // ส่งค่าที่เพิ่งได้กลับไปด้วย เพื่อไม่ให้ตกไปใช้ผู้ใช้ที่กดปุ่มแทนเจ้าของใบ
  const cur = await qFn(`SELECT SalesUserId FROM wf.SalesOrderExt WHERE SOID=@id`,
    { id: { type: sql.VarChar(50), value: String(soid) } });
  return { created, salesUserId: cur.recordset?.[0]?.SalesUserId ?? null };
}

async function getLines(soId, { isDraft = false } = {}) {
  const isString = typeof soId === 'string' && isNaN(Number(soId));
  const idValue = isString ? soId : Number(soId);
  const idCol = isString ? 'SoId' : 'CAST(SoId AS INT)';
  const idType = isString ? sql.VarChar(50) : sql.Int;

  // The union view does not distinguish draft IDs from WinSpeed SOIDs.
  // Read draft rows from their own table; otherwise a numeric collision can
  // mix two orders' lines and bind pricing to the wrong sale.
  const stubbed = isStubbedDb();
  if (!isDraft && !isString) {
    const collision = await readQuery(
      `SELECT TOP 1 Id FROM wf.SalesOrder WHERE Id=@soId AND Status='DRAFT'`,
      { soId: { type: sql.Int, value: Number(idValue) } }
    );
    if (collision.recordset?.length) throw Object.assign(new Error('เลขภายในใบจองซ้ำกับบิลร่าง กรุณาให้ผู้ดูแลตรวจสอบ'), { status: 409, code: 'SO_SOURCE_ID_COLLISION' });
  }
  let r;
  if (isDraft) {
    r = await readQuery(
      `SELECT sol.*,
              au.DisplayName AS GiveawayApprovedByName,
              g.GoodGroupID AS GoodGroupId,
              RTRIM(u.GoodUnitName) AS UnitName
       FROM wf.SalesOrderLine sol WITH (NOLOCK)
       LEFT JOIN wf.AppUser au WITH (NOLOCK) ON au.Id=sol.GiveawayApprovedBy
       LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = CASE
         WHEN sol.GoodId IS NOT NULL AND LTRIM(RTRIM(sol.GoodId)) <> '' AND LTRIM(RTRIM(sol.GoodId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(sol.GoodId))) <= 10 AND CONVERT(BIGINT, LTRIM(RTRIM(sol.GoodId))) <= 2147483647
         THEN CONVERT(INT, LTRIM(RTRIM(sol.GoodId))) ELSE NULL END
       LEFT JOIN dbo.EMGoodUnit u WITH (NOLOCK) ON u.GoodUnitID = g.MainGoodUnitID
       WHERE sol.SoId=@soId ORDER BY sol.LineNum`,
      { soId: { type: sql.Int, value: Number(idValue) } }
    );
  } else if (!stubbed && !isString && Number.isInteger(idValue) && idValue > 0 && idValue <= 2147483647) {
    // Direct PK-seek fast path avoiding CAST(SoId AS INT) full scan of dbo.SODT in wf.v_AllSalesOrderLines
    const [includeExcluded, includeGiveawayQtyTon] = await Promise.all([
      hasExcludedCutTicketColumns(),
      hasGiveawayQtyTonColumn(),
    ]);
    r = await readQuery(`
      /* SO_FAST_NATIVE_LINES */
      SELECT
        @soIdStr AS SoId,
        dt.ListNo AS LineNum,
        dt.GoodID AS GoodId,
        g.GoodCode,
        COALESCE(dt.GoodName, g.GoodName1) AS GoodName,
        dt.GoodQty2 AS QtyTon,
        CAST(dt.GoodQty2 * 20 AS INT) AS QtyBag,
        dt.GoodPrice2 AS PricePerTon,
        ISNULL(ext.NetPricePerTon, dt.GoodPrice2) AS NetPricePerTon,
        ISNULL(ext.IsGiveaway, CASE WHEN dt.FreeFlag = 'Y' THEN 1 ELSE 0 END) AS IsGiveaway,
        ISNULL(ext.RebateBooked, 0) AS RebateBooked,
        ext.RefControlTicketNo,
        ISNULL(ext.IsControlTicketDrawn, 0) AS IsControlTicketDrawn,
        ext.LoadSequence,
        ext.GiveawayApprovalStatus,
        ext.GiveawayApprovedBy,
        ext.GiveawayApprovedAt,
        ext.GiveawayApprovalNote,
        au.DisplayName AS GiveawayApprovedByName,
        hd.DocuDate AS CreatedAt,
        ISNULL(ext.MasterQty, dt.MasterQty) AS MasterQty,
        ISNULL(ext.ChildQty, dt.ChildQty) AS ChildQty,
        ISNULL(ext.IsCouponDrawn, 0) AS IsCouponDrawn,
        ext.CouponReservationId,
        ext.RefCouponDocuNo,
        g.GoodGroupID AS GoodGroupId,
        RTRIM(u.GoodUnitName) AS UnitName
      FROM dbo.SODT dt WITH (NOLOCK)
      JOIN dbo.SOHD hd WITH (NOLOCK) ON hd.SOID = dt.SOID
      JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = dt.GoodID
      LEFT JOIN dbo.EMGoodUnit u WITH (NOLOCK) ON u.GoodUnitID = g.MainGoodUnitID
      LEFT JOIN wf.SalesOrderLineExt ext WITH (NOLOCK) ON ext.SOID = @soIdStr AND ext.ListNo = dt.ListNo
      LEFT JOIN wf.AppUser au WITH (NOLOCK) ON au.Id = ext.GiveawayApprovedBy
      WHERE dt.SOID = @soId

      UNION ALL

      SELECT
        CAST(ext.SOID AS VARCHAR(50)) AS SoId,
        ext.ListNo AS LineNum,
        ext.GiveawayGoodId AS GoodId,
        ext.GiveawayGoodCode AS GoodCode,
        ext.GiveawayGoodName AS GoodName,
        ${includeGiveawayQtyTon ? 'ISNULL(ext.GiveawayQtyTon, CAST(0 AS DECIMAL(12,3)))' : 'CAST(0 AS DECIMAL(12,3))'} AS QtyTon,
        ext.GiveawayPieces AS QtyBag,
        CAST(0 AS DECIMAL(12,2)) AS PricePerTon,
        CAST(0 AS DECIMAL(12,2)) AS NetPricePerTon,
        ext.IsGiveaway,
        ISNULL(ext.RebateBooked, 0) AS RebateBooked,
        ext.RefControlTicketNo,
        ISNULL(ext.IsControlTicketDrawn, 0) AS IsControlTicketDrawn,
        ext.LoadSequence,
        ext.GiveawayApprovalStatus,
        ext.GiveawayApprovedBy,
        ext.GiveawayApprovedAt,
        ext.GiveawayApprovalNote,
        au.DisplayName AS GiveawayApprovedByName,
        ext.GiveawayApprovedAt AS CreatedAt,
        ISNULL(ext.MasterQty, CAST(0 AS DECIMAL(12,3))) AS MasterQty,
        ISNULL(ext.ChildQty, CAST(0 AS DECIMAL(12,3))) AS ChildQty,
        CAST(0 AS BIT) AS IsCouponDrawn,
        CAST(NULL AS INT) AS CouponReservationId,
        CAST(NULL AS VARCHAR(50)) AS RefCouponDocuNo,
        g.GoodGroupID AS GoodGroupId,
        RTRIM(u.GoodUnitName) AS UnitName
      FROM wf.SalesOrderLineExt ext WITH (NOLOCK)
      LEFT JOIN wf.AppUser au WITH (NOLOCK) ON au.Id = ext.GiveawayApprovedBy
      LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = CASE
        WHEN ext.GiveawayGoodId IS NOT NULL AND LTRIM(RTRIM(ext.GiveawayGoodId)) <> '' AND LTRIM(RTRIM(ext.GiveawayGoodId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(ext.GiveawayGoodId))) <= 10 AND CONVERT(BIGINT, LTRIM(RTRIM(ext.GiveawayGoodId))) <= 2147483647
        THEN CONVERT(INT, LTRIM(RTRIM(ext.GiveawayGoodId))) ELSE NULL END
      LEFT JOIN dbo.EMGoodUnit u WITH (NOLOCK) ON u.GoodUnitID = g.MainGoodUnitID
      WHERE ext.SOID = @soIdStr AND ext.IsGiveaway = 1 AND ext.GiveawayGoodId IS NOT NULL${includeExcluded ? `

      UNION ALL

      SELECT
        CAST(ext.SOID AS VARCHAR(50)) AS SoId,
        ext.ListNo AS LineNum,
        ext.ExcludedGoodId AS GoodId,
        ext.ExcludedGoodCode AS GoodCode,
        ext.ExcludedGoodName AS GoodName,
        ISNULL(ext.ExcludedQtyTon, CAST(0 AS DECIMAL(12,3))) AS QtyTon,
        ISNULL(ext.ExcludedQtyBag, CAST(ISNULL(ext.ExcludedQtyTon, 0) * 20 AS INT)) AS QtyBag,
        CAST(0 AS DECIMAL(12,2)) AS PricePerTon,
        ISNULL(ext.NetPricePerTon, CAST(0 AS DECIMAL(12,2))) AS NetPricePerTon,
        CAST(0 AS BIT) AS IsGiveaway,
        ISNULL(ext.RebateBooked, 0) AS RebateBooked,
        ext.RefControlTicketNo,
        ISNULL(ext.IsControlTicketDrawn, 0) AS IsControlTicketDrawn,
        ext.LoadSequence,
        ext.GiveawayApprovalStatus,
        ext.GiveawayApprovedBy,
        ext.GiveawayApprovedAt,
        ext.GiveawayApprovalNote,
        au.DisplayName AS GiveawayApprovedByName,
        hd.DocuDate AS CreatedAt,
        ISNULL(ext.MasterQty, ISNULL(ext.ExcludedQtyTon, CAST(0 AS DECIMAL(12,3)))) AS MasterQty,
        ISNULL(ext.ChildQty, CAST(0 AS DECIMAL(12,3))) AS ChildQty,
        ISNULL(ext.IsCouponDrawn, 0) AS IsCouponDrawn,
        ext.CouponReservationId,
        ext.RefCouponDocuNo,
        g.GoodGroupID AS GoodGroupId,
        RTRIM(u.GoodUnitName) AS UnitName
      FROM wf.SalesOrderLineExt ext WITH (NOLOCK)
      LEFT JOIN dbo.SOHD hd WITH (NOLOCK) ON hd.SOID = @soId
      LEFT JOIN wf.AppUser au WITH (NOLOCK) ON au.Id = ext.GiveawayApprovedBy
      LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = CASE
        WHEN ext.ExcludedGoodId IS NOT NULL AND LTRIM(RTRIM(ext.ExcludedGoodId)) <> '' AND LTRIM(RTRIM(ext.ExcludedGoodId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(ext.ExcludedGoodId))) <= 10 AND CONVERT(BIGINT, LTRIM(RTRIM(ext.ExcludedGoodId))) <= 2147483647
        THEN CONVERT(INT, LTRIM(RTRIM(ext.ExcludedGoodId))) ELSE NULL END
      LEFT JOIN dbo.EMGoodUnit u WITH (NOLOCK) ON u.GoodUnitID = g.MainGoodUnitID
      WHERE ext.SOID = @soIdStr
        AND ISNULL(ext.IsGiveaway, 0) = 0
        AND (ISNULL(ext.IsCouponDrawn, 0) = 1 OR ISNULL(ext.IsControlTicketDrawn, 0) = 1)
        AND ext.ExcludedGoodId IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM dbo.SODT dt WITH (NOLOCK)
          WHERE dt.SOID = @soId AND dt.ListNo = ext.ListNo
        )` : ''}
      ORDER BY LineNum
    `, {
      soId: { type: sql.Int, value: idValue },
      soIdStr: { type: sql.VarChar(50), value: String(idValue) },
    });
  } else {
    r = await readQuery(
      `SELECT * FROM wf.v_AllSalesOrderLines WHERE ${idCol} = @soId ORDER BY LineNum`,
      { soId: { type: idType, value: idValue } }
    );
  }
  if (isDraft && (!r.recordset || r.recordset.length === 0)) {
    const numId = Number(idValue);
    if (!isNaN(numId)) {
      r = await readQuery(
        `SELECT CAST(SoId AS VARCHAR(50)) AS SoId, LineNum, GoodId, GoodCode, GoodName, QtyTon, QtyBag, PricePerTon, NetPricePerTon, IsGiveaway, RebateBooked, RefControlTicketNo, IsControlTicketDrawn, CouponReservationId, RefCouponDocuNo, IsCouponDrawn, MasterQty, ChildQty, LoadSequence
         FROM wf.SalesOrderLine WITH (NOLOCK) WHERE SoId = @soId ORDER BY LineNum`,
        { soId: { type: sql.Int, value: numId } }
      );
    }
  }

  // Enrich with Coupon/Beneficiary fields and (for native bills) Rebate ticket states in parallel
  if (r.recordset && r.recordset.length > 0) {
    if (isDraft) {
      const numId = Number(idValue);
      if (!isNaN(numId)) {
        const couponLines = (await readQuery(`
          SELECT
            cl.LineNum, cl.CouponReservationId,
            COALESCE(NULLIF(LTRIM(RTRIM(c.CouponNo)), ''), NULLIF(LTRIM(RTRIM(cr.CouponNo)), ''), cl.RefCouponDocuNo) AS RefCouponDocuNo,
            COALESCE(NULLIF(LTRIM(RTRIM(c.SONo)), ''), NULLIF(LTRIM(RTRIM(h104.DocuNo)), ''), NULLIF(LTRIM(RTRIM(h103.DocuNo)), '')) AS RefCouponSourceDocuNo,
            cl.IsCouponDrawn, cl.RebatePricingMode,
            cr.BeneficiaryCustId, cr.OwnerCustId,
            ben.CustCode AS BeneficiaryCustCode, ben.CustName AS BeneficiaryCustName,
            own.CustCode AS OwnerCustCode, own.CustName AS OwnerCustName
          FROM wf.SalesOrderLine cl WITH (NOLOCK)
          LEFT JOIN wf.CouponReservation cr WITH (NOLOCK) ON cr.Id = cl.CouponReservationId
          LEFT JOIN dbo.WFCoupon c WITH (NOLOCK) ON c.CouponID = cr.CouponId
          LEFT JOIN dbo.SOHD h104 WITH (NOLOCK) ON h104.SOID = c.DocuID AND h104.DocuType = 104
          LEFT JOIN dbo.SODT d104 WITH (NOLOCK) ON d104.SOID = c.DocuID AND d104.ListNo = c.RefListNo
          LEFT JOIN dbo.SOHD h103 WITH (NOLOCK) ON h103.SOID = d104.RefSOID AND h103.DocuType = 103
          LEFT JOIN dbo.EMCust ben WITH (NOLOCK) ON ben.CustID = CASE WHEN ISNUMERIC(cr.BeneficiaryCustId) = 1 THEN CAST(cr.BeneficiaryCustId AS INT) END
          LEFT JOIN dbo.EMCust own WITH (NOLOCK) ON own.CustID = CASE WHEN ISNUMERIC(cr.OwnerCustId) = 1 THEN CAST(cr.OwnerCustId AS INT) END
          WHERE cl.SoId = @soId
        `, { soId: { type: sql.Int, value: numId } })).recordset || [];

        if (couponLines.length > 0) {
          const cMap = new Map(couponLines.map(cl => [Number(cl.LineNum), cl]));
          for (const line of r.recordset) {
            const match = cMap.get(Number(line.LineNum));
            if (match) {
              line.RebatePricingMode = match.RebatePricingMode ?? null;
              line.CouponReservationId = match.CouponReservationId;
              line.RefCouponDocuNo = match.RefCouponDocuNo;
              line.RefCouponSourceDocuNo = match.RefCouponSourceDocuNo ?? line.RefCouponSourceDocuNo ?? null;
              line.IsCouponDrawn = match.IsCouponDrawn;
              line.BeneficiaryCustId = match.BeneficiaryCustId;
              line.BeneficiaryCustCode = match.BeneficiaryCustCode;
              line.BeneficiaryCustName = match.BeneficiaryCustName;
              line.OwnerCustId = match.OwnerCustId;
              line.OwnerCustCode = match.OwnerCustCode;
              line.OwnerCustName = match.OwnerCustName;
            }
          }
        }
      }
    } else {
      const [couponLines, tickets, snapshotLines] = await Promise.all([
        (async () => {
          if (!(await hasExcludedCutTicketColumns())) return [];
          return (await readQuery(`
        SELECT
          ext.ListNo AS LineNum,
          COALESCE(ext.CouponReservationId, cr2.Id) AS CouponReservationId,
          COALESCE(NULLIF(LTRIM(RTRIM(c.CouponNo)), ''), NULLIF(LTRIM(RTRIM(cr.CouponNo)), ''), NULLIF(LTRIM(RTRIM(cr2.CouponNo)), ''), ext.RefCouponDocuNo) AS RefCouponDocuNo,
          COALESCE(NULLIF(LTRIM(RTRIM(c.SONo)), ''), NULLIF(LTRIM(RTRIM(h104.DocuNo)), ''), NULLIF(LTRIM(RTRIM(h103.DocuNo)), '')) AS RefCouponSourceDocuNo,
          CASE WHEN ISNULL(ext.IsCouponDrawn, 0) = 1 OR cr2.Id IS NOT NULL THEN 1 ELSE 0 END AS IsCouponDrawn,
          COALESCE(cr.BeneficiaryCustId, cr2.BeneficiaryCustId) AS BeneficiaryCustId,
          COALESCE(cr.OwnerCustId, cr2.OwnerCustId) AS OwnerCustId,
          ben.CustCode AS BeneficiaryCustCode, ben.CustName AS BeneficiaryCustName,
          own.CustCode AS OwnerCustCode, own.CustName AS OwnerCustName
        FROM wf.SalesOrderLineExt ext WITH (NOLOCK)
        LEFT JOIN wf.CouponReservation cr WITH (NOLOCK) ON cr.Id = ext.CouponReservationId
        LEFT JOIN wf.CouponReservation cr2 WITH (NOLOCK)
          ON ext.CouponReservationId IS NULL
         AND cr2.CarrierSoId = @soIdStr
         AND cr2.LineNum = ext.ListNo
         AND cr2.Status IN ('RESERVED', 'COMMITTED', 'REDEEMED')
        LEFT JOIN dbo.WFCoupon c WITH (NOLOCK) ON c.CouponID = COALESCE(cr.CouponId, cr2.CouponId)
        LEFT JOIN dbo.SOHD h104 WITH (NOLOCK) ON h104.SOID = c.DocuID AND h104.DocuType = 104
        LEFT JOIN dbo.SODT d104 WITH (NOLOCK) ON d104.SOID = c.DocuID AND d104.ListNo = c.RefListNo
        LEFT JOIN dbo.SOHD h103 WITH (NOLOCK) ON h103.SOID = d104.RefSOID AND h103.DocuType = 103
        LEFT JOIN dbo.EMCust ben WITH (NOLOCK) ON ben.CustID = CASE WHEN ISNUMERIC(COALESCE(cr.BeneficiaryCustId, cr2.BeneficiaryCustId)) = 1 THEN CAST(COALESCE(cr.BeneficiaryCustId, cr2.BeneficiaryCustId) AS INT) END
        LEFT JOIN dbo.EMCust own WITH (NOLOCK) ON own.CustID = CASE WHEN ISNUMERIC(COALESCE(cr.OwnerCustId, cr2.OwnerCustId)) = 1 THEN CAST(COALESCE(cr.OwnerCustId, cr2.OwnerCustId) AS INT) END
        WHERE ext.SOID = @soIdStr
          AND (ISNULL(ext.IsCouponDrawn, 0) = 1 OR ext.CouponReservationId IS NOT NULL OR cr2.Id IS NOT NULL)
      `, { soIdStr: { type: sql.VarChar(50), value: String(idValue) } }).catch(() => ({ recordset: [] }))).recordset || [];
        })(),
        (async () => {
          if (!Number.isSafeInteger(Number(idValue))) return [];
          try {
            return (await readQuery(`SELECT r.BookingLineNo, ISNULL(st.Status, 'FINAL') AS TicketState
              FROM wf.RebateTicketRedemptionReceipt r WITH (NOLOCK)
              LEFT JOIN wf.RebateTicketReceiptState st WITH (NOLOCK) ON st.ReceiptId = r.Id
              WHERE r.BookingSOID = @soid`, { soid: { type: sql.Int, value: Number(idValue) } })).recordset || [];
          } catch (e) {
            if (!/Invalid object name/i.test(String(e?.message))) throw e;
            return [];
          }
        })(),
        (async () => {
          const numId = Number(idValue);
          if (!Number.isSafeInteger(numId) || numId <= 0 || numId > 2147483647) return [];
          try {
            return (await readQuery(`SELECT s.[LineNo], s.SnapshotRevision, s.IsCashDiscount,
                s.BasePrice, s.SellingPrice, s.InvoicePrice, s.RebatePerTon
              FROM wf.RebateBookingPriceSnapshot s WITH (NOLOCK)
              WHERE s.BookingSOID = @soid
                AND s.SnapshotRevision = (
                  SELECT MAX(sx.SnapshotRevision)
                  FROM wf.RebateBookingPriceSnapshot sx WITH (NOLOCK)
                  WHERE sx.BookingSOID = @soid
                )`, { soid: { type: sql.Int, value: numId } })).recordset || [];
          } catch (e) {
            if (!/Invalid object name|Invalid column name/i.test(String(e?.message))) throw e;
            return [];
          }
        })(),
      ]);

      if (couponLines.length > 0) {
        const cMap = new Map(couponLines.map(cl => [Number(cl.LineNum), cl]));
        for (const line of r.recordset) {
          const match = cMap.get(Number(line.LineNum));
          if (match) {
            line.CouponReservationId = match.CouponReservationId ?? line.CouponReservationId ?? null;
            line.RefCouponDocuNo = match.RefCouponDocuNo ?? line.RefCouponDocuNo ?? null;
            line.RefCouponSourceDocuNo = match.RefCouponSourceDocuNo ?? line.RefCouponSourceDocuNo ?? null;
            line.IsCouponDrawn = Boolean(match.IsCouponDrawn ?? line.IsCouponDrawn);
            line.BeneficiaryCustId = match.BeneficiaryCustId;
            line.BeneficiaryCustCode = match.BeneficiaryCustCode;
            line.BeneficiaryCustName = match.BeneficiaryCustName;
            line.OwnerCustId = match.OwnerCustId;
            line.OwnerCustCode = match.OwnerCustCode;
            line.OwnerCustName = match.OwnerCustName;
          }
        }
      }
      if (tickets.length > 0) {
        const states = new Map(tickets.map(t => [Number(t.BookingLineNo), t.TicketState]));
        for (const line of r.recordset) {
          const state = states.get(Number(line.LineNum));
          if (state && state !== 'RELEASED') { line.IsRebateTicket = true; line.RebateTicketState = state; }
        }
      }
      if (snapshotLines.length > 0) {
        const snapMap = new Map(snapshotLines.map(sl => [Number(sl.LineNo), sl]));
        for (const line of r.recordset) {
          if (line.IsGiveaway) continue;
          const snap = snapMap.get(Number(line.LineNum));
          if (snap) {
            line.RebatePricingMode = Number(snap.IsCashDiscount) === 1 ? 'CASH' : 'POOL';
            line.SnapshotRevision = snap.SnapshotRevision != null ? Number(snap.SnapshotRevision) : 1;
            line.SnapshotBasePrice = snap.BasePrice != null ? Number(snap.BasePrice) : null;
            line.SnapshotSellingPrice = snap.SellingPrice != null ? Number(snap.SellingPrice) : null;
            line.SnapshotInvoicePrice = snap.InvoicePrice != null ? Number(snap.InvoicePrice) : null;
            line.SnapshotRebatePerTon = snap.RebatePerTon != null ? Number(snap.RebatePerTon) : null;
          }
        }
      }
    }
  }
  for (const line of (r.recordset || [])) {
    const gwMeta = resolveGiveawayDisplayMeta(line);
    if (gwMeta.goodGroupId != null && line.GoodGroupId == null) line.GoodGroupId = gwMeta.goodGroupId;
    line.IsFertilizerGiveaway = gwMeta.isFertilizerGiveaway;
    line.GiveawayUnit = gwMeta.giveawayUnit;
  }
  return r.recordset || [];
}

// audit — เขียน log การเปลี่ยนสถานะ (immutable). รองรับ transaction เมื่อส่ง tx เข้ามา
async function audit(tx, soId, userId, action, fromStatus, toStatus, note, ipAddress) {
  // R12 item 4: record the Access As actor next to the effective user (column from migration 144)
  const { currentActorId, hasColumn } = require('../services/request-context');
  const withActor = await hasColumn(wfQuery, 'wf.SalesOrderAudit', 'ActorUserId');
  const sqlStr = withActor ? `
    INSERT INTO wf.SalesOrderAudit (SoId, UserId, Action, FromStatus, ToStatus, Note, IpAddress, ActorUserId)
    VALUES (@soId, @userId, @action, @fromStatus, @toStatus, @note, @ip, @actorUserId)
  ` : `
    INSERT INTO wf.SalesOrderAudit (SoId, UserId, Action, FromStatus, ToStatus, Note, IpAddress)
    VALUES (@soId, @userId, @action, @fromStatus, @toStatus, @note, @ip)
  `;
  const params = {
    ...(withActor ? { actorUserId: { type: sql.Int, value: currentActorId() ?? userId } } : {}),
    soId:       { type: sql.VarChar(50),  value: String(soId) },
    userId:     { type: sql.Int,          value: userId },
    action:     { type: sql.NVarChar(50), value: action },
    fromStatus: { type: sql.NVarChar(20), value: fromStatus || null },
    toStatus:   { type: sql.NVarChar(20), value: toStatus || null },
    note:       { type: sql.NVarChar(500),value: note || null },
    ip:         { type: sql.NVarChar(45), value: ipAddress || null },
  };

  if (tx && typeof tx.request === 'function') {
    const req = tx.request();
    for (const [k, { type, value }] of Object.entries(params)) req.input(k, type, value);
    await req.query(sqlStr);
  } else {
    await wfQuery(sqlStr, params);
  }
}

// ── GET /api/so/stats — สรุปจำนวนตามสถานะ (Dashboard) ────────
// Cache 5 นาที เพื่อลด load จาก 107k rows scan บน dbo.SOHD
const { createReadCache, scopedReadKey } = require('../services/read-cache');
const statsCache = createReadCache();
const soListCache = createReadCache(64);
const SO_LIST_TTL_MS = 10000;
const SO_LIST_STALE_MS = 20000;
const approverHolderCache = createReadCache(16);
const APPROVER_HOLDER_TTL_MS = 60000;
const STATS_TTL = 5 * 60 * 1000;
// After expiry the dashboard gets the last counts at once while one background read refreshes them.
const DASHBOARD_STALE_MS = 10 * 60 * 1000;

router.delete('/stats/cache', requireRole('ADMIN', 'C_LEVEL'), (req, res) => {
  statsCache.clear();
  res.json({ ok: true, message: 'Stats cache cleared' });
});

router.get('/stats', async (req, res) => {
  try {
    const bust = req.query.bust === '1';
    // R12 O-4: a scoped user's counts cover only their own and their team's bills
    const scope = await getVisibleScope(req.user);
    const actor = actorPerspective(req.user);
    const actorScope = actor === req.user ? scope : await getVisibleScope(actor);
    const db = require('../db');
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const cacheKey = JSON.stringify([scopedReadKey(db.getTarget(), db.getDbName(), scope),
      scopedReadKey(db.getTarget(), db.getDbName(), actorScope), dataWindow.businessDate]);
    const out = await statsCache.get(cacheKey, async () => {
    // UAT 2026-10-09: one query for every role, on the base tables — the scoped version read the all-documents
    // view and timed out (HTTP 500, the salesperson's dashboard never loaded); the global one counted each
    // closed booking twice and called it "waiting for delivery". Drafts + WinSpeed documents (de-duplicated,
    // board status, legacy cut-off).
    const inputs = { ...(await legacyCutoffInput()), globalStartDate: { type: sql.Date, value: dataWindow.businessDate },
      globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } };
    let wfWhere = "WHERE so.Status <> 'DELETED' AND so.Status <> 'CANCELLED' AND so.CreatedAt >= @globalStartUtc";
    let nativeWhere = '';
    if (!scope.all) {
      const f = scopeFilter(scope, { userCol: 'so.SalesUserId', prefix: 'sc' });
      const e = scopeFilter(scope, { userCol: 'ext.SalesUserId', empCol: 'hd.EmpID', prefix: 'se' });
      wfWhere = `WHERE so.Status <> 'DELETED' AND so.Status <> 'CANCELLED' AND so.CreatedAt >= @globalStartUtc AND ${f.sql}`;
      nativeWhere = `AND ${e.sql}`;
      Object.assign(inputs, f.inputs, e.inputs);
    }
    if (actor !== req.user && !actorScope.all) {
      const f = scopeFilter(actorScope, { userCol: 'so.SalesUserId', prefix: 'actorSc' });
      const e = scopeFilter(actorScope, { userCol: 'ext.SalesUserId', empCol: 'hd.EmpID', prefix: 'actorSe' });
      wfWhere += ` AND ${f.sql}`;
      nativeWhere += ` AND ${e.sql}`;
      Object.assign(inputs, f.inputs, e.inputs);
    }
    const has292 = await checkMigration292();
    const reservedFilterSql = has292 ? ' AND NOT EXISTS (SELECT 1 FROM wf.SalesOrder dr WITH (NOLOCK) WHERE dr.ReservedSOID = hd.SOID)' : '';
    const r = await readQuery(`
      SELECT Status, COUNT(*) AS Cnt
      FROM (
        SELECT so.Status FROM wf.SalesOrder so WITH (NOLOCK) ${wfWhere}
        UNION ALL
        SELECT ${nativeStatusSql('hd', 'ext')} AS Status
        FROM dbo.SOHD hd WITH (NOLOCK)
        LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = CONVERT(VARCHAR(50), hd.SOID)
        WHERE hd.DocuType IN (103, 104) AND hd.DocuDate >= @globalStartDate AND ${legacyCutoffSql('hd')} AND ${nativeDedupSql('hd', {boundedByStartDate:true})} AND ISNULL(ext.IsDeleted, 0) = 0 AND NOT (hd.DocuType = 103 AND ISNULL(hd.DocuStatus, '') = 'C')${reservedFilterSql} ${nativeWhere}
      ) x
      GROUP BY Status
      -- 18 Nov 2026: plan for the actual dates and scope; a cached plan timed out at 30 s, this one runs in 0.3 s
      OPTION (RECOMPILE)`, inputs);
    const byStatus = {};
    for (const row of r.recordset || []) byStatus[row.Status] = Number(row.Cnt);
    const total = Object.values(byStatus).reduce((s, n) => s + n, 0);
    return { byStatus, total, cachedAt: new Date().toISOString(), ...(scope.all ? {} : { scope: scope.basis }) };
    }, { ttl: scope.all && actorScope.all ? STATS_TTL : 30000, force: bust, staleMs: DASHBOARD_STALE_MS });
    res.json(out);
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});


// ── GET /api/so ───────────────────────────────────────────────
const UNASSIGNED_PLATE_SQL = "LTRIM(RTRIM(ISNULL(q.TruckPlate, N''))) IN (N'', N'ยังไม่ระบุรถ', N'ไม่ระบุทะเบียนรถ', N'ไม่ต้องระบุรถ')";

router.get('/', async (req, res) => {
  try {
    const documentOrder=require('../services/document-list-order').documentOrder(req.query);
    const { status, custId, search, dateFrom, dateTo, plateFilter, includePlateCounts, hideHandedOff, page = 1, limit = 50 } = req.query;
    const baseConditions = [];
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const inputs = { globalStartDate: { type: sql.Date, value: dataWindow.businessDate },
      globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } };
    // Keep 103 waiting for AI separate from 103+AI.  A 104 must not be issued until
    // the native approval exists, so neither the list nor its filter may merge them.
    if (status)  { baseConditions.push(`q.Status = @status`);  inputs.status  = { type: sql.NVarChar(20), value: status }; }
    if (custId)  { baseConditions.push(`q.CustId = @custId`);  inputs.custId  = { type: sql.NVarChar(20), value: custId }; }
    if (search)  { 
      baseConditions.push(`(q.WfRef LIKE '%' + @search + '%' OR q.CustName LIKE '%' + @search + '%' OR q.TruckPlate LIKE '%' + @search + '%' OR q.ImportedDocuNo LIKE '%' + @search + '%')`);
      inputs.search = { type: sql.NVarChar(100), value: search }; 
    }
    if (dateFrom || dateTo) {
      const dateFields = ['q.CreatedAt', 'q.DeliveryDate', 'q.RequestedAt', 'q.ImportedAt'];
      const perField = dateFields.map(field => {
        if (dateFrom && dateTo) return `(CAST(${field} AS DATE) BETWEEN @dateFrom AND @dateTo)`;
        if (dateFrom) return `(CAST(${field} AS DATE) >= @dateFrom)`;
        return `(CAST(${field} AS DATE) <= @dateTo)`;
      });
      baseConditions.push(`(${perField.join(' OR ')})`);
      if (dateFrom) inputs.dateFrom = { type: sql.Date, value: new Date(String(dateFrom)) };
      if (dateTo) inputs.dateTo = { type: sql.Date, value: new Date(String(dateTo)) };
    }
    // R12 O-4: own records + team (org chart) — ADMIN/C_LEVEL/ACCOUNTING see all
    const scope = await getVisibleScope(req.user);
    if (!scope.all) {
      const f = scopeFilter(scope, { userCol: 'q.SalesUserId', empCol: 'q.OwnerEmpId', prefix: 'sc' });
      baseConditions.push(f.sql);
      Object.assign(inputs, f.inputs);
    }
    const actor = actorPerspective(req.user);
    const actorScope = actor === req.user ? scope : await getVisibleScope(actor);
    if (actor !== req.user && !actorScope.all) {
      const f = scopeFilter(actorScope, { userCol: 'q.SalesUserId', empCol: 'q.OwnerEmpId', prefix: 'actorSc' });
      baseConditions.push(f.sql);
      Object.assign(inputs, f.inputs);
    }
    const wantPlateCounts = String(includePlateCounts || '') === '1';
    const shouldHideHandedOff = String(hideHandedOff || '') === '1'
      && !['SHIPPED', 'IMPORTED'].includes(String(status || '').toUpperCase());
    const bypassListCache =
      Boolean(search) ||
      req.query.fresh === '1' ||
      isStubbedDb() ||
      (process.env.NODE_ENV === 'test' && process.env.WF_ENABLE_SO_LIST_CACHE_IN_TEST !== 'true');
    const soListCacheKey = JSON.stringify([
      db.getTarget?.() || '',
      db.getDbName?.() || '',
      scopedReadKey(db.getTarget?.() || '', db.getDbName?.() || '', scope),
      scopedReadKey(db.getTarget?.() || '', db.getDbName?.() || '', actorScope),
      dataWindow.businessDate,
      status || '',
      custId || '',
      dateFrom || '',
      dateTo || '',
      plateFilter || '',
      wantPlateCounts,
      shouldHideHandedOff,
      Number(page) || 1,
      Number(limit) || 50,
      documentOrder.key || '',
    ]);
    const listResult = await soListCache.get(soListCacheKey, async () => {
    const plateCondition = plateFilter === 'assigned'
      ? `(NOT (${UNASSIGNED_PLATE_SQL}) AND ${notControlTicketPlateSql('q.TruckPlate')})`
      : plateFilter === 'unassigned'
        ? `(${UNASSIGNED_PLATE_SQL})`
        : plateFilter === 'ticket'
          ? `(${isControlTicketPlateSql('q.TruckPlate')})`
          : '';
    const baseWhere = baseConditions.length ? `WHERE ${baseConditions.join(' AND ')}` : '';
    const allConditions = plateCondition ? [...baseConditions, plateCondition] : baseConditions;
    const where = allConditions.length ? `WHERE ${allConditions.join(' AND ')}` : '';
    const unassignedHdPlateSql = UNASSIGNED_PLATE_SQL.replace(/q\.TruckPlate/g, 'hd.TransRegistration');
    const nativeHandoffJoinSql = shouldHideHandedOff
      ? `\n        LEFT JOIN ${wghdStatusBySoSql('@globalStartDate')} ws ON ws.SPID = hd.SOID`
      : '';
    const nativeHandoffFilterSql = shouldHideHandedOff ? `
      AND NOT (
        hd.DocuType = 104
        OR (
          ${nativeStatusSql('hd', 'ext')} IN ('SHIPPED', 'IMPORTED')
          AND NOT (${unassignedHdPlateSql})
        )
        OR (
          LTRIM(RTRIM(ISNULL(hd.TransRegistration, N''))) LIKE N'ตั๋วคุม%'
          AND (ISNULL(hd.DocuStatus, '') = 'Y' OR ISNULL(hd.PkgStatus, '') = 'Y')
        )
        OR (
          NOT (${unassignedHdPlateSql})
          AND ISNULL(ws.IsOut, 0) = 1
        )
      )` : '';
    Object.assign(inputs, await legacyCutoffInput());
    const pageNumber = Math.max(1, Number.parseInt(String(page), 10) || 1);
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(String(limit), 10) || 50));
    const offset = (pageNumber - 1) * pageSize;
    const has292 = await checkMigration292();
    const [hasPromoZeroDraft, hasPromoZeroExt, hasAttrDraft, hasAttrExt] = await Promise.all([
      hasColumn(wfQuery, 'wf.SalesOrder', 'IsPromoZeroControlTicket'),
      hasColumn(wfQuery, 'wf.SalesOrderExt', 'IsPromoZeroControlTicket'),
      hasAttributionColumns(wfQuery, 'wf.SalesOrder'),
      hasAttributionColumns(wfQuery, 'wf.SalesOrderExt'),
    ]);
    const reservedFilterSql = has292 ? ' AND NOT EXISTS (SELECT 1 FROM wf.SalesOrder dr WITH (NOLOCK) WHERE dr.ReservedSOID = hd.SOID)' : '';

    const lightOrdersCteSql = `
      WITH Orders AS (
        SELECT
          CAST(so.Id AS VARCHAR(50)) AS Id,
          so.WfRef,
          so.CustId,
          so.CustName,
          so.TruckPlate,
          so.Status,
          so.ImportedDocuNo,
          so.CreatedAt,
          so.DeliveryDate,
          so.RequestedAt,
          so.ImportedAt,
          so.SalesUserId,
          CAST(NULL AS VARCHAR(20)) AS OwnerEmpId,
          CAST(0 AS BIT) AS AwaitingAi,CAST(NULL AS datetime2) AS DocuDate,CAST(0 AS int) AS DocuType,
          ISNULL(so.SplitSpecified, 0) AS SplitSpecified
        FROM wf.SalesOrder so WITH (NOLOCK)
        WHERE so.Status <> 'DELETED' AND so.Status <> 'CANCELLED' AND so.CreatedAt >= @globalStartUtc

        UNION ALL

        SELECT
          CAST(hd.SOID AS VARCHAR(50)) AS Id,
          ISNULL(ext.WfRef, hd.DocuNo) AS WfRef,
          hd.CustID AS CustId,
          hd.CustName,
          hd.TransRegistration AS TruckPlate,
          ${nativeStatusSql('hd', 'ext')} AS Status,
          hd.DocuNo AS ImportedDocuNo,
          CAST(hd.DocuDate AS DATETIME2) AS CreatedAt,
          ext.DeliveryDate,
          ext.RequestedAt,
          ext.ImportedAt,
          ext.SalesUserId,
          CAST(hd.EmpID AS VARCHAR(20)) AS OwnerEmpId,
          CAST(CASE WHEN hd.DocuType = 103 AND hd.AppvFlag = 'W' AND hd.AppvDocuNo IS NULL THEN 1 ELSE 0 END AS BIT) AS AwaitingAi,CAST(hd.DocuDate AS datetime2) AS DocuDate,hd.DocuType,
          ISNULL(ext.SplitSpecified, 0) AS SplitSpecified
        FROM dbo.SOHD hd WITH (NOLOCK)
        LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK)
          ON ext.SOID = CONVERT(VARCHAR(50), hd.SOID)${nativeHandoffJoinSql}
        WHERE hd.DocuType IN (103, 104) AND hd.DocuDate >= @globalStartDate AND ${legacyCutoffSql('hd')} AND ${nativeDedupSql('hd', {boundedByStartDate:true})} AND ISNULL(ext.IsDeleted, 0) = 0 AND NOT (hd.DocuType = 103 AND ISNULL(hd.DocuStatus, '') = 'C')${reservedFilterSql}${nativeHandoffFilterSql}
      )`;

    // The first non-empty page carries its filtered count. Keep this count-only
    // fallback for a page beyond the end, rather than scanning every list twice.
    const loadEmptyPageTotal = async () => {
      const countResult = await wfQuery(`
      ${lightOrdersCteSql}
      SELECT COUNT_BIG(*) AS TotalCount
      FROM Orders q
      ${where}
      -- 18 Nov 2026: plan for the actual dates and scope; a cached plan timed out at 30 s, this one runs in 0.3 s
      OPTION (RECOMPILE)
    `, inputs);

      return Number(countResult.recordset?.[0]?.TotalCount || 0);
    };

    const loadPlateCountsOnly = async () => {
      const plateCountResult = await readQuery(`
      ${lightOrdersCteSql}
      SELECT
        ISNULL(SUM(CASE WHEN NOT (${UNASSIGNED_PLATE_SQL}) AND ${notControlTicketPlateSql('q.TruckPlate')} THEN 1 ELSE 0 END), 0) AS AssignedTotal,
        ISNULL(SUM(CASE WHEN ${UNASSIGNED_PLATE_SQL} THEN 1 ELSE 0 END), 0) AS UnassignedTotal,
        ISNULL(SUM(CASE WHEN ${isControlTicketPlateSql('q.TruckPlate')} THEN 1 ELSE 0 END), 0) AS TicketTotal
      FROM Orders q
      ${baseWhere}
      OPTION (RECOMPILE)
    `, inputs);
      const row = plateCountResult.recordset?.[0];
      return {
        assigned: Number(row?.AssignedTotal || 0),
        unassigned: Number(row?.UnassignedTotal || 0),
        ticket: Number(row?.TicketTotal || 0),
      };
    };

    const r = await readQuery(`
      WITH Orders AS (
        SELECT
          CAST(so.Id AS VARCHAR(50)) AS Id,
          so.WfRef,
          so.SoPrefix,
          so.CustId,
          so.CustName,
          so.TruckPlate,
          so.ControlTicketNo,
          so.DeliveryDate,
          so.RequestedAt,
          so.IsOwnTruck,
          so.NoTruckRequired,
          so.PSling,
          so.Remark,
          so.Status,
          so.SalesUserId,
          so.ImportFilePath,
          so.ImportedDocuNo,
          so.ImportedAt,
          so.CreatedAt,
          so.UpdatedAt,
          ISNULL(so.RebateDiscountAmt, 0) AS RebateDiscountAmt,
          CAST(0 AS BIT) AS IsLoaded,
          CAST(NULL AS DECIMAL(10,2)) AS WeighOutWeight,
          so.CreditDays,
          so.TruckRemark,
          so.BillRemark,
          so.TranspId,
          so.TripId,
          ISNULL(so.RequiresPriceApproval, 0) AS RequiresPriceApproval,
          ISNULL(so.PriceApprovalStatus, 'NONE') AS PriceApprovalStatus,
          CASE WHEN pq.CreatedAt >= @globalStartUtc THEN pq.Id END AS LinkedQuoteId,
          CASE WHEN pq.CreatedAt >= @globalStartUtc THEN pq.QuoteNo END AS LinkedQuoteNo,
          CASE WHEN pq.CreatedAt >= @globalStartUtc THEN pq.Status END AS LinkedQuoteStatus,
          CASE WHEN pq.CreatedAt >= @globalStartUtc THEN pq.Remark END AS LinkedQuoteRemark,
          CASE WHEN pq.CreatedAt >= @globalStartUtc THEN pq.ValidUntil END AS LinkedQuoteValidUntil,
          CASE WHEN pq.Id IS NULL THEN NULL WHEN pq.CreatedAt >= @globalStartUtc THEN N'รอใบเสนอราคายืนยัน' ELSE N'มีใบเสนอราคาค้างก่อนวันเริ่มข้อมูล กรุณาติดต่อผู้ดูแล' END AS QuotationLockReason,
          CAST(NULL AS VARCHAR(20)) AS OwnerEmpId,
          CAST(0 AS BIT) AS AwaitingAi,CAST(NULL AS datetime2) AS DocuDate,CAST(0 AS int) AS DocuType,
          ISNULL(so.SplitSpecified, 0) AS SplitSpecified,
          ${hasPromoZeroDraft ? 'ISNULL(so.IsPromoZeroControlTicket, 0)' : 'CAST(0 AS BIT)'} AS IsPromoZeroControlTicket,
          ${hasAttrDraft ? 'so.CustomerPrimaryEmpId' : 'CAST(NULL AS INT)'} AS CustomerPrimaryEmpId,
          ${hasAttrDraft ? 'so.CustomerPrimarySalesUserId' : 'CAST(NULL AS INT)'} AS CustomerPrimarySalesUserId,
          ${hasAttrDraft ? 'so.ResolvedEmpId' : 'CAST(NULL AS INT)'} AS ResolvedEmpId,
          ${hasAttrDraft ? 'so.EmpIdSource' : 'CAST(NULL AS NVARCHAR(40))'} AS EmpIdSource,
          so.EnteredByUserId,
          so.EnteredActorUserId,
          so.UpdatedBy,
          so.UpdatedActorUserId,
          so.CreatedAt AS RecordCreatedAt
        FROM wf.SalesOrder so WITH (NOLOCK)
        OUTER APPLY (
          SELECT TOP 1 q.Id, q.QuoteNo, q.Status, q.Remark, q.ValidUntil, q.CreatedAt
          FROM wf.QuotationSourceSO src WITH (NOLOCK)
          INNER JOIN wf.Quotation q WITH (NOLOCK) ON q.Id = src.QuoteId
          WHERE src.SoId = so.Id
            AND q.Status IN ('DRAFT', 'SENT', 'EXPIRED')
          ORDER BY q.Id DESC
        ) pq
        WHERE so.Status <> 'DELETED' AND so.Status <> 'CANCELLED' AND so.CreatedAt >= @globalStartUtc

        UNION ALL

        SELECT
          CAST(hd.SOID AS VARCHAR(50)) AS Id,
          ISNULL(ext.WfRef, hd.DocuNo) AS WfRef,
          ISNULL(ext.SoPrefix, CASE WHEN LEFT(hd.DocuNo, 2) = 'AI' THEN 'AI' WHEN LEFT(hd.DocuNo, 1) IN ('I', 'K') THEN LEFT(hd.DocuNo, 1) ELSE 'W' END) AS SoPrefix,
          hd.CustID AS CustId,
          hd.CustName,
          hd.TransRegistration AS TruckPlate,
          ext.ControlTicketNo,
          ext.DeliveryDate,
          ext.RequestedAt,
          ISNULL(ext.IsOwnTruck, 0) AS IsOwnTruck,
          ISNULL(ext.NoTruckRequired, 0) AS NoTruckRequired,
          ISNULL(ext.PSling, 0) AS PSling,
          hd.Remark,
          ${nativeStatusSql('hd', 'ext')} AS Status,
          ext.SalesUserId,
          ext.ImportFilePath,
          hd.DocuNo AS ImportedDocuNo,
          ext.ImportedAt,
          CAST(hd.DocuDate AS DATETIME2) AS CreatedAt,
          ext.UpdatedAt,
          ISNULL(ext.RebateDiscountAmt, 0) AS RebateDiscountAmt,
          ISNULL(ext.IsLoaded, 0) AS IsLoaded,
          ext.WeighOutWeight,
          ISNULL(ext.CreditDays, hd.CreditDays) AS CreditDays,
          ISNULL(ext.TruckRemark, hd.Desc1) AS TruckRemark,
          ISNULL(ext.BillRemark, hd.Desc2) AS BillRemark,
          ISNULL(ext.TranspId, hd.TranspID) AS TranspId,
          CAST(NULL AS INT) AS TripId,
          CAST(0 AS BIT) AS RequiresPriceApproval,
          CAST('NONE' AS VARCHAR(20)) AS PriceApprovalStatus,
          CASE WHEN pq.CreatedAt >= @globalStartUtc THEN pq.Id END AS LinkedQuoteId,
          CASE WHEN pq.CreatedAt >= @globalStartUtc THEN pq.QuoteNo END AS LinkedQuoteNo,
          CASE WHEN pq.CreatedAt >= @globalStartUtc THEN pq.Status END AS LinkedQuoteStatus,
          CASE WHEN pq.CreatedAt >= @globalStartUtc THEN pq.Remark END AS LinkedQuoteRemark,
          CASE WHEN pq.CreatedAt >= @globalStartUtc THEN pq.ValidUntil END AS LinkedQuoteValidUntil,
          CASE WHEN pq.Id IS NULL THEN NULL WHEN pq.CreatedAt >= @globalStartUtc THEN N'รอใบเสนอราคายืนยัน' ELSE N'มีใบเสนอราคาค้างก่อนวันเริ่มข้อมูล กรุณาติดต่อผู้ดูแล' END AS QuotationLockReason,
          CAST(hd.EmpID AS VARCHAR(20)) AS OwnerEmpId,
          CAST(CASE WHEN hd.DocuType = 103 AND hd.AppvFlag = 'W' AND hd.AppvDocuNo IS NULL THEN 1 ELSE 0 END AS BIT) AS AwaitingAi,CAST(hd.DocuDate AS datetime2) AS DocuDate,hd.DocuType,
          ISNULL(ext.SplitSpecified, 0) AS SplitSpecified,
          ${hasPromoZeroExt ? 'ISNULL(ext.IsPromoZeroControlTicket, 0)' : 'CAST(0 AS BIT)'} AS IsPromoZeroControlTicket,
          ${hasAttrExt ? 'ext.CustomerPrimaryEmpId' : 'CAST(NULL AS INT)'} AS CustomerPrimaryEmpId,
          ${hasAttrExt ? 'ext.CustomerPrimarySalesUserId' : 'CAST(NULL AS INT)'} AS CustomerPrimarySalesUserId,
          ${hasAttrExt ? 'COALESCE(ext.ResolvedEmpId, hd.EmpID)' : 'hd.EmpID'} AS ResolvedEmpId,
          ${hasAttrExt ? 'ext.EmpIdSource' : 'CAST(NULL AS NVARCHAR(40))'} AS EmpIdSource,
          ext.EnteredByUserId,
          ext.EnteredActorUserId,
          ext.UpdatedBy,
          ext.UpdatedActorUserId,
          COALESCE(ext.CreatedAt, CAST(hd.DocuDate AS DATETIME2)) AS RecordCreatedAt
        FROM dbo.SOHD hd WITH (NOLOCK)
        LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK)
          ON ext.SOID = CONVERT(VARCHAR(50), hd.SOID)${nativeHandoffJoinSql}
        OUTER APPLY (
          SELECT TOP 1 q.Id, q.QuoteNo, q.Status, q.Remark, q.ValidUntil, q.CreatedAt
          FROM wf.QuotationSourceSO src WITH (NOLOCK)
          INNER JOIN wf.Quotation q WITH (NOLOCK) ON q.Id = src.QuoteId
          WHERE src.SoId = CASE
              WHEN hd.SOID IS NOT NULL
               AND LTRIM(RTRIM(CONVERT(VARCHAR(50), hd.SOID))) NOT LIKE '%[^0-9]%'
               AND LTRIM(RTRIM(CONVERT(VARCHAR(50), hd.SOID))) <> ''
               AND (
                 LEN(LTRIM(RTRIM(CONVERT(VARCHAR(50), hd.SOID)))) <= 9
                 OR (LEN(LTRIM(RTRIM(CONVERT(VARCHAR(50), hd.SOID)))) = 10 AND CAST(LTRIM(RTRIM(CONVERT(VARCHAR(50), hd.SOID))) AS BIGINT) <= 2147483647)
               )
              THEN CAST(hd.SOID AS INT)
              ELSE NULL
            END
            AND q.Status IN ('DRAFT', 'SENT', 'EXPIRED')
          ORDER BY q.Id DESC
        ) pq
        WHERE hd.DocuType IN (103, 104) AND hd.DocuDate >= @globalStartDate AND ${legacyCutoffSql('hd')} AND ${nativeDedupSql('hd', {boundedByStartDate:true})} AND ISNULL(ext.IsDeleted, 0) = 0 AND NOT (hd.DocuType = 103 AND ISNULL(hd.DocuStatus, '') = 'C')${reservedFilterSql}${nativeHandoffFilterSql}
      ),
      ${wantPlateCounts ? `BaseOrders AS (
        SELECT q.*,
          SUM(CASE WHEN NOT (${UNASSIGNED_PLATE_SQL}) AND ${notControlTicketPlateSql('q.TruckPlate')} THEN 1 ELSE 0 END) OVER() AS AssignedTotal,
          SUM(CASE WHEN ${UNASSIGNED_PLATE_SQL} THEN 1 ELSE 0 END) OVER() AS UnassignedTotal,
          SUM(CASE WHEN ${isControlTicketPlateSql('q.TruckPlate')} THEN 1 ELSE 0 END) OVER() AS TicketTotal
        FROM Orders q
        ${baseWhere}
      ),` : ''}
      FilteredOrders AS (
        SELECT q.*, u.DisplayName AS SalesName, COUNT_BIG(*) OVER() AS FilteredTotal,
               ROW_NUMBER() OVER (ORDER BY ${documentOrder}) AS RowNum
        FROM ${wantPlateCounts ? 'BaseOrders' : 'Orders'} q
        LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = q.SalesUserId
        ${wantPlateCounts ? (plateCondition ? `WHERE ${plateCondition}` : '') : where}
      )
      SELECT fo.*,
             RTRIM(emc.CustCode) AS CustCode,
             COALESCE(fo.SalesName, NULLIF(LTRIM(RTRIM(eSale.EmpName)), '')) AS ResolvedSalesName,
             RTRIM(eSale.EmpCode) AS SalesEmpCode,
             COALESCE(NULLIF(LTRIM(RTRIM(uPrim.DisplayName)), N''), NULLIF(LTRIM(RTRIM(ePrim.EmpName)), N'')) AS CustomerPrimarySalesName,
             uEnt.DisplayName AS CreatedByName,
             uEntAct.DisplayName AS CreatedByActorName,
             uUpd.DisplayName AS UpdatedByName,
             uUpdAct.DisplayName AS UpdatedByActorName
      FROM FilteredOrders fo
      LEFT JOIN dbo.EMCust emc WITH (NOLOCK)
        ON emc.CustID = CASE
          WHEN fo.CustId IS NOT NULL
           AND LTRIM(RTRIM(CONVERT(VARCHAR(50), fo.CustId))) NOT LIKE '%[^0-9]%'
           AND LTRIM(RTRIM(CONVERT(VARCHAR(50), fo.CustId))) <> ''
           AND LEN(LTRIM(RTRIM(CONVERT(VARCHAR(50), fo.CustId)))) <= 9
          THEN CAST(LTRIM(RTRIM(CONVERT(VARCHAR(50), fo.CustId))) AS INT)
          ELSE NULL
        END
      LEFT JOIN wf.AppUser uSale WITH (NOLOCK) ON uSale.Id = fo.SalesUserId
      LEFT JOIN dbo.EMEmp eSale WITH (NOLOCK) ON eSale.EmpID = COALESCE(
        CASE WHEN uSale.EmpId IS NOT NULL AND LTRIM(RTRIM(uSale.EmpId)) <> '' AND LTRIM(RTRIM(uSale.EmpId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(uSale.EmpId))) <= 9
             THEN CAST(LTRIM(RTRIM(uSale.EmpId)) AS INT) ELSE NULL END,
        CASE WHEN fo.OwnerEmpId IS NOT NULL AND LTRIM(RTRIM(fo.OwnerEmpId)) <> '' AND LTRIM(RTRIM(fo.OwnerEmpId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(fo.OwnerEmpId))) <= 9
             THEN CAST(LTRIM(RTRIM(fo.OwnerEmpId)) AS INT) ELSE NULL END
      )
      LEFT JOIN wf.AppUser uEnt WITH (NOLOCK) ON uEnt.Id = fo.EnteredByUserId
      LEFT JOIN wf.AppUser uEntAct WITH (NOLOCK) ON uEntAct.Id = fo.EnteredActorUserId
      LEFT JOIN wf.AppUser uUpd WITH (NOLOCK) ON uUpd.Id = fo.UpdatedBy
      LEFT JOIN wf.AppUser uUpdAct WITH (NOLOCK) ON uUpdAct.Id = fo.UpdatedActorUserId
      LEFT JOIN wf.AppUser uPrim WITH (NOLOCK) ON uPrim.Id = fo.CustomerPrimarySalesUserId
      LEFT JOIN dbo.EMEmp ePrim WITH (NOLOCK) ON ePrim.EmpID = fo.CustomerPrimaryEmpId
      WHERE fo.RowNum > ${offset} AND fo.RowNum <= (${offset} + ${pageSize})
      ORDER BY fo.RowNum ASC
      -- 18 Nov 2026: plan for the actual dates and scope; a cached plan timed out at 30 s, this one runs in 0.3 s
      OPTION (RECOMPILE)
    `, inputs);
    const rawRecords = r.recordset || [];
    let plateCounts = null;
    if (wantPlateCounts) {
      if (rawRecords.length > 0) {
        plateCounts = {
          assigned: Number(rawRecords[0].AssignedTotal || 0),
          unassigned: Number(rawRecords[0].UnassignedTotal || 0),
          ticket: Number(rawRecords[0].TicketTotal || 0),
        };
      } else {
        plateCounts = await loadPlateCountsOnly();
      }
    }
    const { rows: pagedRows, total } = await require('../services/paged-orders').readPageTotal(
      rawRecords, offset, loadEmptyPageTotal);
    const rows = wantPlateCounts
      ? pagedRows.map(({ AssignedTotal, UnassignedTotal, TicketTotal, ...rest }) => rest)
      : pagedRows;

    // attach lines for each order on this page
    const orders = camelizeRows(rows).map(o => {
      const trace = extractTraceFields({
        ...o,
        salesName: o.resolvedSalesName || o.salesName,
        createdAt: o.recordCreatedAt || o.createdAt,
      });
      const { resolvedSalesName, recordCreatedAt, ...rest } = o;
      return { ...rest, ...trace };
    });
    const {
      enrichNativeOrdersWithBookingPlateAndWghd,
      reconcileStatusWithWghd,
    } = require('../services/native-plate-and-wghd');
    if (orders.length) {
      const ids = rows.map(x => x.Id).filter(id => id != null && id !== 'undefined');
      if (ids.length === 0) {
        for (const o of orders) o.lines = [];
        return { orders, total, page: pageNumber, limit: pageSize, ...(plateCounts ? { plateCounts } : {}) };
      }
      const idParams = ids.map((_, i) => `@id${i}`).join(',');
      const [includeExcludedCutTicketLines, includeGiveawayQtyTon] = await Promise.all([
        hasExcludedCutTicketColumns(),
        hasGiveawayQtyTonColumn(),
      ]);
      await Promise.all([
        (async () => {
          const lr = await readQuery(
            `
        SELECT
          CAST(sol.SoId AS VARCHAR(50)) AS SoId,
          sol.LineNum,
          sol.GoodId,
          sol.GoodCode,
          sol.GoodName,
          sol.QtyTon,
          sol.QtyBag,
          sol.MasterQty,
          sol.ChildQty,
          CAST(NULL AS DECIMAL(12,3)) AS SalesMasterQty,
          CAST(NULL AS DECIMAL(12,3)) AS SalesChildQty,
          sol.PricePerTon,
          sol.NetPricePerTon,
          CAST(sol.QtyTon * sol.PricePerTon AS DECIMAL(18,2)) AS LineAmount,
          CAST((sol.PricePerTon - sol.NetPricePerTon) AS DECIMAL(18,2)) AS RebatePerTon,
          CAST((sol.PricePerTon - sol.NetPricePerTon) * sol.QtyTon AS DECIMAL(18,2)) AS RebateAmount,
          sol.IsGiveaway,
          sol.GiveawayApprovalStatus,
          sol.GiveawayApprovedBy,
          sol.GiveawayApprovedAt,
          sol.GiveawayApprovalNote,
          sol.RefControlTicketNo,
          sol.IsControlTicketDrawn,
          sol.LoadSequence,
          g.GoodGroupID AS GoodGroupId,
          RTRIM(u.GoodUnitName) AS UnitName
        FROM wf.SalesOrderLine sol WITH (NOLOCK)
        LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = CASE
          WHEN sol.GoodId IS NOT NULL AND LTRIM(RTRIM(sol.GoodId)) <> '' AND LTRIM(RTRIM(sol.GoodId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(sol.GoodId))) <= 10 AND CONVERT(BIGINT, LTRIM(RTRIM(sol.GoodId))) <= 2147483647
          THEN CONVERT(INT, LTRIM(RTRIM(sol.GoodId))) ELSE NULL END
        LEFT JOIN dbo.EMGoodUnit u WITH (NOLOCK) ON u.GoodUnitID = g.MainGoodUnitID
        WHERE sol.SoId IN (${idParams})

        UNION ALL

        SELECT
          CAST(dt.SOID AS VARCHAR(50)) AS SoId,
          dt.ListNo AS LineNum,
          CAST(dt.GoodID AS NVARCHAR(20)) AS GoodId,
          ISNULL(g.GoodCode, CAST(dt.GoodID AS NVARCHAR(50))) AS GoodCode,
          ISNULL(NULLIF(dt.GoodName, ''), g.GoodName1) AS GoodName,
          CAST(ISNULL(dt.GoodQty2, 0) AS DECIMAL(12,3)) AS QtyTon,
          CAST(0 AS INT) AS QtyBag,
          ISNULL(le.MasterQty, dt.MasterQty) AS MasterQty,
          ISNULL(le.ChildQty, dt.ChildQty) AS ChildQty,
          le.SalesMasterQty,
          le.SalesChildQty,
          CAST(ISNULL(dt.GoodPrice2, 0) AS DECIMAL(12,2)) AS PricePerTon,
          CAST(ISNULL(le.NetPricePerTon, dt.GoodPrice2) AS DECIMAL(12,2)) AS NetPricePerTon,
          CAST(ISNULL(dt.GoodAmnt, ISNULL(dt.GoodQty2, 0) * ISNULL(dt.GoodPrice2, 0)) AS DECIMAL(18,2)) AS LineAmount,
          CAST(ISNULL(dt.GoodPrice2, 0) - ISNULL(le.NetPricePerTon, dt.GoodPrice2) AS DECIMAL(18,2)) AS RebatePerTon,
          CAST((ISNULL(dt.GoodPrice2, 0) - ISNULL(le.NetPricePerTon, dt.GoodPrice2)) * ISNULL(dt.GoodQty2, 0) AS DECIMAL(18,2)) AS RebateAmount,
          CAST(CASE WHEN ISNULL(le.IsGiveaway, 0) = 1 OR ISNULL(dt.FreeFlag, 'N') = 'Y' THEN 1 ELSE 0 END AS BIT) AS IsGiveaway,
          le.GiveawayApprovalStatus,
          le.GiveawayApprovedBy,
          le.GiveawayApprovedAt,
          le.GiveawayApprovalNote,
          le.RefControlTicketNo,
          le.IsControlTicketDrawn,
          le.LoadSequence,
          g.GoodGroupID AS GoodGroupId,
          RTRIM(u.GoodUnitName) AS UnitName
        FROM dbo.SODT dt WITH (NOLOCK)
        LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = dt.GoodID
        LEFT JOIN dbo.EMGoodUnit u WITH (NOLOCK) ON u.GoodUnitID = g.MainGoodUnitID
        LEFT JOIN wf.SalesOrderLineExt le WITH (NOLOCK)
          ON le.SOID = CAST(dt.SOID AS VARCHAR(50))
         AND le.ListNo = dt.ListNo
        WHERE dt.SOID IN (${idParams})

        UNION ALL

        -- a giveaway stays out of the WinSpeed document; wf keeps the item and its pieces (migration 165)
        SELECT
          CAST(gw.SOID AS VARCHAR(50)) AS SoId,
          gw.ListNo AS LineNum,
          gw.GiveawayGoodId AS GoodId,
          gw.GiveawayGoodCode AS GoodCode,
          gw.GiveawayGoodName AS GoodName,
          ${includeGiveawayQtyTon ? 'ISNULL(gw.GiveawayQtyTon, CAST(0 AS DECIMAL(12,3)))' : 'CAST(0 AS DECIMAL(12,3))'} AS QtyTon,
          gw.GiveawayPieces AS QtyBag,
          ISNULL(gw.MasterQty, CAST(0 AS DECIMAL(12,3))) AS MasterQty,
          ISNULL(gw.ChildQty, CAST(0 AS DECIMAL(12,3))) AS ChildQty,
          CAST(NULL AS DECIMAL(12,3)) AS SalesMasterQty,
          CAST(NULL AS DECIMAL(12,3)) AS SalesChildQty,
          CAST(0 AS DECIMAL(12,2)) AS PricePerTon,
          CAST(0 AS DECIMAL(12,2)) AS NetPricePerTon,
          CAST(0 AS DECIMAL(18,2)) AS LineAmount,
          CAST(0 AS DECIMAL(18,2)) AS RebatePerTon,
          CAST(0 AS DECIMAL(18,2)) AS RebateAmount,
          CAST(1 AS BIT) AS IsGiveaway,
          gw.GiveawayApprovalStatus,
          gw.GiveawayApprovedBy,
          gw.GiveawayApprovedAt,
          gw.GiveawayApprovalNote,
          gw.RefControlTicketNo,
          gw.IsControlTicketDrawn,
          gw.LoadSequence,
          (SELECT TOP 1 g2.GoodGroupID FROM dbo.EMGood g2 WITH (NOLOCK) WHERE CONVERT(VARCHAR(50), g2.GoodID) = gw.GiveawayGoodId) AS GoodGroupId,
          (SELECT TOP 1 RTRIM(u2.GoodUnitName) FROM dbo.EMGood g2 WITH (NOLOCK) LEFT JOIN dbo.EMGoodUnit u2 WITH (NOLOCK) ON u2.GoodUnitID = g2.MainGoodUnitID WHERE CONVERT(VARCHAR(50), g2.GoodID) = gw.GiveawayGoodId) AS UnitName
        FROM wf.SalesOrderLineExt gw WITH (NOLOCK)
        WHERE gw.IsGiveaway = 1 AND gw.GiveawayGoodId IS NOT NULL
          AND gw.SOID IN (${ids.map((_, i) => `CONVERT(VARCHAR(50), @id${i})`).join(',')})${includeExcludedCutTicketLines ? `

        UNION ALL

        -- mixed purchase + cut-ticket: excluded cut-ticket lines stay in wf.SalesOrderLineExt (migration 312)
        SELECT
          CAST(ct.SOID AS VARCHAR(50)) AS SoId,
          ct.ListNo AS LineNum,
          ct.ExcludedGoodId AS GoodId,
          ct.ExcludedGoodCode AS GoodCode,
          ct.ExcludedGoodName AS GoodName,
          ISNULL(ct.ExcludedQtyTon, CAST(0 AS DECIMAL(12,3))) AS QtyTon,
          ISNULL(ct.ExcludedQtyBag, CAST(ROUND(ISNULL(ct.ExcludedQtyTon, 0) * 20, 0) AS INT)) AS QtyBag,
          ISNULL(ct.MasterQty, ISNULL(ct.ExcludedQtyTon, CAST(0 AS DECIMAL(12,3)))) AS MasterQty,
          ISNULL(ct.ChildQty, CAST(0 AS DECIMAL(12,3))) AS ChildQty,
          ct.SalesMasterQty,
          ct.SalesChildQty,
          CAST(0 AS DECIMAL(12,2)) AS PricePerTon,
          ISNULL(ct.NetPricePerTon, CAST(0 AS DECIMAL(12,2))) AS NetPricePerTon,
          CAST(0 AS DECIMAL(18,2)) AS LineAmount,
          CAST(0 AS DECIMAL(18,2)) AS RebatePerTon,
          CAST(0 AS DECIMAL(18,2)) AS RebateAmount,
          CAST(0 AS BIT) AS IsGiveaway,
          ct.GiveawayApprovalStatus,
          ct.GiveawayApprovedBy,
          ct.GiveawayApprovedAt,
          ct.GiveawayApprovalNote,
          ct.RefControlTicketNo,
          ct.IsControlTicketDrawn,
          ct.LoadSequence,
          (SELECT TOP 1 g3.GoodGroupID FROM dbo.EMGood g3 WITH (NOLOCK) WHERE CONVERT(VARCHAR(50), g3.GoodID) = ct.ExcludedGoodId) AS GoodGroupId,
          (SELECT TOP 1 RTRIM(u3.GoodUnitName) FROM dbo.EMGood g3 WITH (NOLOCK) LEFT JOIN dbo.EMGoodUnit u3 WITH (NOLOCK) ON u3.GoodUnitID = g3.MainGoodUnitID WHERE CONVERT(VARCHAR(50), g3.GoodID) = ct.ExcludedGoodId) AS UnitName
        FROM wf.SalesOrderLineExt ct WITH (NOLOCK)
        WHERE ISNULL(ct.IsGiveaway, 0) = 0
          AND (ISNULL(ct.IsCouponDrawn, 0) = 1 OR ISNULL(ct.IsControlTicketDrawn, 0) = 1)
          AND ct.ExcludedGoodId IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM dbo.SODT d2 WITH (NOLOCK)
            WHERE CONVERT(VARCHAR(50), d2.SOID) = ct.SOID AND d2.ListNo = ct.ListNo
          )
          AND ct.SOID IN (${ids.map((_, i) => `CONVERT(VARCHAR(50), @id${i})`).join(',')})` : ''}
        ORDER BY SoId, LineNum
        `,
            Object.fromEntries(ids.map((id, i) => [`id${i}`, { type: sql.Int, value: Number(id) }]))
          );
          const linesByso = {};
          for (const line of camelizeRows(lr.recordset)) {
            const gwMeta = resolveGiveawayDisplayMeta(line);
            line.goodGroupId = gwMeta.goodGroupId;
            line.isFertilizerGiveaway = gwMeta.isFertilizerGiveaway;
            line.giveawayUnit = gwMeta.giveawayUnit;
            (linesByso[line.soId] ??= []).push(line);
          }
          for (const o of orders) o.lines = linesByso[o.id] || [];
          for (const o of orders) {
            o.splitSpecified = Boolean(o.splitSpecified);
            if (!o.importedDocuNo) {
              for (const l of o.lines) {
                const physical = !l.isGiveaway || l.isFertilizerGiveaway;
                l.salesMasterQty = (o.splitSpecified && physical) ? (l.masterQty ?? null) : null;
                l.salesChildQty = (o.splitSpecified && physical) ? (l.childQty ?? null) : null;
              }
            }
          }
        })(),
        // Which WinSpeed documents each bill has reached (103, 104 and tickets, 116, 107). The list is still
        // useful without it, so a failure here is logged and the page is returned without the stage.
        (async () => {
          try {
            await require('../services/document-stage').attachDocumentStages(orders, { query: wfQuery, sql, dataWindow });
          } catch (stageError) {
            console.warn('[so-list] document stage unavailable:', stageError.code || '', stageError.message);
          }
        })(),
        (async () => {
          try {
            await enrichNativeOrdersWithBookingPlateAndWghd(orders, {
              query: readQuery, sql, dataWindow, allowWghdPlateFallback: false,
            });
          } catch (wghdError) {
            console.warn('[so-list] wghd/plate enrichment unavailable:', wghdError.code || '', wghdError.message);
          }
        })(),
        require('../services/native-status').attachIssuedDeliveryMeta(orders, readQuery),
      ]);
      for (const o of orders) {
        o.status = reconcileStatusWithWghd(o.status, o.docStage, o.wghd);
      }
    }
    return { orders, total, page: pageNumber, limit: pageSize, ...(plateCounts ? { plateCounts } : {}) };
    }, { ttl: SO_LIST_TTL_MS, staleMs: SO_LIST_STALE_MS, force: bypassListCache });
    const orders = listResult.orders;
    res.json({ data: orders.map(o => redactSoForRole(req, o)), total: listResult.total, page: listResult.page, limit: listResult.limit, ...(listResult.plateCounts ? { plateCounts: listResult.plateCounts } : {}) });
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// Sales can see whether a customer has a verified available rebate without
// receiving its monetary value. Scope and both reset fences still apply.
router.get('/rebate-availability/:custId', requireCapability('so.create'), async (req,res)=>{
  if(process.env.REBATE_POOL_103_ENABLED!=='true')return res.status(503).json({code:'REBATE_AVAILABILITY_UNAVAILABLE'});
  try{
    const custId=Number(req.params.custId);
    if(!Number.isSafeInteger(custId)||custId<=0||custId>2147483647)return res.status(400).json({code:'INVALID_CUSTOMER_ID'});
    const scope=await require('../services/rebate-shared-scope').sharedRebateScopeFilter(req.user);
    const cutoff=(await require('../services/global-data-window-store').readGlobalDataWindow()).businessDate;
    const {withRebateRouteFence,routeParticipantFence,isShipmentEpoch}=require('../services/rebate-route-fence');
    const queue=await withRebateRouteFence(epoch=>wfTransaction(async tx=>{
      const q=require('../services/rebate-sql').transactionQuery(tx,sql);await routeParticipantFence(q,epoch);
      if(!isShipmentEpoch(epoch))throw Object.assign(Error('reset required'),{code:'REBATE_RESET_NOT_COMPLETED',status:409});
      const cycleMonths=await require('../services/rebate-cycle-policy').readRebateCycleMonths(q,{lock:true});
      return require('../services/rebate-empty-ledger').getShipmentCustomerQueueOrEmpty(q,{epoch,custId,scope,cutoff,cycleMonths,
        asOfDate:require('../services/so-pickup-policy').getBangkokDateString()});
    }));
    // A customer with nothing in the new ledger yet has no Rebate, if the caller may see that customer.
    await require('../services/rebate-empty-ledger').assertEmptyQueueVisible(req.user,queue);
    if(!Number.isFinite(queue.totalFifoEligibleBalance)||queue.totalFifoEligibleBalance<0)
      throw Object.assign(Error('unavailable'),{code:'REBATE_AVAILABILITY_UNAVAILABLE',status:503});
    return res.json({hasAvailableRebate:queue.totalFifoEligibleBalance>0});
  }catch(e){const status=Number.isInteger(e.status)&&e.status>=400&&e.status<=599?e.status:503;
    return res.status(status).json({code:e.code||'REBATE_AVAILABILITY_UNAVAILABLE',message:'ยังไม่สามารถตรวจสิทธิ์ Rebate ของลูกค้าได้'});}
});

// ── GET /api/so/rebate-balance/:custId ─────────────────────────
router.get('/rebate-balance/:custId', requireRebateAmountAccess, async (req, res) => {
  try {
    const custId = Number(req.params.custId);
    if (!Number.isSafeInteger(custId) || custId <= 0) return res.status(400).json({ code: 'INVALID_CUSTOMER_ID' });
    const scope = await require('../services/rebate-shared-scope').sharedRebateScopeFilter(req.user);
    const today = require('../services/so-pickup-policy').getBangkokDateString();
    if (process.env.REBATE_POOL_103_ENABLED === 'true') {
      const { withRebateRouteFence, routeParticipantFence, isShipmentEpoch } = require('../services/rebate-route-fence');
      const { transactionQuery } = require('../services/rebate-sql');
      const cutoff = (await require('../services/global-data-window-store').readGlobalDataWindow()).businessDate;
      const queue = await withRebateRouteFence(epoch => wfTransaction(async tx => {
        const q = transactionQuery(tx, sql);
        await routeParticipantFence(q, epoch);
        if (!isShipmentEpoch(epoch)) throw Object.assign(new Error('reset required'), { code: 'REBATE_RESET_NOT_COMPLETED', status: 409 });
        const months = await require('../services/rebate-cycle-policy').readRebateCycleMonths(q, { lock: true });
        return require('../services/rebate-empty-ledger').getShipmentCustomerQueueOrEmpty(q, {
          epoch, custId, asOfDate: today, cutoff, scope, cycleMonths: months,
        });
      }));
      await require('../services/rebate-empty-ledger').assertEmptyQueueVisible(req.user, queue);
      if (!Number.isFinite(queue.totalFifoEligibleBalance) || queue.totalFifoEligibleBalance < 0)
        throw Object.assign(new Error('invalid shipment balance'), { code: 'REBATE_BALANCE_UNAVAILABLE', status: 503 });
      return res.json({ availableRebate: queue.totalFifoEligibleBalance, source: 'shipment' });
    }
    const r = await wfQuery(
      `SELECT ISNULL(SUM(ROUND(RemainingTonRebate * RebatePerTon, 2)), 0) AS AvailableRebate
       FROM wf.v_RebateAccrualRemaining
       WHERE CustId=@custId AND RemainingTonRebate > 0 AND PlanId IS NOT NULL AND RebatePerTon > 0
         AND SourceDocuDate <= @today AND ${scope.sql}`,
      { ...scope.inputs, custId: { type: sql.Int, value: custId }, today: { type: sql.Date, value: today } }
    );
    res.json({ availableRebate: Number(r.recordset[0]?.AvailableRebate || 0), source: 'legacy' });
  } catch (e) {
    console.error('[GET /so/rebate-balance]', e.code || 'REBATE_BALANCE_UNAVAILABLE');
    const status = Number.isInteger(e.status) && e.status >= 400 && e.status <= 599 ? e.status : 500;
    res.status(status).json({ code: e.code || 'REBATE_BALANCE_UNAVAILABLE', message: 'ไม่สามารถตรวจยอด Rebate ได้ กรุณาลองใหม่หรือแจ้งผู้ดูแลระบบ' });
  }
});

// ── GET /api/so/debug-sohd ──────────────────────────────────
// ── GET /api/so/shipped-today — bookings of a day or a range, with trip, scale and later documents (Accounting)
// Rewritten in the review of 18 Nov 2026 (services/accounting-bills.js): correct document links, one query per step.
const ACCOUNTING_ROLES = ['ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'];
router.get('/shipped-today', requireAuth, requireRole(...ACCOUNTING_ROLES), async (req, res) => {
  try {
    const { getBangkokDateString } = require('../services/so-pickup-policy');
    const bills = require('../services/accounting-bills');
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const range = bills.readRange(req.query, getBangkokDateString(), dataWindow.businessDate);
    const { rows, truncated } = await bills.listBills(wfQuery, sql, { ...range, businessDate: dataWindow.businessDate });
    if (truncated) res.set('X-Result-Truncated', String(bills.MAX_ROWS));
    res.json(rows);
  } catch (e) {
    if (e.status === 400) return res.status(400).json({ message: e.message });
    console.error(e); res.status(500).json({ message: e.message });
  }
});

// GET /api/so/:id/accounting-detail — one booking in full for accounting: lines, giveaways, scale, documents, history
router.get('/:id/accounting-detail', requireAuth, requireRole(...ACCOUNTING_ROLES), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ message: 'เลขที่เอกสารไม่ถูกต้อง' });
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const detail = await require('../services/accounting-bills').billDetail(wfQuery, sql, id, dataWindow.businessDate);
    if (!detail) return res.status(404).json({ message: 'ไม่พบเอกสารนี้' });
    res.json(detail);
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// ── Unlock Request flow (FR-006/007) ─────────────────────────

// GET /api/so/unlock-reasons?type=EDIT — Fetch historical reasons
router.get('/unlock-reasons', async (req, res) => {
  try {
    const { type } = req.query;
    if (!type) return res.status(400).json({ message: 'Missing type' });
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const effective = await getVisibleScope(req.user);
    const actor = actorPerspective(req.user);
    const actorScope = actor === req.user ? effective : await getVisibleScope(actor);
    const ownFilter = scopeFilter(effective, { userCol: 'r.RequesterId', prefix: 'reasonEffective' });
    const actorFilter = scopeFilter(actorScope, { userCol: 'r.RequesterId', prefix: 'reasonActor' });
    const r = await wfQuery(`
      SELECT DISTINCT TOP 20 r.Reason
      FROM wf.UnlockRequest r
      WHERE r.ReqType = @type AND r.RequestedAt >= @globalStartUtc
        AND ${ownFilter.sql} AND ${actorFilter.sql}
        AND r.Reason NOT IN ('🚚 เปลี่ยนรถ', '📦 สินค้าผิด/เปลี่ยนสินค้า', '📅 เลื่อนวันส่ง', '❌ ลูกค้ายกเลิก', '✍️ อื่นๆ')
      ORDER BY r.Reason
    `, { type: { type: sql.NVarChar(20), value: type }, globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant },
      ...ownFilter.inputs, ...actorFilter.inputs });
    res.json(r.recordset.map(row => row.Reason));
  } catch (e) {
    console.error(e);
    res.status(500).json({ message: e.message });
  }
});

/**
 * The colour a salesperson sees for each price, never an amount (owner 2026-10-09), with the discount rule of
 * 18 Nov 2026 that the bill save applies (services/price-authority.js):
 *   GREEN above the announced price · EQUAL at it
 *   BELOW_STANDARD up to the standard limit below it: no approval
 *   YELLOW beyond the standard limit, up to the maximum: needs a manager's approval
 *   RED beyond the maximum: the bill cannot be saved
 *   OFF_STEP not a whole step of 100 baht from the announced price: the bill cannot be saved
 */
function priceLevel(price, announced, limits) {
  if (!(announced > 0)) return 'NONE';
  const p = Number(price) || 0;
  const step = Math.max(1, Math.trunc(Number(limits?.step) || PRICE_STEP_PER_TON));
  if (Math.round((announced - p) * 100) % (step * 100) !== 0) return 'OFF_STEP';
  if (p > announced) return 'GREEN';
  if (p === announced) return 'EQUAL';
  const below = announced - p;
  if (below <= limits.standard) return 'BELOW_STANDARD';
  return below <= limits.max ? 'YELLOW' : 'EXEC_APPROVAL';
}
router.priceLevel = priceLevel;
router.redactSoForRoleForTest = redactSoForRole;

router.post('/price-indicator', requireCapability('so.create'), async (req, res) => {
  try {
    const { custId, deliveryDate, lines, isPromoZeroControlTicket, soPrefix, truckPlate } = req.body || {};
    if (!Array.isArray(lines) || lines.length > 50) return res.status(400).json({ message: 'lines ต้องเป็นรายการไม่เกิน 50 บรรทัด' });
    if (!await require('../services/secondary-customer-scope').customerVisible(req.user, custId))
      return res.status(404).json({ message: 'ไม่พบลูกค้า' });
    if (req.user.identityMapping) {
      if (deliveryDate) {
        const window = await require('../services/global-data-window-store').readGlobalDataWindow();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(deliveryDate)) || String(deliveryDate) < window.businessDate)
          return res.status(400).json({ message: 'วันที่ราคาต้องไม่ก่อนวันเริ่มข้อมูล' });
      }
    }
    const indicatorNonGiveaway = lines.filter(l => l && !l.isGiveaway && !l.isCouponDrawn && !l.isControlTicketDrawn && !l.isRebateTicket);
    const isPromoZeroForIndicator = Boolean(
      String(soPrefix || '').trim().toUpperCase() === 'K' &&
      (!String(truckPlate || '').trim() || isControlTicketPlate(truckPlate)) &&
      (Boolean(isPromoZeroControlTicket) || isPromoControlTicketPlate(truckPlate)) &&
      indicatorNonGiveaway.length > 0 &&
      indicatorNonGiveaway.every(l => Number(l.pricePerTon || 0) === 0)
    );
    const discountLimits = await readDiscountLimits();
    const asOfDate = /^\d{4}-\d{2}-\d{2}/.test(String(deliveryDate || '')) ? String(deliveryDate).slice(0, 10) : null;
    const cache = new Map();
    const out = [];
    for (const l of lines) {
      if (!l || l.isGiveaway || l.isCouponDrawn || l.isControlTicketDrawn || l.isRebateTicket || !l.goodId) { out.push({ key: l?.key ?? null, level: 'SKIP', belowThreshold: false }); continue; }
      if (isPromoZeroForIndicator && Number(l.pricePerTon || 0) === 0) {
        out.push({ key: l.key ?? null, level: 'GREEN', belowThreshold: false, missingCost: false });
        continue;
      }
      const k = `${l.goodId}|${l.goodCode || ''}`;
      if (!cache.has(k)) {
        cache.set(k, await resolveAuthoritativePrice({ custId, goodId: l.goodId, goodCode: l.goodCode, asOfDate }).catch(e => {
          if (req.user.identityMapping || e.code === 'AMBIGUOUS_CUSTOMER_ID') throw e;
          return null;
        }));
      }
      const auth = cache.get(k);
      const announced = auth?.hasAnnouncedPrice ? Number(auth.announcedPrice) : 0;
      out.push({ key: l.key ?? null, level: priceLevel(l.pricePerTon, announced, discountLimits), belowThreshold: false });
    }
    const floorEval = await evaluateSellingPriceFloor({
      lines,
      asOfDate,
      rebateDiscountAmt: Number(req.body?.rebateDiscountAmt || 0),
      isPromoZeroControlTicketValidated: isPromoZeroForIndicator,
    }).catch(e => { if (req.user.identityMapping) throw e; return { blocked: false, violations: [] }; });
    const violatedIdx = new Set((floorEval.violations || []).map(v => v.lineIndex));
    violatedIdx.forEach(idx => {
      if (out[idx]) {
        out[idx].belowThreshold = true;
        if (out[idx].level === 'EXEC_APPROVAL') out[idx].level = 'RED';
      }
    });
    (floorEval.missingCost || []).forEach(({ lineIndex }) => {
      if (out[lineIndex]) out[lineIndex].missingCost = true;
    });
    res.json({ lines: out, belowThreshold: Boolean(floorEval.blocked), priceStep: discountLimits.step });
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
});

// GET /api/so/unlock-requests?status=PENDING — สำหรับ Approver
router.get('/unlock-requests', requireRole('APPROVER', 'ADMIN', 'MANAGER', 'ACCOUNTING', 'C_LEVEL'), async (req, res) => {
  try {
    const { status } = req.query;
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const conds = ['r.RequestedAt >= @globalStartUtc'];
    const inputs = { globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } };
    if (status) { conds.push('r.Status=@st'); inputs.st = { type: sql.NVarChar(20), value: status }; }
    // R12 O-4: a MANAGER sees unlock requests of their own team only
    const scope = await getVisibleScope(req.user);
    if (!scope.all) {
      const f = scopeFilter(scope, { userCol: 'r.RequesterId', prefix: 'ur' });
      conds.push(f.sql);
      Object.assign(inputs, f.inputs);
    }
    const actor = actorPerspective(req.user);
    if (actor !== req.user) {
      const actorScope = await getVisibleScope(actor);
      if (!actorScope.all) {
        const f = scopeFilter(actorScope, { userCol: 'r.RequesterId', prefix: 'actorUr' });
        conds.push(f.sql);
        Object.assign(inputs, f.inputs);
      }
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const r = await wfQuery(`
      SELECT r.*, ru.DisplayName AS RequesterName, au.DisplayName AS ApproverName
      FROM wf.UnlockRequest r
      LEFT JOIN wf.AppUser ru ON ru.Id = r.RequesterId
      LEFT JOIN wf.AppUser au ON au.Id = r.ApproverId
      ${where} ORDER BY r.RequestedAt DESC
    `, inputs);
    res.json(r.recordset || []);
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// PATCH /api/so/unlock-requests/:reqId/resolve — Approver อนุมัติ/ปฏิเสธ
router.patch('/unlock-requests/:reqId/resolve', requireRole('APPROVER', 'ADMIN', 'MANAGER', 'ACCOUNTING', 'C_LEVEL'), async (req, res) => {
  try {
    const { approve, note } = req.body || {};
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const reqRow = (await wfQuery(`SELECT * FROM wf.UnlockRequest WHERE Id=@id AND RequestedAt >= @globalStartUtc`,
      { id: { type: sql.Int, value: Number(req.params.reqId) },
        globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } })).recordset[0];
    if (!reqRow) return res.status(404).json({ message: 'ไม่พบคำขอ' });
    // R12 O-4: the same team rule as the list above — a manager on the org chart answers the team's requests only
    if (!inScope(await getVisibleScope(req.user), { userId: reqRow.RequesterId })) return res.status(404).json({ message: 'ไม่พบคำขอ' });
    if (reqRow.Status !== 'PENDING') return res.status(400).json({ message: 'คำขอถูกดำเนินการแล้ว' });

    if (approve) {
      const cancelTarget = reqRow.ReqType === 'CANCEL' ? await getSoOrThrow(reqRow.SoId) : null;
      if (cancelTarget && ['SHIPPED', 'IMPORTED', 'CANCELLED'].includes(cancelTarget.Status)) {
        return res.status(400).json({ message: 'ยกเลิกไม่ได้ในสถานะนี้' });
      }
      if (['CANCEL', 'EDIT'].includes(reqRow.ReqType)) {
        await assertNoIssuedDelivery(cancelTarget || await getSoOrThrow(reqRow.SoId));
      }
      const sourceBooking=cancelTarget || await getSoOrThrow(reqRow.SoId);

      // Reversal, source update and request decision must all commit while the
      // same reset fences are held; otherwise reset can split the operation.
      await require('../services/so-rebate-transaction').withSoRebateTransaction(async tx => {
        // A cancel gives RESERVED Rebate tickets back inside cancelBillInTx; an edit unlock stays blocked by any ticket.
        if (!cancelTarget) await require('../services/so-rebate-transaction').assertNoRedeemedTicketForBooking(tx,sourceBooking);
        await reverseLegacyRebateForUnlockInTx(tx, reqRow.SoId, note || 'Request approved');
        if (cancelTarget) {
          await cancelBillInTx(tx, cancelTarget, {
            reasonCode: null, reasonText: note || reqRow.Reason || 'อนุมัติคำขอยกเลิก', user: req.user, ip: req.ip,
          });
        } else {
          const resolveStamp = resolveTraceStamp(req.user);
          await tx.request().input('id',sql.VarChar(50),String(reqRow.SoId)).query(`UPDATE dbo.SOHD SET PkgStatus='N' WHERE SOID=@id`);
          await tx.request()
            .input('id',sql.VarChar(50),String(reqRow.SoId))
            .input('updatedBy',sql.Int,resolveStamp.userId)
            .input('updatedActor',sql.Int,resolveStamp.actorUserId)
            .query(`UPDATE wf.SalesOrderExt SET IsUnlocked=1, UpdatedBy=@updatedBy, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE() WHERE SOID=@id`);
          await audit(tx, reqRow.SoId, req.user.sub, 'EDIT_UNLOCKED', null, 'DRAFT', note, req.ip);
        }
        await tx.request().input('st',sql.NVarChar(20),'APPROVED').input('uid',sql.Int,req.user.sub)
          .input('note',sql.NVarChar(300),note || null).input('id',sql.Int,reqRow.Id)
          .query(`UPDATE wf.UnlockRequest SET Status=@st, ApproverId=@uid, ResponseNote=@note, RespondedAt=GETUTCDATE() WHERE Id=@id`);
      });
      broadcast('so_updated', { id: reqRow.SoId, action: 'unlock_resolved' });
      return res.json({ id: reqRow.Id, status: 'APPROVED' });
    }
    await wfQuery(`UPDATE wf.UnlockRequest SET Status=@st, ApproverId=@uid, ResponseNote=@note, RespondedAt=GETUTCDATE() WHERE Id=@id`,
      {
        st: { type: sql.NVarChar(20), value: approve ? 'APPROVED' : 'REJECTED' },
        uid:{ type: sql.Int, value: req.user.sub },
        note:{ type: sql.NVarChar(300), value: note || null },
        id: { type: sql.Int, value: reqRow.Id },
      });
    broadcast('so_updated', { id: reqRow.SoId, action: 'unlock_resolved' });
    res.json({ id: reqRow.Id, status: approve ? 'APPROVED' : 'REJECTED' });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({
      message: e.message,
      ...(e.code ? { code: e.code } : {}),
      ...(e.canBorrow !== undefined ? { canBorrow: e.canBorrow } : {}),
      ...(e.problems ? { problems: e.problems } : {}),
    });
  }
});

// Rebate Pool price decisions stay disabled until the booking, shipment and
// reset workflows have all passed UAT together. Never accept a client price.
router.get('/rebate-pricing-pending', requireCapability('rebate.approve-over-limit'), requireRebateAmountAccess, async (req, res) => {
  if (process.env.REBATE_POOL_103_ENABLED !== 'true') {
    return res.json({ enabled: false, data: [] });
  }
  try {
    const window = await require('../services/global-data-window-store').readGlobalDataWindow();
    const { defaultRebateQuery } = require('../services/rebate-sql');
    const { listPendingBookingPricing } = require('../services/rebate-booking-approval');
    const data = await listPendingBookingPricing(defaultRebateQuery, {
      user: req.user,
      windowStartUtc: window.utcInstant,
    });
    res.json({ enabled: true, data });
  } catch (e) {
    res.status(e.status || 500).json({ code: e.code || 'REBATE_PRICE_ERROR', message: e.message });
  }
});

router.get('/:id/rebate-pricing-preview', requireCapability('rebate.approve-over-limit'), requireRebateAmountAccess, async (req,res) => {
  if(process.env.REBATE_POOL_103_ENABLED!=='true') return res.status(503).json({code:'REBATE_POOL_103_UNAVAILABLE',message:'การอนุมัติราคา Rebate ยังไม่เปิดใช้งาน'});
  try {
    const window=await require('../services/global-data-window-store').readGlobalDataWindow();
    const {transactionQuery}=require('../services/rebate-sql');
    const {previewBookingPricing}=require('../services/rebate-booking-approval');
    const result=await wfTransaction(tx=>previewBookingPricing(transactionQuery(tx,sql),{
      user:req.user,draftId:Number(req.params.id),windowStartUtc:window.utcInstant}));
    res.json(result);
  } catch(e) {res.status(e.status||500).json({code:e.code||'REBATE_PRICE_ERROR',message:e.message});}
});

router.post('/:id/rebate-pricing-approval', requireCapability('rebate.approve-over-limit'), requireRebateAmountAccess, async (req,res) => {
  if(process.env.REBATE_POOL_103_ENABLED!=='true') return res.status(503).json({code:'REBATE_POOL_103_UNAVAILABLE',message:'การอนุมัติราคา Rebate ยังไม่เปิดใช้งาน'});
  try {
    const window=await require('../services/global-data-window-store').readGlobalDataWindow();
    const {transactionQuery}=require('../services/rebate-sql');
    const {reviewBookingPricing}=require('../services/rebate-booking-approval');
    const result=await wfTransaction(tx=>reviewBookingPricing(transactionQuery(tx,sql),{
      user:req.user,draftId:Number(req.params.id),lineNo:Number(req.body?.lineNo),expectedRevision:Number(req.body?.expectedRevision),
      expectedFingerprint:req.body?.expectedFingerprint,reason:req.body?.reason,windowStartUtc:window.utcInstant}));
    broadcast('price_approval', { draftId: Number(req.params.id), action: 'rebate_approved' });
    res.json(result);
  } catch(e) {res.status(e.status||500).json({code:e.code||'REBATE_PRICE_ERROR',message:e.message});}
});

// ── GET /api/so/truck-on-scale-check — lightweight non-blocking check for SALES/COUNTER_SALES ──
function normalizePlateForScale(value) {
  return String(value || '').replace(/[\s-]/g, '').toUpperCase();
}
async function findOpenScaleEntriesForPlate(plate) {
  const norm = normalizePlateForScale(plate);
  if (!norm || norm.length < 3 || isControlTicketPlate(plate) || isPlaceholderPlate(plate)) return [];
  const rows = (await readQuery(`
    SELECT TOP 5 w.Id AS WghdId, RTRIM(w.Status) AS Status, RTRIM(w.CarNo) AS CarNo,
           w.SPID, w.DateReg, w.DateIn
    FROM dbo.WGHD w WITH (NOLOCK)
    WHERE w.WGType = 'SO'
      AND RTRIM(w.Status) IN ('1', '2')
      AND w.DateReg >= CAST(DATEADD(hour, 7, GETUTCDATE()) AS DATE)
      AND REPLACE(REPLACE(UPPER(LTRIM(RTRIM(ISNULL(w.CarNo, '')))), ' ', ''), '-', '') = @normPlate
    ORDER BY w.Id DESC
  `, { normPlate: { type: sql.NVarChar(100), value: norm } })).recordset || [];
  return rows.map(r => ({
    wghdId: Number(r.WghdId),
    status: String(r.Status || '').trim(),
    carNo: r.CarNo || '',
    spid: r.SPID != null ? Number(r.SPID) : null,
    dateReg: r.DateReg || null,
    dateIn: r.DateIn || null,
  }));
}
router.get('/truck-on-scale-check', async (req, res) => {
  try {
    const plate = String(req.query?.plate || '').trim();
    const matches = await findOpenScaleEntriesForPlate(plate);
    return res.json({ onScale: matches.length > 0, plate, matches });
  } catch (e) {
    console.warn('[so/truck-on-scale-check]', e?.message || e);
    return res.json({ onScale: false, plate: String(req.query?.plate || '').trim(), matches: [] });
  }
});

// ── GET /api/so/sales-attribution-preview — 3-party sales attribution preview ──
router.get('/sales-attribution-preview', async (req, res) => {
  try {
    const rawCustId = String(req.query.custId ?? '').trim();
    if (!rawCustId) {
      return res.status(400).json({ message: 'กรุณาระบุรหัสลูกค้า (custId)' });
    }
    const rawSalesUserId = req.query.salesUserId;
    const requestedSalesId = rawSalesUserId === undefined || rawSalesUserId === null || String(rawSalesUserId).trim() === ''
      ? null
      : rawSalesUserId;
    const salesOwner = resolveSalesOwner(req, requestedSalesId);
    const scope = await getVisibleScope(req.user);
    if (!inScope(scope, { userId: salesOwner.salesUserId })) {
      return res.status(403).json({ message: 'ผู้ขายอยู่นอกสายงานที่มีสิทธิ์' });
    }
    await assertCustomerWithinWriteScope(req.user, rawCustId, wfQuery, scope);
    const preview = await resolveSalesAttribution(wfQuery, {
      custId: rawCustId,
      req,
      explicitSalesUserId: salesOwner.salesUserId,
    });
    res.json(preview);
  } catch (e) {
    res.status(e.status || 500).json({ message: e.message, code: e.code });
  }
});

// ── GET /api/so/:id/weigh — WeighTicket ของ SO ───────────────
router.get('/:id/weigh', requireSoInScope, async (req, res) => {
  try {
    await getSoOrThrow(req.params.id);
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const r = await wfQuery(`SELECT TOP 1 * FROM wf.WeighTicket WHERE SoId=@id AND CreatedAt >= @globalStartUtc ORDER BY Id DESC`,
      { id: { type: sql.NVarChar(50), value: String(req.params.id) }, globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } });
    res.json(r.recordset?.[0] || null);
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
});

// ── GET /api/so/:id ──────────────────────────────────────────
router.get('/:id', async (req, res) => {
  try {
    const so = await getSoOrThrow(req.params.id);
    if (!(await soVisibleTo(req.user, so))) return res.status(404).json({ message: `SO id ${req.params.id} ไม่พบ` });
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();

    // Wave A: execute all independent read-only detail queries in parallel on readerPool
    const [lines, hdrMeta, auditR, weighR, pendingQuote, party, salesSplitRows] = await Promise.all([
      getLines(so.Id, { isDraft: !so.ImportedDocuNo }),
      (async () => {
        if (!so.ImportedDocuNo) {
          const [hasPromoZeroDraft, hasAttrDraft] = await Promise.all([
            hasColumn(readQuery, 'wf.SalesOrder', 'IsPromoZeroControlTicket'),
            hasAttributionColumns(readQuery, 'wf.SalesOrder'),
          ]);
          return (await readQuery(
            `SELECT TOP 1 so.TripId, so.SplitSpecified,
                    ${hasPromoZeroDraft ? 'ISNULL(so.IsPromoZeroControlTicket, 0)' : 'CAST(0 AS BIT)'} AS IsPromoZeroControlTicket,
                    ${hasAttrDraft ? 'so.CustomerPrimaryEmpId' : 'CAST(NULL AS INT)'} AS CustomerPrimaryEmpId,
                    ${hasAttrDraft ? 'so.CustomerPrimarySalesUserId' : 'CAST(NULL AS INT)'} AS CustomerPrimarySalesUserId,
                    ${hasAttrDraft ? "COALESCE(NULLIF(LTRIM(RTRIM(uPrim.DisplayName)), N''), NULLIF(LTRIM(RTRIM(ePrim.EmpName)), N''))" : 'CAST(NULL AS NVARCHAR(200))'} AS CustomerPrimarySalesName,
                    ${hasAttrDraft ? 'so.ResolvedEmpId' : 'CAST(NULL AS INT)'} AS ResolvedEmpId,
                    ${hasAttrDraft ? 'so.EmpIdSource' : 'CAST(NULL AS NVARCHAR(40))'} AS EmpIdSource,
                    so.EnteredByUserId, so.EnteredActorUserId,
                    so.UpdatedBy, so.UpdatedActorUserId,
                    so.CreatedAt AS RecordCreatedAt, so.UpdatedAt AS RecordUpdatedAt,
                    uEnt.DisplayName AS CreatedByName,
                    uEntAct.DisplayName AS CreatedByActorName,
                    uUpd.DisplayName AS UpdatedByName,
                    uUpdAct.DisplayName AS UpdatedByActorName
             FROM wf.SalesOrder so WITH (NOLOCK)
             LEFT JOIN wf.AppUser uEnt WITH (NOLOCK) ON uEnt.Id = so.EnteredByUserId
             LEFT JOIN wf.AppUser uEntAct WITH (NOLOCK) ON uEntAct.Id = so.EnteredActorUserId
             LEFT JOIN wf.AppUser uUpd WITH (NOLOCK) ON uUpd.Id = so.UpdatedBy
             LEFT JOIN wf.AppUser uUpdAct WITH (NOLOCK) ON uUpdAct.Id = so.UpdatedActorUserId
             ${hasAttrDraft ? 'LEFT JOIN wf.AppUser uPrim WITH (NOLOCK) ON uPrim.Id = so.CustomerPrimarySalesUserId LEFT JOIN dbo.EMEmp ePrim WITH (NOLOCK) ON ePrim.EmpID = so.CustomerPrimaryEmpId' : ''}
             WHERE so.Id = @id`,
            { id: { type: sql.Int, value: Number(so.Id) } },
          ).catch(() => readQuery(
            `SELECT TOP 1 TripId, SplitSpecified, EnteredByUserId, CreatedAt AS RecordCreatedAt, UpdatedAt AS RecordUpdatedAt FROM wf.SalesOrder WITH (NOLOCK) WHERE Id = @id`,
            { id: { type: sql.Int, value: Number(so.Id) } },
          )).catch(() => ({ recordset: [] }))).recordset?.[0] || null;
        }
        const [hasPromoZeroExt, hasAttrExt] = await Promise.all([
          hasColumn(readQuery, 'wf.SalesOrderExt', 'IsPromoZeroControlTicket'),
          hasAttributionColumns(readQuery, 'wf.SalesOrderExt'),
        ]);
        return (await readQuery(
          `SELECT TOP 1 ext.TripId, ext.SplitSpecified,
                  ${hasPromoZeroExt ? 'ISNULL(ext.IsPromoZeroControlTicket, 0)' : 'CAST(0 AS BIT)'} AS IsPromoZeroControlTicket,
                  ${hasAttrExt ? 'ext.CustomerPrimaryEmpId' : 'CAST(NULL AS INT)'} AS CustomerPrimaryEmpId,
                  ${hasAttrExt ? 'ext.CustomerPrimarySalesUserId' : 'CAST(NULL AS INT)'} AS CustomerPrimarySalesUserId,
                  ${hasAttrExt ? "COALESCE(NULLIF(LTRIM(RTRIM(uPrim.DisplayName)), N''), NULLIF(LTRIM(RTRIM(ePrim.EmpName)), N''))" : 'CAST(NULL AS NVARCHAR(200))'} AS CustomerPrimarySalesName,
                  ${hasAttrExt ? 'ext.ResolvedEmpId' : 'CAST(NULL AS INT)'} AS ResolvedEmpId,
                  ${hasAttrExt ? 'ext.EmpIdSource' : 'CAST(NULL AS NVARCHAR(40))'} AS EmpIdSource,
                  ext.EnteredByUserId, ext.EnteredActorUserId,
                  ext.UpdatedBy, ext.UpdatedActorUserId,
                  ext.CreatedAt AS RecordCreatedAt, ext.UpdatedAt AS RecordUpdatedAt,
                  uEnt.DisplayName AS CreatedByName,
                  uEntAct.DisplayName AS CreatedByActorName,
                  uUpd.DisplayName AS UpdatedByName,
                  uUpdAct.DisplayName AS UpdatedByActorName
           FROM wf.SalesOrderExt ext WITH (NOLOCK)
           LEFT JOIN wf.AppUser uEnt WITH (NOLOCK) ON uEnt.Id = ext.EnteredByUserId
           LEFT JOIN wf.AppUser uEntAct WITH (NOLOCK) ON uEntAct.Id = ext.EnteredActorUserId
           LEFT JOIN wf.AppUser uUpd WITH (NOLOCK) ON uUpd.Id = ext.UpdatedBy
           LEFT JOIN wf.AppUser uUpdAct WITH (NOLOCK) ON uUpdAct.Id = ext.UpdatedActorUserId
           ${hasAttrExt ? 'LEFT JOIN wf.AppUser uPrim WITH (NOLOCK) ON uPrim.Id = ext.CustomerPrimarySalesUserId LEFT JOIN dbo.EMEmp ePrim WITH (NOLOCK) ON ePrim.EmpID = ext.CustomerPrimaryEmpId' : ''}
           WHERE ext.SOID = @id`,
          { id: { type: sql.VarChar(50), value: String(so.Id) } },
        ).catch(() => readQuery(
          `SELECT TOP 1 TripId, SplitSpecified, EnteredByUserId, CreatedAt AS RecordCreatedAt, UpdatedAt AS RecordUpdatedAt FROM wf.SalesOrderExt WITH (NOLOCK) WHERE SOID = @id`,
          { id: { type: sql.VarChar(50), value: String(so.Id) } },
        )).catch(() => ({ recordset: [] }))).recordset?.[0] || null;
      })(),
      readQuery(
        `SELECT a.*, u.DisplayName, uAct.DisplayName AS ActorDisplayName
         FROM wf.SalesOrderAudit a WITH (NOLOCK)
         JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = a.UserId
         LEFT JOIN wf.AppUser uAct WITH (NOLOCK) ON uAct.Id = a.ActorUserId
         WHERE a.SoId = @id AND a.CreatedAt >= @globalStartUtc
         ORDER BY a.CreatedAt DESC`,
        { id: { type: sql.VarChar(50), value: String(so.Id) }, globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } }
      ),
      readQuery(
        `SELECT TOP 1 * FROM wf.WeighTicket WHERE SoId=@id AND CreatedAt >= @globalStartUtc ORDER BY Id DESC`,
        { id: { type: sql.NVarChar(50), value: String(so.Id) }, globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } }
      ),
      getPendingQuoteForSo(so.Id),
      // printed documents name the bill's salesperson and the customer's own address: the A4 booking showed the
      // person printing as salesperson, the tax id as address and phone, or the company's own address (UAT RPT-06)
      (async () => (await readQuery(`
        SELECT COALESCE(
                 (SELECT TOP 1 DisplayName FROM wf.AppUser WITH (NOLOCK) WHERE Id = @uid),
                 (SELECT TOP 1 NULLIF(LTRIM(RTRIM(es.EmpName)), N'') FROM dbo.SOHD h WITH (NOLOCK) JOIN dbo.EMEmp es WITH (NOLOCK) ON es.EmpID = h.EmpID WHERE h.SOID=@native AND h.DocuNo=@nativeNo AND h.DocuType IN(103,104))
               ) AS SalesName,
               COALESCE(
                 (SELECT TOP 1 RTRIM(es.EmpCode) FROM wf.AppUser u WITH (NOLOCK) JOIN dbo.EMEmp es WITH (NOLOCK) ON LTRIM(RTRIM(ISNULL(u.EmpId, N''))) = CONVERT(nvarchar(20), es.EmpID) WHERE u.Id = @uid),
                 (SELECT TOP 1 RTRIM(es.EmpCode) FROM dbo.SOHD h WITH (NOLOCK) JOIN dbo.EMEmp es WITH (NOLOCK) ON es.EmpID = h.EmpID WHERE h.SOID=@native AND h.DocuNo=@nativeNo AND h.DocuType IN(103,104))
               ) AS SalesEmpCode,
               (SELECT CONVERT(varchar(10),DocuDate,23) FROM dbo.SOHD WITH (NOLOCK) WHERE SOID=@native AND DocuNo=@nativeNo AND DocuType IN(103,104)) AS NativeDocuDate,
               (SELECT DocuType FROM dbo.SOHD WITH (NOLOCK) WHERE SOID=@native AND DocuNo=@nativeNo AND DocuType IN(103,104)) AS NativeDocuType,
               (SELECT TOP 1 Appvid FROM dbo.SOHD WITH (NOLOCK) WHERE SOID=@native AND DocuNo=@nativeNo AND DocuType IN(103,104)) AS AppvEmpId,
               (SELECT TOP 1 RTRIM(ae.EmpCode) FROM dbo.SOHD h WITH (NOLOCK) JOIN dbo.EMEmp ae WITH (NOLOCK) ON ae.EmpID = h.Appvid WHERE h.SOID=@native AND h.DocuNo=@nativeNo AND h.DocuType IN(103,104)) AS ApproverEmpCode,
               (SELECT TOP 1 LTRIM(RTRIM(ISNULL(ae.EmpName, N''))) FROM dbo.SOHD h WITH (NOLOCK) JOIN dbo.EMEmp ae WITH (NOLOCK) ON ae.EmpID = h.Appvid WHERE h.SOID=@native AND h.DocuNo=@nativeNo AND h.DocuType IN(103,104)) AS ApproverName,
               (SELECT TOP 1 CONVERT(varchar(10), AppvDate, 23) FROM dbo.SOHD WITH (NOLOCK) WHERE SOID=@native AND DocuNo=@nativeNo AND DocuType IN(103,104)) AS AppvDate,
               RTRIM(c.CustCode) AS CustCode,
               c.CustAddr1, c.CustAddr2, c.Amphur, c.Province, c.PostCode, c.ContTel, c.ContTel1,
               c.BillState, c.BillDay, c.BillDate, c.BillWeek,
               LTRIM(RTRIM(CASE ISNULL(c.CustBillName,'') WHEN '' THEN ISNULL(NULLIF(RTRIM(c.CustTitle),'')+' ','')+ISNULL(c.CustName,'') ELSE c.CustBillName END)) AS CustDocName
        FROM (SELECT 1 AS x) one
        LEFT JOIN dbo.EMCust c WITH (NOLOCK) ON c.CustID = @cid`, {
        uid: { type: sql.Int, value: so.SalesUserId ? Number(so.SalesUserId) : null },
        native:{type:sql.Int,value:so.ImportedDocuNo&&/^\d+$/.test(String(so.Id))&&Number(so.Id)<=2147483647?Number(so.Id):null},
        nativeNo:{type:sql.NVarChar(50),value:so.ImportedDocuNo||null},
        cid: { type: sql.Int, value: /^\d+$/.test(String(so.CustId || '')) ? Number(so.CustId) : null },
      })).recordset?.[0] || {})(),
      so.ImportedDocuNo
        ? readQuery(
            `SELECT ListNo, SalesMasterQty, SalesChildQty FROM wf.SalesOrderLineExt WITH (NOLOCK) WHERE SOID = @id`,
            { id: { type: sql.VarChar(50), value: String(so.Id) } },
          ).then(r => r.recordset || []).catch(() => [])
        : Promise.resolve([]),
    ]);

    const splitSpecified = Boolean(so.SplitSpecified ?? hdrMeta?.SplitSpecified ?? false);
    const isPromoZeroControlTicket = Boolean(so.IsPromoZeroControlTicket ?? hdrMeta?.IsPromoZeroControlTicket ?? false);
    const resolvedTripId = so.TripId ?? hdrMeta?.TripId ?? null;

    if (!so.ImportedDocuNo) {
      for (const l of lines) {
        const physical = !l.IsGiveaway || Boolean(l.IsFertilizerGiveaway);
        l.SalesMasterQty = (splitSpecified && physical) ? (l.MasterQty ?? null) : null;
        l.SalesChildQty = (splitSpecified && physical) ? (l.ChildQty ?? null) : null;
      }
    } else if (lines.length > 0) {
      const salesSplitMap = new Map((salesSplitRows || []).map(sr => [Number(sr.ListNo), sr]));
      for (const l of lines) {
        const sr = salesSplitMap.get(Number(l.LineNum));
        const physical = !l.IsGiveaway || Boolean(l.IsFertilizerGiveaway);
        l.SalesMasterQty = !physical ? null : (sr?.SalesMasterQty ?? l.SalesMasterQty ?? null);
        l.SalesChildQty = !physical ? null : (sr?.SalesChildQty ?? l.SalesChildQty ?? null);
      }
    }
    const auditRows = auditR.recordset || [];
    const weighTicket = weighR.recordset?.[0] || null;

    let resolvedApproverEmpId = party.AppvEmpId ?? null;
    let resolvedApproverEmpCode = party.ApproverEmpCode || null;
    let resolvedApproverName = String(party.ApproverName || '').trim() || null;

    // Which WinSpeed documents this bill has reached; the bill is still shown when this read fails.
    const stageCarrier = [{
      id: so.Id,
      importedDocuNo: so.ImportedDocuNo, status: so.Status,
      docuType: party.NativeDocuType || 0,
      truckPlate: so.TruckPlate,
      soPrefix: so.SoPrefix,
      noTruckRequired: so.NoTruckRequired,
    }];

    // Wave B: run document-stage, issued-delivery, WGHD plate/status, trip metadata, and cached approver holder in parallel
    const [, , , tripMeta, holderRow] = await Promise.all([
      (async () => {
        try {
          await require('../services/document-stage').attachDocumentStages(stageCarrier, { query: readQuery, sql, dataWindow });
        } catch (stageError) {
          console.warn('[so-detail] document stage unavailable:', stageError.code || '', stageError.message);
        }
      })(),
      require('../services/native-status').attachIssuedDeliveryMeta(stageCarrier, readQuery),
      (async () => {
        try {
          await enrichNativeOrdersWithBookingPlateAndWghd(stageCarrier, {
            query: readQuery, sql, dataWindow, allowWghdPlateFallback: false,
          });
        } catch (wghdError) {
          console.warn('[so-detail] wghd enrichment unavailable:', wghdError.code || '', wghdError.message);
        }
      })(),
      resolvedTripId
        ? readQuery(
            `SELECT TOP 1 TripId, TruckTypeId, LoadPlanStatus, WarehouseAckAt FROM wf.SalesTrip WITH (NOLOCK) WHERE TripId = @tripId`,
            { tripId: { type: sql.Int, value: Number(resolvedTripId) } },
          ).then(r => r.recordset?.[0] || null).catch(() => null)
        : Promise.resolve(null),
      (async () => {
        if (resolvedApproverName) return null;
        try {
          const cfgPos = String(await require('../services/policy-contract').getSettingValue('NATIVE_AI_APPROVER_POSITION').catch(() => 'EXEC-SALE') || '').trim();
          if (!cfgPos) return null;
          const holderKey = JSON.stringify([db.getTarget?.() || '', db.getDbName?.() || '', cfgPos]);
          return await approverHolderCache.get(holderKey, async () => {
            const resHolder = await readQuery(`
              SELECT TOP 1 e.EmpID AS EmpId, RTRIM(e.EmpCode) AS EmpCode, LTRIM(RTRIM(COALESCE(NULLIF(e.EmpName, N''), u.DisplayName, N''))) AS ApproverName
              FROM wf.AppUser u WITH (NOLOCK)
              JOIN dbo.EMEmp e WITH (NOLOCK) ON LTRIM(RTRIM(ISNULL(u.EmpId, N''))) = CONVERT(nvarchar(20), e.EmpID)
              WHERE u.PositionCode = @pos
                AND ISNULL(u.IsActive, 0) = 1
                AND UPPER(ISNULL(u.Role, N'')) <> N'SEPARATION'
                AND UPPER(ISNULL(u.RoleCode, N'')) <> N'SEPARATION'
                AND ISNULL(e.EmpStatus, '1') = '1'
                AND e.EmpResignDate IS NULL
              ORDER BY u.Id ASC
            `, { pos: { type: sql.VarChar(50), value: cfgPos } });
            return resHolder.recordset?.[0] || null;
          }, { ttl: APPROVER_HOLDER_TTL_MS, force: isStubbedDb() });
        } catch {
          return null;
        }
      })(),
    ]);

    if (!resolvedApproverName && holderRow?.ApproverName) {
      resolvedApproverEmpId = resolvedApproverEmpId ?? holderRow.EmpId ?? null;
      resolvedApproverEmpCode = resolvedApproverEmpCode || holderRow.EmpCode || null;
      resolvedApproverName = String(holderRow.ApproverName).trim() || null;
    }
    const phone = [party.ContTel1, party.ContTel].map(v => String(v || '').trim()).find(v => v && !/^tax/i.test(v)) || null;
    const custAddress = [party.CustAddr1, party.CustAddr2, party.Amphur, party.Province, party.PostCode]
      .map(v => String(v || '').trim()).filter(Boolean).join(' ') || null;

    const { evaluatePickupTiming } = require('../services/so-pickup-policy');
    const pickupEvaluation = {
      in: evaluatePickupTiming(so.ActualWeighInAt, so.PickupDueDate),
      out: evaluatePickupTiming(so.ActualWeighOutAt, so.PickupDueDate),
    };

    const reconciledStatus = reconcileStatusWithWghd(
      stageCarrier[0].status,
      stageCarrier[0].docStage,
      stageCarrier[0].wghd,
    );

    const effectivePlate = stageCarrier[0].truckPlate ?? so.TruckPlate;
    const { findTruckPlateProfile } = require('../services/truck-plate-profile');
    const plateProfile = effectivePlate && !isPlaceholderPlate(effectivePlate)
      ? await findTruckPlateProfile(effectivePlate).catch(() => null)
      : null;
    const resolvedTruckTypeId = tripMeta?.TruckTypeId || plateProfile?.truckTypeId || null;
    let resolvedTypeRow = null;
    if (resolvedTruckTypeId) {
      if (plateProfile && plateProfile.truckTypeId === resolvedTruckTypeId) {
        resolvedTypeRow = {
          Id: plateProfile.truckTypeId,
          Name: plateProfile.truckTypeName,
          MaxWeightMain: plateProfile.maxWeightMain,
          MaxWeightTrailer: plateProfile.maxWeightTrailer,
        };
      } else {
        resolvedTypeRow = (await readQuery(
          `SELECT TOP 1 Id, Name, MaxWeightMain, MaxWeightTrailer FROM wf.TruckType WITH (NOLOCK) WHERE Id = @id`,
          { id: { type: sql.NVarChar(50), value: String(resolvedTruckTypeId) } },
        ).catch(() => ({ recordset: [] }))).recordset?.[0] || null;
      }
    }
    const truckMaxWeightMain = resolvedTypeRow?.MaxWeightMain != null ? Number(resolvedTypeRow.MaxWeightMain) : null;
    const truckMaxWeightTrailer = resolvedTypeRow?.MaxWeightTrailer != null ? Number(resolvedTypeRow.MaxWeightTrailer) : null;
    const isTrailerTruck = Number(truckMaxWeightTrailer || 0) > 0;
    const truckTypeVerifiedByWarehouse = Boolean(
      tripMeta?.WarehouseAckAt ||
      (plateProfile?.warehouseVerifiedAt && (!tripMeta?.TruckTypeId || tripMeta.TruckTypeId === plateProfile.truckTypeId))
    );

    const fallbackAudit = !hdrMeta?.UpdatedBy && auditRows.length > 0
      ? (auditRows.find(a => String(a.Action || '').toUpperCase() !== 'CREATED') || null)
      : null;
    const detailTrace = extractTraceFields({
      SalesUserId: so.SalesUserId,
      SalesName: party.SalesName || null,
      SalesEmpCode: party.SalesEmpCode || null,
      CustomerPrimaryEmpId: hdrMeta?.CustomerPrimaryEmpId ?? so.CustomerPrimaryEmpId ?? null,
      CustomerPrimarySalesUserId: hdrMeta?.CustomerPrimarySalesUserId ?? so.CustomerPrimarySalesUserId ?? null,
      CustomerPrimarySalesName: hdrMeta?.CustomerPrimarySalesName ?? null,
      ResolvedEmpId: hdrMeta?.ResolvedEmpId ?? so.ResolvedEmpId ?? null,
      EmpIdSource: hdrMeta?.EmpIdSource ?? so.EmpIdSource ?? null,
      EnteredByUserId: hdrMeta?.EnteredByUserId ?? so.EnteredByUserId ?? null,
      CreatedByName: hdrMeta?.CreatedByName || null,
      EnteredActorUserId: hdrMeta?.EnteredActorUserId ?? null,
      CreatedByActorName: hdrMeta?.CreatedByActorName || null,
      CreatedAt: hdrMeta?.RecordCreatedAt || so.CreatedAt || null,
      UpdatedBy: hdrMeta?.UpdatedBy ?? fallbackAudit?.UserId ?? null,
      UpdatedByName: hdrMeta?.UpdatedByName || fallbackAudit?.DisplayName || null,
      UpdatedActorUserId: hdrMeta?.UpdatedActorUserId ?? fallbackAudit?.ActorUserId ?? null,
      UpdatedByActorName: hdrMeta?.UpdatedByActorName || fallbackAudit?.ActorDisplayName || null,
      UpdatedAt: hdrMeta?.RecordUpdatedAt || so.UpdatedAt || fallbackAudit?.CreatedAt || null,
    });

    const detailLines = camelizeRows(lines);
    const snapshotRevRow = so.ImportedDocuNo
      ? (lines || []).find(l => l.SnapshotRevision != null)
      : null;
    const hasBookingSnapshot = Boolean(snapshotRevRow);
    const snapshotRevision = snapshotRevRow ? Number(snapshotRevRow.SnapshotRevision) : null;

    res.json(redactSoForRole(req, {
      ...camelizeRow(so),
      ...detailTrace,
      hasBookingSnapshot,
      snapshotRevision,
      tripId: resolvedTripId,
      splitSpecified,
      isPromoZeroControlTicket,
      isControlTicket: Boolean(isControlTicketPlate(effectivePlate) || isPromoZeroControlTicket || so.SoPrefix === 'AI'),
      truckTypeId: resolvedTruckTypeId,
      truckTypeName: resolvedTypeRow?.Name || null,
      truckMaxWeightMain,
      truckMaxWeightTrailer,
      isTrailerTruck,
      truckTypeVerifiedByWarehouse,
      loadPlanStatus: tripMeta?.LoadPlanStatus || null,
      warehouseAckAt: tripMeta?.WarehouseAckAt || null,
      status: reconciledStatus,
      truckPlate: effectivePlate,
      docuDate:party.NativeDocuDate||null,docuType:party.NativeDocuType||0,
      docStage: stageCarrier[0].docStage || null,
      aiNo: stageCarrier[0].aiNo ?? null,
      appvEmpId: resolvedApproverEmpId,
      approverEmpCode: resolvedApproverEmpCode,
      approverName: resolvedApproverName,
      appvDate: party.AppvDate || null,
      deliveryNo: stageCarrier[0].deliveryNo ?? null,
      deliverySoid: stageCarrier[0].deliverySoid ?? null,
      wghd: stageCarrier[0].wghd || null,
      wghdStatus: stageCarrier[0].wghdStatus ?? null,
      wghdStatusText: stageCarrier[0].wghdStatusText || null,
      wghdMoveBill: stageCarrier[0].wghdMoveBill || null,
      wghdLastAt: stageCarrier[0].wghdLastAt || null,
      custCode: so.CustCode || party.CustCode || null,
      salesName: party.SalesName || null,
      custAddress,
      custDocName: party.CustDocName || null,
      custTel: phone,
      // ใบสั่งจองแสดงเงื่อนไขการวางบิลแบบเดียวกับฟอร์ม WinSpeed
      billTerms: require('../services/bill-terms').billTermsText(party) || null,
      pickupEvaluation,
      linkedQuoteId: quoteVisibleInWindow(pendingQuote) ? pendingQuote.Id : null,
      linkedQuoteNo: quoteVisibleInWindow(pendingQuote) ? pendingQuote.QuoteNo : null,
      linkedQuoteStatus: quoteVisibleInWindow(pendingQuote) ? pendingQuote.Status : null,
      linkedQuoteRemark: quoteVisibleInWindow(pendingQuote) ? pendingQuote.Remark : null,
      linkedQuoteValidUntil: quoteVisibleInWindow(pendingQuote) ? pendingQuote.ValidUntil : null,
      quotationLockReason: pendingQuote ? quoteLockDetails(pendingQuote, 'confirm').message : null,
      lines: detailLines,
      auditLogs: camelizeRows(auditRows),
      weighOutAt: weighTicket?.WeighOutAt || null,
      statusTimeline: camelizeRows(buildStatusTimeline(so, auditRows, weighTicket)),
    }));
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
});

// ── POST /api/so — Create DRAFT (Supports Single or Grouped Multi-Bill) ──
// GET /api/so/giveaways/pending — list all pending giveaways
router.get('/giveaways/pending', requireSoManagerOrAbove, async (req, res) => {
  try {
    if (!(await hasGiveawayApprovalColumns())) return res.json([]);
    // R12 O-4: a manager on the org chart approves only the team's giveaways
    const sf = scopeFilter(await getVisibleScope(req.user), { userCol: 's.SalesUserId', prefix: 'gp' });
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const r = await wfQuery(`
      SELECT l.SoId, l.LineNum, l.GoodId, l.GoodName, l.QtyTon, l.QtyBag,
             CASE WHEN ISNULL(l.QtyTon, 0) > 0 THEN l.QtyTon ELSE CAST(ISNULL(l.QtyBag, 0) AS DECIMAL(12,3)) END AS QtyPiece,
             l.GiveawayApprovalNote,
             g.GoodGroupID AS GoodGroupId,
             RTRIM(u2.GoodUnitName) AS UnitName,
             s.WfRef, s.CustName, s.CreatedAt, s.DeliveryDate, s.RebateDiscountAmt, u.DisplayName AS CreatedByName
      FROM wf.SalesOrderLine l
      INNER JOIN wf.SalesOrder s ON s.Id = l.SoId
      LEFT JOIN wf.AppUser u ON u.Id = s.SalesUserId
      LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = CASE
        WHEN l.GoodId IS NOT NULL AND LTRIM(RTRIM(l.GoodId)) <> '' AND LTRIM(RTRIM(l.GoodId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(l.GoodId))) <= 10 AND CONVERT(BIGINT, LTRIM(RTRIM(l.GoodId))) <= 2147483647
        THEN CONVERT(INT, LTRIM(RTRIM(l.GoodId))) ELSE NULL END
      LEFT JOIN dbo.EMGoodUnit u2 WITH (NOLOCK) ON u2.GoodUnitID = g.MainGoodUnitID
      WHERE l.IsGiveaway = 1 AND ISNULL(l.GiveawayApprovalStatus, 'PENDING') = 'PENDING' AND s.Status = 'DRAFT'
        AND s.CreatedAt >= @globalStartUtc
        AND ${sf.sql}
      ORDER BY s.CreatedAt ASC
    `, { ...sf.inputs, globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } });

    // Strictly privileged cost & blended-margin preview for MANAGER / C_LEVEL / ADMIN only!
    const actorUser = actorPerspective(req.user);
    const canSeeCostPreview = hasRole(req.user, 'MANAGER', 'C_LEVEL', 'ADMIN')
      && (actorUser === req.user || hasRole(actorUser, 'MANAGER', 'C_LEVEL', 'ADMIN'));
    const costSummaryCache = new Map();

    const rows = [];
    for (const row of (r.recordset || [])) {
      const gwMeta = resolveGiveawayDisplayMeta({ ...row, IsGiveaway: 1 });
      const base = {
        ...row,
        GoodGroupId: gwMeta.goodGroupId,
        goodGroupId: gwMeta.goodGroupId,
        isFertilizerGiveaway: gwMeta.isFertilizerGiveaway,
        qtyTon: gwMeta.isFertilizerGiveaway ? Number(row.QtyTon || 0) : null,
        qtyBag: Number(row.QtyBag || 0),
        giveawayUnit: gwMeta.giveawayUnit,
      };
      // Strip header rebate/delivery helper fields from public shape unless needed
      delete base.RebateDiscountAmt;
      delete base.DeliveryDate;

      if (canSeeCostPreview && gwMeta.isFertilizerGiveaway) {
        const soKey = Number(row.SoId);
        if (!costSummaryCache.has(soKey)) {
          const allLinesRes = await wfQuery(`
            SELECT l.LineNum, l.GoodId, l.GoodCode, l.GoodName, l.QtyTon, l.QtyBag,
                   l.PricePerTon, l.IsGiveaway, l.IsCouponDrawn, l.CouponReservationId,
                   l.RefCouponDocuNo, l.IsControlTicketDrawn, l.RefControlTicketNo, l.IsRebateTicket,
                   g.GoodGroupID AS GoodGroupId
            FROM wf.SalesOrderLine l WITH (NOLOCK)
            LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = CASE
              WHEN l.GoodId IS NOT NULL AND LTRIM(RTRIM(l.GoodId)) <> '' AND LTRIM(RTRIM(l.GoodId)) NOT LIKE '%[^0-9]%' AND LEN(LTRIM(RTRIM(l.GoodId))) <= 10 AND CONVERT(BIGINT, LTRIM(RTRIM(l.GoodId))) <= 2147483647
              THEN CONVERT(INT, LTRIM(RTRIM(l.GoodId))) ELSE NULL END
            WHERE l.SoId = @soId
            ORDER BY l.LineNum
          `, { soId: { type: sql.Int, value: soKey } });
          const summary = await evaluateFertilizerGiveawayCostSummary({
            lines: allLinesRes.recordset || [],
            asOfDate: row.DeliveryDate || null,
            rebateDiscountAmt: Number(row.RebateDiscountAmt || 0),
            queryFn: wfQuery,
          });
          costSummaryCache.set(soKey, summary);
        }
        const summary = costSummaryCache.get(soKey);
        const freeEntry = summary.freeLines.find(fl => Number(fl.lineNum) === Number(row.LineNum));
        base.estimatedCost = freeEntry?.estimatedCost ?? null;
        base.totalPaidNetRevenue = summary.totalPaidNetRevenue;
        base.totalPaidCost = summary.totalPaidCost;
        base.totalFreeFertilizerCost = summary.totalFreeFertilizerCost;
        base.blendedMargin = summary.blendedMargin;
        base.passesCostFloor = summary.passesFloor;
      }
      rows.push(base);
    }
    res.json(rows);
  } catch (e) {
    res.status(500).json({ message: e.message });
  }
});

// PATCH /api/so/:id/giveaway-lines/:lineNum/approve — manager approval for giveaway line
router.patch('/:id/giveaway-lines/:lineNum/approve', requireSoManagerOrAbove, requireSoInScope, async (req, res) => {
  try {
    if (!(await hasGiveawayApprovalColumns())) {
      return res.status(400).json({ message: 'ยังไม่ได้ apply migration สำหรับอนุมัติของแถมรายบรรทัด' });
    }
    const so = await getSoOrThrow(req.params.id);
    const lineNum = Number(req.params.lineNum);
    const note = req.body?.note || null;
    // an unlocked native bill reads DRAFT too, but its lines live in SalesOrderLineExt
    const isDraft = so.Status === 'DRAFT' && !so.ImportedDocuNo;
    const targetTable = isDraft ? 'wf.SalesOrderLine' : 'wf.SalesOrderLineExt';
    const idColumn = isDraft ? 'SoId' : 'SOID';
    const lineColumn = isDraft ? 'LineNum' : 'ListNo';
    const idType = isDraft ? sql.Int : sql.VarChar(50);
    const idValue = isDraft ? Number(so.Id) : String(so.Id);

    // R11 U-7/U-8 + WS2:
    //  - 1003/1004 fertilizer giveaways skip 1005 promo quota check and enforce whole-bill blended cost floor (MANAGER/C_LEVEL/ADMIN).
    //  - 1005 promo giveaways re-check quota inside SERIALIZABLE tx + per-GoodId lock.
    const { acquireGiveawayLocksTx } = require('../services/giveaway-quota');
    await wfTransaction(async tx => {
      const txQ = txQueryFn(tx);
      if (isDraft) {
        const draftLines = (await txQ(
          `SELECT LineNum, GoodId, GoodCode, GoodName, QtyTon, QtyBag, PricePerTon, IsGiveaway,
                  IsCouponDrawn, CouponReservationId, RefCouponDocuNo, IsControlTicketDrawn,
                  RefControlTicketNo, IsRebateTicket
           FROM wf.SalesOrderLine WITH (UPDLOCK, HOLDLOCK) WHERE SoId = @soId ORDER BY LineNum`,
          { soId: { type: sql.Int, value: Number(so.Id) } }
        )).recordset || [];
        const targetLine = draftLines.find(l => Number(l.LineNum) === lineNum && l.IsGiveaway);
        const targetCat = targetLine ? await classifyGiveawayCatalogGood(txQ, targetLine.GoodId) : { found: false };
        const isFertTarget = Boolean(targetCat.found && targetCat.isFertilizerGood);

        if (isFertTarget) {
          const actorUser = actorPerspective(req.user);
          if (!hasRole(req.user, 'MANAGER', 'C_LEVEL', 'ADMIN') || (actorUser !== req.user && !hasRole(actorUser, 'MANAGER', 'C_LEVEL', 'ADMIN'))) {
            throw Object.assign(new Error('เฉพาะ MANAGER / C_LEVEL / ADMIN เท่านั้นที่อนุมัติของแถมปุ๋ย (103→107) ได้'), { status: 403 });
          }
          await assertPricesAboveCost({
            lines: draftLines,
            asOfDate: so.DeliveryDate || null,
            rebateDiscountAmt: Number(so.RebateDiscountAmt || 0),
            queryFn: txQ,
            isPromoZeroControlTicketValidated: Boolean(so.IsPromoZeroControlTicket),
          });
        } else {
          const gwGoodIds = draftLines.filter(l => l.IsGiveaway && l.GoodId).map(l => String(l.GoodId));
          await acquireGiveawayLocksTx(txQ, { goodIds: gwGoodIds });
          const quota = await checkGiveawayQuota({ queryFn: txQ, salesUserId: so.SalesUserId, lines: draftLines, excludeSoId: so.Id });
          if (!quota.ok) {
            const p = quota.problems[0] || {};
            throw Object.assign(new Error(quotaErrorMessage(quota.problems)), {
              status: 400,
              code: p.reason === 'CENTRAL_STOCK_INSUFFICIENT' ? 'GIVEAWAY_CENTRAL_STOCK_INSUFFICIENT' : 'GIVEAWAY_OVER_QUOTA',
              canBorrow: Boolean(p.canBorrow),
              problems: quota.problems,
            });
          }
        }
      }

      const r = await txQ(`
        UPDATE ${targetTable}
        SET GiveawayApprovalStatus='APPROVED',
            GiveawayApprovedBy=@uid,
            GiveawayApprovedAt=GETUTCDATE(),
            GiveawayApprovalNote=@note
        WHERE ${idColumn}=@soId AND ${lineColumn}=@lineNum AND IsGiveaway=1;
        SELECT @@ROWCOUNT AS Affected;
      `, {
        soId: { type: idType, value: idValue },
        lineNum: { type: sql.Int, value: lineNum },
        uid: { type: sql.Int, value: req.user.sub },
        note: { type: sql.NVarChar(300), value: note },
      });
      if (!Number(r.recordset?.[0]?.Affected || 0)) {
        throw Object.assign(new Error('ไม่พบบรรทัดของแถมที่ต้องอนุมัติ'), { status: 404 });
      }
      await audit(tx, so.Id, req.user.sub, 'GIVEAWAY_APPROVED', so.Status, so.Status, `Line ${lineNum}${note ? `: ${note}` : ''}`, req.ip);
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
    broadcast('so_updated', { id: so.Id, action: 'giveaway_approved' });
    res.json({ id: so.Id, lineNum, status: 'APPROVED' });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({
      message: e.message,
      ...(e.code ? { code: e.code } : {}),
      ...(e.canBorrow !== undefined ? { canBorrow: e.canBorrow } : {}),
      ...(e.problems ? { problems: e.problems } : {}),
    });
  }
});

/**
 * บทบาทที่เปิดใบ "แทน" พนักงานขายคนอื่นได้
 *
 * เจ้าของระบบระบุว่ายอดขายต้องเข้าพนักงานขายตามที่ระบุไว้ ไม่ใช่คนที่นั่งคีย์
 * เช่นเคาน์เตอร์ขายคีย์แทนพนักงานขายภาค ใบต้องเป็นของพนักงานขายภาค
 *
 * SALES คีย์แทน SALES ด้วยกันไม่ได้ — ยอดและรีเบทจะไหลไปผิดคน
 * และไม่มีทางรู้ทีหลังว่าตั้งใจหรือพลาด
 */
const CAN_ENTER_FOR_OTHERS = ['ADMIN', 'C_LEVEL', 'MANAGER', 'COUNTER_SALES'];

/**
 * ตัดสินว่าใบนี้เป็นยอดของใคร และคนคีย์คือใคร
 * โยน 403 เมื่อผู้ใช้ระบุคนอื่นทั้งที่ไม่มีสิทธิ์ — เงียบแล้วบันทึกเป็นชื่อตัวเองอันตรายกว่า
 * เพราะยอดจะเข้าผิดคนโดยไม่มีใครเห็น
 */
function resolveSalesOwner(req, impersonatedId) {
  const enteredBy = req.user.sub;
  const wanted = impersonatedId ? Number(impersonatedId) : null;
  if(impersonatedId!=null&&impersonatedId!==''&&(!Number.isSafeInteger(wanted)||wanted<=0))throw Object.assign(Error('รหัสผู้ขายไม่ถูกต้อง'),{status:400});
  if (!wanted || wanted === enteredBy) return { salesUserId: enteredBy, enteredByUserId: enteredBy };
  if (!CAN_ENTER_FOR_OTHERS.includes(req.user.role)) {
    const e = new Error('บทบาทของคุณเปิดใบแทนพนักงานขายคนอื่นไม่ได้');
    e.status = 403;
    throw e;
  }
  return { salesUserId: wanted, enteredByUserId: enteredBy };
}
async function assertCustomerWithinWriteScope(user,custId,queryFn=wfQuery,knownScope=null){
 const scope=knownScope||await getVisibleScope(user,queryFn);
 if(!scope.all&&!await require('../services/secondary-customer-scope').customerReferenceVisible(user,custId,{scopes:[scope],queryFn}))throw Object.assign(Error('ไม่พบลูกค้าในสายงานที่มีสิทธิ์'),{status:404});
}

/**
 * เตือนเมื่อพนักงานขายของใบยังไม่ขึ้นทะเบียนใน dbo.EMSales
 *
 * WINSpeed ปฏิเสธใบตอนกดอนุมัติด้วย "Salesman is not vaid!" ถ้า EmpID ไม่อยู่ในทะเบียน
 * เดิมผู้เปิดใบไม่รู้ตัวจนใบไปค้างที่ขั้นอนุมัติ · วัดเมื่อ 20/08/2569 พบพนักงานขาย
 * 11 จาก 27 คนอยู่ในสภาพนี้ จึงต้องบอกตั้งแต่ตอนเปิดใบ
 *
 * เตือนอย่างเดียว ไม่บล็อก — ใบยังมีประโยชน์และผู้อนุมัติเลือกพนักงานขายบนหน้าจอเองได้
 */
async function salesmanWarning(salesUserId) {
  try {
    const r = await wfQuery(
      `SELECT TOP 1 DisplayName, Username, IsRegistered, Reason FROM wf.v_SalesmanStatus WHERE UserId = @id`,
      { id: { type: sql.Int, value: Number(salesUserId) } });
    const row = r.recordset?.[0];
    if (!row || row.IsRegistered) return null;
    const who = (row.DisplayName || row.Username || '').trim();
    return `${who} ${row.Reason} — WINSpeed จะไม่ยอมให้อนุมัติใบนี้จนกว่าจะขึ้นทะเบียนพนักงานขายให้เรียบร้อย`;
  } catch (e) {
    // การเตือนล้มต้องไม่ทำให้เปิดใบไม่ได้ แต่ต้องเห็นใน log เสมอ
    console.error('[so] ตรวจทะเบียนพนักงานขายไม่สำเร็จ:', e.message);
    return null;
  }
}

/**
 * เตือนเมื่อใบนี้ทำให้ลูกค้าเกินวงเงินเครดิต
 *
 * WINSpeed เตือนสองจุด ("Sale Order Confirm Over Approve Credit AR" ตอนบันทึกใบส่งของ
 * และ "Sale Exceed Receiptable Credit Term" ตอนออกใบแจ้งหนี้) แต่ยอมให้บันทึกต่อได้
 * เราเตือนตั้งแต่ตอนจองเพื่อให้รู้เร็วกว่า และไม่บล็อกเหมือนกัน
 *
 * **เตือนเฉพาะเมื่อมีการกำหนดวงเงินไว้จริง**
 *   สำรวจเมื่อ 20/08/2569: dbo.EMCust.CreditAmnt = 0 ทั้ง 823 ราย ·
 *   วงเงินระดับกลุ่มใน EMCustGroup เป็น NULL ทุกกลุ่ม ·
 *   dbo.SOCreditApprov (วงเงินอนุมัติ) และ dbo.EMCustTempCreditDT (วงเงินชั่วคราว) ว่างเปล่า
 *   แปลว่าทั้งระบบยังไม่มีใครตั้งวงเงิน คำเตือนของ WINSpeed จึงขึ้นกับทุกใบของทุกราย
 *   ซึ่งเป็นเสียงรบกวน ไม่ใช่สัญญาณ
 *
 *   เจ้าของระบบสั่งไว้ว่า "ถ้ายังไม่มีการกำหนด Limit ไม่ต้องเตือน" — โค้ดนี้จึงเงียบสนิท
 *   จนกว่าจะมีคนตั้ง CreditAmnt ให้ลูกค้ารายใดรายหนึ่ง แล้วจึงเริ่มทำงานเองทันที
 */
async function creditWarning(custId, orderAmount) {
  try {
    const res = await checkCustomerCreditAndAging(custId, orderAmount);
    return res.warnings.length > 0 ? res.warnings.join(' · ') : null;
  } catch (e) {
    console.error('[so] ตรวจวงเงินเครดิตไม่สำเร็จ:', e.message);
    return null;
  }
}

/**
 * UAT 2026-10-09 (QT-05): a bill made from a quotation marked the quotation CONVERTED whatever state it was in; the
 * "accepted, and only once" rule lived only in the browser. The quotation must be accepted (WinSpeed has its QC), not
 * converted yet, for the same customer, and visible to the person saving.
 */
async function assertQuoteConvertible(tx, req, convertFromQuoteId, custId) {
  const quoteId = Number(convertFromQuoteId);
  if (!Number.isInteger(quoteId) || quoteId === 0) return;
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
  if (quoteId > 0) {
    const q = (await tx.request().input('id', sql.Int, quoteId)
      .query(`SELECT Id, QuoteNo, Status, CustId, SalesUserId, ValidUntil,
                     CASE WHEN ValidUntil < CAST(DATEADD(hour, 7, GETUTCDATE()) AS DATE) THEN 1 ELSE 0 END AS PastValidity
              FROM wf.Quotation WITH (UPDLOCK, HOLDLOCK) WHERE Id = @id`)).recordset?.[0];
    if (!q || !inScope(await getVisibleScope(req.user), { userId: q.SalesUserId })) fail(404, 'ไม่พบใบเสนอราคา');
    if (q.Status === 'CONVERTED') fail(409, `ใบเสนอราคา ${q.QuoteNo} แปลงเป็น SO แล้ว`);
    if (q.Status !== 'ACCEPTED') fail(409, `ใบเสนอราคา ${q.QuoteNo} ต้องยืนยันก่อนจึงจะแปลงเป็น SO ได้`);
    if (Number(q.PastValidity)) fail(409, `ใบเสนอราคา ${q.QuoteNo} หมดอายุแล้ว กรุณาต่ออายุก่อนแปลงเป็น SO`);
    if (String(q.CustId).trim() !== String(custId).trim()) fail(400, `ลูกค้าในบิลไม่ตรงกับใบเสนอราคา ${q.QuoteNo}`);
    return;
  }
  // a quotation keyed in WinSpeed: it needs its QC and must not have been converted already
  const n = (await tx.request().input('soid', sql.Int, Math.abs(quoteId)).query(`
    SELECT TOP 1 qu.DocuNo, CAST(qu.CustID AS NVARCHAR(20)) AS CustId,
      (SELECT TOP 1 1 FROM dbo.SOHD qc WITH (NOLOCK)
        WHERE qc.DocuType = '113' AND qc.RefNo = qu.DocuNo AND ISNULL(qc.DocuStatus, 'N') <> 'C') AS HasQc,
      (SELECT TOP 1 w.Status FROM wf.Quotation w WITH (UPDLOCK, HOLDLOCK)
        WHERE w.WinspeedQuoteSOID = qu.SOID OR w.QuoteNo = qu.DocuNo) AS AppStatus
    FROM dbo.SOHD qu WITH (NOLOCK)
    WHERE qu.DocuType = '102' AND qu.SOID = @soid`)).recordset?.[0];
  if (!n) fail(404, 'ไม่พบใบเสนอราคา');
  if (n.AppStatus === 'CONVERTED') fail(409, `ใบเสนอราคา ${n.DocuNo} แปลงเป็น SO แล้ว`);
  if (!n.HasQc) fail(409, `WINSpeed ยังไม่มีเอกสารยืนยันใบเสนอราคา (QC) ของ ${n.DocuNo}`);
  if (String(n.CustId).trim() !== String(custId).trim()) fail(400, `ลูกค้าในบิลไม่ตรงกับใบเสนอราคา ${n.DocuNo}`);
}
router.assertQuoteConvertibleForTest = assertQuoteConvertible;

/**
 * Synchronizes a trip's truck plate / truck type across its draft header and sibling
 * non-control-ticket draft bills (including their reserved WinSpeed 103 documents).
 */
async function syncTripTruckToSiblingDrafts(tx, { tripId, truckPlate, truckTypeId, excludeSoId, user }) {
  const tid = Number(tripId);
  if (!Number.isInteger(tid) || tid <= 0) return;
  const trimmedPlate = String(truckPlate || '').trim();
  const basePlate = trimmedPlate ? stripCutTicketSuffix(trimmedPlate) : '';
  const cleanPlate = basePlate && !isPlaceholderPlate(basePlate)
    ? basePlate
    : null;
  const cleanTypeId = truckTypeId ? String(truckTypeId).trim() : null;
  if (!cleanPlate && !cleanTypeId) return;

  const tripRow = (await tx.request().input('tid', sql.Int, tid).query(`
    SELECT TripId, Status, TransRegistration, TruckTypeId, TruckCapacityTon
    FROM wf.SalesTrip WITH (UPDLOCK, HOLDLOCK)
    WHERE TripId = @tid
  `)).recordset?.[0];
  if (!tripRow || tripRow.Status !== 'DRAFT') return;

  const nextPlate = cleanPlate || tripRow.TransRegistration || null;
  let nextTypeId = tripRow.TruckTypeId || null;
  let nextCap = tripRow.TruckCapacityTon || null;
  if (cleanTypeId && cleanTypeId !== String(tripRow.TruckTypeId || '')) {
    const tRow = (await tx.request().input('typeId', sql.NVarChar(50), cleanTypeId).query(`
      SELECT Id, MaxWeightMain, MaxWeightTrailer FROM wf.TruckType WHERE Id = @typeId AND IsActive = 1
    `)).recordset?.[0];
    if (tRow) {
      nextTypeId = tRow.Id;
      nextCap = Number(tRow.MaxWeightMain || 0) + Number(tRow.MaxWeightTrailer || 0);
    }
  }

  const syncStamp = resolveTraceStamp(user);
  const tripChanged = String(nextPlate || '') !== String(tripRow.TransRegistration || '')
    || String(nextTypeId || '') !== String(tripRow.TruckTypeId || '');
  if (tripChanged) {
    await tx.request()
      .input('tid', sql.Int, tid)
      .input('plate', sql.NVarChar(50), nextPlate)
      .input('typeId', sql.NVarChar(50), nextTypeId)
      .input('cap', sql.Decimal(18, 2), nextCap)
      .input('updatedBy', sql.Int, syncStamp.userId)
      .input('updatedActor', sql.Int, syncStamp.actorUserId)
      .query(`
        UPDATE wf.SalesTrip
        SET TransRegistration = @plate,
            TruckTypeId = @typeId,
            TruckCapacityTon = @cap,
            WarehouseAckAt = NULL,
            WarehouseAckBy = NULL,
            DocumentRevision = DocumentRevision + 1,
            UpdatedBy = @updatedBy,
            UpdatedActorUserId = @updatedActor,
            UpdatedAt = GETUTCDATE()
        WHERE TripId = @tid
      `);
  }

  if (!nextPlate) return;
  const has292 = await checkMigration292(txQueryFn(tx));
  const siblings = (await tx.request()
    .input('tid', sql.Int, tid)
    .input('excl', sql.Int, Number(excludeSoId) || 0)
    .input('plate', sql.NVarChar(100), nextPlate)
    .query(`
      SELECT Id, WfRef, DeliveryDate, CustId, TruckPlate${has292 ? ', ReservedSOID' : ''}
      FROM wf.SalesOrder WITH (UPDLOCK, HOLDLOCK)
      WHERE TripId = @tid AND Id <> @excl AND Status = 'DRAFT'
        AND ISNULL(NoTruckRequired, 0) = 0 AND SoPrefix <> 'AI'
        AND ${notControlTicketPlateSql('TruckPlate')}
    `)).recordset || [];

  for (const sib of siblings) {
    const sibLines = (await tx.request().input('sid', sql.Int, sib.Id).query(`
      SELECT IsGiveaway, IsCouponDrawn, CouponReservationId, RefCouponDocuNo, IsControlTicketDrawn, RefControlTicketNo
      FROM wf.SalesOrderLine WITH (NOLOCK) WHERE SoId = @sid
    `)).recordset || [];
    const sibPlate = formatPlateForBillLines(nextPlate, sibLines, 30);
    if (String(sib.TruckPlate || '') === String(sibPlate || '')) continue;
    await tx.request()
      .input('id', sql.Int, sib.Id)
      .input('plate', sql.NVarChar(100), sibPlate)
      .input('updatedBy', sql.Int, syncStamp.userId)
      .input('updatedActor', sql.Int, syncStamp.actorUserId)
      .query(`UPDATE wf.SalesOrder SET TruckPlate = @plate, UpdatedBy = @updatedBy, UpdatedActorUserId = @updatedActor, UpdatedAt = GETUTCDATE() WHERE Id = @id`);
    if (has292 && sib.ReservedSOID) {
      await syncDraftNative103(tx, {
        soId: sib.Id,
        wfRef: sib.WfRef,
        deliveryDate: sib.DeliveryDate,
        custId: sib.CustId,
        user,
        isCreate: false,
      });
    }
  }
}

router.post('/', requireCapability('so.create'), async (req, res) => {
  try {
    const orders = Array.isArray(req.body) ? req.body : [req.body];
    if (orders.length === 0) return res.status(400).json({ message: 'ไม่มีข้อมูลคำสั่งซื้อ' });
    if(orders.some(o=>!o||typeof o!=='object'||Array.isArray(o)))return res.status(400).json({message:'ข้อมูลบิลไม่ถูกต้อง'});
    if(orders.slice(1).some(o=>o.tripSetup!==undefined))return res.status(400).json({message:'ระบุข้อมูลเที่ยวใหม่เฉพาะบิลแรก'});
    const receipts=require('../services/draft-creation-receipt'),creationProof=receipts.request(orders,req.user);
    const previousCreation=await receipts.read(wfQuery,creationProof,req.user);if(previousCreation)return res.json(previousCreation);
    const createScope=await getVisibleScope(req.user);
    for(const order of orders){const owner=resolveSalesOwner(req,order.salesUserId);if(!inScope(createScope,{userId:owner.salesUserId}))throw Object.assign(Error('ผู้ขายอยู่นอกสายงานที่มีสิทธิ์'),{status:403});}

    for (const order of orders) {
      validateBookingNotes(order);
      if (!order.custId || !order.lines?.length) return res.status(400).json({ message: 'custId และ lines จำเป็น' });
      if (!['I', 'K', 'AI'].includes(order.soPrefix)) return res.status(400).json({ message: 'soPrefix ต้องเป็น I / K / AI' });
      const splitErr = validateCompartmentSplit(order.lines, Boolean(order.splitSpecified));
      if (splitErr) return res.status(400).json({ message: splitErr });
    }

    // Owner, 22 Nov 2026: Rebate ticket lines (price 0) need the permission, the Pool and enough usable tickets per goods.
    for(const order of orders)await assertCustomerWithinWriteScope(req.user,order.custId,wfQuery,createScope);
    {
      const ticketLinesByCustomer = new Map();
      for (const order of orders) ticketLinesByCustomer.set(order.custId, [...(ticketLinesByCustomer.get(order.custId) || []), ...(order.lines || [])]);
      for (const [cid, custLines] of ticketLinesByCustomer)
        await require('../services/rebate-ticket-lines').validateDraftTicketLines(require('../services/rebate-sql').defaultRebateQuery,
          { user: req.user, custId: cid, lines: custLines });
    }

    // Check credit limit and aging strict rule before transaction
    const custTotals = new Map();
    for (const order of orders) {
      if (!order.custId) continue;
      const cAmt = (order.lines || []).reduce((sum, l) => sum + (Number(l.qtyTon || 0) * Number(l.pricePerTon || 0)), 0);
      custTotals.set(order.custId, (custTotals.get(order.custId) || 0) + cAmt);
    }
    const customerCreditResults = new Map();
    for (const [cid, amt] of custTotals) {
      const evalRes = await checkCustomerCreditAndAging(cid, amt);
      if (evalRes.blocked) {
        const err = new Error(evalRes.blockReasons.join(' · '));
        err.status = 400;
        err.code = 'CREDIT_RULE_BLOCKED';
        throw err;
      }
      customerCreditResults.set(cid, evalRes);
    }

    const createdIds = [];
    const createdRefs = [];
    const createdReservedSoids = [];
    const salesOwnerIds = new Set();
    const creditChecks = [];
    let anyNeedsApproval = false;
    let createdTrip=null;
    let replayedCreation=null;

    await wfTransaction(async tx => {
      replayedCreation=await receipts.lockAndRead(txQueryFn(tx),creationProof,req.user);if(replayedCreation)return;
      const writeScope=await getVisibleScope(req.user,txQueryFn(tx));
      for(const order of orders){const owner=resolveSalesOwner(req,order.salesUserId);if(!inScope(writeScope,{userId:owner.salesUserId}))throw Object.assign(Error('สิทธิ์ของผู้ขายเปลี่ยนแล้ว กรุณาโหลดใหม่'),{status:403});}
      for(const order of orders)await assertCustomerWithinWriteScope(req.user,order.custId,txQueryFn(tx),writeScope);
      if(orders[0].tripSetup!==undefined)createdTrip=await require('../services/draft-trip-create').createDraftTrip(tx,req.user,orders,orders[0].tripSetup);
      // Take the trip membership lock before any bill is written (lowest trip first), so a
      // trip being deleted at the same moment cannot end up with a new bill.
      const tripsToJoin = [...new Set(orders.map(o => o.tripId).filter(v => v != null && v !== '' && v !== 0 && v !== '0').map(v => Number(v)))]
        .sort((a, b) => a - b);
      for (const tripToJoin of tripsToJoin) await require('../services/trip-membership-lock').lockTripForMembership(tx, tripToJoin,req.user);
      for (const order of orders) {
        let { soPrefix, custId, custName, controlTicketNo, deliveryDate, requestedAt, isOwnTruck, noTruckRequired, pSling, remark, lines, salesUserId: impersonatedId, rebateDiscountAmt, convertFromQuoteId, creditDays, truckRemark, billRemark, transpId, loadInOrder } = order;
        const truckPlate = order.truckPlate || null;

        // R6-1: Sanitize client-supplied lines by stripping private internal markers
        stripPrivateLineFields(lines);
        await classifyAndAuthorizeGiveawayLines(req, txQueryFn(tx), lines);
        if (convertFromQuoteId) await assertQuoteConvertible(tx, req, convertFromQuoteId, custId);

        const promoResolved = resolvePromoZeroControlTicket({
          isPromoZeroControlTicket: order.isPromoZeroControlTicket,
          soPrefix,
          truckPlate,
          lines,
        });
        const isPromoZeroValidated = promoResolved.isPromoZeroControlTicket;
        assertMixedBillForFertilizerGiveaway(lines, isPromoZeroValidated);
        const rawTruckInput = String(truckPlate || '').trim();
        const isControlTicket = Boolean(order.isControlTicket || isControlTicketPlate(rawTruckInput) || soPrefix === 'AI' || isPromoZeroValidated);
        if (isControlTicket && !isPromoZeroValidated && !hasPermission(req.user, 'so.control-ticket')) {
          throw Object.assign(new Error('Role ของท่านไม่มีสิทธิ์จำหน่ายตั๋วคุม (อนุญาตเฉพาะ Counter Sale และผู้มีสิทธิ์เท่านั้น)'), { status: 403 });
        }

        // Validate and lock all coupon reservations for this order before pricing and line generation
        // the person saving made the reservations in the coupon picker; when the counter keys a bill for a
        // salesperson, that salesperson's own reservations count too (UAT batch 5, SO-11)
        const actor = {
          userId: req.user?.sub || req.user?.id,
          altUserIds: impersonatedId ? [Number(impersonatedId)] : [],
          role: req.user?.role,
          principal: req.user
        };
        const validatedLineIndexes = await validateAndLockCouponReservations(tx, lines, custId, null, actor, soPrefix);

        // Evaluate line prices against authoritative server master (dbo.EMSetPriceDT / HD)
        let orderNeedsApproval = false;
        let lineEvaluations = [];
        const discountLimits = await readDiscountLimits();
        for (let lIdx = 0; lIdx < lines.length; lIdx++) {
          const l = lines[lIdx];
          const isCouponValidated = validatedLineIndexes instanceof Set && validatedLineIndexes.has(lIdx);
          const evalResult = await evaluateLinePrice(l, custId, deliveryDate || null, {
            isCouponValidated,
            discountLimits,
            isRebateTicketValidated: Boolean(l.isRebateTicket),
            isPromoZeroControlTicketValidated: isPromoZeroValidated,
          });
          lineEvaluations.push(evalResult);
          if (evalResult.requiresApproval) {
            orderNeedsApproval = true;
            anyNeedsApproval = true;
          }
        }
        // Owner, 18 Nov 2026: prices move in steps of 100 baht, and a discount beyond the maximum cannot be saved.
        const priceRule = priceRuleError(lineEvaluations, discountLimits);
        if (priceRule) throw priceRule;

        ({ lines, paired: lineEvaluations } = sortOrderLinesWithBuckets(lines, lineEvaluations));

        // Generate a native-compatible reference above all used suffixes.
        const effectiveCreateRebate = normalizeRebateDiscount(req, rebateDiscountAmt);
        const queryTx = txQueryFn(tx);
        await assertPriceBookLinesSellable({ lines, asOfDate: deliveryDate || null, queryFn: queryTx });
        await assertPricesAboveCost({
          lines,
          asOfDate: deliveryDate || null,
          rebateDiscountAmt: effectiveCreateRebate,
          queryFn: queryTx,
          isPromoZeroControlTicketValidated: isPromoZeroValidated,
        });

        const wfRef = await allocateWorkflowRef(tx, soPrefix);

        const soReq = tx.request();
        soReq.input('wfRef',            sql.NVarChar(30),  String(wfRef));
        soReq.input('soPrefix',         sql.NVarChar(5),   String(soPrefix));
        soReq.input('custId',           sql.NVarChar(20),  String(custId));
        soReq.input('custName',         sql.NVarChar(200), custName ? String(custName) : '');
        let effectiveTruckPlate = isPromoZeroValidated
          ? promoResolved.truckPlate
          : isControlTicket
            ? (isControlTicketPlate(rawTruckInput) ? rawTruckInput.slice(0, 100) : 'ตั๋วคุม')
            : (!isPlaceholderPlate(rawTruckInput) ? rawTruckInput || null : null);
        const effectiveNoTruckRequired = isControlTicket ? 1 : toBit(noTruckRequired);
      assertMixedBillForFertilizerGiveaway(lines, isPromoZeroValidated);
        if (!isControlTicket && !effectiveNoTruckRequired && !effectiveTruckPlate && order.tripId) {
          const tripPlateRow = (await tx.request().input('tid', sql.Int, Number(order.tripId)).query(`
            SELECT TransRegistration FROM wf.SalesTrip WHERE TripId = @tid AND Status = 'DRAFT'
          `)).recordset?.[0];
          if (tripPlateRow?.TransRegistration) {
            effectiveTruckPlate = String(tripPlateRow.TransRegistration).trim() || null;
          }
        }
        if (!isControlTicket && effectiveTruckPlate) {
          effectiveTruckPlate = formatPlateForBillLines(effectiveTruckPlate, lines, 30);
        }

        soReq.input('truckPlate',       sql.NVarChar(100), effectiveTruckPlate);
        soReq.input('controlTicketNo',  sql.NVarChar(20),  controlTicketNo ? String(controlTicketNo) : null);
        soReq.input('deliveryDate',     sql.Date,          deliveryDate ? new Date(deliveryDate) : null);
        soReq.input('requestedAt',      sql.DateTime2,     toSqlDateTime(requestedAt));
        soReq.input('isOwnTruck',       sql.Bit,           toBit(isOwnTruck));
        soReq.input('noTruckRequired',  sql.Bit,           effectiveNoTruckRequired);
        soReq.input('pSling',           sql.Bit,           toBit(pSling));
        soReq.input('remark',           sql.NVarChar(500), remark || null);
        soReq.input('rebateDiscountAmt', sql.Decimal(12,2), normalizeRebateDiscount(req, rebateDiscountAmt));
        const { salesUserId: actualSalesUserId, enteredByUserId } = resolveSalesOwner(req, impersonatedId);
        const createStamp = resolveTraceStamp(req.user);
        const enteredActorUserId = resolveActorIfDifferent(enteredByUserId, createStamp.actorUserId ?? createStamp.userId);
        const attribution = await resolveSalesAttribution(queryTx, {
          custId,
          req,
          explicitSalesUserId: actualSalesUserId,
        });
        const resolvedSalesUserId = attribution.salesUserId ?? actualSalesUserId;
        soReq.input('salesUserId',        sql.Int,           resolvedSalesUserId);
        soReq.input('enteredByUserId',    sql.Int,           enteredByUserId);
        soReq.input('enteredActorUserId', sql.Int,           enteredActorUserId);
        salesOwnerIds.add(resolvedSalesUserId);

        // R11 U-7/U-8: ของแถมต้องไม่เกินโควต้าของภาคผู้ขาย (นับรวมบิลร่างอื่นที่ยังไม่ยืนยัน) + per-GoodId lock
        const createGwGoodIds = (lines || []).filter(l => l.isGiveaway && (l.goodId || l.GoodId)).map(l => String(l.goodId || l.GoodId));
        if (createGwGoodIds.length > 0) {
          await require('../services/giveaway-quota').acquireGiveawayLocksTx(txQueryFn(tx), { goodIds: createGwGoodIds });
        }
        const quota = await checkGiveawayQuota({ queryFn: txQueryFn(tx), salesUserId: resolvedSalesUserId, lines });
        if (!quota.ok) {
          const p = quota.problems[0] || {};
          throw Object.assign(new Error(quotaErrorMessage(quota.problems)), {
            status: 400,
            code: p.reason === 'CENTRAL_STOCK_INSUFFICIENT' ? 'GIVEAWAY_CENTRAL_STOCK_INSUFFICIENT' : 'GIVEAWAY_OVER_QUOTA',
            canBorrow: Boolean(p.canBorrow),
            problems: quota.problems,
          });
        }
        // ยอดของใบนี้ ใช้ตรวจวงเงินเครดิตหลัง commit — ของแถมไม่นับเป็นยอดขาย
        creditChecks.push({
          custId,
          amount: (lines || []).reduce(
            (sum, l) => sum + (l.isGiveaway ? 0 : Number(l.qtyTon || 0) * Number(l.pricePerTon || 0)), 0),
        });
        soReq.input('creditDays',       sql.Int,           parseNullableAgingInput(creditDays) ?? 30);
        const pricingFingerprint = calculatePricingFingerprint(lines);
        soReq.input('truckRemark',      sql.NVarChar(500), truckRemark || null);
        soReq.input('billRemark',       sql.NVarChar(500), billRemark || null);
        soReq.input('transpId',         sql.Int,           transpId || null);
        soReq.input('tripId',           sql.Int,           order.tripId ? Number(order.tripId) : null);
        soReq.input('requiresPriceApproval', sql.Bit,      orderNeedsApproval ? 1 : 0);
        soReq.input('priceApprovalStatus', sql.VarChar(20), orderNeedsApproval ? 'PENDING' : 'NONE');
        soReq.input('documentRevision', sql.Int,           1);
        soReq.input('pricingFingerprint', sql.VarChar(64), pricingFingerprint);
        const hasPromoZeroDraftCol = await hasColumn(queryTx, 'wf.SalesOrder', 'IsPromoZeroControlTicket');
        const hasAttrDraftCols = await hasAttributionColumns(queryTx, 'wf.SalesOrder');
        soReq.input('splitSpecified',   sql.Bit,           order.splitSpecified ? 1 : 0);
        if (hasPromoZeroDraftCol) {
          soReq.input('isPromoZeroControlTicket', sql.Bit, isPromoZeroValidated ? 1 : 0);
        }
        if (hasAttrDraftCols) {
          soReq.input('customerPrimaryEmpId',       sql.Int,          attribution.customerPrimaryEmpId ?? null);
          soReq.input('customerPrimarySalesUserId', sql.Int,          attribution.customerPrimarySalesUserId ?? null);
          soReq.input('resolvedEmpId',              sql.Int,          attribution.resolvedEmpId ?? null);
          soReq.input('empIdSource',                sql.NVarChar(40), attribution.empIdSource ?? null);
        }

        const soR = await soReq.query(`
          INSERT INTO wf.SalesOrder
            (WfRef, SoPrefix, CustId, CustName, TruckPlate, ControlTicketNo, DeliveryDate, RequestedAt, IsOwnTruck, NoTruckRequired, PSling, Remark, SalesUserId, EnteredByUserId, EnteredActorUserId, RebateDiscountAmt, Status, CreditDays, TruckRemark, BillRemark, TranspId, TripId, RequiresPriceApproval, PriceApprovalStatus, DocumentRevision, PricingFingerprint, SplitSpecified${hasPromoZeroDraftCol ? ', IsPromoZeroControlTicket' : ''}${hasAttrDraftCols ? ', CustomerPrimaryEmpId, CustomerPrimarySalesUserId, ResolvedEmpId, EmpIdSource' : ''})
            OUTPUT inserted.Id
          VALUES (@wfRef, @soPrefix, @custId, @custName, @truckPlate, @controlTicketNo, @deliveryDate, @requestedAt, @isOwnTruck, @noTruckRequired, @pSling, @remark, @salesUserId, @enteredByUserId, @enteredActorUserId, @rebateDiscountAmt, 'DRAFT', @creditDays, @truckRemark, @billRemark, @transpId, @tripId, @requiresPriceApproval, @priceApprovalStatus, @documentRevision, @pricingFingerprint, @splitSpecified${hasPromoZeroDraftCol ? ', @isPromoZeroControlTicket' : ''}${hasAttrDraftCols ? ', @customerPrimaryEmpId, @customerPrimarySalesUserId, @resolvedEmpId, @empIdSource' : ''})
        `);
        const soId = soR.recordset[0].Id;
        createdIds.push(soId);
        createdRefs.push(wfRef);
        await logSalesAttribution(queryTx, {
          entityType: 'SO_DRAFT',
          eventType: 'CREATE',
          salesOrderId: soId,
          docuNo: wfRef,
          docuType: 0,
          custId,
          customerPrimaryEmpId: attribution.customerPrimaryEmpId,
          customerPrimarySalesUserId: attribution.customerPrimarySalesUserId,
          resolvedEmpId: attribution.resolvedEmpId,
          resolvedDeptId: attribution.resolvedDeptId,
          resolvedSalesUserId,
          effectiveUserId: attribution.effectiveUserId ?? enteredByUserId,
          actorUserId: attribution.actorUserId ?? enteredActorUserId,
          empIdSource: attribution.empIdSource,
        });

        // Record below-announced price approval requests
        const createEscSettings = orderNeedsApproval ? await readApprovalEscalationSettings() : null;
        const createExecPositions = createEscSettings?.executivePositions?.length
          ? createEscSettings.executivePositions.join(',')
          : 'EXEC-SALE,EXEC';
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i];
          const ev = lineEvaluations[i];
          if (ev && ev.requiresApproval) {
            const tier = ev.approvalTier === 'EXECUTIVE' ? 'EXECUTIVE' : 'MANAGER';
            await createPriceApprovalRequest(tx, {
              soId,
              wfRef,
              custId,
              custName,
              goodId: l.goodId,
              goodCode: l.goodCode,
              goodName: l.goodName,
              qtyTon: l.qtyTon,
              announcedPrice: ev.announcedPrice || 0,
              requestedPrice: ev.requestedPrice || 0,
              priceDeviationPerTon: ev.deviationPerTon || 0,
              totalDeviationAmt: ev.totalDeviation || 0,
              priceSource: ev.priceSource || 'NONE',
              documentRevision: 1,
              requestedBy: req.user.sub,
              reasonText: ev.reason,
              approvalTier: tier,
              requiredPositions: tier === 'EXECUTIVE' ? createExecPositions : null,
              missingCostFlag: Boolean(ev.missingCostFlag),
            });
          }
        }

        if (convertFromQuoteId) {
          const quoteId = Number(convertFromQuoteId);
          if (Number.isInteger(quoteId) && quoteId > 0) {
            await tx.request()
              .input('quoteId', sql.Int, quoteId)
              .input('soId', sql.Int, soId)
              .input('updatedBy', sql.Int, createStamp.userId)
              .input('updatedActor', sql.Int, createStamp.actorUserId)
              .query(`UPDATE wf.Quotation SET Status='CONVERTED', ConvertedSoId=@soId, UpdatedBy=@updatedBy, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE() WHERE Id=@quoteId AND Status='ACCEPTED'`);
          } else if (Number.isInteger(quoteId) && quoteId < 0) {
            const nativeQuoteSoid = Math.abs(quoteId);
            const nativeQuote = (await tx.request()
              .input('soid', sql.Int, nativeQuoteSoid)
              .query(`
                SELECT TOP 1
                  CAST(qu.SOID AS INT) AS QuoteSOID,
                  qu.DocuNo AS QuoteNo,
                  CAST(qu.CustID AS NVARCHAR(20)) AS CustId,
                  qu.CustName,
                  CAST(qu.ExpireDate AS DATE) AS ValidUntil,
                  qu.Remark,
                  CAST(qc.SOID AS INT) AS ConfirmSOID,
                  qc.DocuNo AS ConfirmNo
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
              `)).recordset?.[0];
            if (nativeQuote) {
              const existingQuote = (await tx.request()
                .input('quoteSoid', sql.Int, nativeQuote.QuoteSOID)
                .input('quoteNo', sql.NVarChar(30), nativeQuote.QuoteNo)
                .query(`SELECT TOP 1 Id FROM wf.Quotation WHERE WinspeedQuoteSOID=@quoteSoid OR QuoteNo=@quoteNo`)).recordset?.[0];
              if (existingQuote) {
                await tx.request()
                  .input('quoteId', sql.Int, existingQuote.Id)
                  .input('soId', sql.Int, soId)
                  .input('quoteSoid', sql.Int, nativeQuote.QuoteSOID)
                  .input('quoteNo', sql.NVarChar(30), nativeQuote.QuoteNo)
                  .input('confirmSoid', sql.Int, nativeQuote.ConfirmSOID || null)
                  .input('confirmNo', sql.NVarChar(30), nativeQuote.ConfirmNo || null)
                  .input('updatedBy', sql.Int, createStamp.userId)
                  .input('updatedActor', sql.Int, createStamp.actorUserId)
                  .query(`
                    UPDATE wf.Quotation
                    SET Status='CONVERTED',
                        ConvertedSoId=@soId,
                        WinspeedQuoteSOID=COALESCE(WinspeedQuoteSOID, @quoteSoid),
                        WinspeedQuoteNo=COALESCE(WinspeedQuoteNo, @quoteNo),
                        WinspeedQuoteSyncedAt=COALESCE(WinspeedQuoteSyncedAt, SYSUTCDATETIME()),
                        WinspeedConfirmSOID=COALESCE(WinspeedConfirmSOID, @confirmSoid),
                        WinspeedConfirmNo=COALESCE(WinspeedConfirmNo, @confirmNo),
                        WinspeedConfirmSyncedAt=COALESCE(WinspeedConfirmSyncedAt, SYSUTCDATETIME()),
                        UpdatedBy=@updatedBy,
                        UpdatedActorUserId=@updatedActor,
                        UpdatedAt=GETUTCDATE()
                    WHERE Id=@quoteId
                  `);
              } else {
                await tx.request()
                  .input('quoteNo', sql.NVarChar(30), nativeQuote.QuoteNo)
                  .input('custIdQ', sql.NVarChar(20), nativeQuote.CustId || custId)
                  .input('custNameQ', sql.NVarChar(200), nativeQuote.CustName || custName || '')
                  .input('validUntil', sql.Date, nativeQuote.ValidUntil || null)
                  .input('remarkQ', sql.NVarChar(500), nativeQuote.Remark || remark || null)
                  .input('salesUserIdQ', sql.Int, actualSalesUserId)
                  .input('enteredByQ', sql.Int, enteredByUserId)
                  .input('enteredActorQ', sql.Int, enteredActorUserId)
                  .input('soId', sql.Int, soId)
                  .input('quoteSoid', sql.Int, nativeQuote.QuoteSOID)
                  .input('confirmSoid', sql.Int, nativeQuote.ConfirmSOID || null)
                  .input('confirmNo', sql.NVarChar(30), nativeQuote.ConfirmNo || null)
                  .query(`
                    INSERT INTO wf.Quotation (
                      QuoteNo, CustId, CustName, ValidUntil, Remark, SalesUserId, EnteredByUserId, EnteredActorUserId, Status, ConvertedSoId,
                      WinspeedQuoteSOID, WinspeedQuoteNo, WinspeedQuoteSyncedAt,
                      WinspeedConfirmSOID, WinspeedConfirmNo, WinspeedConfirmSyncedAt
                    )
                    VALUES (
                      @quoteNo, @custIdQ, @custNameQ, @validUntil, @remarkQ, @salesUserIdQ, @enteredByQ, @enteredActorQ, 'CONVERTED', @soId,
                      @quoteSoid, @quoteNo, SYSUTCDATETIME(),
                      @confirmSoid, @confirmNo, CASE WHEN @confirmSoid IS NULL THEN NULL ELSE SYSUTCDATETIME() END
                    )
                  `);
              }
            }
          }
        }

        const hasGiveawayApproval = await hasGiveawayApprovalColumns();
        const tripLoadInOrder = Boolean(loadInOrder);
        let saleSeq = 0;

        for (let i = 0; i < lines.length; i++) {
          const l = lines[i];

          // R9-2: Derive NET floor server-side from active price list; ignore client value
          let derivedNetPrice = null;
          const isCouponOrGiveaway = Boolean(l.isGiveaway || l.isCouponDrawn || l.couponReservationId || l.refCouponDocuNo || l.isControlTicketDrawn || l.refControlTicketNo || l.isRebateTicket);
          if (!isCouponOrGiveaway) {
            try {
              const auth = await resolveAuthoritativePrice({
                custId: custId,
                goodId: l.goodId,
                goodCode: l.goodCode,
                asOfDate: deliveryDate ? String(deliveryDate).slice(0, 10) : null
              });
              if (auth && auth.hasAnnouncedPrice && auth.announcedPrice > 0) {
                derivedNetPrice = Number(auth.announcedPrice);
              }
            } catch (err) {
              if (err.code === 'AMBIGUOUS_CUSTOMER_ID') throw err;
              console.warn('[deriveNetPrice:create] Failed to resolve authoritative price:', err.message);
            }
          }

          let lineGoodCode = l.goodCode ? String(l.goodCode) : '';
          if (!lineGoodCode && l.couponReservationId && l.goodId) {
            try {
              const gRow = (await tx.request().input('gid', sql.NVarChar(20), String(l.goodId)).query('SELECT TOP 1 GoodCode FROM dbo.EMGood WHERE GoodID = @gid')).recordset?.[0];
              if (gRow?.GoodCode) lineGoodCode = gRow.GoodCode;
            } catch { /* non-fatal */ }
          }

          // U-5 + Migration 323:
          // - Fertilizer giveaways (GoodGroupID 1003/1004) store decimal QtyTon, computed QtyBag,
          //   real MasterQty/ChildQty, and LoadSequence.
          // - Promo (1005) / bag (1000) giveaways keep QtyTon=0, MasterQty=0, ChildQty=0, QtyBag=pieces.
          const isGw = Boolean(l.isGiveaway);
          const isFertGw = isGw && (
            Boolean(l._isFertilizerGiveaway || l.isFertilizerGiveaway) ||
            isFertilizerGiveawayGroup(l._serverGoodGroupId ?? l.goodGroupId ?? l.GoodGroupId)
          );
          const gwQty = isGw
            ? resolveGiveawayQuantities(l, {
                found: l._serverGoodGroupId !== undefined,
                isFertilizerGood: isFertGw,
                goodGroupId: l._serverGoodGroupId ?? l.goodGroupId ?? l.GoodGroupId ?? null,
              })
            : null;
          const lineSeq = ((isGw && !isFertGw) || !tripLoadInOrder)
            ? null
            : (Number(l.loadSequence) > 0 ? Number(l.loadSequence) : ++saleSeq);
          const lineQtyTon = isGw ? gwQty.qtyTon : Number(l.qtyTon);
          const lineQtyBag = isGw ? gwQty.qtyBag : (Number(l.qtyBag) || Math.round(Number(l.qtyTon) * 20));
          const lineMasterQty = (isGw && !isFertGw) ? 0 : (l.masterQty === undefined || l.masterQty === null ? lineQtyTon : Number(l.masterQty));
          const lineChildQty = (isGw && !isFertGw) ? 0 : (l.childQty === undefined || l.childQty === null ? 0 : Number(l.childQty));

          const lr = tx.request();
          lr.input('soId',                 sql.Int,           soId);
          lr.input('lineNum',              sql.Int,           i + 1);
          lr.input('goodId',               sql.NVarChar(20),  String(l.goodId));
          lr.input('goodName',             sql.NVarChar(200), l.goodName ? String(l.goodName) : '');
          lr.input('goodCode',             sql.NVarChar(50),  lineGoodCode);
          lr.input('qtyTon',               sql.Decimal(12,3), lineQtyTon);
          lr.input('qtyBag',               sql.Int,           lineQtyBag);
          lr.input('masterQty',            sql.Decimal(12,3), lineMasterQty);
          lr.input('childQty',             sql.Decimal(12,3), lineChildQty);
          const boundNetPrice = derivedNetPrice !== null && derivedNetPrice !== undefined ? derivedNetPrice : 0;
          lr.input('pricePerTon',          sql.Decimal(12,2), isGw ? 0 : Number(l.pricePerTon));
          lr.input('netPricePerTon',       sql.Decimal(12,2), isGw ? 0 : boundNetPrice);
          lr.input('isGiveaway',           sql.Bit,           isGw ? 1 : 0);
          lr.input('rebatePricingMode',    sql.VarChar(8),    isPromoZeroValidated ? null : normalizeRebatePricingMode(l));
          lr.input('refControlTicketNo',   sql.NVarChar(30),  l.refControlTicketNo || null);
          lr.input('isControlTicketDrawn', sql.Bit,           l.isControlTicketDrawn ? 1 : 0);
          lr.input('couponReservationId',   sql.Int,           l.couponReservationId ? Number(l.couponReservationId) : null);
          lr.input('refCouponDocuNo',       sql.VarChar(50),   l.refCouponDocuNo || null);
          lr.input('isCouponDrawn',         sql.Bit,           l.isCouponDrawn ? 1 : 0);
          lr.input('isRebateTicket',        sql.Bit,           l.isRebateTicket ? 1 : 0);
          addGiveawayApprovalInputs(lr, req, l, hasGiveawayApproval);
          lr.input('loadSequence',         sql.Int,           lineSeq);
          
          await lr.query(`
            INSERT INTO wf.SalesOrderLine
              (SoId, LineNum, GoodId, GoodName, GoodCode, QtyTon, QtyBag, MasterQty, ChildQty, PricePerTon, NetPricePerTon, IsGiveaway, RebatePricingMode, RefControlTicketNo, IsControlTicketDrawn, CouponReservationId, RefCouponDocuNo, IsCouponDrawn, IsRebateTicket, LoadSequence${giveawayApprovalInsertColumns(hasGiveawayApproval)})
            VALUES (@soId, @lineNum, @goodId, @goodName, @goodCode, @qtyTon, @qtyBag, @masterQty, @childQty, @pricePerTon, @netPricePerTon, @isGiveaway, @rebatePricingMode, @refControlTicketNo, @isControlTicketDrawn, @couponReservationId, @refCouponDocuNo, @isCouponDrawn, @isRebateTicket, @loadSequence${giveawayApprovalInsertValues(hasGiveawayApproval)})
          `);

          if (l.couponReservationId) {
            const updRes = await tx.request()
              .input('resId', sql.Int, Number(l.couponReservationId))
              .input('soIdStr', sql.VarChar(50), String(soId))
              .input('wfRefStr', sql.VarChar(50), String(wfRef))
              .input('lineNum', sql.Int, i + 1)
              .input('tripIdVal', sql.Int, order.tripId ? Number(order.tripId) : null)
              .query(`
                UPDATE wf.CouponReservation
                SET CarrierSoId = @soIdStr,
                    CarrierDocuNo = @wfRefStr,
                    LineNum = @lineNum,
                    TripId = COALESCE(TripId, @tripIdVal),
                    ExpiresAt = NULL,
                    UpdatedAt = GETUTCDATE()
                WHERE Id = @resId AND Status = 'RESERVED'
              `);
            if (updRes.rowsAffected[0] === 0) {
              throw Object.assign(new Error(`ไม่สามารถผูกการจองตั๋วรหัส ${l.couponReservationId} เข้ากับบิลได้ (สถานะเปลี่ยนไปแล้ว)`), { status: 409 });
            }
          }
        }

        // New company policy (migration 292): reserve WinSpeed 103 (OnHold='Y') and advance counter at draft creation.
        const syncRes = await syncDraftNative103(tx, {
          soId,
          wfRef,
          deliveryDate,
          custId,
          user: req.user,
          isCreate: true,
        });
        createdReservedSoids[createdIds.length - 1] = syncRes?.reservedSoid ?? null;

        if (quota.uncataloguedLines?.length) {
          await recordUncataloguedGiveawayIncidentsTx(tx, {
            soid: syncRes?.reservedSoid ?? null,
            docuNo: wfRef,
            uncataloguedLines: quota.uncataloguedLines,
          });
        }

        if (!createdTrip && order.tripId && !isControlTicket && !effectiveNoTruckRequired && (effectiveTruckPlate || order.truckTypeId)) {
          await syncTripTruckToSiblingDrafts(tx, {
            tripId: order.tripId,
            truckPlate: stripCutTicketSuffix(effectiveTruckPlate),
            truckTypeId: order.truckTypeId,
            excludeSoId: soId,
            user: req.user,
          });
        }
      }

      const touchedTripIds = new Set(orders.map(o => Number(o.tripId)).filter(n => Number.isInteger(n) && n > 0));
      for (const tid of touchedTripIds) {
        await supersedeStaleTripApprovalsOnMembershipChange(tx, tid);
      }
      // Creation and credit exceptions must not commit without their audit.
      const ids = require('../services/business-identity').businessIds(req.user);
      if (!ids.effective || !ids.actor) throw new Error('SO_AUDIT_IDENTITY_REQUIRED');
      if (req.user.isImpersonating && !await require('../services/request-context').hasColumn(wfQuery, 'wf.SalesOrderAudit', 'ActorUserId')) {
        throw new Error('SO_ACTOR_AUDIT_UNAVAILABLE');
      }
      for (let idx = 0; idx < createdIds.length; idx++) {
        const sid = createdIds[idx];
        await audit(tx, sid, ids.effective, 'CREATED', null, 'DRAFT', null, req.ip);
        const cRes = customerCreditResults.get(orders[idx].custId);
        if (cRes?.warnings?.length) {
          const warningText = cRes.warnings.join('; ').slice(0, 500);
          await audit(tx, sid, ids.effective, 'CREDIT_AGING_WARNING', null, 'DRAFT', warningText, req.ip);
          await require('../services/policy-contract').logChangeEvent(tx, {
            entityType:'SALES_ORDER', entityId:String(sid), action:'CREDIT_AGING_WARNING',
            afterJson:{warnings:cRes.warnings}, reasonCode:'CREDIT_SOFT_WARNING',
            userId:String(ids.effective), ipAddress:req.ip,
          });
        }
      }
      const coreResponse=Array.isArray(req.body)?{ids:createdIds,wfRefs:createdRefs}:{id:createdIds[0],wfRef:createdRefs[0]};
      await receipts.save(tx,creationProof,salesOwnerIds,{...coreResponse,needsApproval:anyNeedsApproval,trip:createdTrip,warnings:[...customerCreditResults.values()].flatMap(r=>r.warnings||[])});
    });
    if(replayedCreation)return res.json(replayedCreation);

    // เตือนหลัง commit — ใบเปิดสำเร็จแล้ว คำเตือนไม่ย้อนกลับไปยกเลิก
    const warnings = [];
    for (const ownerId of salesOwnerIds) {
      const w = await salesmanWarning(ownerId);
      if (w) warnings.push(w);
    }
    // รวมยอดต่อลูกค้าก่อน — สั่งหลายใบให้ลูกค้ารายเดียวกันต้องนับรวมกัน ไม่ใช่ตรวจทีละใบ
    const byCust = new Map();
    for (const c of creditChecks) byCust.set(c.custId, (byCust.get(c.custId) || 0) + c.amount);
    for (const [custId, amount] of byCust) {
      const cRes = customerCreditResults.get(custId);
      if (cRes && cRes.warnings.length > 0) {
        warnings.push(...cRes.warnings);
      } else {
        const w = await creditWarning(custId, amount);
        if (w) warnings.push(w);
      }
    }
    if (anyNeedsApproval) {
      warnings.push({
        type: 'PRICE_BELOW_ANNOUNCED',
        message: 'มีรายการลดราคาเกินเกณฑ์ที่ไม่ต้องขออนุมัติ ต้องได้รับการอนุมัติก่อนยืนยัน SO'
      });
    }
    // Non-blocking check: if the selected truck already has an open WGHD entry today,
    // record BOOKING_AFTER_TRUCK_ARRIVAL and return a soft warning (never fails/blocks POST).
    try {
      const { recordIncident, ORIGIN_SOURCES } = require('../services/rule-incidents');
      for (let idx = 0; idx < orders.length; idx++) {
        const o = orders[idx];
        const rawPlate = String(o?.truckPlate || '').trim();
        if (!rawPlate || o?.noTruckRequired || o?.isControlTicket || isControlTicketPlate(rawPlate) || isPlaceholderPlate(rawPlate)) continue;
        const scaleMatches = await findOpenScaleEntriesForPlate(rawPlate);
        if (!scaleMatches.length) continue;
        const hasCoupon = Array.isArray(o.lines) && o.lines.some(l => l && (l.isCouponDrawn || l.couponReservationId || l.isControlTicketDrawn));
        const ticketTag = hasCoupon ? ' · มีการตัดตั๋วปุ๋ย/ตั๋วคุม' : '';
        const sid = createdIds[idx];
        const wfRef = createdRefs[idx];
        let reservedSoid = createdReservedSoids[idx] ?? null;
        if (!reservedSoid && sid) {
          try {
            const rsRow = (await wfQuery(
              `SELECT TOP 1 ReservedSOID FROM wf.SalesOrder WITH (NOLOCK) WHERE Id = @id`,
              { id: { type: sql.Int, value: Number(sid) } }
            ))?.recordset?.[0];
            if (rsRow?.ReservedSOID != null && Number(rsRow.ReservedSOID) > 0) reservedSoid = Number(rsRow.ReservedSOID);
          } catch { /* non-blocking */ }
        }
        for (const wg of scaleMatches) {
          await recordIncident({
            key: `BOOKING_AFTER_TRUCK_ARRIVAL:SO:${sid}:WG:${wg.wghdId}`,
            type: 'BOOKING_AFTER_TRUCK_ARRIVAL',
            soid: reservedSoid || null,
            docuNo: wfRef || null,
            wghdId: wg.wghdId,
            occurredAt: new Date(),
            originSource: ORIGIN_SOURCES.SALE_APP_UNCONFIRMED_DRAFT,
            detail: `เปิดใบจอง ${wfRef || sid} หลังรถทะเบียน ${wg.carNo || rawPlate} มีรายการชั่งค้างอยู่ (WGHD #${wg.wghdId}, Status=${wg.status})${ticketTag}`,
          });
        }
        warnings.push({
          type: 'BOOKING_AFTER_TRUCK_ARRIVAL',
          message: `ทะเบียนรถ ${rawPlate} มีรายการชั่งค้างอยู่บนตาชั่งแล้ว — ระบบบันทึกใบจองสำเร็จและเก็บเหตุการณ์ไว้ตรวจสอบ (แนะนำให้เปิดบิลจองล่วงหน้าก่อนรถเข้าด่าน)`,
        });
      }
    } catch (scaleWarnErr) {
      console.warn('[so:create] truck-on-scale anomaly check failed (non-blocking):', scaleWarnErr?.message || scaleWarnErr);
    }

    // For backwards compatibility, if they sent an array, return array format. Otherwise return single object format.
    if (Array.isArray(req.body)) {
      res.json({ ids: createdIds, wfRefs: createdRefs, needsApproval: anyNeedsApproval, warnings,trip:createdTrip });
    } else {
      res.json({ id: createdIds[0], wfRef: createdRefs[0], needsApproval: anyNeedsApproval, warnings,trip:createdTrip });
    }
  } catch (e) { console.error(e); res.status(e.status || 500).json({ message: e.message, code: e.code, problems: e.problems }); }
});

/**
 * UAT batch 5 (found live on I69-04219): a native bill unlocked for editing is saved by PUT /:id below, and that
 * path wrote the lines exactly as sent — no price check, no coupon check, a giveaway nobody approved, and the
 * client's NET floor, which sets the rebate at ship ((price − NET) × tons). It now gets the server checks a new bill
 * gets. A price approval lives on a draft bill, so an unlocked bill may keep the price it already carried for a good
 * (not lower and, under an announced price, not more tons); a lower price or a new item goes on a new bill, which
 * asks for approval. Returns per line the server NET floor and the giveaway approval to store.
 */
async function checkUnlockedNativeEdit(tx, req, so, order, beforeLines, options = {}) {
  const lines = order.lines;
  // A Rebate ticket deducts its tickets when a 103 is issued (migration 258); an already-issued bill cannot take one.
  if (lines.some(l => l?.isRebateTicket))
    throw Object.assign(new Error('ใช้ตั๋ว Rebate ได้ในบิลใหม่เท่านั้น ใบที่ออกแล้วเพิ่มบรรทัดตั๋วไม่ได้'), { status: 400, code: 'REBATE_TICKET_NEW_BILL_ONLY' });
  const sameCustomer = String(order.custId) === String(so.CustId);
  const prior = sameCustomer ? (beforeLines || []) : [];
  const actor = { userId: req.user?.sub || req.user?.id, altUserIds: so.SalesUserId ? [Number(so.SalesUserId)] : [], role: req.user?.role, principal: req.user };
  const validated = await validateAndLockCouponReservations(tx, lines, order.custId, so.Id, actor, order.soPrefix || so.SoPrefix, { allowResize: true });
  // coupon draws already on this bill: the line keeps no reservation id, the reservation names the bill as carrier
  const held = sameCustomer ? ((await tx.request().input('so', sql.VarChar(50), String(so.Id)).query(
    `SELECT Id, GoodId, ReservedQty - ISNULL(ConsumedQty, 0) AS LeftQty FROM wf.CouponReservation WITH (UPDLOCK, ROWLOCK)
     WHERE CarrierSoId = @so AND Status = 'RESERVED'`)).recordset || []) : [];
  for (const l of lines) {
    const h = l.couponReservationId && held.find(x => Number(x.Id) === Number(l.couponReservationId));
    if (h) h.LeftQty = Number(h.LeftQty) - Number(l.qtyTon);
  }

  const problems = [];
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const name = l.goodName || l.goodCode || l.goodId;
    if (l.isGiveaway) {
      const gwMeta = resolveGiveawayDisplayMeta(l);
      const reqQty = gwMeta.isFertilizerGiveaway ? Number(Number(l.qtyTon ?? l.pieceQty ?? 0).toFixed(3)) : linePieces(l);
      const unitLbl = gwMeta.giveawayUnit || 'ชิ้น';
      const kept = prior.find(p => {
        if (!p.IsGiveaway || String(p.GoodId) !== String(l.goodId) || p.GiveawayApprovalStatus !== 'APPROVED') return false;
        const priorQty = gwMeta.isFertilizerGiveaway ? Number(p.QtyTon || 0) : linePieces(p);
        return priorQty >= reqQty;
      });
      if (kept) out.push({ net: 0, giveaway: { status: 'APPROVED', by: kept.GiveawayApprovedBy, at: kept.GiveawayApprovedAt, note: kept.GiveawayApprovalNote } });
      else if (giveawayApprovalStatusForLine(req, l) === 'APPROVED') out.push({ net: 0, giveaway: { status: 'APPROVED', by: req.user.sub, at: new Date(), note: l.giveawayApprovalNote || null } });
      else problems.push(`ของแถม ${name} ${reqQty} ${unitLbl} ยังไม่ได้รับอนุมัติ`);
      continue;
    }
    if (validated instanceof Set && validated.has(i)) { out.push({ net: 0 }); continue; }
    if (!l.couponReservationId && Number(l.pricePerTon) === 0) {
      const h = held.find(x => String(x.GoodId) === String(l.goodId) && Number(x.LeftQty) >= Number(l.qtyTon));
      if (h) { h.LeftQty = Number(h.LeftQty) - Number(l.qtyTon); out.push({ net: 0 }); continue; }
    }
    const ev = await evaluateLinePrice(l, order.custId, order.deliveryDate || null, {
      isPromoZeroControlTicketValidated: Boolean(options.isPromoZeroControlTicketValidated),
    });
    if (ev.requiresApproval || ev.overMaxDiscount || ev.offPriceStep || ev.belowCostFloor) {
      const keepsPrice = prior.some(p => {
        if (p.IsGiveaway || String(p.GoodId) !== String(l.goodId)) return false;
        const priorEffectivePrice = Number(p.SnapshotSellingPrice ?? p.PricePerTon);
        return priorEffectivePrice > 0
          && Number(l.pricePerTon) >= priorEffectivePrice
          && (!(Number(ev.deviationPerTon) > 0) || Number(l.qtyTon) <= Number(p.QtyTon));
      });
      if (!keepsPrice) problems.push(ev.reason || `ราคา ${name} ต้องขออนุมัติ`);
    }
    out.push({ net: ev.hasAnnouncedPrice && Number(ev.announcedPrice) > 0 ? Number(ev.announcedPrice) : 0 });
  }
  if (problems.length) {
    throw Object.assign(new Error(`บิลที่ปลดล็อกแก้ได้เฉพาะราคาไม่ต่ำกว่าเดิมของบิล: ${problems.join('; ')} — ถ้าต้องลดราคา เพิ่มสินค้าใหม่ หรือเพิ่มของแถม ให้เปิดบิลใหม่เพื่อขออนุมัติ`),
      { status: 409, code: 'UNLOCKED_EDIT_NEEDS_APPROVAL', problems });
  }
  return out;
}
router.checkUnlockedNativeEdit = checkUnlockedNativeEdit;

// goods, tons, price, rebate pricing mode or giveaway changed between the bill before an edit and the lines being saved
function materialChange(beforeLines, lines, { snapshotBefore = null, stagedAfter = null } = {}) {
  const sig = (rows, pick) => rows.map(pick).sort().join(';');
  const before = sig(beforeLines || [], l => [String(l.GoodId), Number(l.IsGiveaway ? linePieces(l) : l.QtyTon).toFixed(3), Number(l.SnapshotSellingPrice ?? l.PricePerTon ?? 0).toFixed(2), l.IsGiveaway ? 'G' : ''].join('|'));
  const after = sig(lines || [], l => [String(l.goodId), Number(l.isGiveaway ? linePieces(l) : l.qtyTon).toFixed(3), Number(l.pricePerTon || 0).toFixed(2), l.isGiveaway ? 'G' : ''].join('|'));
  if (before !== after) return true;
  if (Array.isArray(snapshotBefore) && Array.isArray(stagedAfter)) {
    const snapBeforeSig = sig(snapshotBefore, s => [String(s.GoodId), Number(s.QuantityTon).toFixed(3), Number(s.SellingPrice).toFixed(2), Number(s.InvoicePrice).toFixed(2), Number(s.IsCashDiscount) === 1 ? 'CASH' : 'POOL'].join('|'));
    const snapAfterSig = sig(stagedAfter, d => [String(d.goodId), Number(d.quantity).toFixed(3), Number(d.sellingPrice).toFixed(2), Number(d.calculation.invoiceUnitPrice).toFixed(2), d.isCashDiscount ? 'CASH' : 'POOL'].join('|'));
    if (snapBeforeSig !== snapAfterSig) return true;
  }
  return false;
}
router.materialChange = materialChange;

// ── PUT /api/so/:id — Update existing DRAFT or DocuType 103 SO ──
router.put('/:id', requireCapability('so.edit'), requireSoInScope, async (req, res) => {
  try {
    validateBookingNotes(req.body);
    const so = await getSoOrThrow(req.params.id, ['DRAFT', 'PENDING_APPROVAL', 'CONFIRMED']);
    const order = req.body;
    
    if (!order.custId) return res.status(400).json({ message: 'ต้องระบุข้อมูลลูกค้า (custId)' });
    if (!order.lines?.length) return res.status(400).json({ message: 'ต้องมีรายการสินค้าอย่างน้อย 1 รายการ' });
    if (!['I', 'K', 'AI'].includes(order.soPrefix)) return res.status(400).json({ message: 'soPrefix ต้องเป็น I / K / AI' });

    const splitSpecified = Boolean(order.splitSpecified);
    const splitErr = validateCompartmentSplit(order.lines, splitSpecified);
    if (splitErr) return res.status(400).json({ message: splitErr });
    await assertCustomerWithinWriteScope(req.user,order.custId);
    await require('../services/rebate-ticket-lines').validateDraftTicketLines(require('../services/rebate-sql').defaultRebateQuery,
      { user: req.user, custId: order.custId, lines: order.lines });

    let needsApproval = false;

    // Check if it's an SOHD order by checking if it came from WINSpeed
    const isSohdOrder = !!so.ImportedDocuNo;

    if (so.Status !== 'DRAFT') {
      if (!isSohdOrder) {
        return res.status(400).json({ message: 'สถานะเอกสารไม่รองรับการแก้ไขโดยตรง' });
      }
      const hdRow = (await wfQuery(
        `SELECT TOP 1 DocuType, DocuStatus FROM dbo.SOHD WITH (NOLOCK) WHERE SOID = @soid`,
        { soid: { type: sql.Int, value: Number(so.Id) } }
      )).recordset?.[0];
      if (!hdRow || Number(hdRow.DocuType) !== 103 || String(hdRow.DocuStatus || 'N').trim() === 'C') {
        return res.status(409).json({
          code: 'NOT_EDITABLE_103',
          message: 'แก้ไขโดยตรงได้เฉพาะเอกสารใบสั่งจอง (103) ที่ยังใช้งานอยู่เท่านั้น',
        });
      }
      await assertNoIssuedDelivery(so);
      const scaleRow = (await wfQuery(`
        SELECT TOP 1 w.Id, RTRIM(w.Status) AS Status
        FROM dbo.WGHD w WITH (NOLOCK)
        WHERE w.WGType = 'SO' AND RTRIM(w.Status) IN ('1', '2', '3')
          AND (w.SPID = @soId OR EXISTS (SELECT 1 FROM dbo.WGDT d WITH (NOLOCK) WHERE d.WGHDId = w.Id AND d.SPID = @soId))
      `, { soId: { type: sql.Int, value: Number(so.Id) } })).recordset?.[0];
      if (scaleRow) {
        return res.status(409).json({
          code: 'WINSPEED_WEIGHING_STARTED',
          message: 'บิลนี้เข้าชั่งน้ำหนักแล้ว แก้ไขโดยตรงไม่ได้',
        });
      }
    }

      if (isSohdOrder) {
      await assertNoIssuedDelivery(so);
      const beforeLines = await getLines(so.Id);
      let approvalReset = null;
      let newSnapshotRevision = null;
      await require('../services/so-rebate-transaction').withSoRebateTransaction(async tx => {
        const rebateTxQ = require('../services/rebate-sql').transactionQuery(tx, sql);
        await assertCustomerWithinWriteScope(req.user,order.custId,txQueryFn(tx));
        await require('../services/so-rebate-transaction').assertNoRedeemedTicketForBooking(tx,so);
        const {
          getLatestBookingPriceSnapshots,
          assertBookingSnapshotRevisable,
        } = require('../services/rebate-booking-snapshot');
        const {
          stageNativeEditInvoicePrices,
          finalizeRevisedBookingPriceSnapshots,
        } = require('../services/rebate-booking-transaction');

        // Lock SOHD header inside the tx so DocuDate/CustID are authoritative for D3 re-pricing
        const sohdLockRow = (await tx.request()
          .input('soid', sql.Int, Number(so.Id))
          .query(`SELECT SOID, CustID, CONVERT(varchar(10), DocuDate, 23) AS SaleDate
                  FROM dbo.SOHD WITH (UPDLOCK, HOLDLOCK) WHERE SOID = @soid AND DocuType = 103`)).recordset?.[0];

        const latestSnapshot = await getLatestBookingPriceSnapshots(rebateTxQ, so.Id, { lock: true });
        const hasBookingSnapshot = latestSnapshot.rows.length > 0;

        if (!hasBookingSnapshot) {
          if (order.lines.some(l => l.rebatePricingMode != null && l.rebatePricingMode !== '')) {
            throw Object.assign(new Error('ยังไม่รองรับการเปลี่ยนประเภทรีเบทในใบจองที่ออกแล้ว'), {
              status: 409,
              code: 'REBATE_NATIVE_EDIT_UNAVAILABLE',
            });
          }
        } else {
          await assertBookingSnapshotRevisable(rebateTxQ, so.Id, { allowDownstreamDelivery: false });
        }

        let { soPrefix, custId, custName, controlTicketNo, deliveryDate, requestedAt, isOwnTruck, noTruckRequired, pSling, remark, lines, rebateDiscountAmt, creditDays, truckRemark, billRemark, transpId } = order;
        const truckPlate = order.truckPlate || null;
        stripPrivateLineFields(lines);
        await classifyAndAuthorizeGiveawayLines(req, txQueryFn(tx), lines);
        if (lines.length && lines.every(l => l.isGiveaway)) throw Object.assign(new Error('บิลต้องมีสินค้าขายอย่างน้อย 1 รายการ ของแถมอย่างเดียวออกใบสั่งจองไม่ได้'), { status: 400 });
        const promoResolved = resolvePromoZeroControlTicket({
          isPromoZeroControlTicket: order.isPromoZeroControlTicket,
          soPrefix,
          truckPlate,
          lines,
        });
        const isPromoZeroValidated = promoResolved.isPromoZeroControlTicket;
        assertMixedBillForFertilizerGiveaway(lines, isPromoZeroValidated);
        let checked = await checkUnlockedNativeEdit(tx, req, so, order, beforeLines, {
          isPromoZeroControlTicketValidated: isPromoZeroValidated,
        });
        ({ lines, paired: checked } = sortOrderLinesWithBuckets(lines, checked));

        // D1/D2/D3/D5: For snapshot-backed 103s OR any order containing 1003/1004 fertilizer giveaways,
        // enforce whole-bill blended cost floor neutrally.
        const preIsMixedOrder = isMixedCutTicketLines(lines);
        const skipMixedCutLine = l => preIsMixedOrder && isCutTicketLine(l);
        const hasNativeFertGw = (lines || []).some(isFertGiveawayDraftLine);
        let stagedBooking = null;
        if (hasBookingSnapshot || hasNativeFertGw) {
          const bookingSaleDate = sohdLockRow?.SaleDate || deliveryDate || null;
          await assertPricesAboveCost({
            lines,
            asOfDate: bookingSaleDate,
            rebateDiscountAmt: canViewRebateAmounts(req.user) ? normalizeRebateDiscount(req, rebateDiscountAmt) : (Number(so.RebateDiscountAmt) || 0),
            queryFn: txQueryFn(tx),
            isPromoZeroControlTicketValidated: isPromoZeroValidated,
          });
        }
        if (hasBookingSnapshot) {
          const bookingSaleDate = sohdLockRow?.SaleDate || deliveryDate || null;
          stagedBooking = await stageNativeEditInvoicePrices(rebateTxQ, {
            custId,
            saleDate: bookingSaleDate,
            lines,
            priorSnapshots: latestSnapshot.rows,
            skipExcludedLine: skipMixedCutLine,
          });
        }

        // a user who cannot see rebate amounts keeps the rebate already applied to the bill (it was reset to 0)
        const safeRebateDiscountAmt = canViewRebateAmounts(req.user)
          ? normalizeRebateDiscount(req, rebateDiscountAmt)
          : Number(so.RebateDiscountAmt) || 0;
        const totalAmnt = (() => {
          if (!stagedBooking) {
            return lines.reduce((sum, l) => sum + Math.round(Number(l.qtyTon) * Number(l.pricePerTon) * 100), 0) / 100;
          }
          let sNo = 0;
          let sumCents = 0;
          for (const l of lines) {
            if (l.isGiveaway || skipMixedCutLine(l)) continue;
            sNo += 1;
            const invPrice = stagedBooking.invoicePriceByLineNo.get(sNo) ?? Number(l.pricePerTon);
            sumCents += Math.round(Number(l.qtyTon) * invPrice * 100);
          }
          return sumCents / 100;
        })();
        if (safeRebateDiscountAmt < 0 || safeRebateDiscountAmt > totalAmnt || lines.some(l => Number(l.qtyTon) < 0 || Number(l.pricePerTon) < 0 || (l.isGiveaway && Number(l.pricePerTon) !== 0)))
          throw Object.assign(new Error('ยอดเงินหรือของแถมไม่ถูกต้อง'), { status: 400 });

        const soReq = tx.request();
        soReq.input('id', sql.VarChar(50), String(so.Id));
        soReq.input('soPrefix', sql.NVarChar(5), String(soPrefix));
        soReq.input('custId', sql.NVarChar(20), String(custId));
        soReq.input('custName', sql.NVarChar(200), custName ? String(custName) : '');
        const rawTruckInput = String(truckPlate || '').trim();
        const isControlTicket = Boolean(order.isControlTicket || isControlTicketPlate(rawTruckInput) || soPrefix === 'AI' || isPromoZeroValidated);
        if (isControlTicket && !hasPermission(req.user, 'so.control-ticket')) {
          throw Object.assign(new Error('Role ของท่านไม่มีสิทธิ์จำหน่ายตั๋วคุม (อนุญาตเฉพาะ Counter Sale และผู้มีสิทธิ์เท่านั้น)'), { status: 403 });
        }
        let effectiveTruckPlate = isPromoZeroValidated
          ? promoResolved.truckPlate
          : isControlTicket
            ? (isControlTicketPlate(rawTruckInput) ? rawTruckInput.slice(0, 100) : 'ตั๋วคุม')
            : (!isPlaceholderPlate(rawTruckInput) ? rawTruckInput || null : null);
        const effectiveNoTruckRequired = isControlTicket ? 1 : toBit(noTruckRequired);
      assertMixedBillForFertilizerGiveaway(lines, isPromoZeroValidated);
        const targetTripId = order.tripId ? Number(order.tripId) : (so.TripId ? Number(so.TripId) : null);
        if (!isControlTicket && !effectiveNoTruckRequired && !effectiveTruckPlate && targetTripId) {
          const tripPlateRow = (await tx.request().input('tid', sql.Int, targetTripId).query(`
            SELECT TransRegistration FROM wf.SalesTrip WHERE TripId = @tid AND Status IN ('DRAFT', 'CONFIRMED')
          `)).recordset?.[0];
          if (tripPlateRow?.TransRegistration) {
            effectiveTruckPlate = String(tripPlateRow.TransRegistration).trim() || null;
          }
        }
        if (!isControlTicket && effectiveTruckPlate) {
          effectiveTruckPlate = formatPlateForBillLines(effectiveTruckPlate, lines, 30);
        }

        soReq.input('truckPlate', sql.NVarChar(100), effectiveTruckPlate);
        soReq.input('controlTicketNo', sql.NVarChar(20), controlTicketNo ? String(controlTicketNo) : null);
        soReq.input('deliveryDate', sql.Date, deliveryDate ? new Date(deliveryDate) : null);
        soReq.input('requestedAt', sql.DateTime2, toSqlDateTime(requestedAt));
        soReq.input('isOwnTruck', sql.Bit, toBit(isOwnTruck));
        soReq.input('noTruckRequired', sql.Bit, effectiveNoTruckRequired);
        soReq.input('pSling', sql.Bit, toBit(pSling));
        soReq.input('remark', sql.NVarChar(500), remark || null);
        soReq.input('rebateDiscountAmt', sql.Decimal(12,2), safeRebateDiscountAmt);
        soReq.input('netAmnt', sql.Decimal(18,2), totalAmnt);
        soReq.input('creditDays', sql.Int, parseNullableAgingInput(creditDays) ?? 30);
        soReq.input('truckRemark', sql.NVarChar(500), truckRemark || null);
        soReq.input('billRemark', sql.NVarChar(500), billRemark || null);
        soReq.input('transpId', sql.Int, transpId || null);
        const editExtStamp = resolveTraceStamp(req.user);
        const hasPromoZeroExtCol = await hasColumn(txQueryFn(tx), 'wf.SalesOrderExt', 'IsPromoZeroControlTicket');
        soReq.input('splitSpecified', sql.Bit, splitSpecified ? 1 : 0);
        if (hasPromoZeroExtCol) {
          soReq.input('isPromoZeroControlTicket', sql.Bit, isPromoZeroValidated ? 1 : 0);
        }
        soReq.input('updatedBy', sql.Int, editExtStamp.userId);
        soReq.input('updatedActor', sql.Int, editExtStamp.actorUserId);

        await ensureSalesOrderExt(so.Id, txQueryFn(tx));
        await soReq.query(`
          UPDATE dbo.SOHD
          SET CustID=@custId,
              CustName=@custName,
              TransRegistration=@truckPlate,
              Remark=@remark,
              NetAmnt=@netAmnt,
              SumGoodAmnt=@netAmnt,
              BillAftrDiscAmnt=@netAmnt,
              CheckAll='Y',
              TranspID=ISNULL(@transpId, ISNULL(TranspID, (SELECT TOP 1 TranspID FROM dbo.EMTransp ORDER BY TranspID)))
          WHERE SOID=@id;
          UPDATE wf.SalesOrderExt
          SET SoPrefix=@soPrefix,
              ControlTicketNo=@controlTicketNo,
              DeliveryDate=@deliveryDate,
              RequestedAt=@requestedAt,
              IsOwnTruck=@isOwnTruck,
              NoTruckRequired=@noTruckRequired,
              PSling=@pSling,
              RebateDiscountAmt=@rebateDiscountAmt,
              CreditDays=@creditDays,
              TruckRemark=@truckRemark,
              BillRemark=@billRemark,
              TranspId=@transpId,
              SplitSpecified=@splitSpecified,
              ${hasPromoZeroExtCol ? 'IsPromoZeroControlTicket=@isPromoZeroControlTicket,' : ''}
              UpdatedBy=@updatedBy,
              UpdatedActorUserId=@updatedActor,
              UpdatedAt=GETUTCDATE()
          WHERE SOID=@id;
        `);

        if (targetTripId && Number.isInteger(targetTripId) && targetTripId > 0 && !isControlTicket && !effectiveNoTruckRequired && effectiveTruckPlate) {
          const tripBasePlate = stripCutTicketSuffix(effectiveTruckPlate);
          const tripRow = (await tx.request().input('tid', sql.Int, targetTripId).query(`
            SELECT TripId, Status, TransRegistration FROM wf.SalesTrip WITH (UPDLOCK, HOLDLOCK) WHERE TripId = @tid
          `)).recordset?.[0];
          if (tripRow && ['DRAFT', 'CONFIRMED'].includes(tripRow.Status)) {
            if (String(tripRow.TransRegistration || '') !== String(tripBasePlate)) {
              await tx.request()
                .input('tid', sql.Int, targetTripId)
                .input('plate', sql.NVarChar(50), tripBasePlate)
                .input('updatedBy', sql.Int, editExtStamp.userId)
                .input('updatedActor', sql.Int, editExtStamp.actorUserId)
                .query(`UPDATE wf.SalesTrip SET TransRegistration = @plate, WarehouseAckAt = NULL, WarehouseAckBy = NULL, DocumentRevision = DocumentRevision + 1, UpdatedBy = @updatedBy, UpdatedActorUserId = @updatedActor, UpdatedAt = GETUTCDATE() WHERE TripId = @tid`);
            }
            const sibExts = (await tx.request()
              .input('tid', sql.Int, targetTripId)
              .input('excl', sql.VarChar(50), String(so.Id))
              .query(`
                SELECT e.SOID
                FROM wf.SalesOrderExt e WITH (UPDLOCK, HOLDLOCK)
                JOIN dbo.SOHD h WITH (NOLOCK) ON CONVERT(VARCHAR(50), h.SOID) = e.SOID
                WHERE e.TripId = @tid AND e.SOID <> @excl
                  AND h.DocuType = 103 AND ISNULL(h.DocuStatus, 'N') <> 'C'
                  AND ISNULL(e.IsDeleted, 0) = 0 AND ISNULL(e.NoTruckRequired, 0) = 0
                  AND ISNULL(e.SoPrefix, '') <> 'AI'
                  AND ${notControlTicketPlateSql('h.TransRegistration')}
              `)).recordset || [];
            for (const sib of sibExts) {
              const sibLines = (await tx.request().input('sid', sql.VarChar(50), String(sib.SOID)).query(`
                SELECT ISNULL(le.IsGiveaway, CASE WHEN dt.FreeFlag = 'Y' THEN 1 ELSE 0 END) AS IsGiveaway,
                       ISNULL(le.IsCouponDrawn, 0) AS IsCouponDrawn,
                       ISNULL(le.IsControlTicketDrawn, 0) AS IsControlTicketDrawn,
                       le.RefControlTicketNo
                FROM dbo.SODT dt WITH (NOLOCK)
                LEFT JOIN wf.SalesOrderLineExt le WITH (NOLOCK) ON le.SOID = CONVERT(VARCHAR(50), dt.SOID) AND le.ListNo = dt.ListNo
                WHERE CONVERT(VARCHAR(50), dt.SOID) = @sid AND dt.DocuType = 103
              `)).recordset || [];
              const sibPlate = formatPlateForBillLines(tripBasePlate, sibLines, 30);
              await tx.request()
                .input('sibId', sql.VarChar(50), String(sib.SOID))
                .input('plate', sql.NVarChar(100), sibPlate)
                .input('updatedBy', sql.Int, editExtStamp.userId)
                .input('updatedActor', sql.Int, editExtStamp.actorUserId)
                .query(`
                  UPDATE dbo.SOHD SET TransRegistration = @plate WHERE SOID = @sibId AND DocuType = 103;
                  UPDATE wf.SalesOrderExt SET UpdatedBy = @updatedBy, UpdatedActorUserId = @updatedActor, UpdatedAt = GETUTCDATE() WHERE SOID = @sibId;
                `);
              await refreshBookingDescription(tx, sib.SOID, null);
            }
          }
        }

        // Cancel any coupon reservations removed during native 103 edit (mirrors draft PUT /:id)
        const prevExtRes = (await tx.request()
          .input('idStr', sql.VarChar(50), String(so.Id))
          .query(`
            SELECT DISTINCT CouponReservationId AS ResId
            FROM wf.SalesOrderLineExt WITH (UPDLOCK, HOLDLOCK)
            WHERE SOID = @idStr AND CouponReservationId IS NOT NULL
            UNION
            SELECT Id AS ResId
            FROM wf.CouponReservation WITH (UPDLOCK, HOLDLOCK)
            WHERE CarrierSoId = @idStr AND Status = 'RESERVED'
          `)).recordset?.map(r => Number(r.ResId)).filter(n => Number.isSafeInteger(n) && n > 0) || [];
        const keptResIds = new Set(lines.map(l => l.couponReservationId ? Number(l.couponReservationId) : null).filter(Boolean));
        for (const prevResId of prevExtRes) {
          if (keptResIds.has(prevResId)) continue;
          await require('../services/coupon-authorization-hold').assertNoActiveAuthorization(tx, prevResId);
          const curRes = (await tx.request()
            .input('resId', sql.Int, prevResId)
            .query(`SELECT Id, Status, ReservedQty, ISNULL(ConsumedQty, 0) AS ConsumedQty, CouponNo FROM wf.CouponReservation WITH (UPDLOCK, HOLDLOCK) WHERE Id = @resId`)
          ).recordset?.[0];
          if (!curRes || curRes.Status !== 'RESERVED') continue;
          if (Number(curRes.ConsumedQty || 0) > 0) {
            throw Object.assign(
              new Error(`ไม่สามารถนำตั๋ว ${curRes.CouponNo} ออกจากบิลได้ เพราะมีการตัดใช้แล้ว ${Number(curRes.ConsumedQty).toFixed(3)} ตัน`),
              { status: 409, code: 'COUPON_LINE_ALREADY_CONSUMED' }
            );
          }
          await tx.request()
            .input('resId', sql.Int, prevResId)
            .input('uid', sql.Int, editExtStamp.userId || req.user.sub)
            .query(`
              UPDATE wf.CouponReservation
              SET Status = 'CANCELLED',
                  CancelledAt = GETUTCDATE(),
                  CancelReason = 'SO_LINE_REMOVED_ON_EDIT',
                  CancelledBy = @uid,
                  UpdatedAt = GETUTCDATE()
              WHERE Id = @resId AND Status = 'RESERVED' AND ISNULL(ConsumedQty, 0) = 0
            `);
          await require('../services/policy-contract').logChangeEvent(tx, {
            entityType: 'COUPON_RESERVATION',
            entityId: String(prevResId),
            action: 'CANCEL',
            beforeJson: { status: 'RESERVED', reservedQty: Number(curRes.ReservedQty || 0), couponNo: curRes.CouponNo },
            afterJson: { status: 'CANCELLED', cancelReason: 'SO_LINE_REMOVED_ON_EDIT' },
            reasonCode: 'SO_LINE_REMOVED_ON_EDIT',
            reasonText: `Removed coupon line from issued 103 ${so.WfRef || so.Id}`,
            userId: String(editExtStamp.userId || req.user.sub),
            ipAddress: req.ip,
          });
        }

        // Bypass 3: Unlocked native 103 edits must enforce giveaway quota & central net stock on deltas
        // and reconcile wf.GiveawayWithdrawal rows atomically.
        const nativeTxQ = txQueryFn(tx);
        const {
          acquireGiveawayLocksTx,
          classifyGiveawayCatalogGood,
          linePieces: gwLinePieces,
        } = require('../services/giveaway-quota');
        const beforeCatalogGwByGood = new Map();
        for (const bl of beforeLines || []) {
          if (!Boolean(bl.IsGiveaway ?? bl.isGiveaway)) continue;
          const bgid = bl.GoodId ?? bl.goodId;
          if (!bgid) continue;
          const bcat = await classifyGiveawayCatalogGood(nativeTxQ, bgid);
          if (bcat.found && (!bcat.isCatalogGiveaway || bcat.isBagGiveaway)) continue;
          const k = String(bgid);
          beforeCatalogGwByGood.set(k, (beforeCatalogGwByGood.get(k) || 0) + gwLinePieces(bl));
        }
        const afterCatalogGwByGood = new Map();
        const afterCatalogGwLines = [];
        for (const al of lines || []) {
          if (!Boolean(al.isGiveaway ?? al.IsGiveaway)) continue;
          const agid = al.goodId ?? al.GoodId;
          if (!agid) continue;
          const acat = await classifyGiveawayCatalogGood(nativeTxQ, agid);
          if (acat.found && (!acat.isCatalogGiveaway || acat.isBagGiveaway)) continue;
          const k = String(agid);
          afterCatalogGwByGood.set(k, (afterCatalogGwByGood.get(k) || 0) + gwLinePieces(al));
          afterCatalogGwLines.push(al);
        }
        const allNativeGwGoods = [...new Set([...beforeCatalogGwByGood.keys(), ...afterCatalogGwByGood.keys()])];
        if (allNativeGwGoods.length > 0) {
          await acquireGiveawayLocksTx(nativeTxQ, { goodIds: allNativeGwGoods });
          const deltaLines = [];
          for (const gid of allNativeGwGoods) {
            const delta = (afterCatalogGwByGood.get(gid) || 0) - (beforeCatalogGwByGood.get(gid) || 0);
            if (delta > 0) {
              const sample = afterCatalogGwLines.find(l => String(l.goodId ?? l.GoodId) === gid);
              deltaLines.push({
                isGiveaway: true,
                goodId: gid,
                goodName: sample?.goodName || sample?.GoodName || gid,
                pieceQty: delta,
              });
            }
          }
          if (deltaLines.length > 0) {
            const nativeQuota = await checkGiveawayQuota({
              queryFn: nativeTxQ,
              salesUserId: so.SalesUserId || req.user.sub,
              lines: deltaLines,
            });
            if (!nativeQuota.ok) {
              const p = nativeQuota.problems[0] || {};
              throw Object.assign(new Error(quotaErrorMessage(nativeQuota.problems)), {
                status: 409,
                code: p.reason === 'CENTRAL_STOCK_INSUFFICIENT' ? 'GIVEAWAY_CENTRAL_STOCK_INSUFFICIENT' : 'GIVEAWAY_QUOTA_INSUFFICIENT',
                canBorrow: Boolean(p.canBorrow),
                problems: nativeQuota.problems,
              });
            }
          }
        }

        await tx.request().input('id', sql.VarChar(50), so.Id).query(`DELETE FROM dbo.SODTRemark WHERE SOID=@id; DELETE FROM dbo.SODT WHERE SOID=@id; DELETE FROM wf.SalesOrderLineExt WHERE SOID=@id;`);

        const hasGiveawayApproval = await hasGiveawayApprovalColumns();
        const hasExcludedCols = await hasExcludedCutTicketColumns();
        const hasGiveawayQtyTon = await hasGiveawayQtyTonColumn();
        const isMixedOrder = isMixedCutTicketLines(lines);
        // 4-bucket ListNo order matching Migration 329 (wf.sp_ConfirmSalesOrder):
        //   0: paid commercial sale lines -> dbo.SODT + SalesOrderLineExt
        //   1: approved 1003/1004 fertilizer giveaway lines -> dbo.SODT (฿0, FreeFlag='N') + SalesOrderLineExt (IsGiveaway=1)
        //   2: excluded mixed cut-ticket lines -> SalesOrderLineExt only
        //   3: promo 1005 / bag 1000 (and unapproved fert giveaways) -> SalesOrderLineExt only
        const isApprovedFertGwLine = (l, idx) =>
          isFertGiveawayDraftLine(l) && String(checked[idx]?.giveaway?.status || '').toUpperCase() === 'APPROVED';
        const paidCount = lines.filter(l => !l.isGiveaway && (!isMixedOrder || !isCutTicketLine(l))).length;
        const approvedFertCount = lines.filter((l, idx) => isApprovedFertGwLine(l, idx)).length;
        const excludedCutCount = isMixedOrder ? lines.filter(l => !l.isGiveaway && isCutTicketLine(l)).length : 0;
        let nextPaidNo = 0;
        let nextFertSodtNo = paidCount;
        let nextExcludedCutNo = paidCount + approvedFertCount;
        let nextGiveawayExtNo = paidCount + approvedFertCount + excludedCutCount;
        let saleSeq = 0;
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i];
          const isFertGw = isFertGiveawayDraftLine(l);
          const isApprovedFertGw = isApprovedFertGwLine(l, i);
          const gwQty = l.isGiveaway
            ? resolveGiveawayQuantities(l, {
                found: l._serverGoodGroupId !== undefined,
                isFertilizerGood: isFertGw,
                goodGroupId: l._serverGoodGroupId ?? l.goodGroupId ?? l.GoodGroupId ?? null,
              })
            : null;
          const lineListNo = isApprovedFertGw
            ? ++nextFertSodtNo
            : l.isGiveaway
              ? ++nextGiveawayExtNo
              : (isMixedOrder && isCutTicketLine(l) ? ++nextExcludedCutNo : ++nextPaidNo);
          const lr = tx.request();
          lr.input('soId', sql.VarChar(50), so.Id);
          lr.input('lineNum', sql.Int, lineListNo);
          lr.input('goodId', sql.NVarChar(20), String(l.goodId));
          lr.input('goodName', sql.NVarChar(200), l.goodName ? String(l.goodName) : '');
          const effQtyTon = l.isGiveaway ? gwQty.qtyTon : Number(l.qtyTon);
          const lineMasterQty = (l.isGiveaway && !isFertGw) ? 0 : (l.masterQty === undefined || l.masterQty === null ? effQtyTon : Number(l.masterQty));
          const lineChildQty = (l.isGiveaway && !isFertGw) ? 0 : (l.childQty === undefined || l.childQty === null ? 0 : Number(l.childQty));
          lr.input('qtyTon', sql.Decimal(12,3), effQtyTon);
          lr.input('qtyBag', sql.Int, l.isGiveaway ? gwQty.qtyBag : (Number(l.qtyBag) || Math.round(Number(l.qtyTon) * 20)));
          lr.input('masterQty', sql.Decimal(12,3), lineMasterQty);
          lr.input('childQty', sql.Decimal(12,3), lineChildQty);
          lr.input('salesMasterQty', sql.Decimal(12,3), ((!l.isGiveaway || isFertGw) && splitSpecified) ? lineMasterQty : null);
          lr.input('salesChildQty', sql.Decimal(12,3), ((!l.isGiveaway || isFertGw) && splitSpecified) ? lineChildQty : null);
          const effectiveInvoicePrice = isApprovedFertGw
            ? 0
            : (stagedBooking && !l.isGiveaway && (!isMixedOrder || !isCutTicketLine(l))
              ? (stagedBooking.invoicePriceByLineNo.get(lineListNo) ?? Number(l.pricePerTon))
              : Number(l.pricePerTon));
          lr.input('pricePerTon', sql.Decimal(12,2), effectiveInvoicePrice);
          lr.input('netPricePerTon', sql.Decimal(12,2), checked[i].net);
          lr.input('isGiveaway', sql.Bit, l.isGiveaway ? 1 : 0);
          lr.input('freeFlag', sql.NVarChar(1), isApprovedFertGw ? 'N' : (l.isGiveaway ? 'Y' : 'N'));
          lr.input('refControlTicketNo', sql.NVarChar(30), l.refControlTicketNo || null);
          lr.input('isControlTicketDrawn', sql.Bit, l.isControlTicketDrawn ? 1 : 0);
          lr.input('isCouponDrawn', sql.Bit, l.isCouponDrawn ? 1 : 0);
          lr.input('couponReservationId', sql.Int, l.couponReservationId ? Number(l.couponReservationId) : null);
          lr.input('refCouponDocuNo', sql.VarChar(50), l.refCouponDocuNo || null);
          if (hasGiveawayApproval) {
            const g = checked[i].giveaway;
            lr.input('giveawayApprovalStatus', sql.NVarChar(20), g ? g.status : null);
            lr.input('giveawayApprovedBy', sql.Int, g?.by ?? null);
            lr.input('giveawayApprovedAt', sql.DateTime2, g?.at ? new Date(g.at) : null);
            lr.input('giveawayApprovalNote', sql.NVarChar(300), g?.note ?? null);
          }
          const lineLoadSeq = (l.isGiveaway && !isFertGw)
            ? null
            : (order.loadInOrder === false
              ? null
              : (order.loadInOrder === true
                ? (Number(l.loadSequence) > 0 ? Number(l.loadSequence) : ++saleSeq)
                : (l.loadSequence || null)));
          lr.input('loadSequence', sql.Int, lineLoadSeq);

          if (l.isGiveaway && !isApprovedFertGw) {
            lr.input('pieces', sql.Int, gwQty.qtyBag);
            if (hasGiveawayQtyTon) {
              lr.input('giveawayQtyTon', sql.Decimal(12, 3), isFertGw && gwQty.qtyTon > 0 ? gwQty.qtyTon : null);
            }
            await lr.query(`
              INSERT INTO wf.SalesOrderLineExt (SOID, ListNo, NetPricePerTon, IsGiveaway, RebateBooked, RefControlTicketNo, IsControlTicketDrawn, MasterQty, ChildQty, SalesMasterQty, SalesChildQty, LoadSequence, GiveawayGoodId, GiveawayGoodCode, GiveawayGoodName, GiveawayPieces${hasGiveawayQtyTon ? ', GiveawayQtyTon' : ''}${giveawayApprovalInsertColumns(hasGiveawayApproval)})
              SELECT @soId, @lineNum, @netPricePerTon, 1, 0, @refControlTicketNo, @isControlTicketDrawn, @masterQty, @childQty, @salesMasterQty, @salesChildQty, @loadSequence, @goodId, g.GoodCode, COALESCE(NULLIF(@goodName, ''), g.GoodName1), @pieces${hasGiveawayQtyTon ? ', @giveawayQtyTon' : ''}${giveawayApprovalInsertValues(hasGiveawayApproval)}
              FROM dbo.EMGood g WHERE g.GoodID = @goodId;
            `);
            continue;
          }

          if (isMixedOrder && isCutTicketLine(l) && hasExcludedCols) {
            lr.input('goodCode', sql.NVarChar(50), l.goodCode ? String(l.goodCode) : null);
            await lr.query(`
              INSERT INTO wf.SalesOrderLineExt (
                SOID, ListNo, NetPricePerTon, IsGiveaway, RebateBooked, RefControlTicketNo, IsControlTicketDrawn,
                MasterQty, ChildQty, SalesMasterQty, SalesChildQty, LoadSequence,
                IsCouponDrawn, CouponReservationId, RefCouponDocuNo,
                ExcludedGoodId, ExcludedGoodCode, ExcludedGoodName, ExcludedQtyTon, ExcludedQtyBag
                ${giveawayApprovalInsertColumns(hasGiveawayApproval)}
              )
              SELECT
                @soId, @lineNum, @netPricePerTon, 0, 0, @refControlTicketNo, @isControlTicketDrawn,
                @masterQty, @childQty, @salesMasterQty, @salesChildQty, @loadSequence,
                @isCouponDrawn, @couponReservationId, @refCouponDocuNo,
                @goodId, COALESCE(NULLIF(@goodCode, ''), g.GoodCode), COALESCE(NULLIF(@goodName, ''), g.GoodName1), @qtyTon, @qtyBag
                ${giveawayApprovalInsertValues(hasGiveawayApproval)}
              FROM dbo.EMGood g WHERE g.GoodID = @goodId;
            `);
            if (l.couponReservationId) {
              const bindRes = await tx.request()
                .input('resId', sql.Int, Number(l.couponReservationId))
                .input('soIdStr', sql.VarChar(50), String(so.Id))
                .input('wfRefStr', sql.VarChar(50), String(so.WfRef || so.ImportedDocuNo || ''))
                .input('lineNum', sql.Int, lineListNo)
                .input('tripIdVal', sql.Int, targetTripId || null)
                .query(`
                  UPDATE wf.CouponReservation
                  SET CarrierSoId = @soIdStr,
                      CarrierDocuNo = COALESCE(NULLIF(@wfRefStr, ''), CarrierDocuNo),
                      LineNum = @lineNum,
                      TripId = COALESCE(TripId, @tripIdVal),
                      ExpiresAt = NULL,
                      UpdatedAt = GETUTCDATE()
                  WHERE Id = @resId AND Status = 'RESERVED'
                `);
              if (Number(bindRes.rowsAffected?.[0]) === 0) {
                throw Object.assign(new Error(`ไม่สามารถผูกการจองตั๋วรหัส ${l.couponReservationId} เข้ากับบิลได้ (สถานะเปลี่ยนไปแล้ว)`), { status: 409 });
              }
            }
            continue;
          }

          if (isApprovedFertGw) {
            lr.input('pieces', sql.Int, gwQty.qtyBag);
            if (hasGiveawayQtyTon) {
              lr.input('giveawayQtyTon', sql.Decimal(12, 3), gwQty.qtyTon > 0 ? gwQty.qtyTon : null);
            }
          }
          await lr.query(`
            INSERT INTO dbo.SODT (
              SOID, ListNo, GoodID, GoodName, InveID, LocaID,
              GoodUnitID1, GoodPrice1, GoodQty1, GoodUnitID2, GoodStockRate1, GoodQty2, GoodPrice2,
              GoodDiscAmnt, MiscChargAmnt, SumExcludeAmnt, GoodAmnt,
              GoodCompareQty, ShipDate, RemaBefoQty, ResvAmnt1, ResvAmnt2, MarkUpAmnt, CommisAmnt, AfterMarkupamnt,
              DocuType, LotFlag, SerialFlag, GoodType, VatType, StockFlag, GoodFlag,
              RemaQty, ReserveQty, FreeFlag, GoodStockRate2, GoodStockUnitID, GoodStockQty,
              GoodCost, GoodRemaQty1, GoodRemaQty2, POQty, RemaQtyPkg, Expireflag, Poststock,
              RemaGoodStockQty, remaamnt, CheckFlag, MasterQty, ChildQty
            )
            SELECT
              @soId, @lineNum, @goodId, COALESCE(NULLIF(@goodName, ''), g.GoodName1), 1000, 1000,
              NULL, 0, 0, COALESCE(g.MainGoodUnitID, 1002), 0, @qtyTon, @pricePerTon,
              0, 0, 0, ROUND(@qtyTon * @pricePerTon,2),
              0, h.ShipDate, 0, 0, 0, 0, 0, ROUND(@qtyTon * @pricePerTon,2),
              '103', 'N', 'N', '1', COALESCE(g.VatType, '3'), '-1', 'G',
              @qtyTon, 0, @freeFlag, 1, COALESCE(g.MainGoodUnitID, 1002), @qtyTon,
              0, @qtyTon, @qtyTon, @qtyTon, @qtyTon, 'N', 'N',
              @qtyTon, ROUND(@qtyTon * @pricePerTon,2), 'Y', @masterQty, @childQty
            FROM dbo.EMGood g
            CROSS JOIN dbo.SOHD h
            WHERE g.GoodID = @goodId AND h.SOID = @soId;

            ${isApprovedFertGw
              ? `INSERT INTO wf.SalesOrderLineExt (SOID, ListNo, NetPricePerTon, IsGiveaway, RebateBooked, RefControlTicketNo, IsControlTicketDrawn, MasterQty, ChildQty, SalesMasterQty, SalesChildQty, LoadSequence, GiveawayGoodId, GiveawayGoodCode, GiveawayGoodName, GiveawayPieces${hasGiveawayQtyTon ? ', GiveawayQtyTon' : ''}${hasExcludedCols ? ', IsCouponDrawn, CouponReservationId, RefCouponDocuNo' : ''}${giveawayApprovalInsertColumns(hasGiveawayApproval)})
            SELECT @soId, @lineNum, @netPricePerTon, 1, 0, @refControlTicketNo, @isControlTicketDrawn, @masterQty, @childQty, @salesMasterQty, @salesChildQty, @loadSequence, @goodId, g.GoodCode, COALESCE(NULLIF(@goodName, ''), g.GoodName1), @pieces${hasGiveawayQtyTon ? ', @giveawayQtyTon' : ''}${hasExcludedCols ? ', @isCouponDrawn, @couponReservationId, @refCouponDocuNo' : ''}${giveawayApprovalInsertValues(hasGiveawayApproval)}
            FROM dbo.EMGood g WHERE g.GoodID = @goodId;`
              : `INSERT INTO wf.SalesOrderLineExt (SOID, ListNo, NetPricePerTon, IsGiveaway, RebateBooked, RefControlTicketNo, IsControlTicketDrawn, MasterQty, ChildQty, SalesMasterQty, SalesChildQty, LoadSequence${hasExcludedCols ? ', IsCouponDrawn, CouponReservationId, RefCouponDocuNo' : ''}${giveawayApprovalInsertColumns(hasGiveawayApproval)})
            VALUES (@soId, @lineNum, @netPricePerTon, @isGiveaway, 0, @refControlTicketNo, @isControlTicketDrawn, @masterQty, @childQty, @salesMasterQty, @salesChildQty, @loadSequence${hasExcludedCols ? ', @isCouponDrawn, @couponReservationId, @refCouponDocuNo' : ''}${giveawayApprovalInsertValues(hasGiveawayApproval)});`}
          `);
          if (l.couponReservationId) {
            const bindRes = await tx.request()
              .input('resId', sql.Int, Number(l.couponReservationId))
              .input('soIdStr', sql.VarChar(50), String(so.Id))
              .input('wfRefStr', sql.VarChar(50), String(so.WfRef || so.ImportedDocuNo || ''))
              .input('lineNum', sql.Int, lineListNo)
              .input('tripIdVal', sql.Int, targetTripId || null)
              .query(`
                UPDATE wf.CouponReservation
                SET CarrierSoId = @soIdStr,
                    CarrierDocuNo = COALESCE(NULLIF(@wfRefStr, ''), CarrierDocuNo),
                    LineNum = @lineNum,
                    TripId = COALESCE(TripId, @tripIdVal),
                    ExpiresAt = NULL,
                    UpdatedAt = GETUTCDATE()
                WHERE Id = @resId AND Status = 'RESERVED'
              `);
            if (Number(bindRes.rowsAffected?.[0]) === 0) {
              throw Object.assign(new Error(`ไม่สามารถผูกการจองตั๋วรหัส ${l.couponReservationId} เข้ากับบิลได้ (สถานะเปลี่ยนไปแล้ว)`), { status: 409 });
            }
          }
        }
        await tx.request().input('SOID',sql.VarChar(50),String(so.Id)).execute('wf.usp_RefreshBookingHeader');
        await tx.request().input('SOID',sql.VarChar(50),String(so.Id)).execute('wf.usp_WriteBookingDescription');

        if (allNativeGwGoods.length > 0) {
          await restoreGiveawayWithdrawalsForSoTx(tx, so);
          if (afterCatalogGwLines.length > 0) {
            const { deductGiveawayWithdrawalsAtConfirm } = require('../services/draft-confirmation');
            await deductGiveawayWithdrawalsAtConfirm({
              confirmationQuery: nativeTxQ,
              lines: afterCatalogGwLines.map(al => ({
                GoodId: al.goodId ?? al.GoodId,
                GoodCode: al.goodCode ?? al.GoodCode,
                GoodName: al.goodName ?? al.GoodName,
                QtyTon: 0,
                QtyBag: gwLinePieces(al),
                IsGiveaway: 1,
              })),
              so: { ...so, CustId: custId, SalesUserId: so.SalesUserId || req.user.sub },
              req,
              newSoid: so.Id,
            });
          }
        }

        if (stagedBooking) {
          const savedSnap = await finalizeRevisedBookingPriceSnapshots(rebateTxQ, {
            bookingId: so.Id,
            snapshotRevision: stagedBooking.nextSnapshotRevision,
            decisions: stagedBooking.stagedSnapshots,
            ticketLineNos: stagedBooking.ticketLineNos,
            revisionSource: 'NATIVE_EDIT',
            revisedByUserId: editExtStamp.userId,
            revisedActorUserId: editExtStamp.actorUserId,
            revisionReason: 'Edited in WF-SaleApp',
          });
          newSnapshotRevision = savedSnap.snapshotRevision;
          await require('../services/policy-contract').logChangeEvent(tx, {
            entityType: 'SO_BOOKING_SNAPSHOT',
            entityId: String(so.Id),
            action: 'REVISE',
            beforeJson: { snapshotRevision: stagedBooking.prevSnapshotRevision, lineCount: latestSnapshot.rows.length },
            afterJson: { snapshotRevision: newSnapshotRevision, lineCount: stagedBooking.stagedSnapshots.length },
            reasonCode: 'NATIVE_SO_EDIT',
            reasonText: 'Edited in WF-SaleApp',
            userId: String(editExtStamp.userId || req.user.sub),
            ipAddress: req.ip,
          });
        }

        const uncataloguedNative = await findUncataloguedGiveawayLines(txQueryFn(tx), lines);
        if (uncataloguedNative.length) {
          await recordUncataloguedGiveawayIncidentsTx(tx, {
            soid: Number(so.Id) || null,
            docuNo: so.WfRef || null,
            uncataloguedLines: uncataloguedNative,
          });
        }

        // Owner 2026-10-09: a change in goods, tons or price voids the WinSpeed approval — the booking goes back
        // to waiting (AppvFlag W) and ships only after it is approved again (an unlock that kept AI69-06841 on a
        // bill raised from 1 t to 2 t, UAT SHP-03)
        if (materialChange(beforeLines, lines, {
          snapshotBefore: hasBookingSnapshot ? latestSnapshot.rows : null,
          stagedAfter: stagedBooking ? stagedBooking.stagedSnapshots : null,
        })) {
          // through a wf procedure: the app login has no UPDATE on SOHD.AppvFlag (migration 148)
          const r = await tx.request().input('SOID', sql.Int, Number(so.Id)).execute('wf.usp_ResetBookingApproval');
          const row = r.recordset?.[0];
          approvalReset = Number(row?.Affected) > 0 ? (row.VoidedDocuNo || '-') : null;
        }
      });
      await audit(null, so.Id, req.user.sub, 'UPDATED', so.Status, so.Status, null, req.ip);
      if (approvalReset) {
        await audit(null, so.Id, req.user.sub, 'WINSPEED_APPROVAL_RESET', so.Status, so.Status,
          `แก้สินค้า/จำนวน/ราคา — ยกเลิกใบอนุมัติเดิม ${approvalReset} ต้องอนุมัติใน WinSpeed ใหม่`, req.ip);
      }
      broadcast('so_updated', { id: so.Id, action: 'updated' });
      return res.json({
        id: so.Id,
        wfRef: so.WfRef,
        needsApproval: false,
        winspeedReapprovalRequired: Boolean(approvalReset),
        voidedApproval: approvalReset || null,
        ...(newSnapshotRevision != null ? { snapshotRevision: newSnapshotRevision } : {}),
      });
    }

    await assertDraftNotDriftedInWinSpeed(so);

    await wfTransaction(async tx => {
      let { soPrefix, custId, custName, controlTicketNo, deliveryDate, requestedAt, isOwnTruck, noTruckRequired, pSling, remark, lines, rebateDiscountAmt, creditDays, truckRemark, billRemark, transpId } = order;
      await assertCustomerWithinWriteScope(req.user,custId,txQueryFn(tx));
      const truckPlate = order.truckPlate || null;

      // R6-1: Sanitize client-supplied lines by stripping private internal markers
      stripPrivateLineFields(lines);
      await classifyAndAuthorizeGiveawayLines(req, txQueryFn(tx), lines);

      const promoResolved = resolvePromoZeroControlTicket({
        isPromoZeroControlTicket: order.isPromoZeroControlTicket,
        soPrefix,
        truckPlate,
        lines,
      });
      const isPromoZeroValidated = promoResolved.isPromoZeroControlTicket;
      const rawTruckInput = String(truckPlate || '').trim();
      const isControlTicket = Boolean(order.isControlTicket || isControlTicketPlate(rawTruckInput) || soPrefix === 'AI' || isPromoZeroValidated);
      if (isControlTicket && !isPromoZeroValidated && !hasPermission(req.user, 'so.control-ticket')) {
        throw Object.assign(new Error('Role ของท่านไม่มีสิทธิ์จำหน่ายตั๋วคุม (อนุญาตเฉพาะ Counter Sale และผู้มีสิทธิ์เท่านั้น)'), { status: 403 });
      }

      // R5-2: Validate and lock coupon reservations BEFORE evaluating line prices
      const editActor = {
        userId: req.user?.sub || req.user?.id,
        altUserIds: so.SalesUserId ? [Number(so.SalesUserId)] : [],
        role: req.user?.role,
        principal: req.user
      };
      const validatedLineIndexes = await validateAndLockCouponReservations(tx, lines, order.custId, so.Id, editActor, order.soPrefix || so.SoPrefix, { allowResize: true });

      // Evaluate line prices against authoritative server master (dbo.EMSetPriceDT / HD)
      let orderNeedsApproval = false;
      let lineEvaluations = [];
      const discountLimits = await readDiscountLimits();
      for (let lIdx = 0; lIdx < lines.length; lIdx++) {
        const l = lines[lIdx];
        const isCouponValidated = validatedLineIndexes instanceof Set && validatedLineIndexes.has(lIdx);
        const evalResult = await evaluateLinePrice(l, custId, deliveryDate || null, {
          isCouponValidated,
          discountLimits,
          isRebateTicketValidated: Boolean(l.isRebateTicket),
          isPromoZeroControlTicketValidated: isPromoZeroValidated,
        });
        lineEvaluations.push(evalResult);
        if (evalResult.requiresApproval) {
          orderNeedsApproval = true;
          needsApproval = true;
        }
      }

      ({ lines, paired: lineEvaluations } = sortOrderLinesWithBuckets(lines, lineEvaluations));

      const has141 = await checkMigration141();
      const has292 = await checkMigration292(txQueryFn(tx));
      const existingRow = (await tx.request().input('id', sql.Int, so.Id).query(`
        SELECT SoPrefix, CustId, SalesUserId, DocumentRevision, PricingFingerprint, RequiresPriceApproval, PriceApprovalStatus,
               TripId, RebateDiscountAmt${has141 ? ', AppliedRebateClaimId, ClaimDiscountAmt' : ''}${has292 ? ', ReservedSOID' : ''}
        FROM wf.SalesOrder WITH (UPDLOCK, HOLDLOCK)
        WHERE Id = @id
      `)).recordset[0];
      if (!existingRow) throw Object.assign(new Error('Draft no longer exists'), { status: 409 });

      const queryTx = txQueryFn(tx);
      const custChanged = String(custId) !== String(existingRow.CustId || '');
      const rawUpdSalesId = order.salesUserId !== undefined && order.salesUserId !== null && String(order.salesUserId).trim() !== ''
        ? Number(order.salesUserId)
        : null;
      const salesUserChanged = Boolean(rawUpdSalesId && rawUpdSalesId !== Number(existingRow.SalesUserId));
      if (salesUserChanged) {
        const updOwner = resolveSalesOwner(req, rawUpdSalesId);
        const updScope = await getVisibleScope(req.user, queryTx);
        if (!inScope(updScope, { userId: updOwner.salesUserId })) {
          throw Object.assign(Error('สิทธิ์ของผู้ขายเปลี่ยนแล้ว กรุณาโหลดใหม่'), { status: 403 });
        }
      }
      let nextSalesUserId = existingRow.SalesUserId ?? so.SalesUserId;
      let updateAttribution = null;
      if (custChanged || salesUserChanged) {
        updateAttribution = await resolveSalesAttribution(queryTx, {
          custId,
          req,
          explicitSalesUserId: salesUserChanged ? rawUpdSalesId : null,
        });
        if (updateAttribution?.salesUserId) {
          nextSalesUserId = updateAttribution.salesUserId;
        }
      }

      const hasReservedNative103 = Boolean(has292 && existingRow.ReservedSOID);
      if (hasReservedNative103) {
        await assertDraftNotDriftedInWinSpeed(so, {
          queryFn: queryTx,
          knownReservedSoid: existingRow.ReservedSOID,
        });
      }
      if (hasReservedNative103 && String(soPrefix) !== String(existingRow.SoPrefix)) {
        throw Object.assign(
          new Error(`ไม่สามารถเปลี่ยนประเภทบิล (I/K) ได้ เนื่องจากจองเลขที่เอกสาร 103 (${so.WfRef}) ใน WinSpeed แล้ว — หากต้องการเปลี่ยนเล่มกรุณายกเลิกบิลนี้และสร้างบิลใหม่`),
          { status: 400 }
        );
      }

      const yy = (new Date().getFullYear() + 543 - 2500).toString().slice(-2);
      // Extract the sequence number from the existing WfRef (e.g. 'WF69I-00001' or 'I69-00001' -> '00001')
      const seqMatch = so.WfRef ? so.WfRef.match(/-(\d+)$/) : null;
      const seq = seqMatch ? seqMatch[1] : '00001';
      const newWfRef = hasReservedNative103 ? String(so.WfRef) : `${soPrefix}${yy}-${seq}`;

      const soReq = tx.request();
      soReq.input('id',                sql.Int,           so.Id);
      soReq.input('soPrefix',          sql.NVarChar(5),   String(soPrefix));
      soReq.input('wfRef',             sql.NVarChar(30),  String(newWfRef));
      soReq.input('custId',            sql.NVarChar(20),  String(custId));
      soReq.input('custName',          sql.NVarChar(200), custName ? String(custName) : '');
      let effectiveTruckPlate = isPromoZeroValidated
        ? promoResolved.truckPlate
        : isControlTicket
          ? (isControlTicketPlate(rawTruckInput) ? rawTruckInput.slice(0, 100) : 'ตั๋วคุม')
          : (!isPlaceholderPlate(rawTruckInput) ? rawTruckInput || null : null);
      if (!isControlTicket && effectiveTruckPlate) {
        effectiveTruckPlate = formatPlateForBillLines(effectiveTruckPlate, lines, 30);
      }
      const effectiveNoTruckRequired = isControlTicket ? 1 : toBit(noTruckRequired);
      assertMixedBillForFertilizerGiveaway(lines, isPromoZeroValidated);

      // R11 U-7/U-8: แก้จำนวนของแถมต้องตรวจโควต้าใหม่ (ไม่นับบรรทัดเดิมของบิลนี้) + per-GoodId lock
      const editGwGoodIds = (lines || []).filter(l => l.isGiveaway && (l.goodId || l.GoodId)).map(l => String(l.goodId || l.GoodId));
      if (editGwGoodIds.length > 0) {
        await require('../services/giveaway-quota').acquireGiveawayLocksTx(txQueryFn(tx), { goodIds: editGwGoodIds });
      }
      const editQuota = await checkGiveawayQuota({ queryFn: txQueryFn(tx), salesUserId: nextSalesUserId, lines, excludeSoId: so.Id });
      if (!editQuota.ok) {
        const p = editQuota.problems[0] || {};
        throw Object.assign(new Error(quotaErrorMessage(editQuota.problems)), {
          status: 400,
          code: p.reason === 'CENTRAL_STOCK_INSUFFICIENT' ? 'GIVEAWAY_CENTRAL_STOCK_INSUFFICIENT' : 'GIVEAWAY_OVER_QUOTA',
          canBorrow: Boolean(p.canBorrow),
          problems: editQuota.problems,
        });
      }

      // R9-3: Read TripId from wf.SalesOrder (row lock) and keep it unless payload explicitly sets tripId
      const effectiveTripId = order.tripId !== undefined
        ? (order.tripId ? Number(order.tripId) : null)
        : (existingRow.TripId !== undefined ? existingRow.TripId : (so.TripId || null));

      // Both the source and destination trip must remain visible while membership
      // changes. Checking only the destination would allow detaching a bill from
      // a mixed/foreign trip through a crafted API request.
      const membershipTrips=[...new Set([existingRow.TripId,effectiveTripId].filter(Boolean).map(Number))].sort((a,b)=>a-b);
      for(const membershipTrip of membershipTrips)await require('../services/trip-membership-lock').lockTripForMembership(tx,membershipTrip,req.user);

      if (effectiveTripId !== existingRow.TripId) {
        await audit(tx, so.Id, req.user.sub, 'TRIP_CHANGED', so.Status, so.Status,
          `Trip changed from ${existingRow.TripId ?? 'NULL'} to ${effectiveTripId ?? 'NULL'}`, req.ip);
      }

      // R9-1: Protect rebate discount on SALES edit (who cannot see rebate)
      const canEditRebate = canViewRebateAmounts(req.user);
      const effectiveRebateDiscount = canEditRebate
        ? (rebateDiscountAmt !== undefined ? Math.max(0, Number(rebateDiscountAmt) || 0) : Number(existingRow.RebateDiscountAmt || 0))
        : Number(existingRow.RebateDiscountAmt || 0);

      const claimDiscountAmt = Number(existingRow.ClaimDiscountAmt || 0);
      if (effectiveRebateDiscount < claimDiscountAmt) {
        throw Object.assign(new Error(`ยอดส่วนลดรีเบท (฿${effectiveRebateDiscount.toLocaleString()}) ต้องไม่น้อยกว่าส่วนลดเคลมที่ผูกไว้ (฿${claimDiscountAmt.toLocaleString()})`), { status: 400 });
      }

      await assertPriceBookLinesSellable({ lines, asOfDate: deliveryDate || null, queryFn: queryTx });
      await assertPricesAboveCost({
        lines,
        asOfDate: deliveryDate || null,
        rebateDiscountAmt: effectiveRebateDiscount,
        queryFn: queryTx,
        isPromoZeroControlTicketValidated: isPromoZeroValidated,
      });

      soReq.input('truckPlate',        sql.NVarChar(100), effectiveTruckPlate);
      soReq.input('controlTicketNo',   sql.NVarChar(20),  controlTicketNo ? String(controlTicketNo) : null);
      soReq.input('deliveryDate',      sql.Date,          deliveryDate ? new Date(deliveryDate) : null);
      soReq.input('requestedAt',       sql.DateTime2,     toSqlDateTime(requestedAt));
      soReq.input('isOwnTruck',        sql.Bit,           toBit(isOwnTruck));
      soReq.input('noTruckRequired',   sql.Bit,           effectiveNoTruckRequired);
      soReq.input('pSling',            sql.Bit,           toBit(pSling));
      soReq.input('remark',            sql.NVarChar(500), remark || null);
      soReq.input('rebateDiscountAmt', sql.Decimal(12,2), effectiveRebateDiscount);
      soReq.input('creditDays',        sql.Int,           parseNullableAgingInput(creditDays) ?? 30);
      soReq.input('truckRemark',       sql.NVarChar(500), truckRemark || null);
      soReq.input('billRemark',        sql.NVarChar(500), billRemark || null);
      soReq.input('transpId',          sql.Int,           transpId || null);
      soReq.input('tripId',            sql.Int,           effectiveTripId);

      const currentRev = Number(existingRow.DocumentRevision) || 1;
      const pricingFingerprint = calculatePricingFingerprint(lines);
      const pricingChanged = pricingFingerprint !== existingRow.PricingFingerprint;
      // A bill saved before the 18 Nov 2026 rules keeps its prices; only a new price is held to them.
      const priceRule = pricingChanged ? priceRuleError(lineEvaluations, discountLimits) : null;
      if (priceRule) throw priceRule;
      const newRev = currentRev + (pricingChanged ? 1 : 0);
      needsApproval = pricingChanged ? orderNeedsApproval : !!existingRow.RequiresPriceApproval && existingRow.PriceApprovalStatus !== 'APPROVED';

      soReq.input('requiresPriceApproval', sql.Bit, pricingChanged ? (orderNeedsApproval ? 1 : 0) : existingRow.RequiresPriceApproval);
      soReq.input('priceApprovalStatus', sql.VarChar(20), pricingChanged ? (orderNeedsApproval ? 'PENDING' : 'NONE') : existingRow.PriceApprovalStatus);
      soReq.input('documentRevision',    sql.Int,           newRev);
      soReq.input('pricingFingerprint',  sql.VarChar(64),   pricingFingerprint);
      const editDraftStamp = resolveTraceStamp(req.user);
      const hasPromoZeroDraftCol = await hasColumn(queryTx, 'wf.SalesOrder', 'IsPromoZeroControlTicket');
      const hasAttrUpdateCols = Boolean(updateAttribution) && await hasAttributionColumns(queryTx, 'wf.SalesOrder');
      soReq.input('splitSpecified',      sql.Bit,           splitSpecified ? 1 : 0);
      if (hasPromoZeroDraftCol) {
        soReq.input('isPromoZeroControlTicket', sql.Bit, isPromoZeroValidated ? 1 : 0);
      }
      if (updateAttribution) {
        soReq.input('salesUserId', sql.Int, nextSalesUserId);
      }
      if (hasAttrUpdateCols) {
        soReq.input('customerPrimaryEmpId',       sql.Int,          updateAttribution.customerPrimaryEmpId ?? null);
        soReq.input('customerPrimarySalesUserId', sql.Int,          updateAttribution.customerPrimarySalesUserId ?? null);
        soReq.input('resolvedEmpId',              sql.Int,          updateAttribution.resolvedEmpId ?? null);
        soReq.input('empIdSource',                sql.NVarChar(40), updateAttribution.empIdSource ?? null);
      }
      soReq.input('updatedBy',           sql.Int,           editDraftStamp.userId);
      soReq.input('updatedActor',        sql.Int,           editDraftStamp.actorUserId);

      await soReq.query(`
        UPDATE wf.SalesOrder SET
          SoPrefix = @soPrefix,
          WfRef = @wfRef,
          CustId = @custId,
          CustName = @custName,
          TruckPlate = @truckPlate,
          ControlTicketNo = @controlTicketNo,
          DeliveryDate = @deliveryDate,
          RequestedAt = @requestedAt,
          IsOwnTruck = @isOwnTruck,
          NoTruckRequired = @noTruckRequired,
          PSling = @pSling,
          Remark = @remark,
          ${updateAttribution ? 'SalesUserId = @salesUserId,' : ''}
          RebateDiscountAmt = @rebateDiscountAmt,
          CreditDays = @creditDays,
          TruckRemark = @truckRemark,
          BillRemark = @billRemark,
          TranspId = @transpId,
          TripId = @tripId,
          RequiresPriceApproval = @requiresPriceApproval,
          PriceApprovalStatus = @priceApprovalStatus,
          DocumentRevision = @documentRevision,
          PricingFingerprint = @pricingFingerprint,
          SplitSpecified = @splitSpecified,
          ${hasPromoZeroDraftCol ? 'IsPromoZeroControlTicket = @isPromoZeroControlTicket,' : ''}
          ${hasAttrUpdateCols ? 'CustomerPrimaryEmpId = @customerPrimaryEmpId, CustomerPrimarySalesUserId = @customerPrimarySalesUserId, ResolvedEmpId = @resolvedEmpId, EmpIdSource = @empIdSource,' : ''}
          UpdatedBy = @updatedBy,
          UpdatedActorUserId = @updatedActor,
          UpdatedAt = GETUTCDATE()
        WHERE Id = @id
      `);
      if (updateAttribution) {
        await logSalesAttribution(queryTx, {
          entityType: 'SO_DRAFT',
          eventType: 'UPDATE',
          salesOrderId: so.Id,
          docuNo: newWfRef,
          docuType: 0,
          custId,
          customerPrimaryEmpId: updateAttribution.customerPrimaryEmpId,
          customerPrimarySalesUserId: updateAttribution.customerPrimarySalesUserId,
          resolvedEmpId: updateAttribution.resolvedEmpId,
          resolvedDeptId: updateAttribution.resolvedDeptId,
          resolvedSalesUserId: nextSalesUserId,
          effectiveUserId: updateAttribution.effectiveUserId ?? editDraftStamp.userId,
          actorUserId: updateAttribution.actorUserId ?? editDraftStamp.actorUserId,
          empIdSource: updateAttribution.empIdSource,
        });
      }

      // Find previous coupon reservations to cancel any lines removed in this edit
      const prevCouponLines = (await tx.request()
        .input('id', sql.Int, so.Id)
        .query(`SELECT DISTINCT CouponReservationId FROM wf.SalesOrderLine WHERE SoId = @id AND CouponReservationId IS NOT NULL`)
      ).recordset?.map(r => r.CouponReservationId) || [];

      const newCouponResIds = new Set(lines.map(l => l.couponReservationId ? Number(l.couponReservationId) : null).filter(Boolean));
      for (const prevResId of prevCouponLines) {
        if (!newCouponResIds.has(Number(prevResId))) {
          await require('../services/coupon-authorization-hold').assertNoActiveAuthorization(tx,Number(prevResId));
          await tx.request()
            .input('resId', sql.Int, prevResId)
            .input('uid', sql.Int, req.user.sub)
            .query(`
              UPDATE wf.CouponReservation
              SET Status = 'CANCELLED',
                  CancelledAt = GETUTCDATE(),
                  CancelReason = 'SO_LINE_REMOVED_ON_EDIT',
                  CancelledBy = @uid,
                  UpdatedAt = GETUTCDATE()
              WHERE Id = @resId AND Status = 'RESERVED'
            `);
        }
      }

      // Delete existing lines
      await tx.request().input('id', sql.Int, so.Id).query(`DELETE FROM wf.SalesOrderLine WHERE SoId = @id`);

      // Insert new lines
      const hasGiveawayApproval = await hasGiveawayApprovalColumns();
      const editTripLoadInOrder = Boolean(req.body.loadInOrder);
      let saleSeq = 0;

      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];

        // R9-2: Derive NET floor server-side from active price list; ignore client value
        let derivedNetPrice = null;
        const isCouponOrGiveaway = Boolean(l.isGiveaway || l.isCouponDrawn || l.couponReservationId || l.refCouponDocuNo || l.isControlTicketDrawn || l.refControlTicketNo || l.isRebateTicket);
        if (!isCouponOrGiveaway) {
          try {
            const auth = await resolveAuthoritativePrice({
              custId: custId,
              goodId: l.goodId,
              goodCode: l.goodCode,
              asOfDate: deliveryDate ? String(deliveryDate).slice(0, 10) : null
            });
            if (auth && auth.hasAnnouncedPrice && auth.announcedPrice > 0) {
              derivedNetPrice = Number(auth.announcedPrice);
            }
          } catch (err) {
            if (err.code === 'AMBIGUOUS_CUSTOMER_ID') throw err;
            console.warn('[deriveNetPrice:edit] Failed to resolve authoritative price:', err.message);
          }
        }

        let lineGoodCode = l.goodCode ? String(l.goodCode) : '';
        if (!lineGoodCode && l.couponReservationId && l.goodId) {
          try {
            const gRow = (await tx.request().input('gid', sql.NVarChar(20), String(l.goodId)).query('SELECT TOP 1 GoodCode FROM dbo.EMGood WHERE GoodID = @gid')).recordset?.[0];
            if (gRow?.GoodCode) lineGoodCode = gRow.GoodCode;
          } catch { /* non-fatal */ }
        }

        // U-5 + Migration 323:
        // - Fertilizer giveaways (GoodGroupID 1003/1004) store decimal QtyTon, computed QtyBag,
        //   real MasterQty/ChildQty, and LoadSequence.
        // - Promo (1005) / bag (1000) giveaways keep QtyTon=0, MasterQty=0, ChildQty=0, QtyBag=pieces.
        const isGw = Boolean(l.isGiveaway);
        const isFertGw = isGw && (
          Boolean(l._isFertilizerGiveaway || l.isFertilizerGiveaway) ||
          isFertilizerGiveawayGroup(l._serverGoodGroupId ?? l.goodGroupId ?? l.GoodGroupId)
        );
        const gwQty = isGw
          ? resolveGiveawayQuantities(l, {
              found: l._serverGoodGroupId !== undefined,
              isFertilizerGood: isFertGw,
              goodGroupId: l._serverGoodGroupId ?? l.goodGroupId ?? l.GoodGroupId ?? null,
            })
          : null;
        const lineSeq = ((isGw && !isFertGw) || !editTripLoadInOrder)
          ? null
          : (Number(l.loadSequence) > 0 ? Number(l.loadSequence) : ++saleSeq);
        const lineQtyTon = isGw ? gwQty.qtyTon : Number(l.qtyTon);
        const lineQtyBag = isGw ? gwQty.qtyBag : (Number(l.qtyBag) || Math.round(Number(l.qtyTon) * 20));
        const lineMasterQty = (isGw && !isFertGw) ? 0 : (l.masterQty === undefined || l.masterQty === null ? lineQtyTon : Number(l.masterQty));
        const lineChildQty = (isGw && !isFertGw) ? 0 : (l.childQty === undefined || l.childQty === null ? 0 : Number(l.childQty));

        const lr = tx.request();
        lr.input('soId',                 sql.Int,           so.Id);
        lr.input('lineNum',              sql.Int,           i + 1);
        lr.input('goodId',               sql.NVarChar(20),  String(l.goodId));
        lr.input('goodName',             sql.NVarChar(200), l.goodName ? String(l.goodName) : '');
        lr.input('goodCode',             sql.NVarChar(50),  lineGoodCode);
        lr.input('qtyTon',               sql.Decimal(12,3), lineQtyTon);
        lr.input('qtyBag',               sql.Int,           lineQtyBag);
        lr.input('masterQty',            sql.Decimal(12,3), lineMasterQty);
        lr.input('childQty',             sql.Decimal(12,3), lineChildQty);
        const boundNetPrice = derivedNetPrice !== null && derivedNetPrice !== undefined ? derivedNetPrice : 0;
        lr.input('pricePerTon',          sql.Decimal(12,2), isGw ? 0 : Number(l.pricePerTon));
        lr.input('netPricePerTon',       sql.Decimal(12,2), isGw ? 0 : boundNetPrice);
        lr.input('isGiveaway',           sql.Bit,           isGw ? 1 : 0);
        lr.input('rebatePricingMode',    sql.VarChar(8),    isPromoZeroValidated ? null : normalizeRebatePricingMode(l));
        lr.input('refControlTicketNo',   sql.NVarChar(30),  l.refControlTicketNo || null);
        lr.input('isControlTicketDrawn', sql.Bit,           l.isControlTicketDrawn ? 1 : 0);
        lr.input('couponReservationId',   sql.Int,           l.couponReservationId ? Number(l.couponReservationId) : null);
        lr.input('refCouponDocuNo',       sql.VarChar(50),   l.refCouponDocuNo || null);
        lr.input('isCouponDrawn',         sql.Bit,           l.isCouponDrawn ? 1 : 0);
        lr.input('isRebateTicket',        sql.Bit,           l.isRebateTicket ? 1 : 0);
        addGiveawayApprovalInputs(lr, req, l, hasGiveawayApproval);
        lr.input('loadSequence',         sql.Int,           lineSeq);
        
        await lr.query(`
          INSERT INTO wf.SalesOrderLine
            (SoId, LineNum, GoodId, GoodName, GoodCode, QtyTon, QtyBag, MasterQty, ChildQty, PricePerTon, NetPricePerTon, IsGiveaway, RebatePricingMode, RefControlTicketNo, IsControlTicketDrawn, CouponReservationId, RefCouponDocuNo, IsCouponDrawn, IsRebateTicket, LoadSequence${giveawayApprovalInsertColumns(hasGiveawayApproval)})
          VALUES (@soId, @lineNum, @goodId, @goodName, @goodCode, @qtyTon, @qtyBag, @masterQty, @childQty, @pricePerTon, @netPricePerTon, @isGiveaway, @rebatePricingMode, @refControlTicketNo, @isControlTicketDrawn, @couponReservationId, @refCouponDocuNo, @isCouponDrawn, @isRebateTicket, @loadSequence${giveawayApprovalInsertValues(hasGiveawayApproval)})
        `);

        if (l.couponReservationId) {
          const updRes = await tx.request()
            .input('resId', sql.Int, Number(l.couponReservationId))
            .input('soIdStr', sql.VarChar(50), String(so.Id))
            .input('wfRefStr', sql.VarChar(50), String(newWfRef))
            .input('lineNum', sql.Int, i + 1)
            .input('tripIdVal', sql.Int, order.tripId ? Number(order.tripId) : null)
            .query(`
              UPDATE wf.CouponReservation
              SET CarrierSoId = @soIdStr,
                  CarrierDocuNo = @wfRefStr,
                  LineNum = @lineNum,
                  TripId = COALESCE(TripId, @tripIdVal),
                  ExpiresAt = NULL,
                  UpdatedAt = GETUTCDATE()
              WHERE Id = @resId AND Status = 'RESERVED'
            `);
          if (updRes.rowsAffected[0] === 0) {
            throw Object.assign(new Error(`ไม่สามารถผูกการจองตั๋วรหัส ${l.couponReservationId} เข้ากับบิลได้ (สถานะเปลี่ยนไปแล้ว)`), { status: 409 });
          }
        }
      }

      const syncRes = await syncDraftNative103(tx, {
        soId: so.Id,
        wfRef: newWfRef,
        deliveryDate,
        custId,
        user: req.user,
        isCreate: false,
      });

      if (editQuota.uncataloguedLines?.length) {
        await recordUncataloguedGiveawayIncidentsTx(tx, {
          soid: syncRes?.reservedSoid ?? existingRow?.ReservedSOID ?? null,
          docuNo: newWfRef,
          uncataloguedLines: editQuota.uncataloguedLines,
        });
      }

      if (effectiveTripId && Number(effectiveTripId) > 0 && !isControlTicket && !effectiveNoTruckRequired && (effectiveTruckPlate || order.truckTypeId)) {
        await syncTripTruckToSiblingDrafts(tx, {
          tripId: effectiveTripId,
          truckPlate: stripCutTicketSuffix(effectiveTruckPlate),
          truckTypeId: order.truckTypeId,
          excludeSoId: so.Id,
          user: req.user,
        });
      }

      // Only a changed pricing fingerprint invalidates price approval.
      if (pricingChanged) await tx.request()
        .input('soId', sql.Int, so.Id)
        .input('newRev', sql.Int, newRev)
        .query(`UPDATE wf.PriceApproval SET Status = 'SUPERSEDED', UpdatedAt = SYSUTCDATETIME() WHERE SoId = @soId AND Status IN ('PENDING', 'APPROVED') AND DocumentRevision < @newRev`);

      if (pricingChanged && orderNeedsApproval) {
        const editEscSettings = await readApprovalEscalationSettings();
        const editExecPositions = editEscSettings?.executivePositions?.length
          ? editEscSettings.executivePositions.join(',')
          : 'EXEC-SALE,EXEC';
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i];
          const ev = lineEvaluations[i];
          if (ev && ev.requiresApproval) {
            const tier = ev.approvalTier === 'EXECUTIVE' ? 'EXECUTIVE' : 'MANAGER';
            await createPriceApprovalRequest(tx, {
              soId: so.Id,
              wfRef: newWfRef,
              custId,
              custName,
              goodId: l.goodId,
              goodCode: l.goodCode,
              goodName: l.goodName,
              qtyTon: l.qtyTon,
              announcedPrice: ev.announcedPrice || 0,
              requestedPrice: ev.requestedPrice || 0,
              priceDeviationPerTon: ev.deviationPerTon || 0,
              totalDeviationAmt: ev.totalDeviation || 0,
              priceSource: ev.priceSource || 'NONE',
              documentRevision: newRev,
              requestedBy: req.user.sub,
              reasonText: ev.reason,
              approvalTier: tier,
              requiredPositions: tier === 'EXECUTIVE' ? editExecPositions : null,
              missingCostFlag: Boolean(ev.missingCostFlag),
            });
          }
        }
      }

      const editTripIds = new Set([existingRow.TripId, effectiveTripId].map(Number).filter(n => Number.isInteger(n) && n > 0));
      for (const tid of editTripIds) {
        await supersedeStaleTripApprovalsOnMembershipChange(tx, tid);
      }
    });

    await audit(null, so.Id, req.user.sub, 'UPDATED', 'DRAFT', 'DRAFT', null, req.ip);
    broadcast('so_updated', { id: so.Id, action: 'updated' });
    res.json({ id: so.Id, wfRef: so.WfRef, needsApproval });
  } catch (e) { console.error(e); res.status(e.status || 500).json({ message: e.message, code: e.code, problems: e.problems }); }
});

// ── PATCH /api/so/:id/confirm ────────────────────────────────
// ── PATCH /api/so/:id/verify — Counter-Sales ตรวจซ้ำ (FR-022) ─────
router.patch('/:id/verify', requireCapability('so.verify'), requireSoInScope, async (req, res) => {
  try {
    const so = await getSoOrThrow(req.params.id, 'DRAFT');
    // an unlocked WinSpeed bill reads DRAFT too but has no wf.SalesOrder row: its check is kept on the extension
    // (migration 149; the update used to touch nothing and still answer verified)
    const verifyStamp = resolveTraceStamp(req.user);
    const native = await wfQuery(`UPDATE wf.SalesOrderExt SET VerifiedBy=@uid, VerifiedAt=GETUTCDATE(), UpdatedBy=@uid, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE() WHERE SOID=@id AND IsUnlocked=1`,
      { uid: { type: sql.Int, value: verifyStamp.userId || req.user.sub }, updatedActor: { type: sql.Int, value: verifyStamp.actorUserId }, id: { type: sql.VarChar(50), value: String(so.Id) } });
    if (!(native.rowsAffected?.[0] > 0)) {
      const draft = await wfQuery(`UPDATE wf.SalesOrder SET VerifiedBy=@uid, VerifiedAt=GETUTCDATE(), UpdatedBy=@uid, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE() WHERE Id=@id`,
        { uid: { type: sql.Int, value: verifyStamp.userId || req.user.sub }, updatedActor: { type: sql.Int, value: verifyStamp.actorUserId }, id: { type: sql.Int, value: Number(so.Id) } });
      if (!(draft.rowsAffected?.[0] > 0)) return res.status(409).json({ message: 'บิลนี้ไม่อยู่ในสถานะที่ตรวจได้ กรุณาโหลดใหม่' });
    }
    await audit(null, so.Id, req.user.sub, 'VERIFIED', 'DRAFT', 'DRAFT', null, req.ip);
    broadcast('so_updated', { id: so.Id, action: 'verified' });
    res.json({ id: so.Id, verified: true });
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
});

router.patch('/:id/confirm', requireCapability('so.confirm'), requireSoInScope, async (req, res) => {
  const {getConfirmationReplay} = require('../services/confirmation-replay');
  try {
    const replay = await getConfirmationReplay(req);
    if (replay) return res.json(replay);
    // All-scope roles skip the scope lookup middleware. Validate the actual
    // order's data window here before any native replay or mutation path.
    const currentForConfirmation=await getSoOrThrow(req.params.id);
    if(currentForConfirmation.IsControlTicket||currentForConfirmation.IsPromoZeroControlTicket||currentForConfirmation.SoPrefix==='AI'||isControlTicketPlate(currentForConfirmation.TruckPlate)){
      if(!hasPermission(req.user,'so.control-ticket')||!hasPermission(actorPerspective(req.user),'so.control-ticket'))return res.status(403).json({code:'CONTROL_TICKET_PERMISSION_REQUIRED',message:'เฉพาะ Counter Sale และผู้มีสิทธิ์เท่านั้นที่จำหน่ายตั๋วปุ๋ยได้'});
    }
    const pendingQuote = await getPendingQuoteForSo(req.params.id);
    if (pendingQuote) {
      return res.status(400).json({
        ...quoteLockDetails(pendingQuote, 'confirm'),
        requiresQuotationAccepted: true,
      });
    }

    const isSohdOrder = (await wfQuery(`SELECT SOID, TripId, PickupDueDate, PickupDueType, ConfirmedAt, PickupPolicySnapshotId, IsUnlocked, VerifiedAt FROM wf.SalesOrderExt WHERE SOID=@id`, { id: { type: sql.VarChar(50), value: String(req.params.id) } })).recordset[0];
    
    // R13 (Q1): A trip is confirmed as a whole. Block per-bill confirm for trip bills.
    if (isSohdOrder && isSohdOrder.TripId) {
      const trip = (await wfQuery(`SELECT TripId, TripCode, Status FROM wf.SalesTrip WHERE TripId = @tripId`, { tripId: { type: sql.Int, value: Number(isSohdOrder.TripId) } })).recordset?.[0];
      if (trip && trip.Status !== 'CANCELLED') {
        if (isSohdOrder.ConfirmedAt && !Number(isSohdOrder.IsUnlocked)) {
          const { normalizeDateString } = require('../services/so-pickup-policy');
          return res.json({
            id: req.params.id,
            status: 'CONFIRMED',
            pickupDueDate: normalizeDateString(isSohdOrder.PickupDueDate, { isWallClock: true }),
            pickupDueType: isSohdOrder.PickupDueType || 'DEFAULT',
            confirmedAt: isSohdOrder.ConfirmedAt,
            pickupPolicySnapshotId: isSohdOrder.PickupPolicySnapshotId,
            replayed: true,
          });
        }
        return res.status(409).json({
          message: `บิลนี้อยู่ในเที่ยวขนส่ง (${trip.TripCode || ('#' + trip.TripId)}) กรุณายืนยันผ่านการยืนยันเที่ยวขนส่งทั้งเที่ยว (ไม่อนุญาตให้ยืนยันรายบิล)`,
          code: 'BILL_IN_ACTIVE_TRIP',
          tripId: trip.TripId,
          tripCode: trip.TripCode
        });
      }
    }

    if (isSohdOrder) {
      const { calculateConfirmationPickupDue, normalizeDateString } = require('../services/so-pickup-policy');

      // Idempotency: if already confirmed and locked, return existing details without shifting ConfirmedAt (C4)
      if (isSohdOrder.ConfirmedAt && !Number(isSohdOrder.IsUnlocked)) {
        return res.json({
          id: req.params.id,
          status: 'CONFIRMED',
          pickupDueDate: normalizeDateString(isSohdOrder.PickupDueDate, { isWallClock: true }),
          pickupDueType: isSohdOrder.PickupDueType || 'DEFAULT',
          confirmedAt: isSohdOrder.ConfirmedAt,
          pickupPolicySnapshotId: isSohdOrder.PickupPolicySnapshotId,
          replayed: true,
        });
      }

      // FR-022 on a WinSpeed bill unlocked for an edit: SALES and above may confirm directly (owner, 25 Nov 2026)
      if (Number(isSohdOrder.IsUnlocked) && !canConfirmWithoutCounterVerify(req.user) && !isSohdOrder.VerifiedAt) {
        return res.status(400).json({ message: 'ต้องตรวจซ้ำ (Counter-Sales) ก่อนยืนยัน (FR-022)' });
      }

      const explicitDateInput = req.body?.pickupDueDate || req.body?.deliveryDate;
      const pickupResult = await calculateConfirmationPickupDue({
        explicitDate: explicitDateInput,
        confirmedAt: new Date(),
      });

      const confirmedAtTime = isSohdOrder.ConfirmedAt || pickupResult.confirmedAt;
      const finalDueDate = isSohdOrder.PickupDueDate ? normalizeDateString(isSohdOrder.PickupDueDate, { isWallClock: true }) : pickupResult.pickupDueDate;
      const finalDueType = isSohdOrder.PickupDueType || pickupResult.pickupDueType;
      const finalSnapId = isSohdOrder.PickupPolicySnapshotId || pickupResult.pickupPolicySnapshotId;

      const confirmExtStamp = resolveTraceStamp(req.user);
      await wfQuery(`
        UPDATE wf.SalesOrderExt
        SET IsUnlocked = 0,
            VerifiedBy = NULL, VerifiedAt = NULL,
            PickupDueDate = COALESCE(PickupDueDate, @pDueDate),
            PickupDueType = COALESCE(PickupDueType, @pDueType),
            ConfirmedAt = COALESCE(ConfirmedAt, @confirmedAt),
            PickupPolicySnapshotId = COALESCE(PickupPolicySnapshotId, @pSnapId),
            UpdatedBy = @updatedBy,
            UpdatedActorUserId = @updatedActor,
            UpdatedAt = GETUTCDATE()
        WHERE SOID = @id
      `, {
        id: { type: sql.VarChar(50), value: req.params.id },
        pDueDate: { type: sql.Date, value: pickupResult.pickupDueDate ? new Date(pickupResult.pickupDueDate) : null },
        pDueType: { type: sql.VarChar(20), value: pickupResult.pickupDueType },
        confirmedAt: { type: sql.DateTime2, value: confirmedAtTime },
        pSnapId: { type: sql.Int, value: finalSnapId },
        updatedBy: { type: sql.Int, value: confirmExtStamp.userId },
        updatedActor: { type: sql.Int, value: confirmExtStamp.actorUserId },
      });
      await audit(null, req.params.id, req.user.sub, 'CONFIRMED', 'DRAFT', 'CONFIRMED', null, req.ip);
      
      broadcast('so_updated', { id: req.params.id, action: 'confirmed' });
      return res.json({
        id: req.params.id,
        status: 'CONFIRMED',
        pickupDueDate: finalDueDate,
        pickupDueType: finalDueType,
        confirmedAt: confirmedAtTime,
        pickupPolicySnapshotId: finalSnapId,
      });
    }

    const so=await getSoOrThrow(req.params.id,'DRAFT');

    // R13 (Q1): Look up TripId from wf.SalesOrder (v_AllSalesOrders does not project TripId)
    const draftTripRow = (await wfQuery(`SELECT TripId FROM wf.SalesOrder WHERE Id = @id`, { id: { type: sql.Int, value: Number(so.Id) } })).recordset?.[0];
    so.TripId = draftTripRow?.TripId != null ? draftTripRow.TripId : so.TripId;

    // A trip is confirmed as a whole. Block per-bill confirm for trip bills.
    if (so.TripId) {
      const trip = (await wfQuery(`SELECT TripId, TripCode, Status FROM wf.SalesTrip WHERE TripId = @tripId`, { tripId: { type: sql.Int, value: Number(so.TripId) } })).recordset?.[0];
      if (trip && trip.Status !== 'CANCELLED') {
        return res.status(409).json({
          message: `บิลนี้อยู่ในเที่ยวขนส่ง (${trip.TripCode || ('#' + trip.TripId)}) กรุณายืนยันผ่านการยืนยันเที่ยวขนส่งทั้งเที่ยว (ไม่อนุญาตให้ยืนยันรายบิล)`,
          code: 'BILL_IN_ACTIVE_TRIP',
          tripId: trip.TripId,
          tripCode: trip.TripCode
        });
      }
    }
    const result=await require('../services/so-rebate-transaction').withSoRebateTransaction(async tx=>{
      if(so.TripId) await lockConfirmationResource(tx,'ConfirmTrip_'+so.TripId);
      await lockConfirmationResource(tx,'ConfirmSO_'+so.Id);
      const replay=await tx.request().input('id',sql.Int,Number(so.Id)).query('SELECT SOID FROM wf.SalesOrderExt WHERE SourceDraftId=@id');
      if(replay.recordset[0])return {id:replay.recordset[0].SOID,status:'CONFIRMED',replayed:true};
      return confirmDraft({tx,draftId:so.Id,user:req.user,ip:req.ip,expectedTripId:so.TripId,
        expectedRevision:so.DocumentRevision,explicitPickup:req.body?.pickupDueDate || req.body?.deliveryDate});
    });
    if (result && !result.replayed && result.isControlTicket && Number.isSafeInteger(Number(result.id)) && Number(result.id) > 0) {
      const { startPickingAndIssue104, pickingErrorToHttp } = require('../services/warehouse-picking-104');
      try {
        const issued = await startPickingAndIssue104({
          soid: Number(result.id),
          wfRef: result.wfRef || so.WfRef,
          createdAt: new Date(),
          user: req.user,
          ip: req.ip,
        });
        result.status = 'PICKING';
        result.deliveryNo = issued.deliveryNo;
        result.deliverySoid = issued.deliverySoid;
        result.financeSoInvId = issued.financeSoInvId;
        broadcast('so_updated', {
          id: result.id,
          action: 'picking_issued_104',
          aiNo: issued.aiNo,
          deliveryNo: issued.deliveryNo,
          deliverySoid: issued.deliverySoid,
        });
      } catch (pickingErr) {
        result.warning = `ออก 103 + AI สำเร็จ แต่ออกใบสั่งขาย (104) อัตโนมัติไม่สำเร็จ: ${pickingErrorToHttp(pickingErr).message}`;
      }
    }
    return res.json(result);

  } catch (e) {
    if (e.status === 404) {
      try {
        const replay = await getConfirmationReplay(req);
        if (replay) return res.json(replay);
      } catch (replayError) { e = replayError; }
    }
    const httpErr = toHttpError(e);
    res.status(httpErr.status).json({ message: httpErr.message });
  }
});

// ── PATCH /api/so/:id/picking ────────────────────────────────
router.patch('/:id/picking', requireRole('WAREHOUSE', 'COUNTER_SALES', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'), async (req, res) => {
  try {
    const so = await getSoOrThrow(req.params.id);
    const isControlTicketSo = Boolean(
      so.IsControlTicket ||
      String(so.TruckPlate || '').trim().length > 0 && isControlTicketPlate(so.TruckPlate) ||
      String(so.SoPrefix || '').trim().toUpperCase() === 'AI'
    );
    if (!isControlTicketSo && !require('../services/role-capabilities').hasRole(req.user, 'WAREHOUSE', 'ADMIN', 'C_LEVEL')) {
      return res.status(403).json({ message: 'เริ่มรับสินค้าได้เฉพาะฝ่ายคลังสินค้า ผู้บริหาร หรือผู้ดูแลระบบ' });
    }
    if (!['CONFIRMED', 'PENDING_APPROVAL'].includes(so.Status)) {
      return res.status(409).json({
        code: 'PICKING_BOOKING_UNAVAILABLE',
        message: `เริ่มรับสินค้าได้เฉพาะใบสั่งจอง (103) ที่รอรับสินค้า (สถานะปัจจุบัน: ${so.Status})`,
      });
    }

    // Strict Mode: Block picking if past due date (physical deliveries only)
    const { resolvePickupPolicy, diffBangkokCalendarDays, getBangkokDateString } = require('../services/so-pickup-policy');
    const policy = await resolvePickupPolicy();
    if (!isControlTicketSo && policy.strictMode && so.PickupDueDate) {
      const todayBkk = getBangkokDateString();
      const dueBkk = typeof so.PickupDueDate === 'string' ? so.PickupDueDate.slice(0, 10) : getBangkokDateString(so.PickupDueDate);
      if (dueBkk && diffBangkokCalendarDays(todayBkk, dueBkk) > 0) {
        return res.status(400).json({ message: 'ไม่สามารถจัดสินค้าได้: เอกสารเลยกำหนดรับสินค้าตามนโยบายแบบเข้มงวด (Strict Mode)' });
      }
    }
    const { startPickingAndIssue104, pickingErrorToHttp } = require('../services/warehouse-picking-104');
    try {
      const issued = await startPickingAndIssue104({
        soid: so.Id,
        wfRef: so.WfRef,
        createdAt: so.CreatedAt,
        user: req.user,
        ip: req.ip,
      });
      broadcast('so_updated', {
        id: so.Id,
        action: 'picking_issued_104',
        aiNo: issued.aiNo,
        deliveryNo: issued.deliveryNo,
        deliverySoid: issued.deliverySoid,
      });
      return res.json({
        id: so.Id,
        status: 'PICKING',
        aiNo: issued.aiNo,
        deliveryNo: issued.deliveryNo,
        deliverySoid: issued.deliverySoid,
        financeSoInvId: issued.financeSoInvId,
        alreadyIssued: Boolean(issued.alreadyIssued),
      });
    } catch (pickingErr) {
      const httpErr = pickingErrorToHttp(pickingErr);
      return res.status(httpErr.status).json({ code: httpErr.code, message: httpErr.message });
    }
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
});

// ── PATCH /api/so/:id/unlock — บทบาท APPROVER เท่านั้น ─────
router.patch('/:id/unlock', requireRole('APPROVER', 'ADMIN', 'MANAGER', 'ACCOUNTING', 'C_LEVEL'), requireSoInScope, async (req, res) => {
  try {
    const so = await getSoOrThrow(req.params.id, 'PICKING');
    const { note } = req.body;

    await require('../services/so-rebate-transaction').withSoRebateTransaction(async tx=>{
      await require('../services/so-rebate-transaction').assertNoRedeemedTicketForBooking(tx,so);
      await reverseLegacyRebateForUnlockInTx(tx,so.Id,note || 'Unlocked');
      const unlockStamp = resolveTraceStamp(req.user);
      await tx.request().input('id',sql.VarChar(50),String(so.Id)).query(`UPDATE dbo.SOHD SET PkgStatus='N' WHERE SOID=@id`);
      await tx.request()
        .input('id',sql.VarChar(50),String(so.Id))
        .input('updatedBy',sql.Int,unlockStamp.userId)
        .input('updatedActor',sql.Int,unlockStamp.actorUserId)
        .query(`UPDATE wf.SalesOrderExt SET UpdatedBy=@updatedBy, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE() WHERE SOID=@id`);
      // Resolve the waiting warehouse request in the same transaction.
      await tx.request().input('uid',sql.Int,req.user.sub).input('note',sql.NVarChar(300),note || 'ปลดล็อกจากหน้าคลัง')
        .input('soId',sql.NVarChar(50),String(so.Id)).query(`UPDATE wf.UnlockRequest SET Status='APPROVED', ApproverId=@uid, ResponseNote=@note, RespondedAt=GETUTCDATE()
          WHERE SoId=@soId AND Status='PENDING' AND ReqType='UNLOCK'`);
      await audit(tx, so.Id, req.user.sub, 'UNLOCKED', 'PICKING', 'CONFIRMED', note, req.ip);
    });
    await writeAudit({ screen: SCREEN.SO_UNLOCK, action: 'U', docuNo: so.WfRef,
      docuDate: so.CreatedAt, refId: so.Id, username: auditUser(req.user),
      note: `PkgStatus=N (ปลดล็อกจากแอป) ${note || ''}`.trim() });
    res.json({ id: so.Id, status: 'CONFIRMED' });
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
});

// ── POST /api/so/:id/unlock-request — ขอปลดล็อก/ขอแก้ไข/ขอยกเลิก ─────
router.post('/:id/unlock-request', requireRole('SALES', 'COUNTER_SALES', 'WAREHOUSE', 'ADMIN', 'C_LEVEL'), requireSoInScope, async (req, res) => {
  try {
    const so = await getSoOrThrow(req.params.id);
    const { reason, reqType = 'UNLOCK' } = req.body || {};
    if (!reason || String(reason).trim().length < 5)
      return res.status(400).json({ message: 'ต้องระบุเหตุผลอย่างน้อย 5 ตัวอักษร' });
    if (!['UNLOCK', 'EDIT', 'CANCEL'].includes(reqType))
      return res.status(400).json({ message: 'ประเภทคำขอไม่ถูกต้อง' });
    // the approver can unlock only a bill in PICKING; a request taken at any other stage could never be
    // approved and sat in accounting's queue for good (UAT APV-02)
    if (reqType === 'UNLOCK' && so.Status !== 'PICKING')
      return res.status(409).json({ message: `ขอปลดล็อกได้เมื่อบิลอยู่ระหว่างจัดของ (PICKING) เท่านั้น — ตอนนี้ ${so.Status}` });

    if (reqType !== 'UNLOCK') await assertNoIssuedDelivery(so);

    const dup = (await wfQuery(`SELECT TOP 1 Id FROM wf.UnlockRequest WHERE SoId=@so AND Status='PENDING'`,
      { so: { type: sql.NVarChar(50), value: so.Id } })).recordset[0];
    if (dup) return res.status(400).json({ message: 'มีคำขอที่รออนุมัติอยู่แล้ว' });
    
    await wfQuery(`INSERT INTO wf.UnlockRequest (SoId, WfRef, Reason, RequesterId, ReqType) VALUES (@so, @ref, @reason, @uid, @reqType)`,
      {
        so: { type: sql.NVarChar(50), value: so.Id },
        ref:{ type: sql.NVarChar(30), value: so.WfRef || null },
        reason:{ type: sql.NVarChar(500), value: String(reason).trim() },
        uid:{ type: sql.Int, value: req.user.sub },
        reqType: { type: sql.NVarChar(20), value: reqType }
      });
      
    // ยกเลิก 03/09/2569 — ไม่แตะ MySQL อีกแล้ว
    // removePreWeighTicket(so.WfRef || so.Id).catch(err => console.error('[truckscale] Push error (remove):', err));
    
    broadcast('so_updated', { id: so.Id, action: 'unlock_requested' });
    res.json({ id: so.Id, ok: true });
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
});

// ── PATCH /api/so/:id/load — ยืนยันการโหลดสินค้า (Warehouse) ─────
router.patch('/:id/load', requireRole('WAREHOUSE', 'ADMIN', 'C_LEVEL'), async (req, res) => {
  try {
    const so = await getSoOrThrow(req.params.id, 'PICKING');
    // ใบที่คีย์จาก WINSpeed ยังไม่มีแถว Ext — ถ้าไม่สร้างก่อน UPDATE ข้างล่างจะโดน 0 แถว
    // แล้วสถานะค้างที่ PICKING โดยที่ผู้ใช้เห็นว่า "กดสำเร็จ"
    await ensureSalesOrderExt(so.Id);
    const body = req.body || {};
    const { sequences, lines, truckTypeId, overloadReason, resumeFromHold } = body;

    let tripId = so.TripId ? Number(so.TripId) : null;
    if (!tripId) {
      const extRow = await wfQuery(`SELECT TOP 1 TripId FROM wf.SalesOrderExt WHERE SOID=@id`,
        { id: { type: sql.VarChar(50), value: String(so.Id) } }).catch(() => ({ recordset: [] }));
      if (extRow.recordset?.[0]?.TripId) tripId = Number(extRow.recordset[0].TripId);
    }

    const issuedInfo = await require('../services/native-status').findIssuedDeliveryInfo(so.Id).catch(() => null);
    const holdSoidList = [String(so.Id), ...(issuedInfo?.soid ? [String(issuedInfo.soid)] : [])];
    const holdInputs = {
      ...(tripId ? { tripId: { type: sql.Int, value: tripId } } : {}),
    };
    const holdSoidPlaceholders = holdSoidList.map((v, i) => {
      holdInputs[`hs${i}`] = { type: sql.VarChar(50), value: v };
      return `@hs${i}`;
    }).join(',');
    const pendingHoldRes = await wfQuery(`
      SELECT TOP 1 Id FROM wf.EditRequest
      WHERE Status = 'PENDING' AND HoldTruck = 1
        AND (SOID IN (${holdSoidPlaceholders})${tripId ? ' OR TripId = @tripId' : ''})`, holdInputs).catch(() => ({ recordset: [] }));
    if (pendingHoldRes.recordset?.[0]) {
      return res.status(409).json({
        code: 'SO_ON_HOLD',
        message: 'ไม่สามารถยืนยันการโหลดสินค้าได้: บิลหรือทริปนี้ถูกสั่ง HOLD ชั่วคราวจากคำขอแก้ไข/ยกเลิก',
      });
    }

    let tripRow = null;
    if (tripId) {
      tripRow = (await wfQuery(`SELECT TOP 1 TripId, LoadPlanStatus, LoadPlanRevision FROM wf.SalesTrip WHERE TripId=@tripId`,
        { tripId: { type: sql.Int, value: tripId } }).catch(() => ({ recordset: [] }))).recordset?.[0] || null;
      if (tripRow?.LoadPlanStatus === 'HOLD' && !resumeFromHold) {
        return res.status(409).json({
          code: 'HOLD_RESUME_CONFIRM_REQUIRED',
          message: 'ทริปนี้อยู่ในสถานะพักการโหลด (HOLD) กรุณายืนยันดำเนินการต่อพร้อมตรวจสอบแผนการโหลดอีกครั้ง',
        });
      }
    }

    let resolvedTruckType = null;
    if (truckTypeId != null && String(truckTypeId).trim() !== '') {
      const tid = String(truckTypeId).trim();
      if (tid.length > 50) return res.status(400).json({ message: 'ชนิดรถไม่ถูกต้อง' });
      const ttRes = await wfQuery(`SELECT TOP 1 Id, MaxWeightMain, MaxWeightTrailer FROM wf.TruckType WHERE Id=@id AND IsActive=1`,
        { id: { type: sql.NVarChar(50), value: tid } });
      resolvedTruckType = ttRes.recordset?.[0] || null;
      if (!resolvedTruckType) {
        return res.status(409).json({ message: 'ชนิดรถไม่มีอยู่หรือปิดใช้งานแล้ว กรุณาโหลดใหม่' });
      }
    }

    const isNonTrailerTruck = resolvedTruckType
      ? !(Number(resolvedTruckType.MaxWeightTrailer || 0) > 0)
      : false;

    const rawItems = Array.isArray(lines) && lines.length > 0
      ? lines
      : (Array.isArray(sequences) ? sequences : []);

    let soLineMap = null;
    if (isNonTrailerTruck && rawItems.length > 0) {
      const existingLines = await getLines(so.Id, { isDraft: !so.ImportedDocuNo }).catch(() => []);
      soLineMap = new Map(existingLines.map(el => [Number(el.LineNum), el]));
    }

    for (const item of rawItems) {
      const lineNum = Number(item.lineNum ?? item.listNo);
      if (!Number.isInteger(lineNum) || lineNum <= 0) continue;
      const seqVal = item.seq ?? item.loadSequence;
      const seqNum = seqVal != null ? Number(seqVal) : null;
      let mq = item.masterQty != null ? Number(item.masterQty) : null;
      let cq = item.childQty != null ? Number(item.childQty) : null;
      if ((mq != null && mq < 0) || (cq != null && cq < 0)) {
        return res.status(400).json({ message: 'จำนวนตัวแม่/ตัวลูก ต้องไม่ติดลบ' });
      }
      if (isNonTrailerTruck) {
        const srcLine = soLineMap?.get(lineNum);
        if (srcLine) {
          mq = srcLine.IsGiveaway ? 0 : Number(srcLine.QtyTon || 0);
          cq = 0;
        } else if (mq != null || cq != null) {
          mq = Number(((mq || 0) + (cq || 0)).toFixed(3));
          cq = 0;
        }
      }
      await wfQuery(`
        IF EXISTS (SELECT 1 FROM wf.SalesOrderLineExt WHERE SOID=@id AND ListNo=@lineNum)
          UPDATE wf.SalesOrderLineExt
          SET LoadSequence = COALESCE(@seq, LoadSequence),
              MasterQty = COALESCE(@mq, MasterQty),
              ChildQty = COALESCE(@cq, ChildQty)
          WHERE SOID=@id AND ListNo=@lineNum
        ELSE
          INSERT INTO wf.SalesOrderLineExt (SOID, ListNo, LoadSequence, MasterQty, ChildQty)
          VALUES (@id, @lineNum, @seq, @mq, @cq)`,
        {
          id: { type: sql.VarChar(50), value: so.Id },
          lineNum: { type: sql.Int, value: lineNum },
          seq: { type: sql.Int, value: seqNum },
          mq: { type: sql.Decimal(12, 3), value: mq },
          cq: { type: sql.Decimal(12, 3), value: cq },
        }
      );
    }

    const loadStamp = resolveTraceStamp(req.user);
    await wfQuery(
      `UPDATE wf.SalesOrderExt SET IsLoaded=1, UpdatedBy=@updatedBy, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE() WHERE SOID=@id`,
      {
        id: { type: sql.VarChar(50), value: so.Id },
        updatedBy: { type: sql.Int, value: loadStamp.userId },
        updatedActor: { type: sql.Int, value: loadStamp.actorUserId },
      }
    );

    if (tripId && (resolvedTruckType || (tripRow?.LoadPlanStatus === 'HOLD' && resumeFromHold))) {
      const resolvedCap = resolvedTruckType
        ? (Number(resolvedTruckType.MaxWeightMain || 0) + Number(resolvedTruckType.MaxWeightTrailer || 0))
        : null;
      await wfQuery(`
        UPDATE wf.SalesTrip
        SET LoadPlanStatus = CASE
              WHEN LoadPlanStatus = 'HOLD' THEN 'WAREHOUSE_ACK'
              WHEN LoadPlanStatus IN ('LOADING', 'COMPLETED') THEN LoadPlanStatus
              ELSE 'WAREHOUSE_ACK'
            END,
            TruckTypeId = COALESCE(@truckTypeId, TruckTypeId),
            TruckCapacityTon = COALESCE(@cap, TruckCapacityTon),
            WarehouseAckAt = GETUTCDATE(),
            WarehouseAckBy = @uid,
            UpdatedBy = @uid,
            UpdatedActorUserId = @updatedActor,
            UpdatedAt = GETUTCDATE()
        WHERE TripId = @tripId`,
        {
          tripId: { type: sql.Int, value: tripId },
          truckTypeId: { type: sql.NVarChar(50), value: resolvedTruckType ? resolvedTruckType.Id : null },
          cap: { type: sql.Decimal(18, 2), value: resolvedCap },
          uid: { type: sql.Int, value: loadStamp.userId || req.user.sub },
          updatedActor: { type: sql.Int, value: loadStamp.actorUserId },
        }).catch(() => {});
    }

    if (resolvedTruckType && so.TruckPlate && !isPlaceholderPlate(so.TruckPlate)) {
      const { upsertTruckPlateProfile } = require('../services/truck-plate-profile');
      await upsertTruckPlateProfile({
        truckPlate: so.TruckPlate,
        truckTypeId: resolvedTruckType.Id,
        userId: req.user?.sub,
        warehouseVerified: true,
      }).catch(() => {});
    }

    if (body.splitOverrideAcknowledged && body.splitOverrideSummary) {
      await audit(
        null,
        so.Id,
        req.user.sub,
        'WAREHOUSE_SPLIT_OVERRIDE',
        so.Status,
        so.Status,
        String(body.splitOverrideSummary).slice(0, 500),
        req.ip,
      );
    }

    const noteParts = [];
    if (resumeFromHold) noteParts.push('แจ้งดำเนินการต่อหลัง HOLD');
    if (overloadReason) noteParts.push(`อนุญาตโหลดเกินขีดจำกัด: ${overloadReason}`);
    const note = noteParts.length ? noteParts.join(' · ') : null;
    await audit(null, so.Id, req.user.sub, 'LOADED', 'PICKING', 'LOADED', note, req.ip);
    broadcast('so_updated', { id: so.Id, action: 'loaded' });
    if (tripId) broadcast('trip_updated', { tripId, action: resumeFromHold ? 'hold_resumed' : 'loaded' });
    res.json({ id: so.Id, status: 'LOADED', truckTypeId: resolvedTruckType?.Id || null });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({
      message: e.message,
      ...(e.code ? { code: e.code } : {}),
      ...(e.canBorrow !== undefined ? { canBorrow: e.canBorrow } : {}),
      ...(e.problems ? { problems: e.problems } : {}),
    });
  }
});

const WGHD_PLACEHOLDER_PLATES = new Set(['ยังไม่ระบุรถ', 'ไม่ระบุทะเบียนรถ', 'ตั๋วคุม', 'ไม่ต้องระบุรถ']);
const BLANK_OR_PLACEHOLDER_PLATE_SQL = `(NULLIF(LTRIM(RTRIM(ISNULL(TransRegistration, ''))), '') IS NULL OR LTRIM(RTRIM(TransRegistration)) IN (N'ยังไม่ระบุรถ', N'ไม่ระบุทะเบียนรถ', N'ไม่ต้องระบุรถ'))`;

// ── POST /api/so/:id/confirm-wghd-plate — ยืนยันทะเบียนรถจริงจาก WGHD สำหรับบิลที่ไม่ระบุทะเบียน ─────
router.post('/:id/confirm-wghd-plate', requireRole('SALES', 'COUNTER_SALES', 'WAREHOUSE', 'WEIGHBRIDGE', 'MANAGER', 'C_LEVEL', 'ADMIN'), requireSoInScope, async (req, res) => {
  try {
    const plate = String(req.body?.actualPlate || '').trim();
    if (!plate || plate.length > 50 || isPlaceholderPlate(plate)) {
      return res.status(400).json({ message: 'กรุณาระบุทะเบียนรถจริงให้ถูกต้อง (ไม่เกิน 50 ตัวอักษร)' });
    }
    const so = await getSoOrThrow(req.params.id);
    if (so.Status === 'CANCELLED') {
      return res.status(409).json({ message: 'ไม่สามารถยืนยันทะเบียนรถให้เอกสารที่ยกเลิกแล้ว' });
    }

    const soidNum = Number(so.Id);
    if (so.ImportedDocuNo && Number.isSafeInteger(soidNum) && soidNum > 0) {
      const hdRow = (await wfQuery(
        `SELECT TOP 1 SOID, DocuType, RTRIM(DocuNo) AS DocuNo, RTRIM(ISNULL(AppvDocuNo, '')) AS AiNo,
                RTRIM(ISNULL(RefNo, '')) AS RefNo, CustID, BrchID
         FROM dbo.SOHD WITH (NOLOCK)
         WHERE SOID = @soid`,
        { soid: { type: sql.Int, value: soidNum } }
      )).recordset?.[0];
      if (!hdRow) return res.status(404).json({ message: 'ไม่พบเอกสารใน WinSpeed' });

      await wfQuery(
        `UPDATE dbo.SOHD SET TransRegistration = @plate WHERE SOID = @soid AND ${BLANK_OR_PLACEHOLDER_PLATE_SQL}`,
        { plate: { type: sql.NVarChar(50), value: plate }, soid: { type: sql.Int, value: soidNum } }
      );

      if (Number(hdRow.DocuType) === 103) {
        const refKey = hdRow.AiNo || hdRow.DocuNo;
        if (refKey) {
          await wfQuery(
            `UPDATE dbo.SOHD SET TransRegistration = @plate
             WHERE DocuType = 104 AND RefNo = @refKey AND CustID = @custId AND BrchID = @brchId
               AND ISNULL(DocuStatus, '') <> 'C' AND ${BLANK_OR_PLACEHOLDER_PLATE_SQL}`,
            {
              plate: { type: sql.NVarChar(50), value: plate },
              refKey: { type: sql.NVarChar(50), value: refKey },
              custId: { type: sql.Int, value: Number(hdRow.CustID) },
              brchId: { type: sql.Int, value: Number(hdRow.BrchID) },
            }
          );
        }
      } else if (Number(hdRow.DocuType) === 104 && hdRow.RefNo) {
        await wfQuery(
          `UPDATE dbo.SOHD SET TransRegistration = @plate
           WHERE DocuType = 103 AND COALESCE(NULLIF(RTRIM(AppvDocuNo), ''), RTRIM(DocuNo)) = @refNo
             AND CustID = @custId AND BrchID = @brchId
             AND ISNULL(DocuStatus, '') <> 'C' AND ${BLANK_OR_PLACEHOLDER_PLATE_SQL}`,
          {
            plate: { type: sql.NVarChar(50), value: plate },
            refNo: { type: sql.NVarChar(50), value: hdRow.RefNo },
            custId: { type: sql.Int, value: Number(hdRow.CustID) },
            brchId: { type: sql.Int, value: Number(hdRow.BrchID) },
          }
        );
      }

      const wghdPlateStamp = resolveTraceStamp(req.user);
      if (await checkMigration292()) {
        await wfQuery(
          `UPDATE wf.SalesOrder SET TruckPlate = @plate, UpdatedBy = @updatedBy, UpdatedActorUserId = @updatedActor, UpdatedAt = GETUTCDATE()
           WHERE ReservedSOID = @soid
             AND (NULLIF(LTRIM(RTRIM(ISNULL(TruckPlate, ''))), '') IS NULL OR LTRIM(RTRIM(TruckPlate)) IN (N'ยังไม่ระบุรถ', N'ไม่ระบุทะเบียนรถ', N'ไม่ต้องระบุรถ'))`,
          { plate: { type: sql.NVarChar(50), value: plate }, soid: { type: sql.Int, value: soidNum }, updatedBy: { type: sql.Int, value: wghdPlateStamp.userId }, updatedActor: { type: sql.Int, value: wghdPlateStamp.actorUserId } }
        );
      }

      const extRow = (await wfQuery(
        `SELECT TOP 1 TripId FROM wf.SalesOrderExt WITH (NOLOCK) WHERE SOID = @soidStr`,
        { soidStr: { type: sql.VarChar(50), value: String(so.Id) } }
      )).recordset?.[0];
      if (extRow?.TripId) {
        await wfQuery(
          `UPDATE wf.SalesTrip SET TransRegistration = @plate, UpdatedBy = @updatedBy, UpdatedActorUserId = @updatedActor, UpdatedAt = GETUTCDATE() WHERE TripId = @tripId AND ${BLANK_OR_PLACEHOLDER_PLATE_SQL}`,
          { plate: { type: sql.NVarChar(50), value: plate }, tripId: { type: sql.Int, value: Number(extRow.TripId) }, updatedBy: { type: sql.Int, value: wghdPlateStamp.userId }, updatedActor: { type: sql.Int, value: wghdPlateStamp.actorUserId } }
        );
      }
    } else if (Number.isSafeInteger(soidNum) && soidNum > 0) {
      const wghdPlateStamp = resolveTraceStamp(req.user);
      await wfQuery(
        `UPDATE wf.SalesOrder SET TruckPlate = @plate, UpdatedBy = @updatedBy, UpdatedActorUserId = @updatedActor, UpdatedAt = GETUTCDATE()
         WHERE Id = @soid
           AND (NULLIF(LTRIM(RTRIM(ISNULL(TruckPlate, ''))), '') IS NULL OR LTRIM(RTRIM(TruckPlate)) IN (N'ยังไม่ระบุรถ', N'ไม่ระบุทะเบียนรถ', N'ไม่ต้องระบุรถ'))`,
        { plate: { type: sql.NVarChar(50), value: plate }, soid: { type: sql.Int, value: soidNum }, updatedBy: { type: sql.Int, value: wghdPlateStamp.userId }, updatedActor: { type: sql.Int, value: wghdPlateStamp.actorUserId } }
      );
      if (so.TripId) {
        await wfQuery(
          `UPDATE wf.SalesTrip SET TransRegistration = @plate, UpdatedBy = @updatedBy, UpdatedActorUserId = @updatedActor, UpdatedAt = GETUTCDATE() WHERE TripId = @tripId AND ${BLANK_OR_PLACEHOLDER_PLATE_SQL}`,
          { plate: { type: sql.NVarChar(50), value: plate }, tripId: { type: sql.Int, value: Number(so.TripId) }, updatedBy: { type: sql.Int, value: wghdPlateStamp.userId }, updatedActor: { type: sql.Int, value: wghdPlateStamp.actorUserId } }
        );
      }
    }

    await audit(null, so.Id, req.user.sub, 'CONFIRM_WGHD_PLATE', so.Status, so.Status, `ยืนยันทะเบียนรถจริงจากตาชั่ง (WGHD): ${plate}`, req.ip);
    broadcast('so_updated', { id: so.Id, action: 'confirm_wghd_plate', truckPlate: plate });
    res.json({ ok: true, id: so.Id, truckPlate: plate });
  } catch (e) {
    console.error('[so/confirm-wghd-plate]', e);
    res.status(e.status || 500).json({ message: e.message });
  }
});

// ฟังก์ชันกู้คืนงานตกค้างหลังชั่งออก (Durable Post-Commit Recovery)
// ป้องกันกรณีที่สถานะชั่งออก commit แล้ว แต่ bookRebateAccrual, audit หรือ outbox ขัดข้อง
async function recoverPendingShipmentTasks(so, user, clientIp, details = {}) {
  const soIdStr = String(so.Id);
  const actingUserId = user?.sub || user?.id || 1;
  const lines = await getLines(so.Id);

  // 1. ตรวจสอบและตั้ง Rebate Accrual หากยังไม่เคยตั้ง (Idempotent) — บันทึกให้เจ้าของบิล (so.SalesUserId)
  let rebateRecovered = false;
  if (process.env.REBATE_POOL_103_ENABLED !== 'true') {
    const existingLedger = await wfQuery(
      `SELECT TOP 1 Id FROM wf.RebateLedger WHERE SoId = @soId`,
      { soId: { type: sql.VarChar(50), value: soIdStr } }
    );
    if (!existingLedger.recordset?.length) {
      await bookRebateAccrual(so, lines, so.SalesUserId || actingUserId);
      rebateRecovered = true;
    }
  }

  // 2. ตรวจสอบ Audit log และบันทึกหากยังไม่มี — F-21: บันทึก acting user (manager) ไม่ใช่เจ้าของบิล
  const existingAudit = await wfQuery(
    `SELECT TOP 1 Id FROM wf.SalesOrderAudit WHERE SoId = @soId AND Action = 'SHIPPED'`,
    { soId: { type: sql.VarChar(50), value: soIdStr } }
  );
  if (!existingAudit.recordset?.length) {
    await audit(null, so.Id, actingUserId, 'SHIPPED', so.Status, 'SHIPPED', details.auditNote || null, clientIp);
    await writeAudit({
      screen: SCREEN.SO_SHIP, action: 'U', docuNo: so.WfRef,
      docuDate: so.CreatedAt, refId: so.Id, username: auditUser(user || { sub: actingUserId }),
      note: `ชั่งออกจากแอป สุทธิ ${details.finalNet || ''} กก.${details.verifiedEvent ? ` [Scale: ${details.verifiedEvent.EventSource} #${details.verifiedEvent.EventId}]` : ''}`
    });
  }

  // 3. ตรวจสอบ Outbox event หากยัง PENDING ให้ส่งต่อและอัปเดตเป็น DONE
  const outboxItem = (await wfQuery(
    `SELECT TOP 1 Id, Status FROM wf.OutboxEvent WHERE EventType = 'SO_SHIPPED' AND AggregateId = @soId ORDER BY Id DESC`,
    { soId: { type: sql.NVarChar(60), value: soIdStr } }
  )).recordset?.[0];

  let outboxRecovered = false;
  if (outboxItem) {
    if (outboxItem.Status === 'PENDING') {
      try {
        broadcast('so_updated', { id: so.Id, action: 'shipped' });
        broadcast('outbox_event', { type: 'SO_SHIPPED', aggregateId: soIdStr });
      } catch { /* socket optional */ }

      await wfQuery(
        `UPDATE wf.OutboxEvent SET Status = 'DONE', ProcessedAt = GETUTCDATE() WHERE Id = @id`,
        { id: { type: sql.Int, value: outboxItem.Id } }
      );
      outboxRecovered = true;
    }
  } else {
    await enqueue('SO_SHIPPED', so.Id, { soId: so.Id, netKg: details.finalNet, by: actingUserId }, `SO_SHIPPED:${so.Id}`);
  }

  try {
    broadcast('so_updated', { id: so.Id, action: 'shipped' });
  } catch { /* socket optional */ }

  return { rebateRecovered, outboxRecovered };
}

// Writes the shipment once under locks: weigh-out on the bill, the weigh ticket and the outbox row. Used by the warehouse's
// button and by the scale sync; a truck the scale has already weighed out is not stopped by the load plan check.
async function commitShipment({ so, tripId, gross, tare, net, scaleNo, movebill, userId, user = null, evalRes, overrideReason, overrideBy, overrideByName,
  evidencePhotoUrl, enforceLoadPlan = true, faultHeader = null, shipSource = null, scaleEventId = null }) {
  return wfTransaction(async (tx) => {
      // 5.1 Lock SO record with UPDLOCK, ROWLOCK เพื่อป้องกัน concurrent shipping requests ชนกัน
      const soLock = (await tx.request()
        .input('id', sql.Int, Number(so.Id) || 0)
        .query(`SELECT Id, Status, WfRef, TruckPlate, SalesUserId FROM wf.SalesOrder WITH (UPDLOCK, ROWLOCK) WHERE Id = @id`)
      ).recordset?.[0];

      const extLock = (await tx.request()
        .input('soid', sql.VarChar(50), String(so.Id))
        .query(`SELECT SOID, WeighOutWeight, TripId FROM wf.SalesOrderExt WITH (UPDLOCK, ROWLOCK) WHERE SOID = @soid`)
      ).recordset?.[0];

      // หากมีคำขอคู่ขนานที่ commit ไปก่อนแล้ว (In-Transaction Concurrency Recheck)
      if (soLock?.Status === 'SHIPPED' || (extLock?.WeighOutWeight && Number(extLock.WeighOutWeight) > 0)) {
        const existingTicket = (await tx.request()
          .input('soId', sql.NVarChar(50), String(so.Id))
          .query(`SELECT TOP 1 GrossKg, TareKg, NetKg, ScaleNo, Movebill, WeightStatus, WeighOutAt
                  FROM wf.WeighTicket WITH (NOLOCK)
                  WHERE SoId = @soId
                  ORDER BY Id DESC`)
        ).recordset?.[0];
        return { isAlreadyShipped: true, existingTicketData: existingTicket };
      }

      // ป้องกัน duplicate ticket แม้สถานะ SO ยังไม่อัปเดต
      const ticketExists = (await tx.request()
        .input('soId', sql.NVarChar(50), String(so.Id))
        .query(`SELECT TOP 1 GrossKg, TareKg, NetKg, ScaleNo, Movebill, WeightStatus, WeighOutAt
                FROM wf.WeighTicket WITH (UPDLOCK, ROWLOCK)
                WHERE SoId = @soId AND Status = 'DONE'
                ORDER BY Id DESC`)
      ).recordset?.[0];

      if (ticketExists) {
        return { isAlreadyShipped: true, existingTicketData: ticketExists };
      }

      // 5.2 ล็อก Trip และตรวจสอบสถานะ Load Plan ภายใน Transaction เดียวกัน
      const activeTripId = extLock?.TripId || tripId;
      if (activeTripId) {
        const tripLock = (await tx.request()
          .input('tid', sql.Int, Number(activeTripId))
          .query(`SELECT LoadPlanStatus, LoadPlanRevision, WarehouseAckAt FROM wf.SalesTrip WITH (UPDLOCK, ROWLOCK) WHERE TripId = @tid`)).recordset?.[0];

        if (enforceLoadPlan && tripLock && tripLock.LoadPlanStatus && !['WAREHOUSE_ACK', 'LOADING', 'COMPLETED'].includes(tripLock.LoadPlanStatus)) {
          const err = new Error(`ไม่สามารถตัดส่งสินค้าได้: แผนการโหลดยังไม่ได้รับการยืนยันจากฝ่ายคลัง (สถานะแผนปัจจุบัน: ${tripLock.LoadPlanStatus || 'DRAFT'})`);
          err.status = 400;
          throw err;
        }
      }

      // 5.3 อัปเดตข้อมูลน้ำหนักและสถานะอย่างมีเงื่อนไข (Conditional State Transition)
      const shipStamp = resolveTraceStamp(user || (userId != null ? { sub: userId } : null));
      await tx.request()
        .input('id', sql.VarChar(50), String(so.Id))
        .input('weight', sql.Decimal(10, 2), gross)
        .input('updatedBy', sql.Int, shipStamp.userId)
        .input('updatedActor', sql.Int, shipStamp.actorUserId)
        .query(`UPDATE wf.SalesOrderExt SET WeighOutWeight = @weight, UpdatedBy = @updatedBy, UpdatedActorUserId = @updatedActor, UpdatedAt = GETUTCDATE() WHERE SOID = @id`);

      const updateSoRes = await tx.request()
        .input('id', sql.Int, Number(so.Id) || 0)
        .input('updatedBy', sql.Int, shipStamp.userId)
        .input('updatedActor', sql.Int, shipStamp.actorUserId)
        .query(`UPDATE wf.SalesOrder SET Status = 'SHIPPED', UpdatedBy = @updatedBy, UpdatedActorUserId = @updatedActor, UpdatedAt = GETUTCDATE() WHERE Id = @id AND Status != 'SHIPPED'`);

      if (updateSoRes.rowsAffected?.[0] === 0 && soLock?.Status === 'SHIPPED') {
        const existingTicket = (await tx.request()
          .input('soId', sql.NVarChar(50), String(so.Id))
          .query(`SELECT TOP 1 GrossKg, TareKg, NetKg, ScaleNo, Movebill, WeightStatus, WeighOutAt
                  FROM wf.WeighTicket WITH (NOLOCK)
                  WHERE SoId = @soId
                  ORDER BY Id DESC`)
        ).recordset?.[0];
        return { isAlreadyShipped: true, existingTicketData: existingTicket };
      }

      // 5.4 บันทึกตั๋วชั่งออกจริงเพียงครั้งเดียว
      await tx.request()
        .input('so', sql.NVarChar(50), String(so.Id))
        .input('ref', sql.NVarChar(30), so.WfRef || null)
        .input('plate', sql.NVarChar(30), so.TruckPlate || null)
        .input('gross', sql.Decimal(10, 2), gross)
        .input('tare', sql.Decimal(10, 2), tare)
        .input('net', sql.Decimal(10, 2), net)
        .input('scale', sql.Int, scaleNo)
        .input('mb', sql.NVarChar(50), movebill)
        .input('uid', sql.Int, userId)
        .input('expNet', sql.Decimal(12, 2), evalRes.expectedNetKg)
        .input('varKg', sql.Decimal(12, 2), evalRes.varianceKg)
        .input('varPct', sql.Decimal(6, 2), evalRes.variancePct)
        .input('wStatus', sql.NVarChar(20), evalRes.status)
        .input('ovReason', sql.NVarChar(500), overrideReason || null)
        .input('ovApprovedBy', sql.Int, overrideBy)
        .input('ovApprovedByName', sql.NVarChar(100), overrideByName)
        .input('evidencePhoto', sql.NVarChar(sql.MAX), evidencePhotoUrl || null)
        .input('shipSource', sql.VarChar(20), shipSource)
        .input('scaleEventId', sql.Int, scaleEventId)
        .query(`
          INSERT INTO wf.WeighTicket (
            SoId, WfRef, TruckPlate, GrossKg, TareKg, NetKg, ScaleNo, WeighOutAt, Status, Movebill, CreatedBy,
            ExpectedNetKg, VarianceKg, VariancePct, WeightStatus,
            OverrideReason, OverrideApprovedBy, OverrideApprovedByName, EvidencePhotoUrl, ShipSource, ScaleEventId
          )
          VALUES (
            @so, @ref, @plate, @gross, @tare, @net, @scale, GETUTCDATE(), 'DONE', @mb, @uid,
            @expNet, @varKg, @varPct, @wStatus,
            @ovReason, @ovApprovedBy, @ovApprovedByName, @evidencePhoto, @shipSource, @scaleEventId
          )
        `);

      // 5.5 บันทึก Durable Outbox Event (สถานะ PENDING) ภายใน Transaction เดียวกัน
      // หาก Transaction นี้ Commit ได้ งานส่งต่อและรีเบทจะมีหลักฐานคงทนให้กู้คืนเสมอ
      const outboxPayload = JSON.stringify({ soId: so.Id, netKg: net, by: userId });
      await tx.request()
        .input('t', sql.NVarChar(60), 'SO_SHIPPED')
        .input('a', sql.NVarChar(60), String(so.Id))
        .input('p', sql.NVarChar(sql.MAX), outboxPayload)
        .input('k', sql.NVarChar(120), `SO_SHIPPED:${so.Id}`)
        .query(`
          IF NOT EXISTS (SELECT 1 FROM wf.OutboxEvent WHERE IdempotencyKey = @k)
          BEGIN
            INSERT INTO wf.OutboxEvent (EventType, AggregateId, Payload, IdempotencyKey, Status, CreatedAt)
            VALUES (@t, @a, @p, @k, 'PENDING', GETUTCDATE())
          END
        `);

      // 5.6 Fault Injection: ทดสอบ Rollback ระหว่างเขียนจริง (Non-production only)
      if (process.env.NODE_ENV !== 'production' && faultHeader === 'mid_write_rollback') {
        const err = new Error('FAULT_INJECTION_MID_WRITE_ROLLBACK');
        err.status = 500;
        throw err;
      }

      return { isAlreadyShipped: false };
  });
}

// The scale has weighed out this bill's truck and the record checks out: close the bill without anyone pressing a button.
async function autoShipFromScale(soId, event) {
  const so = await getSoOrThrow(soId);
  if (!['CONFIRMED', 'PICKING', 'LOADED'].includes(so.Status)) return { shipped: false, status: so.Status };
  const extInfo = await ensureSalesOrderExt(so.Id);
  if (!so.SalesUserId && extInfo.salesUserId) so.SalesUserId = extInfo.salesUserId;
  const tripId = extInfo?.tripId || so.TripId || null;
  const { evaluateWeight } = require('../services/weight-reconciliation');
  const evalRes = await evaluateWeight(so.Id, Number(event.NetKg), { expectedKg: Number(event.PlannedTon) * 1000 || null });
  const actor = { sub: so.SalesUserId, username: 'SCALE-SYNC' };
  const txResult = await commitShipment({
    so, tripId, gross: Number(event.GrossKg), tare: Number(event.TareKg), net: Number(event.NetKg),
    scaleNo: event.ScaleNo != null ? Number(event.ScaleNo) : 1, movebill: event.MoveBill || null,
    userId: so.SalesUserId, user: actor, evalRes, overrideReason: null, overrideBy: null, overrideByName: null, evidencePhotoUrl: null,
    enforceLoadPlan: false, shipSource: 'SCALE_AUTO', scaleEventId: event.EventId,
  });
  if (txResult?.isAlreadyShipped) return { shipped: false, status: 'SHIPPED' };
  await recoverPendingShipmentTasks(so, actor, 'scale-sync', {
    finalNet: Number(event.NetKg), evalRes, verifiedEvent: event,
    auditNote: `อัตโนมัติจากบันทึกชั่ง เลขที่ ${event.EventId}`,
  });
  await noteLoadPlanNotAcknowledged(so, tripId, event);
  return { shipped: true, status: 'SHIPPED' };
}
router.autoShipFromScale = autoShipFromScale;

// the truck left before the warehouse acknowledged the load plan: allowed, because it has gone, but kept for review
async function noteLoadPlanNotAcknowledged(so, tripId, event) {
  if (!tripId || !event?.EventId) return;
  const trip = (await wfQuery(`SELECT LoadPlanStatus FROM wf.SalesTrip WHERE TripId = @tid`, { tid: { type: sql.Int, value: Number(tripId) } })).recordset?.[0];
  if (!trip?.LoadPlanStatus || ['WAREHOUSE_ACK', 'LOADING', 'COMPLETED'].includes(trip.LoadPlanStatus)) return;
  const { recordIncident, localToUtc } = require('../services/rule-incidents');
  await recordIncident({
    key: `SHIP_BEFORE_LOAD_ACK:${event.EventId}`, type: 'SHIP_BEFORE_LOAD_ACK', soid: Number(so.Id), docuNo: so.WfRef,
    wghdId: event.EventId, occurredAt: localToUtc(event.WeighOutAt), detail: 'รถชั่งออกแล้ว แต่คลังยังไม่กดรับทราบแผนจัดของ',
  });
}

// ── PATCH /api/so/:id/ship — โอนข้อมูลสมบูรณ์ (Scale) ──────
// WEIGHBRIDGE ทำได้ถึงขั้นชั่งออก/ส่งของ แต่ไม่ได้สิทธิ์ picking/load ซึ่งเป็นงานคลัง
// (ดู SOP-03 — ผู้ปฏิบัติงานเครื่องชั่งเป็นคนปิดน้ำหนักจริงและออกใบส่งของ)
router.patch('/:id/ship', requireRole('WAREHOUSE', 'WEIGHBRIDGE', 'MANAGER', 'ADMIN', 'C_LEVEL'), requireSoInScope, async (req, res) => {
  try {
    const so = await getSoOrThrow(req.params.id);
    try { await assertInitialAiShipmentReady(so.Id); }
    catch(e){return res.status(e.status||503).json({code:e.code,
      message:e.code==='AI_DOWNSTREAM_NOT_READY' ? 'ใบนี้อนุมัติ AI ผ่านรอบ UAT แล้ว แต่ขั้น 104/116 ยังไม่พร้อมให้ส่งสินค้า' : 'ไม่สามารถตรวจสอบความพร้อมก่อนส่งสินค้าได้'});}
    // a truck the scale has weighed out has left, whatever step the bill reached in the app
    const scaleEvent = await findScaleEvent(so.Id);
    const closableByScale = Boolean(scaleEvent) && ['CONFIRMED', 'PICKING'].includes(so.Status);
    if (!['LOADED','SHIPPED'].includes(so.Status) && !closableByScale) {
      throw Object.assign(new Error(`SO ต้องอยู่ใน LOADED หรือ SHIPPED (ปัจจุบัน: ${so.Status})`),{status:400});
    }

    // Idempotent retry: หากใบสั่งขายถูกบันทึกเป็น SHIPPED ไปแล้ว คืนข้อมูลเดิมโดยไม่เกิด side-effect ซ้ำ
    const extInfo = await ensureSalesOrderExt(so.Id);
    if (!so.SalesUserId && extInfo.salesUserId) so.SalesUserId = extInfo.salesUserId;

    if (so.Status === 'SHIPPED' || (extInfo?.weighOutWeight && Number(extInfo.weighOutWeight) > 0)) {
      // ตรวจสอบและกู้คืนงานที่อาจตกค้างจาก post-commit failure
      const recovery = await recoverPendingShipmentTasks(so, req.user, req.ip);

      const existingTicket = (await wfQuery(
        `SELECT TOP 1 GrossKg, TareKg, NetKg, ScaleNo, Movebill, WeightStatus, WeighOutAt
         FROM wf.WeighTicket WITH (NOLOCK)
         WHERE SoId = @soId
         ORDER BY Id DESC`,
        { soId: { type: sql.NVarChar(50), value: String(so.Id) } }
      )).recordset?.[0];

      return res.json({
        id: so.Id,
        status: 'SHIPPED',
        netKg: existingTicket ? Number(existingTicket.NetKg) : (so.WeighOutWeight ? Number(so.WeighOutWeight) : null),
        weightEval: { status: existingTicket?.WeightStatus || 'NORMAL' },
        message: 'ใบสั่งขายนี้ถูกบันทึกส่งสินค้าเรียบร้อยแล้ว (Idempotent Retry)',
        idempotent: true,
        recovered: recovery.rebateRecovered || recovery.outboxRecovered
      });
    }

    // A truck may leave before WinSpeed approves its booking (owner, 3 November 2026): wf.RuleIncident keeps the record.

    const { weighOutWeight, tareKg, scaleNo, movebill, overrideReason, evidencePhotoUrl } = req.body || {};

    // 1. ตรวจสอบสถานะแผนจัดของและการรับทราบของคลัง (SO-07)
    let tripId = extInfo?.tripId || so.TripId || null;
    if (!tripId) {
      const tripLookup = await wfQuery(`
        SELECT TripId FROM wf.SalesOrder WHERE Id = @soId AND TripId IS NOT NULL
        UNION
        SELECT TripId FROM wf.SalesOrderExt WHERE SOID = @soIdStr AND TripId IS NOT NULL
      `, {
        soId: { type: sql.Int, value: Number(so.Id) || 0 },
        soIdStr: { type: sql.VarChar(50), value: String(so.Id) }
      });
      if (tripLookup.recordset?.length > 0) {
        tripId = tripLookup.recordset[0].TripId;
      }
    }

    if (tripId) {
      const tripCheck = (await wfQuery(`
        SELECT TripId, Status, LoadPlanStatus, LoadPlanRevision, WarehouseAckAt
        FROM wf.SalesTrip WHERE TripId = @tid
      `, { tid: { type: sql.Int, value: Number(tripId) } })).recordset?.[0];

      if (!scaleEvent && tripCheck && tripCheck.LoadPlanStatus && !['WAREHOUSE_ACK', 'LOADING', 'COMPLETED'].includes(tripCheck.LoadPlanStatus)) {
        return res.status(400).json({
          message: `ไม่สามารถตัดส่งสินค้าได้: แผนการโหลดยังไม่ได้รับการยืนยันจากฝ่ายคลัง (สถานะแผนปัจจุบัน: ${tripCheck.LoadPlanStatus || 'DRAFT'})`,
          loadPlanStatus: tripCheck.LoadPlanStatus
        });
      }
    }

    // 2. ค้นหาเหตุการณ์ชั่งจริง (Scale Event) ที่เชื่อมด้วย Typed Identity จริง
    //    - ห้ามใช้ทะเบียนรถเพียงอย่างเดียวหรือการมีประวัติชั่งเวลาใกล้กันเป็นหลักฐาน
    //    - ห้ามใช้ Manual Override เดิมเป็น Verified Event
    const soIdNum = Number(so.Id);
    const soIdInt = Number.isInteger(soIdNum) ? soIdNum : null;
    const soIdStr = String(so.Id);

    let verifiedEvent = null;

    // 2.1 the scale record. A manager who says it is wrong records the weights by hand instead.
    const canOverrule = ['MANAGER', 'ADMIN', 'C_LEVEL'].includes(req.user.role);
    const overrulesScale = canOverrule && Boolean(overrideReason && overrideReason.trim()) && Boolean(evidencePhotoUrl);
    if (scaleEvent && !overrulesScale) verifiedEvent = scaleEvent;

    // 2.2 ตรวจสอบ wf.WeighTicket ที่ผูกด้วย SoId จริง และต้องไม่มี OverrideApprovedBy
    if (!verifiedEvent && !overrulesScale) {
      const ticketRes = await wfQuery(`
        SELECT TOP 1
          'WEIGH_TICKET' AS EventSource,
          Id AS EventId,
          Movebill,
          TruckPlate,
          CAST(GrossKg AS DECIMAL(10,2)) AS GrossKg,
          CAST(TareKg AS DECIMAL(10,2)) AS TareKg,
          CAST(NetKg AS DECIMAL(10,2)) AS NetKg,
          ScaleNo,
          WeighOutAt
        FROM wf.WeighTicket WITH (NOLOCK)
        WHERE SoId = @soIdStr
          AND Status = 'DONE'
          AND GrossKg > 0
          AND TareKg > 0
          AND GrossKg > TareKg
          AND WeighOutAt IS NOT NULL
          AND WeighOutAt <= DATEADD(minute, 5, GETUTCDATE())
          AND OverrideApprovedBy IS NULL
        ORDER BY Id DESC
      `, { soIdStr: { type: sql.NVarChar(50), value: soIdStr } });

      if (ticketRes.recordset?.length > 0) {
        verifiedEvent = ticketRes.recordset[0];
      }
    }

    let finalGross, finalTare, finalNet, finalScaleNo, finalMovebill;
    let finalOverrideApprovedBy = null;
    let finalOverrideApprovedByName = null;

    if (verifiedEvent) {
      // 3. Weight Authority: ค่าน้ำหนักจาก Verified Event เป็นหลัก
      finalGross = Number(verifiedEvent.GrossKg);
      finalTare = Number(verifiedEvent.TareKg);
      finalNet = Number(verifiedEvent.NetKg);
      finalScaleNo = verifiedEvent.ScaleNo || (scaleNo != null ? Number(scaleNo) : 1);
      finalMovebill = verifiedEvent.MoveBill || movebill || null;

      // ตรวจจับ Mismatch หาก Client ส่งน้ำหนักมาไม่ตรงกับเครื่องชั่งจริง (> 1.0 กก.)
      if (weighOutWeight != null && weighOutWeight !== '') {
        const clientGross = Number(weighOutWeight);
        if (Number.isFinite(clientGross) && Math.abs(clientGross - finalGross) > 1.0) {
          return res.status(400).json({
            message: `น้ำหนักชั่งออกที่ส่งมาไม่ตรงกับข้อมูลจริงจากเครื่องชั่ง (เครื่องชั่ง: ${finalGross} กก., ส่งมา: ${clientGross} กก.)`,
            verifiedEvent: { grossKg: finalGross, tareKg: finalTare, netKg: finalNet }
          });
        }
      }
      if (tareKg != null && tareKg !== '') {
        const clientTare = Number(tareKg);
        if (Number.isFinite(clientTare) && Math.abs(clientTare - finalTare) > 1.0) {
          return res.status(400).json({
            message: `น้ำหนักรถเปล่าที่ส่งมาไม่ตรงกับข้อมูลจริงจากเครื่องชั่ง (เครื่องชั่ง: ${finalTare} กก., ส่งมา: ${clientTare} กก.)`,
            verifiedEvent: { grossKg: finalGross, tareKg: finalTare, netKg: finalNet }
          });
        }
      }
    } else {
      // 4. กรณีไม่มี Verified Event: บังคับ Managerial Exception Gate
      const hasOverrideParams = (overrideReason && overrideReason.trim().length > 0) || Boolean(req.body?.isManualOverride);
      if (!hasOverrideParams) {
        return res.status(400).json({
          message: 'ไม่พบประวัติการชั่งจริงจากเครื่องชั่ง (Scale Event) หรือไม่พบเหตุการณ์ชั่งจริงสำหรับเอกสารนี้ หากต้องการยกเว้นกรุณาดำเนินการผ่าน Exception Workflow โดยผู้จัดการ'
        });
      }

      const isManagerOrAdmin = ['MANAGER', 'ADMIN', 'C_LEVEL'].includes(req.user.role);
      if (!isManagerOrAdmin) {
        return res.status(403).json({
          message: 'การบันทึกน้ำหนักด้วยตนเองโดยไม่มีสัญญาณเครื่องชั่ง ต้องได้รับการอนุมัติจากผู้จัดการ (MANAGER หรือ ADMIN) เท่านั้น'
        });
      }

      if (overrideReason.trim().length < 10) {
        return res.status(400).json({
          message: 'กรุณาระบุเหตุผลการบันทึกน้ำหนักด้วยตนเอง (overrideReason) ให้ชัดเจนอย่างน้อย 10 ตัวอักษร'
        });
      }

      if (!evidencePhotoUrl || String(evidencePhotoUrl).trim() === '') {
        return res.status(400).json({
          message: 'กรุณาแนบรูปถ่ายหลักฐานน้ำหนัก (evidencePhotoUrl) สำหรับกรณีบันทึกน้ำหนักด้วยตนเอง'
        });
      }

      const clientGross = Number(weighOutWeight);
      const clientTare = Number(tareKg);
      if (!Number.isFinite(clientGross) || !Number.isFinite(clientTare) || clientGross <= 0 || clientTare < 0 || clientGross <= clientTare) {
        return res.status(400).json({
          message: 'กรุณาระบุน้ำหนักชั่งออกและน้ำหนักรถเปล่าที่ถูกต้อง (ชั่งออกต้องมากกว่ารถเปล่า)'
        });
      }

      finalGross = clientGross;
      finalTare = clientTare;
      finalNet = clientGross - clientTare;
      finalScaleNo = scaleNo != null ? Number(scaleNo) : 1;
      finalMovebill = movebill || null;
      // ผู้มีอำนาจอนุมัติถูกผูกตาม Authenticated User เท่านั้น ห้ามรับจาก Client Body
      finalOverrideApprovedBy = req.user.sub;
      finalOverrideApprovedByName = req.user.displayName || req.user.name || req.user.username || 'Manager';
    }

    // คำนวณ reconciliation และ tolerance status จาก weight-reconciliation service
    const { evaluateWeight } = require('../services/weight-reconciliation');
    const evalRes = await evaluateWeight(so.Id, finalNet, { expectedKg: verifiedEvent?.PlannedTon ? Number(verifiedEvent.PlannedTon) * 1000 : null });

    // 5. Transaction Boundary: ล็อกและบันทึกการส่งสินค้าพร้อมกัน ป้องกันการแก้ไขแผนระหว่างชั่ง และป้องกัน Concurrent Duplicate Writes
    const txResult = await commitShipment({
      so, tripId, gross: finalGross, tare: finalTare, net: finalNet, scaleNo: finalScaleNo, movebill: finalMovebill,
      userId: req.user.sub, user: req.user, evalRes, overrideReason, overrideBy: finalOverrideApprovedBy, overrideByName: finalOverrideApprovedByName,
      evidencePhotoUrl, enforceLoadPlan: !verifiedEvent, faultHeader: req.headers['x-test-fault-injection'],
      shipSource: verifiedEvent ? 'WAREHOUSE' : 'MANAGER', scaleEventId: verifiedEvent?.EventSource === 'WGHD' ? verifiedEvent.EventId : null,
    });

    // 5.7 Fault Injection: ทดสอบ Post-Commit Delivery Failure ก่อนทำ side-effects (Non-production only)
    if (process.env.NODE_ENV !== 'production' && req.headers['x-test-fault-injection'] === 'post_commit_delivery_failure') {
      const err = new Error('FAULT_INJECTION_POST_COMMIT_DELIVERY_FAILURE');
      err.status = 500;
      throw err;
    }

    // หากเป็นคำขอคู่ขนานที่แพ้ race ให้คืนผล idempotent เดิม พร้อมตรวจ recovery หากคำขอก่อนหน้าค้าง
    if (txResult?.isAlreadyShipped) {
      const recovery = await recoverPendingShipmentTasks(so, req.user, req.ip, { finalNet, evalRes, verifiedEvent });
      const existingTicket = txResult.existingTicketData;
      return res.json({
        id: so.Id,
        status: 'SHIPPED',
        netKg: existingTicket ? Number(existingTicket.NetKg) : finalNet,
        weightEval: { status: existingTicket?.WeightStatus || evalRes?.status || 'NORMAL' },
        message: 'ใบสั่งขายนี้ถูกบันทึกส่งสินค้าเรียบร้อยแล้ว (Idempotent Concurrent Resolution)',
        idempotent: true,
        recovered: recovery.rebateRecovered || recovery.outboxRecovered
      });
    }

    // ประมวลผลงานต่อเนื่องหลัง Commit แบบ Idempotent พร้อมอัปเดตสถานะ Outbox
    const recovery = await recoverPendingShipmentTasks(so, req.user, req.ip, { finalNet, evalRes, verifiedEvent });
    if (verifiedEvent?.EventSource === 'WGHD') await noteLoadPlanNotAcknowledged(so, tripId, verifiedEvent);
    res.json({
      id: so.Id,
      status: 'SHIPPED',
      netKg: finalNet,
      weightEval: evalRes,
      recovered: recovery.rebateRecovered || recovery.outboxRecovered
    });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({
      message: e.message,
      ...(e.code ? { code: e.code } : {}),
      ...(e.canBorrow !== undefined ? { canBorrow: e.canBorrow } : {}),
      ...(e.problems ? { problems: e.problems } : {}),
    });
  }
});

// ── POST /api/so/:id/weigh-item — บันทึกผลการชั่งวนรายรายการสินค้า ──
router.post('/:id/weigh-item', requireRole('WAREHOUSE', 'WEIGHBRIDGE', 'ADMIN', 'C_LEVEL'), requireSoInScope, async (req, res) => {
  try {
    const soId = String(req.params.id);
    // Check the business-date window even for all-scope roles. Do not filter
    // earlier weigh passes from the calculation: they are required to compute
    // the incremental weight accurately.
    const so = await getSoOrThrow(soId);
    if (req.user.isImpersonating) {
      const { approvalIdentity } = require('../services/approval-identity');
      const { businessIds } = require('../services/business-identity');
      const identity = approvalIdentity(req.user);
      const business = businessIds(req.user);
      const mapped = req.user.identityMapping;
      const actor = { ...req.user, sub: identity.actorId, id: identity.actorId, actorSub: identity.actorId,
        actorId: identity.actorId, isImpersonating: false, role: req.user.actorRole, roles: req.user.actorRoles,
        permissions: req.user.actorPermissions, disabledActions: req.user.actorDisabledActions,
        identityMapping: mapped ? { ...mapped, primaryActorUserId: identity.actorId, primaryEffectiveUserId: identity.actorId,
          businessActorUserId: business.actor, businessEffectiveUserId: business.actor } : undefined };
      if (!(await soVisibleTo(actor, so))) return res.status(404).json({ message: 'ไม่พบบิลในขอบเขตผู้ใช้งาน' });
    }
    const { grossScaleKg, lineNum, goodCode, goodName, note, tareKg } = req.body || {};
    const gross = Number(grossScaleKg);
    if (!Number.isFinite(gross) || gross <= 0 || gross > 99999999.99) return res.status(400).json({ message: 'กรุณาระบุน้ำหนักเครื่องชั่งที่ถูกต้อง' });

    // ดึงประวัติการชั่งย่อยย้อนหลังเพื่อคำนวณ Incremental Net
    const lastLogs = (await wfQuery(`
      SELECT TOP 1 GrossScaleKg FROM wf.WeighTicketItemLog
      WHERE SoId = @so ORDER BY PassNo DESC, Id DESC
    `, { so: { type: sql.NVarChar(50), value: soId } })).recordset || [];

    const passCnt = (await wfQuery(`
      SELECT COUNT(*) AS cnt FROM wf.WeighTicketItemLog WHERE SoId = @so
    `, { so: { type: sql.NVarChar(50), value: soId } })).recordset[0]?.cnt || 0;

    const baseWeight = lastLogs.length > 0 ? Number(lastLogs[0].GrossScaleKg) : (Number(tareKg) || 0);
    const incNet = baseWeight > 0 ? gross - baseWeight : null;

    await wfQuery(`
      INSERT INTO wf.WeighTicketItemLog (SoId, LineNum, GoodCode, GoodName, PassNo, GrossScaleKg, IncrementalNetKg, Note, WeighedBy)
      VALUES (@so, @line, @code, @name, @pass, @gross, @inc, @note, @uid)
    `, {
      so:    { type: sql.NVarChar(50), value: soId },
      line:  { type: sql.Int, value: lineNum != null ? Number(lineNum) : null },
      code:  { type: sql.NVarChar(50), value: goodCode || null },
      name:  { type: sql.NVarChar(200), value: goodName || null },
      pass:  { type: sql.Int, value: passCnt + 1 },
      gross: { type: sql.Decimal(10,2), value: gross },
      inc:   { type: sql.Decimal(10,2), value: incNet },
      note:  { type: sql.NVarChar(300), value: note || null },
      uid:   { type: sql.Int, value: require('../services/business-identity').businessIds(req.user).effective },
    });

    res.json({ ok: true, passNo: passCnt + 1, grossScaleKg: gross, incrementalNetKg: incNet });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({
      message: e.message,
      ...(e.code ? { code: e.code } : {}),
      ...(e.canBorrow !== undefined ? { canBorrow: e.canBorrow } : {}),
      ...(e.problems ? { problems: e.problems } : {}),
    });
  }
});

// ── GET /api/so/:id/weigh-history — ประวัติใบชั่งและการชั่งวนรายรายการ ──
router.get('/:id/weigh-history', requireSoInScope, async (req, res) => {
  try {
    const soId = String(req.params.id);
    await getSoOrThrow(soId);
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const globalStartUtc = { type: sql.DateTime2, value: dataWindow.utcInstant };
    const ticket = (await wfQuery(`
      SELECT TOP 1 * FROM wf.WeighTicket WHERE SoId = @so AND CreatedAt >= @globalStartUtc ORDER BY Id DESC
    `, { so: { type: sql.NVarChar(50), value: soId }, globalStartUtc })).recordset[0] || null;

    const itemLogs = (await wfQuery(`
      SELECT l.*, u.DisplayName AS WeighedByName
      FROM wf.WeighTicketItemLog l
      LEFT JOIN wf.AppUser u ON u.Id = l.WeighedBy
      WHERE l.SoId = @so AND l.WeighedAt >= @globalStartUtc
      ORDER BY l.PassNo ASC, l.Id ASC
    `, { so: { type: sql.NVarChar(50), value: soId }, globalStartUtc })).recordset || [];

    const { evaluateWeight } = require('../services/weight-reconciliation');
    const netKg = ticket ? ticket.NetKg : null;
    const weightEval = await evaluateWeight(soId, netKg);

    res.json({ ticket, itemLogs, weightEval });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({
      message: e.message,
      ...(e.code ? { code: e.code } : {}),
      ...(e.canBorrow !== undefined ? { canBorrow: e.canBorrow } : {}),
      ...(e.problems ? { problems: e.problems } : {}),
    });
  }
});

// ── PATCH /api/so/:id/sync-imported — เลิกใช้ เพราะเข้า Winspeed อัตโนมัติตั้งแต่ CONFIRM แล้ว ─
router.patch('/:id/sync-imported', requireRole('ADMIN', 'ACCOUNTING', 'C_LEVEL'), async (req, res) => {
  res.status(400).json({ message: 'ฟังก์ชันนี้ถูกยกเลิก (ข้อมูลซิงค์ตรงเข้า Winspeed แล้ว)' });
});

async function markNativeOrderDeletedExt(tx, so) {
  const rawWfRef = String(so.WfRef || so.ImportedDocuNo || `DEL-${so.Id}`).trim().slice(0, 30) || `DEL-${so.Id}`.slice(0, 30);
  const rawSoPrefix = String(so.SoPrefix || 'W').trim().slice(0, 5) || 'W';
  const delStamp = resolveTraceStamp();
  const reqExt = tx.request();
  reqExt.input('id', sql.VarChar(50), String(so.Id));
  reqExt.input('wfRef', sql.NVarChar(30), rawWfRef);
  reqExt.input('soPrefix', sql.NVarChar(5), rawSoPrefix);
  reqExt.input('updatedBy', sql.Int, delStamp.userId);
  reqExt.input('updatedActor', sql.Int, delStamp.actorUserId);
  await reqExt.query(`
    MERGE wf.SalesOrderExt AS target
    USING (SELECT @id AS SOID) AS source
    ON target.SOID = source.SOID
    WHEN MATCHED THEN
      UPDATE SET IsDeleted = 1, DeletedAt = GETUTCDATE(), UpdatedBy = COALESCE(@updatedBy, UpdatedBy), UpdatedActorUserId = CASE WHEN @updatedBy IS NOT NULL THEN @updatedActor ELSE UpdatedActorUserId END, UpdatedAt = GETUTCDATE()
    WHEN NOT MATCHED THEN
      INSERT (SOID, WfRef, SoPrefix, IsDeleted, DeletedAt, CreatedAt, UpdatedAt, UpdatedBy, UpdatedActorUserId)
      VALUES (
        @id,
        CASE WHEN EXISTS (SELECT 1 FROM wf.SalesOrderExt WHERE WfRef = @wfRef)
             THEN LEFT(N'DEL-' + @id, 30)
             ELSE @wfRef END,
        @soPrefix,
        1, GETUTCDATE(), GETUTCDATE(), GETUTCDATE(), @updatedBy, @updatedActor
      );
  `);
}

// ── POST /api/so/bulk-cancel-delete — Atomic bulk cancel or delete for Sales Orders / Trips ──
router.post('/bulk-cancel-delete', requireCapability('so.cancel'), async (req, res) => {
  try {
    const { soIds, action = 'AUTO', reasonCode: rawReasonCode, reasonText: rawReasonText } = req.body || {};

    if (!Array.isArray(soIds) || soIds.length === 0) {
      return res.status(400).json({ message: 'กรุณาระบุรายการ soIds อย่างน้อย 1 รายการ' });
    }

    const { validateReasonCode, logChangeEvent } = require('../services/policy-contract');

    // 1. Validate master reason code
    let reasonCategory = action === 'DELETE' ? 'SO_DELETE' : 'SO_CANCEL';
    let reasonCheck = await validateReasonCode(null, rawReasonCode, rawReasonText, reasonCategory);
    if (!reasonCheck.valid && action === 'AUTO') {
      const altCheck = await validateReasonCode(null, rawReasonCode, rawReasonText, 'SO_DELETE');
      if (altCheck.valid) {
        reasonCheck = altCheck;
      }
    }
    if (!reasonCheck.valid) {
      return res.status(400).json({ message: reasonCheck.error });
    }
    const validatedReasonCode = reasonCheck.reasonCode;
    const validatedReasonText = reasonCheck.reasonText;

    // 2. Pre-fetch and pre-validate ALL orders before starting transaction
    const loadedSos = [];
    for (const id of soIds) {
      const so = await getSoOrThrow(id);
      await assertNoIssuedDelivery(so);
      await assertDraftNotDriftedInWinSpeed(so);
      if (['SHIPPED', 'IMPORTED'].includes(so.Status)) {
        return res.status(400).json({
          message: `ไม่สามารถดำเนินการได้ เนื่องจากบิล ${so.WfRef || so.Id} อยู่ในสถานะ ${so.Status}`,
          failedSoId: so.Id,
        });
      }

      const pendingQuote = await getPendingQuoteForSo(so.Id);
      if (pendingQuote) {
        return res.status(400).json({
          ...quoteLockDetails(pendingQuote),
          requiresQuotationAction: true,
          failedSoId: so.Id,
        });
      }

      let op = action;
      if (op === 'AUTO') {
        op = ['DRAFT', 'CANCELLED'].includes(so.Status) ? 'DELETE' : 'CANCEL';
      }

      if (op === 'DELETE' && !['DRAFT', 'CANCELLED'].includes(so.Status)) {
        return res.status(400).json({
          message: `ลบได้เฉพาะบิลร่างหรือยกเลิกแล้ว แต่บิล ${so.WfRef || so.Id} อยู่ในสถานะ ${so.Status}`,
          failedSoId: so.Id,
        });
      }

      if (op === 'CANCEL' && so.Status === 'CANCELLED') {
        return res.status(400).json({
          message: `บิล ${so.WfRef || so.Id} ถูกยกเลิกไปแล้ว`,
          failedSoId: so.Id,
        });
      }

      loadedSos.push({ so, op });
    }

    // 3. Execute inside single atomic transaction
    const bulkAffectedTripIds = new Set();
    await require('../services/so-rebate-transaction').withSoRebateTransaction(async (tx) => {
      bulkAffectedTripIds.clear();
      for (const { so, op } of loadedSos) {
        let tid = so.TripId ? Number(so.TripId) : null;
        if (!tid) {
          const tRow = !so.ImportedDocuNo
            ? (await tx.request().input('id', sql.Int, Number(so.Id)).query(`SELECT TripId FROM wf.SalesOrder WHERE Id = @id`)).recordset?.[0]
            : (await tx.request().input('soid', sql.VarChar(50), String(so.Id)).query(`SELECT TripId FROM wf.SalesOrderExt WHERE SOID = @soid`)).recordset?.[0];
          if (tRow?.TripId) tid = Number(tRow.TripId);
        }
        if (tid && Number.isInteger(tid) && tid > 0) {
          bulkAffectedTripIds.add(tid);
        }

        await require('../services/so-rebate-transaction').releaseTicketsForCancelledBooking(tx,so,{reason:`${op==='DELETE'?'ลบ':'ยกเลิก'}ใบสั่งจองใน Sale-App`,userId:req.user?.sub||null});
        await require('../services/coupon-authorization-hold').assertCarrierHasNoActiveAuthorization(tx,so.Id,so.WfRef);
        if (op === 'DELETE') {
          const isWebDraft = !so.ImportedDocuNo;
          if (isWebDraft) {
            const cancelRes = await cancelDraftNative103(tx, {
              soId: so.Id,
              wfRef: so.WfRef,
              deliveryDate: so.DeliveryDate,
              user: req.user,
            });
            if (cancelRes.reservedSoid) {
              await markNativeOrderDeletedExt(tx, { Id: cancelRes.reservedSoid, WfRef: so.WfRef, SoPrefix: so.SoPrefix });
            }
            // a deleted draft closes its open price approvals; otherwise managers keep approving a bill
            // that no longer exists (UAT batch 4, SO-14)
            await tx.request().input('id', sql.Int, so.Id)
              .query(`UPDATE wf.PriceApproval SET Status = 'SUPERSEDED', UpdatedAt = SYSUTCDATETIME() WHERE SoId = @id AND Status = 'PENDING'`);
            const bulkDelStamp = resolveTraceStamp(req.user);
            const reqSo = tx.request();
            reqSo.input('id', sql.Int, so.Id);
            reqSo.input('updatedBy', sql.Int, bulkDelStamp.userId);
            reqSo.input('updatedActor', sql.Int, bulkDelStamp.actorUserId);
            await reqSo.query(`UPDATE wf.SalesOrder SET Status='DELETED', UpdatedBy=@updatedBy, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE() WHERE Id=@id`);
          } else {
            const reqSohd = tx.request();
            reqSohd.input('id', sql.VarChar(50), String(so.Id));
            await reqSohd.query(`UPDATE dbo.SOHD SET DocuStatus='C' WHERE SOID=@id`);
            await tx.request().input('SOID', sql.Int, Number(so.Id)).execute('wf.usp_MarkCancelledBookingNotApproved'); // migration 148

            await markNativeOrderDeletedExt(tx, so);
          }

          await restoreGiveawayWithdrawalsForSoTx(tx, so);

          // Auto-cancel attached coupon reservations
          await tx.request()
            .input('soIdStr', sql.VarChar(50), String(so.Id))
            .input('wfRefStr', sql.VarChar(50), String(so.WfRef || ''))
            .input('rsn', sql.NVarChar(255), String(validatedReasonText || 'BULK_DELETE'))
            .input('uid', sql.Int, req.user.sub)
            .query(`
              UPDATE wf.CouponReservation
              SET Status = 'CANCELLED',
                  CancelledAt = GETUTCDATE(),
                  CancelReason = @rsn,
                  CancelledBy = @uid,
                  UpdatedAt = GETUTCDATE()
              WHERE (CarrierSoId = @soIdStr OR (NULLIF(@wfRefStr,'') IS NOT NULL AND CarrierDocuNo = @wfRefStr))
                AND Status = 'RESERVED'
            `);

          await releaseRebateOnCancel(tx, so, isWebDraft);

          await audit(tx, so.Id, req.user.sub, 'DELETED', so.Status, 'DELETED', validatedReasonText, req.ip);

          await logChangeEvent(tx, {
            entityType: 'SALES_ORDER',
            entityId: String(so.Id),
            action: 'DELETE',
            beforeJson: { id: so.Id, wfRef: so.WfRef, status: so.Status },
            afterJson: { deleted: true },
            reasonCode: validatedReasonCode,
            reasonText: validatedReasonText,
            userId: String(req.user?.sub || req.user?.username || 'SYSTEM'),
            ipAddress: req.ip,
          });
        } else {
          // CANCEL — an unlocked native bill reads DRAFT too, but has a WinSpeed document to cancel
          if (so.Status === 'DRAFT' && !so.ImportedDocuNo) {
            const cancelRes = await cancelDraftNative103(tx, {
              soId: so.Id,
              wfRef: so.WfRef,
              deliveryDate: so.DeliveryDate,
              user: req.user,
            });
            if (cancelRes?.reservedSoid) {
              await markNativeOrderDeletedExt(tx, { Id: cancelRes.reservedSoid, WfRef: so.WfRef, SoPrefix: so.SoPrefix });
            }
            await tx.request().input('id', sql.Int, so.Id)
              .query(`UPDATE wf.PriceApproval SET Status = 'SUPERSEDED', UpdatedAt = SYSUTCDATETIME() WHERE SoId = @id AND Status = 'PENDING'`);
            const bulkCancelStamp = resolveTraceStamp(req.user);
            const reqDraft = tx.request();
            reqDraft.input('id', sql.Int, so.Id);
            reqDraft.input('updatedBy', sql.Int, bulkCancelStamp.userId);
            reqDraft.input('updatedActor', sql.Int, bulkCancelStamp.actorUserId);
            await reqDraft.query(`UPDATE wf.SalesOrder SET Status='DELETED', UpdatedBy=@updatedBy, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE() WHERE Id=@id`);
          } else {
            const reqReb = tx.request();
            reqReb.input('soId', sql.VarChar(50), String(so.Id));
            reqReb.input('note', sql.NVarChar(300), validatedReasonText);
            await reqReb.query(`UPDATE wf.RebateLedger SET ReversedFlag=1, ReversedAt=GETUTCDATE(), ReversedNote=@note, Status='REVERSED' WHERE SoId=@soId AND ReversedFlag=0`);

            const reqSohd = tx.request();
            reqSohd.input('id', sql.VarChar(50), String(so.Id));
            await reqSohd.query(`UPDATE dbo.SOHD SET DocuStatus='C' WHERE SOID=@id`);
            await tx.request().input('SOID', sql.Int, Number(so.Id)).execute('wf.usp_MarkCancelledBookingNotApproved'); // migration 148

            await markNativeOrderDeletedExt(tx, so);
          }

          await restoreGiveawayWithdrawalsForSoTx(tx, so);

            await tx.request()
              .input('soIdStr', sql.VarChar(50), String(so.Id))
              .input('wfRefStr', sql.VarChar(50), String(so.WfRef || ''))
              .input('rsn', sql.NVarChar(255), String(validatedReasonText || 'BULK_CANCEL'))
              .input('uid', sql.Int, req.user.sub)
              .query(`
                UPDATE wf.CouponReservation
                SET Status = 'CANCELLED',
                    CancelledAt = GETUTCDATE(),
                    CancelReason = @rsn,
                    CancelledBy = @uid,
                    UpdatedAt = GETUTCDATE()
                WHERE (CarrierSoId = @soIdStr OR (NULLIF(@wfRefStr,'') IS NOT NULL AND CarrierDocuNo = @wfRefStr))
                  AND Status = 'RESERVED'
              `);

            // R9-1 / F-02: give back applied claims and consumed accrual (drafts and confirmed bills alike)
            await releaseRebateOnCancel(tx, so, so.Status === 'DRAFT' && !so.ImportedDocuNo);

            await audit(tx, so.Id, req.user.sub, 'CANCELLED', so.Status, 'CANCELLED', validatedReasonText, req.ip);

          await logChangeEvent(tx, {
            entityType: 'SALES_ORDER',
            entityId: String(so.Id),
            action: 'CANCEL',
            beforeJson: { id: so.Id, wfRef: so.WfRef, status: so.Status },
            afterJson: { status: 'CANCELLED', deleted: true },
            reasonCode: validatedReasonCode,
            reasonText: validatedReasonText,
            userId: String(req.user?.sub || req.user?.username || 'SYSTEM'),
            ipAddress: req.ip,
          });
        }
      }

      // Update status of any affected trips if all their orders are deleted or cancelled
      for (const tid of bulkAffectedTripIds) {
        // Under the trip membership lock: a bill being added to this trip right now either
        // finished before this count or waits and is then refused.
        await require('../services/trip-membership-lock').deleteTripIfEmpty(tx, tid);
        await supersedeStaleTripApprovalsOnMembershipChange(tx, tid);
      }
    });

    broadcast('so_updated', { action: 'bulk_cancel_delete' });
    if (bulkAffectedTripIds.size > 0) {
      broadcast('trip_updated', { action: 'deleted' });
    }

    res.json({
      success: true,
      processedCount: loadedSos.length,
      soIds: loadedSos.map(x => x.so.Id),
      operations: loadedSos.map(x => ({ id: x.so.Id, op: x.op })),
    });
  } catch (e) {
    console.error('[so/bulk-cancel-delete]', e);
    res.status(e.status || 500).json({ message: e.message, ...(e.code ? { code: e.code } : {}) });
  }
});

// ── PATCH /api/so/:id/cancel ─────────────────────────────────
/**
 * F-02 (UAT batch 6): a cancelled bill gives back the rebate it used — only delete and bulk cancel did it, for
 * drafts only. A claim applied to the draft is free again; a claim advanced at confirm (CN_ISSUED on this bill)
 * returns to APPROVED with its amount; accrual the bill's discount consumed goes back to the ledger through a
 * reversing usage row, so the history stays.
 */
async function reverseLegacyRebateForUnlockInTx(tx, soId, note) {
  await tx.request().input('soId', sql.VarChar(50), String(soId))
    .input('note', sql.NVarChar(300), String(note))
    .query(`UPDATE wf.RebateLedger SET ReversedFlag=1, ReversedAt=GETUTCDATE(), ReversedNote=@note, Status='REVERSED'
      WHERE SoId=@soId AND ReversedFlag=0`);
  await tx.request().input('soId', sql.VarChar(50), String(soId))
    .query(`UPDATE wf.SalesOrderLineExt SET RebateBooked=0 WHERE SOID=@soId`);
}

async function releaseRebateOnCancel(tx, so, isDraft) {
  const docuNo = String(so.ImportedDocuNo || so.WfRef || '');
  const claimNote = isDraft ? '[บิลร่างถูกยกเลิก คืนสถานะเคลม]' : `[บิล ${docuNo} ถูกยกเลิก คืนสถานะเคลม]`;
  await tx.request()
    .input('soId', sql.Int, Number(so.Id))
    .input('docuNo', sql.VarChar(50), docuNo)
    .input('custId', sql.NVarChar(20), String(so.CustId || ''))
    .input('note', sql.NVarChar(200), claimNote)
    .input('draft', sql.Bit, isDraft ? 1 : 0)
    .query(`
      UPDATE wf.RebateClaim
      SET AppliedDraftSoId = NULL, Note = RTRIM(ISNULL(Note + ' ', '') + @note)
      WHERE @draft = 1 AND AppliedDraftSoId = @soId AND Status = 'APPROVED';
      UPDATE wf.RebateClaim
      SET Status = 'APPROVED', RemainingAmt = ClaimAmt, AppliedDraftSoId = NULL, AppliedSoDocuNo = NULL,
          Note = RTRIM(ISNULL(Note + ' ', '') + @note)
      WHERE @draft = 0 AND @docuNo <> '' AND Status = 'CN_ISSUED' AND AppliedSoDocuNo = @docuNo AND CustId = @custId;`);
  if (!isDraft) {
    await tx.request().input('soid', sql.VarChar(50), String(so.Id)).query(`
      UPDATE l SET RemainingAmt = l.RemainingAmt + u.Amt, Status = CASE WHEN l.Status = 'CLAIMED' THEN 'PENDING' ELSE l.Status END
      FROM wf.RebateLedger l
      JOIN (SELECT LedgerId, SUM(DeductedAmt) Amt FROM wf.RebateUsage WHERE AppliedSOID = @soid GROUP BY LedgerId HAVING SUM(DeductedAmt) > 0) u
        ON u.LedgerId = l.Id
      WHERE l.ReversedFlag = 0;
      INSERT INTO wf.RebateUsage (LedgerId, AppliedSOID, DeductedAmt)
      SELECT LedgerId, AppliedSOID, -SUM(DeductedAmt) FROM wf.RebateUsage WHERE AppliedSOID = @soid
      GROUP BY LedgerId, AppliedSOID HAVING SUM(DeductedAmt) > 0;`);
  }
}

/** One cancellation for the Cancel button and for an approved cancel request, so both leave WinSpeed the same. */
async function restoreGiveawayWithdrawalsForSoTx(tx, so) {
  const soIdNum = /^\d+$/.test(String(so.Id ?? '')) ? Number(so.Id) : null;
  const noteVal = `ตัดโควต้าอัตโนมัติจากบิล ${so.WfRef || so.Id}`;
  const reqFind = tx.request();
  reqFind.input('nt', sql.NVarChar(300), noteVal);
  reqFind.input('soIdNum', sql.Int, soIdNum);
  const found = (await reqFind.query(`
    SELECT Id FROM wf.GiveawayWithdrawal
    WHERE Source = 'APP' AND (Note = @nt OR (@soIdNum IS NOT NULL AND SoId = @soIdNum))
  `)).recordset || [];
  const ids = found.map(r => Number(r.Id)).filter(n => Number.isSafeInteger(n) && n > 0);
  if (ids.length > 0) {
    try {
      const hasMatchedCol = Boolean((await tx.request().query(`SELECT COL_LENGTH('wf.GiveawayWithdrawal', 'MatchedWithdrawalId') AS Len`)).recordset?.[0]?.Len);
      if (hasMatchedCol) {
        for (const wid of ids) {
          await tx.request()
            .input('wid', sql.Int, wid)
            .query(`
              UPDATE wf.GiveawayWithdrawal
              SET MatchedWithdrawalId = NULL,
                  ReconciledStatus = N'UNMATCHED',
                  UpdatedAt = GETUTCDATE()
              WHERE Source = 'WINSPEED_IC' AND MatchedWithdrawalId = @wid
            `);
        }
      }
    } catch { /* minimal DB or partial stub without IC sync columns */ }
  }
  const reqGw = tx.request();
  reqGw.input('nt', sql.NVarChar(300), noteVal);
  reqGw.input('soIdNum', sql.Int, soIdNum);
  await reqGw.query(`
    DELETE FROM wf.GiveawayWithdrawal
    WHERE Note = @nt OR (Source = 'APP' AND @soIdNum IS NOT NULL AND SoId = @soIdNum)
  `);
}

async function cancelBillInTx(tx, so, { reasonCode, reasonText, user, ip }) {
  await require('../services/so-rebate-transaction').releaseTicketsForCancelledBooking(tx,so,{reason:reasonText,userId:user?.sub||null});
  await require('../services/coupon-authorization-hold').assertCarrierHasNoActiveAuthorization(tx,so.Id,so.WfRef);
  const { logChangeEvent } = require('../services/policy-contract');
  const cancelReason = reasonText;
  // an unlocked native bill also reads DRAFT; it has a WinSpeed document to cancel, so it is not a draft here —
  // it took the draft branch, which updated no row, and the bill stayed live (UAT batch 6)
  const isDraft = so.Status === 'DRAFT' && !so.ImportedDocuNo;
  let tripIdToSync = so.TripId ? Number(so.TripId) : null;
  if (!tripIdToSync) {
    const tRow = isDraft
      ? (await tx.request().input('id', sql.Int, Number(so.Id)).query('SELECT TripId FROM wf.SalesOrder WHERE Id = @id')).recordset?.[0]
      : (await tx.request().input('soid', sql.VarChar(50), String(so.Id)).query('SELECT TripId FROM wf.SalesOrderExt WHERE SOID = @soid')).recordset?.[0];
    if (tRow?.TripId) tripIdToSync = Number(tRow.TripId);
  }
  if (isDraft) {
    const cancelRes = await cancelDraftNative103(tx, {
      soId: so.Id,
      wfRef: so.WfRef,
      deliveryDate: so.DeliveryDate,
      user,
    });
    if (cancelRes?.reservedSoid) {
      await markNativeOrderDeletedExt(tx, { Id: cancelRes.reservedSoid, WfRef: so.WfRef, SoPrefix: so.SoPrefix });
    }
    await tx.request().input('id', sql.Int, so.Id)
      .query(`UPDATE wf.PriceApproval SET Status = 'SUPERSEDED', UpdatedAt = SYSUTCDATETIME() WHERE SoId = @id AND Status = 'PENDING'`);
    const cancelDraftStamp = resolveTraceStamp(user);
    const reqDraft = tx.request();
    reqDraft.input('id', sql.Int, so.Id);
    reqDraft.input('updatedBy', sql.Int, cancelDraftStamp.userId);
    reqDraft.input('updatedActor', sql.Int, cancelDraftStamp.actorUserId);
    await reqDraft.query(`UPDATE wf.SalesOrder SET Status='DELETED', UpdatedBy=@updatedBy, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE() WHERE Id=@id`);
  } else {
    const reqReb = tx.request();
    reqReb.input('soId', sql.VarChar(50), String(so.Id));
    reqReb.input('note', sql.NVarChar(300), cancelReason);
    await reqReb.query(`UPDATE wf.RebateLedger SET ReversedFlag=1, ReversedAt=GETUTCDATE(), ReversedNote=@note, Status='REVERSED' WHERE SoId=@soId AND ReversedFlag=0`);

    const reqSohd = tx.request();
    reqSohd.input('id', sql.VarChar(50), String(so.Id));
    await reqSohd.query(`UPDATE dbo.SOHD SET DocuStatus='C' WHERE SOID=@id`);
    // WinSpeed never uses DocuStatus 'C' on a booking, so its approval lookup still offered the bill;
    // a booking still waiting for approval is marked not approved (migration 148, UAT full loop)
    await tx.request().input('SOID', sql.Int, Number(so.Id)).execute('wf.usp_MarkCancelledBookingNotApproved');

    await markNativeOrderDeletedExt(tx, so);
  }

  await releaseRebateOnCancel(tx, so, isDraft);

  // Auto-restore Giveaway Quota (matches SoId + Note and un-links any paired WINSPEED_IC row)
  await restoreGiveawayWithdrawalsForSoTx(tx, so);

  // Auto-cancel attached coupon reservations
  await tx.request()
    .input('soIdStr', sql.VarChar(50), String(so.Id))
    .input('wfRefStr', sql.VarChar(50), String(so.WfRef || ''))
    .input('rsn', sql.NVarChar(255), String(cancelReason || 'SO_CANCELLED'))
    .input('uid', sql.Int, user.sub)
    .query(`
      UPDATE wf.CouponReservation
      SET Status = 'CANCELLED',
          CancelledAt = GETUTCDATE(),
          CancelReason = @rsn,
          CancelledBy = @uid,
          UpdatedAt = GETUTCDATE()
      WHERE (CarrierSoId = @soIdStr OR (NULLIF(@wfRefStr,'') IS NOT NULL AND CarrierDocuNo = @wfRefStr))
        AND Status = 'RESERVED'
    `);

  // Atomic Audit Logs inside the same transaction (R2)
  await audit(tx, so.Id, user.sub, 'CANCELLED', so.Status, 'CANCELLED', cancelReason, ip);

  await logChangeEvent(tx, {
    entityType: 'SALES_ORDER',
    entityId: String(so.Id),
    action: 'CANCEL',
    beforeJson: { id: so.Id, wfRef: so.WfRef, status: so.Status },
    afterJson: { status: 'CANCELLED', deleted: true },
    reasonCode,
    reasonText: cancelReason,
    userId: String(user?.sub || user?.username || 'SYSTEM'),
    ipAddress: ip,
  });

  if (tripIdToSync && Number.isInteger(tripIdToSync) && tripIdToSync > 0) {
    await require('../services/trip-membership-lock').deleteTripIfEmpty(tx, tripIdToSync);
    await supersedeStaleTripApprovalsOnMembershipChange(tx, tripIdToSync);
  }
  return tripIdToSync;
}

router.patch('/:id/cancel', requireCapability('so.cancel'), requireSoInScope, async (req, res) => {
  try {
    const so = await getSoOrThrow(req.params.id);
    if (['SHIPPED', 'IMPORTED', 'CANCELLED', 'DELETED'].includes(so.Status))
      return res.status(400).json({ message: 'ยกเลิกไม่ได้ในสถานะนี้' });
    await assertNoIssuedDelivery(so);
    await assertDraftNotDriftedInWinSpeed(so);
    if (so.ImportedDocuNo && /^\d+$/.test(String(so.Id))) {
      const scaleRow = (await wfQuery(`
        SELECT TOP 1 w.Id, RTRIM(w.Status) AS Status
        FROM dbo.WGHD w WITH (NOLOCK)
        WHERE w.WGType = 'SO' AND RTRIM(w.Status) IN ('1', '2', '3')
          AND (w.SPID = @soId OR EXISTS (SELECT 1 FROM dbo.WGDT d WITH (NOLOCK) WHERE d.WGHDId = w.Id AND d.SPID = @soId))
      `, { soId: { type: sql.Int, value: Number(so.Id) } })).recordset?.[0];
      if (scaleRow) {
        return res.status(409).json({
          code: 'WINSPEED_WEIGHING_STARTED',
          message: 'บิลนี้เข้าชั่งน้ำหนักแล้ว ยกเลิกโดยตรงไม่ได้',
        });
      }
    }

    const pendingQuote = await getPendingQuoteForSo(so.Id);
    if (pendingQuote) {
      return res.status(400).json({
        ...quoteLockDetails(pendingQuote),
        requiresQuotationAction: true,
      });
    }

    const rawReasonCode = req.body?.reasonCode;
    const rawReasonText = req.body?.reason || req.body?.note;
    const { validateReasonCode } = require('../services/policy-contract');

    const reasonCheck = await validateReasonCode(null, rawReasonCode, rawReasonText, 'SO_CANCEL');
    if (!reasonCheck.valid) {
      return res.status(400).json({ message: reasonCheck.error });
    }
    const cancelReasonCode = reasonCheck.reasonCode;
    const cancelReason = reasonCheck.reasonText;

    const cancelledTripId = await require('../services/so-rebate-transaction').withSoRebateTransaction(tx => cancelBillInTx(tx, so, {
      reasonCode: cancelReasonCode, reasonText: cancelReason, user: req.user, ip: req.ip,
    }));

    broadcast('so_updated', { id: so.Id, action: 'cancelled' });
    if (cancelledTripId) {
      broadcast('trip_updated', { tripId: cancelledTripId, action: 'cancelled' });
    }
    res.json({ id: so.Id, status: 'CANCELLED', deleted: true });
  } catch (e) { res.status(e.status || 500).json({ message: e.message, ...(e.code ? { code: e.code } : {}) }); }
});

// ── DELETE /api/so/:id — Permanently remove DRAFT/CANCELLED SO ──
router.delete('/:id', requireCapability('so.cancel'), requireSoInScope, async (req, res) => {
  try {
    const so = await getSoOrThrow(req.params.id);
    await assertNoIssuedDelivery(so);
    await assertDraftNotDriftedInWinSpeed(so);
    if (!['DRAFT', 'CANCELLED'].includes(so.Status))
      return res.status(400).json({ message: `ลบได้เฉพาะบิลร่างหรือยกเลิกแล้ว (ปัจจุบัน: ${so.Status})` });

    const rawDelReasonCode = req.body?.reasonCode;
    const rawDelReasonText = req.body?.reason || req.body?.note;
    const { validateReasonCode, logChangeEvent } = require('../services/policy-contract');

    const reasonDelCheck = await validateReasonCode(null, rawDelReasonCode, rawDelReasonText, 'SO_DELETE');
    if (!reasonDelCheck.valid) {
      return res.status(400).json({ message: reasonDelCheck.error });
    }
    const delReasonCode = reasonDelCheck.reasonCode;
    const delReason = reasonDelCheck.reasonText;

    const affectedTripId = await require('../services/so-rebate-transaction').withSoRebateTransaction(async (tx) => {
      await require('../services/so-rebate-transaction').releaseTicketsForCancelledBooking(tx,so,{reason:'ลบใบสั่งจองใน Sale-App',userId:req.user?.sub||null});
      await require('../services/coupon-authorization-hold').assertCarrierHasNoActiveAuthorization(tx,so.Id,so.WfRef);
      const isWebDraft = !so.ImportedDocuNo;
      let deletedTripId = so.TripId ? Number(so.TripId) : null;
      if (isWebDraft) {
        if (!deletedTripId) {
          const tRow = (await tx.request().input('id', sql.Int, Number(so.Id)).query(`SELECT TripId FROM wf.SalesOrder WHERE Id = @id`)).recordset?.[0];
          if (tRow?.TripId) deletedTripId = Number(tRow.TripId);
        }
        const cancelRes = await cancelDraftNative103(tx, {
          soId: so.Id,
          wfRef: so.WfRef,
          deliveryDate: so.DeliveryDate,
          user: req.user,
        });
        if (cancelRes.reservedSoid) {
          await markNativeOrderDeletedExt(tx, { Id: cancelRes.reservedSoid, WfRef: so.WfRef, SoPrefix: so.SoPrefix });
        }
        // a deleted draft closes its open price approvals (UAT batch 4, SO-14)
        await tx.request().input('id', sql.Int, so.Id)
          .query(`UPDATE wf.PriceApproval SET Status = 'SUPERSEDED', UpdatedAt = SYSUTCDATETIME() WHERE SoId = @id AND Status = 'PENDING'`);
        const singleDelStamp = resolveTraceStamp(req.user);
        const reqSo = tx.request();
        reqSo.input('id', sql.Int, so.Id);
        reqSo.input('updatedBy', sql.Int, singleDelStamp.userId);
        reqSo.input('updatedActor', sql.Int, singleDelStamp.actorUserId);
        await reqSo.query(`UPDATE wf.SalesOrder SET Status='DELETED', UpdatedBy=@updatedBy, UpdatedActorUserId=@updatedActor, UpdatedAt=GETUTCDATE() WHERE Id=@id`);
      } else {
        if (!deletedTripId) {
          const tRow = (await tx.request().input('soid', sql.VarChar(50), String(so.Id)).query(`SELECT TripId FROM wf.SalesOrderExt WHERE SOID = @soid`)).recordset?.[0];
          if (tRow?.TripId) deletedTripId = Number(tRow.TripId);
        }
        const reqSohd = tx.request();
        reqSohd.input('id', sql.VarChar(50), String(so.Id));
        await reqSohd.query(`UPDATE dbo.SOHD SET DocuStatus='C' WHERE SOID=@id`);
        await tx.request().input('SOID', sql.Int, Number(so.Id)).execute('wf.usp_MarkCancelledBookingNotApproved'); // migration 148
        await markNativeOrderDeletedExt(tx, so);
      }

      if (deletedTripId && Number.isInteger(deletedTripId) && deletedTripId > 0) {
        await require('../services/trip-membership-lock').deleteTripIfEmpty(tx, deletedTripId);
        await supersedeStaleTripApprovalsOnMembershipChange(tx, deletedTripId);
      }

      await restoreGiveawayWithdrawalsForSoTx(tx, so);

      // Auto-cancel attached coupon reservations
      await tx.request()
        .input('soIdStr', sql.VarChar(50), String(so.Id))
        .input('wfRefStr', sql.VarChar(50), String(so.WfRef || ''))
        .input('rsn', sql.NVarChar(255), String(delReason || 'SO_DELETED'))
        .input('uid', sql.Int, req.user.sub)
        .query(`
          UPDATE wf.CouponReservation
          SET Status = 'CANCELLED',
              CancelledAt = GETUTCDATE(),
              CancelReason = @rsn,
              CancelledBy = @uid,
              UpdatedAt = GETUTCDATE()
          WHERE (CarrierSoId = @soIdStr OR (NULLIF(@wfRefStr,'') IS NOT NULL AND CarrierDocuNo = @wfRefStr))
            AND Status = 'RESERVED'
        `);

      // R9-1: Restore any applied rebate claim back to clean APPROVED status
      try {
        await tx.request()
          .input('soId', sql.Int, Number(so.Id))
          .query(`
            UPDATE wf.RebateClaim
            SET AppliedDraftSoId = NULL,
                Note = RTRIM(ISNULL(Note + ' ', '') + N'[บิลร่างถูกลบ คืนสถานะเคลม]')
            WHERE AppliedDraftSoId = @soId AND Status = 'APPROVED'
          `);
      } catch { /* column may not exist yet */ }

      // ⚠ กฎเหล็ก: ห้ามลบ Audit Trail — บันทึกประวัติการลบและ ChangeEvent เพื่อตรวจสอบย้อนหลังได้เสมอ
      await audit(tx, so.Id, req.user.sub, 'DELETED', so.Status, 'DELETED', delReason, req.ip);

      await logChangeEvent(tx, {
        entityType: 'SALES_ORDER',
        entityId: String(so.Id),
        action: 'DELETE',
        beforeJson: { id: so.Id, wfRef: so.WfRef, status: so.Status },
        afterJson: { deleted: true },
        reasonCode: delReasonCode,
        reasonText: delReason,
        userId: String(req.user?.sub || req.user?.username || 'SYSTEM'),
        ipAddress: req.ip,
      });
      return deletedTripId;
    });

    broadcast('so_updated', { id: so.Id, action: 'deleted' });
    if (affectedTripId && Number.isInteger(affectedTripId) && affectedTripId > 0) {
      broadcast('trip_updated', { tripId: affectedTripId, action: 'deleted' });
    }
    res.json({ id: so.Id, deleted: true });
  } catch (e) { res.status(e.status || 500).json({ message: e.message, ...(e.code ? { code: e.code } : {}) }); }
});

// ── Internal: Book Rebate Accrual ────────────────────────────
// ── Internal: Book Rebate Accrual ────────────────────────────
async function bookRebateAccrual(so, lines, userId) {
  await wfTransaction(async (tx) => {
    // ล็อกแถวด้วย UPDLOCK, HOLDLOCK เพื่อป้องกันการตั้ง Rebate ซ้ำจากคำขอคู่ขนาน (Concurrency Guard)
    const existingLedger = (await tx.request()
      .input('soId', sql.VarChar(50), String(so.Id))
      .query(`SELECT TOP 1 Id FROM wf.RebateLedger WITH (UPDLOCK, HOLDLOCK) WHERE SoId = @soId`)
    ).recordset?.[0];

    if (existingLedger) {
      return;
    }

    // the pool month is the Bangkok business month: on a UTC server a bill shipped before 07:00 on the 1st
    // landed in last month's pool
    const { getBangkokDateString } = require('../services/so-pickup-policy');
    const today = getBangkokDateString();
    const year = Number(today.slice(0, 4));
    const month = Number(today.slice(5, 7));

    // หา/สร้าง RebatePool แบบ Lazy
    let pool = (await tx.request()
      .input('u', sql.Int, userId)
      .input('y', sql.Int, year)
      .input('m', sql.Int, month)
      .query(`SELECT * FROM wf.RebatePool WITH (UPDLOCK, HOLDLOCK) WHERE SalesUserId=@u AND PeriodYear=@y AND PeriodMonth=@m`)
    ).recordset?.[0];

    if (!pool) {
      const pr = await tx.request()
        .input('u', sql.Int, userId)
        .input('y', sql.Int, year)
        .input('m', sql.Int, month)
        .query(`INSERT INTO wf.RebatePool (SalesUserId, PeriodYear, PeriodMonth, AllocatedAmt) OUTPUT inserted.* VALUES (@u,@y,@m,0)`);
      pool = pr.recordset[0];
    }

    for (const l of lines) {
      // R9-2: Coupon and giveaway lines NEVER accrue
      if (l.IsGiveaway || l.IsCouponDrawn || l.CouponReservationId || l.RefCouponDocuNo || l.RefControlTicketNo || l.IsControlTicketDrawn) {
        continue;
      }
      // When no NET is in effect (NULL or 0), accrue 0 and log for Accounting
      if (l.NetPricePerTon === null || l.NetPricePerTon === undefined || Number(l.NetPricePerTon) === 0) {
        console.warn(`[ShipAccrual] No NET floor for SO ${so.Id} line ${l.LineNum || l.Id}, goodId ${l.GoodId}; skipping rebate accrual (0 accrued)`);
        continue;
      }
      const rebatePer = Number(l.PricePerTon) - Number(l.NetPricePerTon);
      if (rebatePer <= 0) continue;
      const rebateAmt = rebatePer * Number(l.QtyTon);

      // FR-008: best-effort match Plan ที่ ACTIVE
      let planId = null, planRegion = null;
      try {
        const plan = (await tx.request()
          .input('gc', sql.NVarChar(50), l.GoodCode || '')
          .query(`SELECT TOP 1 PlanId, Region FROM wf.RebatePlan
                  WHERE Status IN ('APPROVED', 'ACTIVE')
                    AND (GoodCodePattern IS NULL OR @gc LIKE GoodCodePattern + '%')
                    AND (ValidFrom IS NULL OR ValidFrom <= CAST(DATEADD(hour, 7, GETUTCDATE()) AS DATE))
                    AND (ValidTo   IS NULL OR ValidTo   >= CAST(DATEADD(hour, 7, GETUTCDATE()) AS DATE))
                  ORDER BY Priority ASC, PlanId DESC`)
        ).recordset?.[0];
        if (plan) { planId = plan.PlanId; planRegion = plan.Region; }
      } catch { /* keep direct accrual */ }

      await tx.request()
        .input('poolId',   sql.Int,          pool.Id)
        .input('soId',     sql.VarChar(50),  String(so.Id))
        .input('lineId',   sql.Int,          l.Id || l.LineNum || 1)
        .input('custId',   sql.NVarChar(20), String(so.CustId || ''))
        .input('goodId',   sql.NVarChar(20), String(l.GoodId || ''))
        .input('goodCode', sql.NVarChar(50), String(l.GoodCode || ''))
        .input('qty',      sql.Decimal(12,3),Number(l.QtyTon))
        .input('price',    sql.Decimal(12,2),Number(l.PricePerTon))
        .input('net',      sql.Decimal(12,2),Number(l.NetPricePerTon))
        .input('rebPer',   sql.Decimal(10,2),rebatePer)
        .input('rebAmt',   sql.Decimal(12,2),rebateAmt)
        .input('planId',   sql.Int,          planId)
        .input('region',   sql.NVarChar(20), planRegion)
        .query(`
          INSERT INTO wf.RebateLedger
            (PoolId, SoId, SoLineId, CustId, GoodId, GoodCode, QtyTon, PricePerTon, NetPricePerTon, RebatePerTon, RebateAmount, RemainingAmt, Status, PlanId, Region)
          VALUES (@poolId, @soId, @lineId, @custId, @goodId, @goodCode, @qty, @price, @net, @rebPer, @rebAmt, @rebAmt, 'PENDING', @planId, @region)
        `);

      await tx.request()
        .input('soId', sql.VarChar(50), String(so.Id))
        .input('listNo', sql.Int, l.LineNum || l.ListNo || 1)
        .query(`UPDATE wf.SalesOrderLineExt SET RebateBooked=1 WHERE SOID=@soId AND ListNo=@listNo`);

      await tx.request()
        .input('amt', sql.Decimal(12,2), rebateAmt)
        .input('id', sql.Int, pool.Id)
        .query(`UPDATE wf.RebatePool SET AccruedAmt = AccruedAmt + @amt, UpdatedAt=GETUTCDATE() WHERE Id=@id`);
    }
  });
}

// ── Internal: Consume Rebate (FIFO) ──────────────────────────
module.exports = router;
