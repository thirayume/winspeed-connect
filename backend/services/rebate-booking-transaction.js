'use strict';

// Internal transaction bridge: the caller must already hold header and line
// locks, own the 103 transaction and run all existing cost/credit checks.
// It is deliberately not mounted until the complete shipment/claim path is ready.
const {prepareRebateBookingDecisions}=require('./rebate-booking-decisions');
const {saveBookingPriceSnapshots}=require('./rebate-booking-snapshot');
const {resolveRebateBasePrice,readDecisionLimits,fingerprintRebateDecision,limitOptions}=require('./rebate-price-authority');
const {calculateOrderPricingAndRebate}=require('./rebate-calculator-service');
const {shipmentUnits,shipmentMoney}=require('./rebate-shipment-accrual');
const {isValidStartDate}=require('./data-window');
function fail(code, extra = {}) {throw Object.assign(new Error(code),{code,status:409,...extra});}
const positiveInt = n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647;

function normDate(v) {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v).trim().slice(0, 10);
  return isValidStartDate(s) ? s : null;
}

async function readCurrentServerAndDb(query) {
  const row = (await query(`SELECT DB_NAME() AS DatabaseName, CONVERT(nvarchar(128), SERVERPROPERTY('ServerName')) AS ServerName`, {})).recordset?.[0];
  const database = String(row?.DatabaseName || '').trim();
  const server = String(row?.ServerName || '').trim();
  if (!database || !server) fail('REBATE_BOOKING_PROOF_INVALID');
  return { database, server };
}

async function stageBookingInvoicePrices(query,{draft,lines,saleDate}={}) {
  const decisions=await prepareRebateBookingDecisions(query,{draft,lines,saleDate});
  // Check every required approval before writing any draft price. The outer
  // transaction is still responsible for rollback if any later step fails.
  for(const d of decisions) if(d.calculation.requiresManagerApproval) {
    const rows=(await query(`SELECT Id,Decision FROM wf.RebatePriceApprovalEvidence WITH(UPDLOCK,HOLDLOCK)
      WHERE DecisionFingerprint=@fingerprint AND DraftId=@draftId AND [LineNo]=@lineNo AND DocumentRevision=@revision`,
    {fingerprint:d.fingerprint,draftId:d.draftId,lineNo:d.lineNo,revision:d.revision})).recordset || [];
    if(rows.length!==1 || rows[0].Decision!=='APPROVED' || !Number.isSafeInteger(Number(rows[0].Id)) || Number(rows[0].Id)<=0)
      fail('REBATE_PRICE_APPROVAL_REQUIRED', { draftId: d.draftId, lineNo: d.lineNo });
  }
  for(const d of decisions) {
    const r=await query(`UPDATE wf.SalesOrderLine SET PricePerTon=CAST(@invoice AS decimal(12,2))
      WHERE SoId=@draftId AND LineNum=@lineNo AND GoodId=@goodId AND QtyTon=CAST(@quantity AS decimal(18,3))
        AND PricePerTon=CAST(@selling AS decimal(12,2)) AND RebatePricingMode=@mode`,{
      invoice:String(d.calculation.invoiceUnitPrice),draftId:d.draftId,lineNo:d.lineNo,goodId:d.goodId,
      quantity:d.quantity,selling:d.sellingPrice,mode:d.isCashDiscount?'CASH':'POOL'});
    if(Number(r.rowsAffected?.[0])!==1) fail('REBATE_BOOKING_DRAFT_CHANGED');
  }
  return decisions;
}

/**
 * Prepare a new append-only SnapshotRevision for an issued Sale-App 103 being
 * edited in WF-SaleApp (D1, D2, D3, D5).
 * - Matches prior snapshots by GoodId (NOT LineNo) to keep BasePrice/SetPriceId/
 *   PriceBegin/PriceEnd/SaleDate and limits for existing goods (D3).
 * - For newly added goods, resolves announced price on booking DocuDate (D3).
 * - Rejects over-standard-limit POOL discounts requiring Manager approval (D5).
 */
async function stageNativeEditInvoicePrices(query, {
  custId,
  saleDate,
  lines,
  priorSnapshots,
  limits = null,
  skipExcludedLine = null,
} = {}) {
  if (typeof query !== 'function' || !Array.isArray(lines) || !Array.isArray(priorSnapshots) || !priorSnapshots.length) {
    fail('REBATE_BOOKING_PROOF_INVALID');
  }
  const normalizedSaleDate = normDate(saleDate);
  if (!normalizedSaleDate) fail('REBATE_BOOKING_PROOF_INVALID');

  const priorMeta = priorSnapshots[0];
  const draftId = Number(priorMeta.DraftId);
  const documentRevision = Number(priorMeta.DocumentRevision);
  const prevSnapshotRevision = Number(priorMeta.SnapshotRevision || 1);
  if (!positiveInt(draftId) || !positiveInt(documentRevision) || !positiveInt(prevSnapshotRevision)) {
    fail('REBATE_BOOKING_PROOF_INVALID');
  }
  const nextSnapshotRevision = prevSnapshotRevision + 1;

  // Map prior snapshot metadata by GoodId (D3)
  const priorByGoodId = new Map();
  for (const s of priorSnapshots) {
    const gid = Number(s.GoodId);
    if (positiveInt(gid) && !priorByGoodId.has(gid)) priorByGoodId.set(gid, s);
  }

  const serverInfo = await readCurrentServerAndDb(query);
  let freshLimits = limits || null;

  const stagedSnapshots = [];
  const invoicePriceByLineNo = new Map();
  const ticketLineNos = [];
  let lineNo = 0;

  for (const line of lines) {
    if (line.isGiveaway) continue;
    if (typeof skipExcludedLine === 'function' && skipExcludedLine(line)) continue;
    lineNo += 1;
    const goodId = Number(line.goodId);
    if (!positiveInt(goodId)) fail('REBATE_BOOKING_PROOF_INVALID');

    const qtyUnits = shipmentUnits(line.qtyTon, 3);
    const sellingUnits = shipmentUnits(line.pricePerTon, 2);
    const isNonCommercialTicket = Boolean(
      line.isRebateTicket || line.isCouponDrawn || line.isControlTicketDrawn || line.isPromoZero
    );
    if (isNonCommercialTicket || sellingUnits === 0n) {
      if (isNonCommercialTicket && sellingUnits === 0n) {
        ticketLineNos.push(lineNo);
        invoicePriceByLineNo.set(lineNo, 0);
        continue;
      }
      if (sellingUnits === 0n) {
        ticketLineNos.push(lineNo);
        invoicePriceByLineNo.set(lineNo, 0);
        continue;
      }
    }

    const quantity = `${qtyUnits / 1000n}.${String(qtyUnits % 1000n).padStart(3, '0')}`;
    const sellingPrice = shipmentMoney(sellingUnits);
    const prior = priorByGoodId.get(goodId) || null;

    let rawMode = line.rebatePricingMode != null && line.rebatePricingMode !== ''
      ? String(line.rebatePricingMode).trim().toUpperCase()
      : null;
    if (!rawMode) {
      rawMode = prior ? (Number(prior.IsCashDiscount) === 1 ? 'CASH' : 'POOL') : null;
    }
    if (!['POOL', 'CASH'].includes(rawMode)) {
      throw Object.assign(new Error('กรุณาระบุรูปแบบรีเบท (POOL หรือ CASH) ให้ครบทุกรายการขาย'), {
        code: 'REBATE_PRICING_MODE_REQUIRED',
        status: 400,
      });
    }
    const isCashDiscount = rawMode === 'CASH';

    let source;
    let lineLimits;
    let lineSaleDate;
    if (prior) {
      lineSaleDate = normDate(prior.SaleDate) || normalizedSaleDate;
      source = {
        database: serverInfo.database,
        server: serverInfo.server,
        setPriceId: Number(prior.SetPriceId),
        listNo: Number(prior.SetPriceListNo),
        goodId,
        saleDate: lineSaleDate,
        beginDate: normDate(prior.PriceBegin),
        endDate: normDate(prior.PriceEnd),
        basePrice: shipmentMoney(shipmentUnits(prior.BasePrice, 2)),
      };
      lineLimits = {
        standard: Number(prior.StandardLimitPerTon),
        max: Number(prior.MaxLimitPerTon),
      };
      if (!Number.isSafeInteger(lineLimits.standard) || !Number.isSafeInteger(lineLimits.max)) {
        if (!freshLimits) freshLimits = await readDecisionLimits();
        lineLimits = { standard: freshLimits.standard, max: freshLimits.max };
      }
    } else {
      lineSaleDate = normalizedSaleDate;
      const resolved = await resolveRebateBasePrice(query, {
        goodId,
        saleDate: lineSaleDate,
        custId: positiveInt(Number(custId)) ? Number(custId) : null,
      });
      source = {
        ...resolved,
        database: serverInfo.database,
        server: serverInfo.server,
      };
      if (!freshLimits) freshLimits = await readDecisionLimits();
      lineLimits = { standard: freshLimits.standard, max: freshLimits.max };
    }

    const calculation = calculateOrderPricingAndRebate(
      source.basePrice,
      sellingPrice,
      quantity,
      isCashDiscount,
      limitOptions(lineLimits)
    );

    if (calculation.requiresManagerApproval) {
      throw Object.assign(
        new Error(
          `รายการที่ ${lineNo} (${line.goodCode || goodId}) ลดราคาเกินเพดานปกติ (${lineLimits.standard} บาท/ตัน) ต้องขออนุมัติผู้จัดการผ่านการออกใบจองใหม่ ไม่สามารถแก้ใบจอง 103 ที่ออกแล้วโดยตรงได้`
        ),
        { code: 'UNLOCKED_EDIT_NEEDS_APPROVAL', status: 409, lineNo, goodId }
      );
    }

    const decisionBase = {
      draftId,
      lineNo,
      revision: documentRevision,
      goodId,
      saleDate: lineSaleDate,
      source,
      quantity,
      sellingPrice,
      isCashDiscount,
      limits: lineLimits,
      calculation,
    };
    const fingerprint = fingerprintRebateDecision(decisionBase);
    stagedSnapshots.push({ ...decisionBase, fingerprint });
    invoicePriceByLineNo.set(lineNo, Number(calculation.invoiceUnitPrice));
  }

  if (!stagedSnapshots.length) {
    throw Object.assign(
      new Error('ใบจองที่มี Snapshot ต้องมีรายการสินค้าขายอย่างน้อย 1 รายการ (ไม่สามารถลบรายการขายออกทั้งหมดได้)'),
      { code: 'REBATE_BOOKING_EMPTY_COMMERCIAL', status: 409 }
    );
  }

  return {
    nextSnapshotRevision,
    prevSnapshotRevision,
    invoicePriceByLineNo,
    stagedSnapshots,
    ticketLineNos,
  };
}

async function finalizeBookingPriceSnapshots(query,{bookingId,decisions,ticketLineNos=[]}={}) {
  return saveBookingPriceSnapshots(query,{bookingId:Number(bookingId),decisions,ticketLineNos});
}

async function finalizeRevisedBookingPriceSnapshots(query, {
  bookingId,
  snapshotRevision,
  decisions,
  ticketLineNos = [],
  revisionSource = 'NATIVE_EDIT',
  revisedByUserId = null,
  revisedActorUserId = null,
  revisionReason = null,
} = {}) {
  return saveBookingPriceSnapshots(query, {
    bookingId: Number(bookingId),
    decisions,
    ticketLineNos,
    snapshotRevision,
    revisionSource,
    revisedByUserId,
    revisedActorUserId,
    revisionReason,
  });
}

module.exports={
  stageBookingInvoicePrices,
  stageNativeEditInvoicePrices,
  finalizeBookingPriceSnapshots,
  finalizeRevisedBookingPriceSnapshots,
  readCurrentServerAndDb,
  normDate,
};
