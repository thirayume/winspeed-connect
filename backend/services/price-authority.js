const crypto = require('crypto');
const { sql, query, wfQuery, wfTransaction } = require('../db');
const { getBangkokDateString } = require('./so-pickup-policy');
const {
  resolveAuthoritativeCost,
  NEUTRAL_PRICE_THRESHOLD_CODE,
  buildNeutralThresholdMessage,
} = require('./cost-authority');
const { readApprovalEscalationSettings } = require('./approval-authority');

/**
 * Calculates a deterministic SHA-256 fingerprint for SO pricing lines.
 * Any change to goods, quantities, prices, or giveaway flags will change the fingerprint.
 */
function calculatePricingFingerprint(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  const normalized = lines.map(l => {
    const gid = String(l.goodId || l.GoodId || l.goodCode || l.GoodCode || '').trim();
    const qty = Number(l.qtyTon || l.QtyTon || 0).toFixed(3);
    const price = Number(l.pricePerTon || l.PricePerTon || 0).toFixed(2);
    const giveaway = (l.isGiveaway || l.IsGiveaway) ? '1' : '0';
    // Preserve historical fingerprints for legacy lines while making any
    // new explicit rebate mode part of the revision/approval identity.
    const mode = l.rebatePricingMode ?? l.RebatePricingMode ?? null;
    return `${gid}:${qty}:${price}:${giveaway}${mode == null || mode === '' ? '' : `:rebate=${mode}`}`;
  }).sort().join('|');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/**
 * Resolves authoritative announced price from server masters (dbo.EMSetPriceDT / HD).
 * Prevents client price spoofing and enforces below-announced-price approval workflow.
 * Strictly enforces BeginDate <= targetDate AND (EndDate IS NULL OR EndDate >= targetDate).
 * Does not fallback to expired prices or guess numeric customer codes.
 */
async function resolveAuthoritativePrice({ custId, goodId, goodCode, asOfDate = null }) {
  const targetDate = asOfDate || getBangkokDateString();
  const goodIdParsed = Number.isInteger(Number(goodId)) && String(goodId).trim() !== '' ? Number(goodId) : null;
  const targetGoodCode = goodCode ? String(goodCode) : (!goodIdParsed && goodId ? String(goodId) : null);

  // Canonical resolution of customer identity from dbo.EMCust
  let canonicalCustId = null;
  if (custId) {
    const isNumeric = /^\d+$/.test(String(custId).trim());
    const custRows = await query(`
      SELECT TOP 2 CustID, CustCode, CustName
      FROM dbo.EMCust WITH (NOLOCK)
      WHERE ${isNumeric ? 'CustID = @cid OR CustCode = @ccode' : 'CustCode = @ccode'}
    `, {
      cid: { type: sql.Int, value: isNumeric ? Number(custId) : 0 },
      ccode: { type: sql.VarChar(20), value: String(custId).trim() },
    });
    if (custRows && custRows.length > 1 && String(custRows[0].CustID) !== String(custRows[1].CustID)) {
      // A numeric customer code may equal another customer's numeric ID.
      // An arbitrary TOP 1 would silently apply the wrong customer's special price.
      throw Object.assign(new Error('รหัสลูกค้ากำกวม กรุณาตรวจสอบข้อมูลลูกค้าก่อนตรวจราคา'), { status: 409, statusCode: 409, code: 'AMBIGUOUS_CUSTOMER_ID' });
    }
    if (custRows && custRows.length > 0) {
      canonicalCustId = custRows[0].CustID;
    }
  }

  const inputs = {
    d: { type: sql.Date, value: targetDate },
    goodId: { type: sql.Int, value: goodIdParsed },
    goodCode: { type: sql.NVarChar(50), value: targetGoodCode },
    custId: { type: sql.Int, value: canonicalCustId },
  };

  const rows = await query(`
    SELECT TOP 1 
      dt.SetPriceID, dt.ListNo, dt.GoodPriceNet AS AnnouncedPrice,
      hd.CustID, hd.BeginDate, hd.EndDate, 'EMSetPrice' AS PriceSource
    FROM dbo.EMSetPriceHD hd WITH (NOLOCK)
    JOIN dbo.EMSetPriceDT dt WITH (NOLOCK) ON dt.SetPriceID = hd.SetPriceID
    LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = dt.ListID
    WHERE dt.GoodPriceNet > 0
      AND hd.BeginDate <= @d AND (hd.EndDate IS NULL OR hd.EndDate >= @d)
      AND (
        (@goodId IS NOT NULL AND dt.ListID = @goodId)
        OR (@goodCode IS NOT NULL AND g.GoodCode = @goodCode)
      )
      AND (
        hd.CustID IS NULL
        OR (@custId IS NOT NULL AND hd.CustID = @custId)
      )
    ORDER BY 
      CASE WHEN (hd.CustID IS NOT NULL AND @custId IS NOT NULL AND hd.CustID = @custId) THEN 0 ELSE 1 END,
      hd.BeginDate DESC
  `, inputs);

  if (rows && rows.length > 0) {
    const r = rows[0];
    return {
      hasAnnouncedPrice: true,
      announcedPrice: Number(r.AnnouncedPrice),
      priceSource: r.PriceSource,
      setPriceId: r.SetPriceID,
      listNo: r.ListNo,
      beginDate: r.BeginDate,
      endDate: r.EndDate,
      priceStatus: 'ACTIVE',
    };
  }

  return {
    hasAnnouncedPrice: false,
    announcedPrice: null,
    priceSource: 'NONE',
    setPriceId: null,
    priceStatus: 'UNKNOWN',
    error: 'ไม่พบราคาประกาศที่มีผลบังคับใช้ (วันที่ปัจจุบันอยู่นอกช่วงเวลาประกาศ หรือไม่มีราคาตั้ง)',
  };
}

/**
 * How far below the announced price a bill may go:
 * - Up to the standard limit (REBATE_STANDARD_LIMIT_PER_TON, 200 baht/ton): no approval.
 * - Beyond standard up to max (REBATE_MAX_LIMIT_PER_TON, 300 baht/ton): MANAGER approval.
 * - Beyond max (> 300 baht/ton) down to daily Costlist floor: EXECUTIVE (EXEC-SALE+) approval.
 * - Below daily Costlist floor: strictly blocked (422 PRICE_BELOW_MIN_THRESHOLD, neutral message).
 */
async function readDiscountLimits() {
  const { getSettingValue } = require('./policy-contract');
  const standard = Math.max(0, Number(await getSettingValue('REBATE_STANDARD_LIMIT_PER_TON')) || 0);
  const max = Math.max(standard, Number(await getSettingValue('REBATE_MAX_LIMIT_PER_TON')) || 0);
  // Owner, 21 Nov 2026: the price step is App Setting PRICE_STEP_PER_TON (default 100 baht/ton).
  const step = Math.max(1, Math.trunc(Number(await getSettingValue('PRICE_STEP_PER_TON')) || PRICE_STEP_PER_TON));
  return { standard, max, step };
}

/** Default price step (owner, 18 Nov 2026); the step in force is App Setting PRICE_STEP_PER_TON, read with the limits. */
const PRICE_STEP_PER_TON = 100;
const stepOf = limits => Math.max(1, Math.trunc(Number(limits?.step) || PRICE_STEP_PER_TON));

/** One error for a bill whose prices break the step or sit below the confidential Costlist floor. */
function priceRuleError(evaluations, limits) {
  const names = list => list.map(e => e.goodLabel).filter(Boolean).join(', ');
  const offStep = evaluations.filter(e => e && e.offPriceStep);
  if (offStep.length) {
    return Object.assign(new Error(
      `ปรับราคาขึ้นหรือลงจากราคาประกาศได้ทีละ ${stepOf(limits)} บาท/ตัน${names(offStep) ? ` (${names(offStep)})` : ''} กรุณาแก้ราคา`),
    { status: 400, code: 'PRICE_STEP_REQUIRED' });
  }
  const belowCost = evaluations.filter(e => e && e.belowCostFloor);
  if (belowCost.length) {
    const items = belowCost.map(e => ({
      goodId: e.goodId || null,
      goodCode: e.goodCode || null,
      goodName: e.goodLabel || null,
    }));
    return Object.assign(
      new Error(buildNeutralThresholdMessage(items)),
      { status: 422, statusCode: 422, code: NEUTRAL_PRICE_THRESHOLD_CODE }
    );
  }
  return null;
}

/**
 * Evaluates line price against authoritative announced price (and daily Costlist floor for > max discounts).
 * Rules:
 * - Giveaway / validated coupon / rebate ticket / promo-zero lines are exempt.
 * - Below the announced price by no more than the standard limit (200) -> no approval.
 * - Below by more than standard up to max (300) -> requiresApproval = true, approvalTier = 'MANAGER'.
 * - Below by more than max (> 300):
 *     * If daily Costlist exists and requestedPrice < costPrice -> belowCostFloor = true (hard block 422, neutral).
 *     * If daily Costlist exists and requestedPrice >= costPrice -> requiresApproval = true, approvalTier = 'EXECUTIVE', missingCostFlag = false.
 *     * If daily Costlist is missing -> allow save neutrally; requiresApproval = true, approvalTier = 'EXECUTIVE', missingCostFlag = true.
 * - Missing Announced Price -> requiresApproval = true, approvalTier = 'MANAGER'.
 */
async function evaluateLinePrice(line, custId, asOfDate = null, options = {}) {
  if (line.isGiveaway) {
    return {
      isGiveaway: true,
      requiresApproval: false,
      approvalTier: null,
      requiresExecutiveApproval: false,
      overMaxDiscount: false,
      belowCostFloor: false,
      missingCostFlag: false,
      announcedPrice: 0,
      requestedPrice: 0,
      deviationPerTon: 0,
    };
  }

  // D1 / R5-2 / R6-1 / R7-4: Validated coupon reservation lines are ฿0 and skip announced price approval by default.
  // CRITICAL SECURITY: Never trust client flags or line markers.
  // Exemption strictly requires server-side validated set passed via options.isCouponValidated === true.
  // A Rebate ticket line (migration 258) is the ticket's goods at price 0. The caller passes this only after
  // rebate-ticket-lines.validateDraftTicketLines accepted the line in the same request.
  if (options.isRebateTicketValidated === true && line.isRebateTicket) {
    return {
      isGiveaway: false, isRebateTicket: true, requiresApproval: false, approvalTier: null,
      requiresExecutiveApproval: false, overMaxDiscount: false, belowCostFloor: false, missingCostFlag: false,
      announcedPrice: 0, requestedPrice: 0, deviationPerTon: 0, totalDeviation: 0,
      reason: 'ตั๋ว Rebate ราคา 0 ไม่ต้องอนุมัติราคา',
    };
  }
  const isCouponValidated = Boolean(options.isCouponValidated === true);
  if (isCouponValidated) {
    return {
      isGiveaway: false,
      isCouponDrawn: true,
      requiresApproval: false,
      approvalTier: null,
      requiresExecutiveApproval: false,
      overMaxDiscount: false,
      belowCostFloor: false,
      missingCostFlag: false,
      announcedPrice: 0,
      requestedPrice: 0,
      deviationPerTon: 0,
      totalDeviation: 0,
      reason: 'ยกเว้นการอนุมัติราคาเนื่องจากเป็นการตัดตั๋วคูปองที่มีการจองสิทธิ์ถูกต้องในระบบ',
    };
  }
  if (options.isPromoZeroControlTicketValidated === true && Number(line.pricePerTon || 0) === 0) {
    return {
      isGiveaway: false,
      isPromoZeroControlTicket: true,
      requiresApproval: false,
      approvalTier: null,
      requiresExecutiveApproval: false,
      overMaxDiscount: false,
      belowCostFloor: false,
      missingCostFlag: false,
      offPriceStep: false,
      announcedPrice: 0,
      requestedPrice: 0,
      deviationPerTon: 0,
      totalDeviation: 0,
    };
  }

  const auth = await resolveAuthoritativePrice({
    custId,
    goodId: line.goodId,
    goodCode: line.goodCode,
    asOfDate,
  });

  const requestedPrice = Number(line.pricePerTon) || 0;
  const qtyTon = Number(line.qtyTon) || 0;

  if (!auth.hasAnnouncedPrice) {
    return {
      isGiveaway: false,
      hasAnnouncedPrice: false,
      requiresApproval: true,
      approvalTier: 'MANAGER',
      requiresExecutiveApproval: false,
      overMaxDiscount: false,
      offPriceStep: false,
      belowCostFloor: false,
      missingCostFlag: false,
      goodId: line.goodId != null ? String(line.goodId) : null,
      goodCode: line.goodCode || null,
      goodLabel: line.goodName || line.goodCode || String(line.goodId || ''),
      announcedPrice: null,
      requestedPrice,
      deviationPerTon: 0,
      totalDeviation: 0,
      reason: `ไม่พบราคาประกาศสำหรับสินค้า ${line.goodCode || line.goodId}`,
    };
  }

  const deviationPerTon = auth.announcedPrice - requestedPrice;
  const isBelowAnnounced = deviationPerTon > 0;
  const limits = options.discountLimits || await readDiscountLimits();
  const exceedsManagerMax = isBelowAnnounced && deviationPerTon > limits.max;
  const requiresApproval = isBelowAnnounced && deviationPerTon > limits.standard;
  const offPriceStep = Math.round(deviationPerTon * 100) % (stepOf(limits) * 100) !== 0;

  let approvalTier = null;
  let requiresExecutiveApproval = false;
  let belowCostFloor = false;
  let missingCostFlag = false;

  if (exceedsManagerMax) {
    approvalTier = 'EXECUTIVE';
    requiresExecutiveApproval = true;
    const costResolver = typeof options.resolveCostFn === 'function'
      ? options.resolveCostFn
      : (typeof resolveAuthoritativeCost === 'function' ? resolveAuthoritativeCost : null);
    if (costResolver) {
      try {
        const asOfStr = asOfDate instanceof Date ? asOfDate.toISOString().slice(0, 10) : (asOfDate ? String(asOfDate).slice(0, 10) : null);
        const costInfo = await costResolver({
          goodId: line.goodId,
          goodCode: line.goodCode,
          asOfDate: asOfStr,
          ...(options.queryFn ? { queryFn: options.queryFn } : {}),
        });
        if (costInfo && costInfo.hasCost && Number(costInfo.costPrice) > 0) {
          if (requestedPrice < Number(costInfo.costPrice)) {
            belowCostFloor = true;
          }
          missingCostFlag = false;
        } else {
          missingCostFlag = true;
        }
      } catch {
        missingCostFlag = true;
      }
    } else {
      missingCostFlag = true;
    }
  } else if (requiresApproval) {
    approvalTier = 'MANAGER';
  }

  return {
    isGiveaway: false,
    hasAnnouncedPrice: true,
    requiresApproval,
    approvalTier,
    requiresExecutiveApproval,
    overMaxDiscount: false,
    belowCostFloor,
    missingCostFlag,
    offPriceStep,
    maxDiscountPerTon: limits.max,
    priceStepPerTon: stepOf(limits),
    goodId: line.goodId != null ? String(line.goodId) : null,
    goodCode: line.goodCode || null,
    goodLabel: line.goodName || line.goodCode || String(line.goodId || ''),
    announcedPrice: auth.announcedPrice,
    requestedPrice,
    deviationPerTon: isBelowAnnounced ? deviationPerTon : 0,
    totalDeviation: isBelowAnnounced ? Number((deviationPerTon * qtyTon).toFixed(2)) : 0,
    priceSource: auth.priceSource,
    reason: isBelowAnnounced
      ? `ราคาขาย ฿${requestedPrice.toLocaleString()} ต่ำกว่าราคาประกาศ ฿${auth.announcedPrice.toLocaleString()} (ส่วนต่าง ฿${deviationPerTon.toLocaleString()}/ตัน)`
      : null,
  };
}

const _priceApprovalTierColsConfirmedDbs = new Set();

function priceApprovalTierCacheKey() {
  const db = require('../db');
  const stubbed = !String(db.wfQuery || '').includes('ownerPool') || typeof db.pools !== 'function' || String(db.pools).includes('route-harness');
  if (stubbed) return null;
  const target = typeof db.getTarget === 'function' ? db.getTarget() : 'default';
  const dbName = typeof db.getDbName === 'function' ? (db.getDbName() || '') : '';
  return `${target}:${dbName}`;
}

async function hasPriceApprovalTierColumns(tx) {
  const cacheKey = priceApprovalTierCacheKey();
  if (cacheKey && _priceApprovalTierColsConfirmedDbs.has(cacheKey)) return true;
  try {
    const r = await tx.request().query(`
      SELECT CASE
        WHEN COL_LENGTH('wf.PriceApproval', 'ApprovalTier') IS NOT NULL
         AND COL_LENGTH('wf.PriceApproval', 'RequiredPositions') IS NOT NULL
         AND COL_LENGTH('wf.PriceApproval', 'MissingCostFlag') IS NOT NULL
        THEN 1 ELSE 0 END AS HasCols
    `);
    const ok = Number(r?.recordset?.[0]?.HasCols || 0) === 1;
    if (ok && cacheKey) _priceApprovalTierColsConfirmedDbs.add(cacheKey);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Records price approval request in wf.PriceApproval when an SO has lines below announced price.
 */
async function createPriceApprovalRequest(tx, {
  soId,
  wfRef,
  docuNo = null,
  custId,
  custName,
  goodId,
  goodCode,
  goodName,
  qtyTon,
  announcedPrice,
  requestedPrice,
  priceDeviationPerTon,
  totalDeviationAmt,
  priceSource = 'EMSetPrice',
  documentRevision = 1,
  requestedBy,
  reasonText = null,
  approvalTier = 'MANAGER',
  requiredPositions = null,
  missingCostFlag = false,
}) {
  const normalizedTier = String(approvalTier || 'MANAGER').toUpperCase() === 'EXECUTIVE' ? 'EXECUTIVE' : 'MANAGER';
  let resolvedPositions = normalizedTier === 'EXECUTIVE' ? (requiredPositions || null) : null;
  if (normalizedTier === 'EXECUTIVE' && !resolvedPositions) {
    try {
      const esc = await readApprovalEscalationSettings();
      if (Array.isArray(esc?.executivePositions) && esc.executivePositions.length) {
        resolvedPositions = esc.executivePositions.join(',');
      }
    } catch {
      resolvedPositions = 'EXEC-SALE,EXEC';
    }
  }

  const hasTierCols = await hasPriceApprovalTierColumns(tx);
  const req = tx.request();
  req.input('soId', sql.Int, soId);
  req.input('wfRef', sql.NVarChar(30), wfRef || null);
  req.input('docuNo', sql.NVarChar(50), docuNo || null);
  req.input('custId', sql.NVarChar(20), String(custId));
  req.input('custName', sql.NVarChar(200), custName ? String(custName) : null);
  req.input('goodId', sql.NVarChar(50), String(goodId));
  // a line sent without its code was stored as the text "undefined" and the approver saw "สินค้า: undefined"
  // (UAT 2026-10-09); a missing code or name now comes from the goods master
  const present = v => (v === undefined || v === null || ['', 'undefined', 'null'].includes(String(v).trim()) ? null : String(v));
  req.input('goodCode', sql.NVarChar(50), present(goodCode));
  req.input('goodName', sql.NVarChar(200), present(goodName));
  req.input('qtyTon', sql.Decimal(12, 3), Number(qtyTon));
  req.input('announcedPrice', sql.Decimal(12, 2), Number(announcedPrice));
  req.input('requestedPrice', sql.Decimal(12, 2), Number(requestedPrice));
  req.input('devPerTon', sql.Decimal(12, 2), Number(priceDeviationPerTon));
  req.input('totalDev', sql.Decimal(14, 2), Number(totalDeviationAmt));
  req.input('source', sql.VarChar(50), priceSource);
  req.input('rev', sql.Int, documentRevision);
  req.input('by', sql.Int, Number(requestedBy));
  req.input('reason', sql.NVarChar(500), reasonText || null);
  if (hasTierCols) {
    req.input('approvalTier', sql.VarChar(20), normalizedTier);
    req.input('requiredPositions', sql.NVarChar(200), resolvedPositions);
    req.input('missingCostFlag', sql.Bit, missingCostFlag ? 1 : 0);
  }

  const res = await req.query(`
    INSERT INTO wf.PriceApproval (
      SoId, WfRef, DocuNo, CustId, CustName, GoodId, GoodCode, GoodName,
      QtyTon, AnnouncedPrice, RequestedPrice, PriceDeviationPerTon, TotalDeviationAmt,
      PriceSource, DocumentRevision, Status, RequestedBy, ReasonText${hasTierCols ? ', ApprovalTier, RequiredPositions, MissingCostFlag' : ''}
    )
    OUTPUT inserted.Id
    VALUES (
      @soId, @wfRef, @docuNo, @custId, @custName, @goodId,
      COALESCE(@goodCode, (SELECT TOP 1 g.GoodCode FROM dbo.EMGood g WITH (NOLOCK) WHERE CAST(g.GoodID AS NVARCHAR(50)) = @goodId), @goodId),
      COALESCE(@goodName, (SELECT TOP 1 g.GoodName1 FROM dbo.EMGood g WITH (NOLOCK) WHERE CAST(g.GoodID AS NVARCHAR(50)) = @goodId)),
      @qtyTon, @announcedPrice, @requestedPrice, @devPerTon, @totalDev,
      @source, @rev, 'PENDING', @by, @reason${hasTierCols ? ', @approvalTier, @requiredPositions, @missingCostFlag' : ''}
    )
  `);

  return res.recordset[0].Id;
}

module.exports = {
  calculatePricingFingerprint,
  resolveAuthoritativePrice,
  evaluateLinePrice,
  readDiscountLimits,
  priceRuleError,
  PRICE_STEP_PER_TON,
  createPriceApprovalRequest,
};
