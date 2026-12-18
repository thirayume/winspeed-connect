'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./helpers/route-harness.cjs');
const { splitBatches, assertNoCrossDbWrite } = require('../safety-validator');

// Install DB stub before requiring price-authority (destructures db at load time)
h.installDbStub(({ text }) => {
  const q = String(text || '');
  if (/FROM dbo\.EMCust/i.test(q)) {
    return [{ CustID: 1086, CustCode: 'C-1086', CustName: 'Test Customer' }];
  }
  if (/FROM dbo\.EMSetPriceHD/i.test(q)) {
    return [{ SetPriceID: 1, ListNo: 1, AnnouncedPrice: 18200, PriceSource: 'EMSetPrice' }];
  }
  return [];
});

const {
  PROMO_CONTROL_TICKET_PRESETS,
  isControlTicketPlate,
  isPromoControlTicketPlate,
  resolvePromoZeroControlTicket,
} = require('../services/plate-utils');
const { evaluateLinePrice, priceRuleError } = require('../services/price-authority');
const { evaluateSellingPriceFloor, assertPricesAboveCost } = require('../services/cost-authority');
const { prepareRebateBookingDecisions } = require('../services/rebate-booking-decisions');
const { planDelivery, planInvoice } = require('../services/native-document-plan');

const migrationsDir = path.join(__dirname, '../migrations');
const downDir = path.join(migrationsDir, 'down');
const readFile = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const sql316 = readFile(path.join(migrationsDir, '316_promo_zero_control_ticket.sql'));
const sql316Down = readFile(path.join(downDir, '316_promo_zero_control_ticket.down.sql'));
const sql315 = readFile(path.join(migrationsDir, '315_compact_booking_description_3lines_and_refs.sql'));
const sql312 = readFile(path.join(migrationsDir, '312_winspeed_103_valid_days_and_mixed_cut_ticket.sql'));
const sql313 = readFile(path.join(migrationsDir, '313_native_ai_approver_position.sql'));
const sql266 = readFile(path.join(migrationsDir, '266_native_multiline_delivery_104.sql'));

const INCOMPAT_RE = /\bCREATE\s+OR\s+ALTER\b|\bTHROW\b|\bIIF\s*\(|TRY_CONVERT|TRY_CAST|\bCONCAT\s*\(|\bOFFSET\b|\bSTRING_AGG\s*\(|\bFETCH\s+NEXT\s+\d+\s+ROWS\b|dbwins_worldfert/i;

const stripSqlComments = (s) =>
  String(s || '')
    .split('\n')
    .map((line) => line.replace(/--.*$/, '').trimEnd())
    .filter((line) => line.trim() !== '')
    .join('\n');

function extractProc(sqlText, procName) {
  const batches = splitBatches(sqlText);
  const re = new RegExp(`^ALTER\\s+PROCEDURE\\s+wf\\.${procName}\\b`, 'im');
  const found = batches.filter((b) => re.test(b));
  assert.equal(found.length, 1, `Expected 1 ALTER PROCEDURE wf.${procName}`);
  return found[0].slice(found[0].search(re)).trim();
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Migration 316 & Down 316 Static SQL Server 2008 R2 Compat & Rollback Tests
// ─────────────────────────────────────────────────────────────────────────────

test('migration 316 and down/316 are transactional, SQL 2008 R2 compat 80, and have no dbo DDL or cross-DB writes', () => {
  for (const [label, text] of [['316', sql316], ['down/316', sql316Down]]) {
    assert.match(text, /^-- @transaction/m, `${label} must start with -- @transaction`);
    assert.doesNotMatch(
      text,
      /\b(CREATE|ALTER|DROP)\s+(TABLE|VIEW|PROCEDURE|FUNCTION|TRIGGER|INDEX)\s+(\[?dbo\]?\.)/i,
      `${label} must not alter dbo.*`
    );
    const clean = text.replace(/--.*$/gm, '');
    assert.doesNotMatch(clean, INCOMPAT_RE, `${label} must remain SQL 2008 R2 compat 80`);
    for (const batch of splitBatches(text)) {
      assert.doesNotThrow(() => assertNoCrossDbWrite(batch), `${label} batch must pass cross-DB write check`);
    }
  }
});

test('down/316 restores exact baseline procedures from 315, 312, 313, and 266 and safely reverses schema changes', () => {
  assert.equal(
    stripSqlComments(extractProc(sql316Down, 'usp_WriteBookingDescription')),
    stripSqlComments(extractProc(sql315, 'usp_WriteBookingDescription'))
  );
  assert.equal(
    stripSqlComments(extractProc(sql316Down, 'sp_SyncDraftNative103')),
    stripSqlComments(extractProc(sql315, 'sp_SyncDraftNative103'))
  );
  assert.equal(
    stripSqlComments(extractProc(sql316Down, 'sp_ConfirmSalesOrder')),
    stripSqlComments(extractProc(sql312, 'sp_ConfirmSalesOrder'))
  );
  assert.equal(
    stripSqlComments(extractProc(sql316Down, 'usp_WarehouseStartPickingIssue104')),
    stripSqlComments(extractProc(sql313, 'usp_WarehouseStartPickingIssue104'))
  );
  assert.equal(
    stripSqlComments(extractProc(sql316Down, 'usp_WriteNativeDelivery')),
    stripSqlComments(extractProc(sql266, 'usp_WriteNativeDelivery'))
  );

  assert.match(sql316Down, /DROP CONSTRAINT DF_SalesOrder_IsPromoZeroControlTicket[\s\S]*DROP COLUMN IsPromoZeroControlTicket/);
  assert.match(sql316Down, /DROP CONSTRAINT DF_SalesOrderExt_IsPromoZeroControlTicket[\s\S]*DROP COLUMN IsPromoZeroControlTicket/);
  assert.match(sql316Down, /NOT EXISTS \(SELECT 1 FROM wf\.SalesOrder WHERE LEN\(TruckPlate\) > 30\)\s+ALTER TABLE wf\.SalesOrder ALTER COLUMN TruckPlate NVARCHAR\(30\) NULL/);
  assert.match(sql316Down, /NOT EXISTS \(SELECT 1 FROM wf\.SalesTrip WHERE LEN\(TransRegistration\) > 50\)\s+ALTER TABLE wf\.SalesTrip ALTER COLUMN TransRegistration NVARCHAR\(50\) NULL/);
});

test('migration 316 adds IsPromoZeroControlTicket, widens plates to NVARCHAR(100), suppresses ไม่ใช้รถบรรทุก on ตั๋วคุม%, and permits verified promo zero on 104', () => {
  assert.match(sql316, /COL_LENGTH\('wf\.SalesOrder', 'IsPromoZeroControlTicket'\) IS NULL/);
  assert.match(sql316, /COL_LENGTH\('wf\.SalesOrder', 'TruckPlate'\) < 200[\s\S]*ALTER COLUMN TruckPlate NVARCHAR\(100\) NULL/);
  assert.match(sql316, /COL_LENGTH\('wf\.SalesOrderExt', 'IsPromoZeroControlTicket'\) IS NULL/);
  assert.match(sql316, /COL_LENGTH\('wf\.SalesTrip', 'TransRegistration'\) < 200[\s\S]*ALTER COLUMN TransRegistration NVARCHAR\(100\) NULL/);
  assert.match(sql316, /EXEC sp_refreshview 'wf\.v_AllSalesOrders'/);

  const descProc = extractProc(sql316, 'usp_WriteBookingDescription');
  assert.match(descProc, /@IsControlTicket BIT/);
  assert.match(descProc, /LTRIM\(RTRIM\(ISNULL\(h\.TransRegistration, N''\)\)\) NOT LIKE N'ตั๋วคุม%'/);
  assert.match(descProc, /AND @IsControlTicket = 0/);

  const syncProc = extractProc(sql316, 'sp_SyncDraftNative103');
  assert.match(syncProc, /@TruckPlate NVARCHAR\(100\)/);
  assert.match(syncProc, /@EffectivePlate NVARCHAR\(100\)/);
  assert.match(syncProc, /LEN\(@EffectivePlate\) <= 90/);

  const confirmProc = extractProc(sql316, 'sp_ConfirmSalesOrder');
  assert.match(confirmProc, /@TruckPlate NVARCHAR\(100\)/);
  assert.match(confirmProc, /@IsPromoZeroControlTicket BIT/);
  assert.match(confirmProc, /@IsPromoZeroControlTicket = ISNULL\(IsPromoZeroControlTicket, 0\)/);
  assert.match(confirmProc, /INSERT INTO wf\.SalesOrderExt[\s\S]*IsPromoZeroControlTicket[\s\S]*ISNULL\(@IsPromoZeroControlTicket, 0\)/);

  for (const procName of ['usp_WarehouseStartPickingIssue104', 'usp_WriteNativeDelivery']) {
    const proc = extractProc(sql316, procName);
    assert.match(proc, /ISNULL\(ext\.IsPromoZeroControlTicket,\s*0\)\s*=\s*1/);
    assert.match(proc, /bh\.DocuNo LIKE 'K%'/);
    assert.match(proc, /LTRIM\(RTRIM\(ISNULL\(bh\.TransRegistration,\s*N''\)\)\)\s*LIKE\s*N'ตั๋วคุม%'/);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Plate Helpers & Server-Side Promo Zero Control Ticket Validator
// ─────────────────────────────────────────────────────────────────────────────

test('plate-utils detects promo control-ticket plates and validates K-book 0-baht constraints fail-closed', () => {
  assert.equal(PROMO_CONTROL_TICKET_PRESETS.length, 4);
  for (const preset of PROMO_CONTROL_TICKET_PRESETS) {
    assert.equal(isControlTicketPlate(preset), true);
    assert.equal(isPromoControlTicketPlate(preset), true);
  }
  assert.equal(isPromoControlTicketPlate('ตั๋วคุม'), false);
  assert.equal(isPromoControlTicketPlate('ตั๋วคุม (ชุดที่1)'), false);
  assert.equal(isPromoControlTicketPlate('70-1234'), false);

  // Positive: explicit toggle with blank plate normalizes to default preset
  const okDefault = resolvePromoZeroControlTicket({
    isPromoZeroControlTicket: true,
    soPrefix: 'K',
    truckPlate: '',
    lines: [{ goodId: 1001, qtyTon: 0.35, pricePerTon: 0 }],
  });
  assert.deepEqual(okDefault, {
    isPromoZeroControlTicket: true,
    truckPlate: 'ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)',
  });

  // Positive: auto-detected from 40-char promo plate + 0-baht lines + K book
  const okAuto = resolvePromoZeroControlTicket({
    isPromoZeroControlTicket: false,
    soPrefix: 'k',
    truckPlate: 'ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)',
    lines: [
      { goodId: 1001, qtyTon: 0.35, pricePerTon: 0 },
      { goodId: 9001, qtyTon: 1, pricePerTon: 0, isGiveaway: true },
    ],
  });
  assert.equal(okAuto.isPromoZeroControlTicket, true);
  assert.equal(okAuto.truckPlate, 'ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)');

  // Negative: normal plate at price 0 does NOT activate promo zero control ticket
  const normalZero = resolvePromoZeroControlTicket({
    isPromoZeroControlTicket: false,
    soPrefix: 'K',
    truckPlate: '70-1234',
    lines: [{ goodId: 1001, qtyTon: 1, pricePerTon: 0 }],
  });
  assert.equal(normalZero.isPromoZeroControlTicket, false);

  // Negative: book I rejected
  assert.throws(
    () =>
      resolvePromoZeroControlTicket({
        isPromoZeroControlTicket: true,
        soPrefix: 'I',
        truckPlate: 'ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)',
        lines: [{ goodId: 1001, qtyTon: 0.35, pricePerTon: 0 }],
      }),
    { code: 'PROMO_CONTROL_TICKET_BOOK_K_REQUIRED', status: 400 }
  );

  // Negative: non-zero price rejected
  assert.throws(
    () =>
      resolvePromoZeroControlTicket({
        isPromoZeroControlTicket: true,
        soPrefix: 'K',
        truckPlate: 'ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)',
        lines: [{ goodId: 1001, qtyTon: 0.35, pricePerTon: 15000 }],
      }),
    { code: 'PROMO_CONTROL_TICKET_ZERO_PRICE_REQUIRED', status: 400 }
  );

  // Negative: mixed cut-ticket line rejected
  assert.throws(
    () =>
      resolvePromoZeroControlTicket({
        isPromoZeroControlTicket: true,
        soPrefix: 'K',
        truckPlate: 'ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)',
        lines: [{ goodId: 1001, qtyTon: 0.35, pricePerTon: 0, isCouponDrawn: true }],
      }),
    { code: 'PROMO_CONTROL_TICKET_ZERO_PRICE_REQUIRED', status: 400 }
  );

  // Negative: non-control plate rejected when explicit flag is true
  assert.throws(
    () =>
      resolvePromoZeroControlTicket({
        isPromoZeroControlTicket: true,
        soPrefix: 'K',
        truckPlate: '70-1234',
        lines: [{ goodId: 1001, qtyTon: 0.35, pricePerTon: 0 }],
      }),
    { code: 'PROMO_CONTROL_TICKET_PLATE_REQUIRED', status: 400 }
  );

  // Negative: > 100 chars rejected
  assert.throws(
    () =>
      resolvePromoZeroControlTicket({
        isPromoZeroControlTicket: true,
        soPrefix: 'K',
        truckPlate: `ตั๋วคุม ${'ก'.repeat(95)}`,
        lines: [{ goodId: 1001, qtyTon: 0.35, pricePerTon: 0 }],
      }),
    { code: 'PROMO_CONTROL_TICKET_PLATE_TOO_LONG', status: 400 }
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Price Authority, Cost Authority, Rebate Decisions, and Native Plan Guards
// ─────────────────────────────────────────────────────────────────────────────

test('price-authority exempts ONLY server-validated promo zero control tickets at price 0 and still blocks unvalidated price 0', async () => {
  const limits = { standard: 200, max: 300, step: 100 };
  const line = { goodId: 1001, goodCode: '18-4-5', goodName: '18-4-5 เชิงผสม ตรารถเกษตร', qtyTon: 0.35, pricePerTon: 0, isPromoZeroControlTicket: true };

  // Positive: server-validated promo zero control ticket passes without approval or cap error
  const okEval = await evaluateLinePrice(line, '1086', '2026-12-16', {
    isPromoZeroControlTicketValidated: true,
    discountLimits: limits,
  });
  assert.equal(okEval.isPromoZeroControlTicket, true);
  assert.equal(okEval.requiresApproval, false);
  assert.equal(okEval.overMaxDiscount, false);
  assert.equal(okEval.offPriceStep, false);
  assert.equal(priceRuleError([okEval], limits), null);

  // Negative: untrusted/normal bill at price 0 (without server-validated flag) STILL requires EXECUTIVE approval
  // and is blocked by the daily Costlist floor (422 PRICE_BELOW_MIN_THRESHOLD) when Costlist exists
  const badEvalWithCost = await evaluateLinePrice(line, '1086', '2026-12-16', {
    isPromoZeroControlTicketValidated: false,
    discountLimits: limits,
    resolveCostFn: async () => ({ hasCost: true, costPrice: 14500 }),
  });
  assert.equal(badEvalWithCost.requiresApproval, true);
  assert.equal(badEvalWithCost.approvalTier, 'EXECUTIVE');
  assert.equal(badEvalWithCost.belowCostFloor, true);
  const err = priceRuleError([badEvalWithCost], limits);
  assert.ok(err);
  assert.equal(err.code, 'PRICE_BELOW_MIN_THRESHOLD');
  assert.equal(err.status, 422);
  assert.doesNotMatch(err.message, /ราคาทุน|cost|14,?500/i);

  // Without Costlist, unvalidated price 0 still flags EXECUTIVE + missingCostFlag (never auto-approved)
  const badEvalMissingCost = await evaluateLinePrice(line, '1086', '2026-12-16', {
    isPromoZeroControlTicketValidated: false,
    discountLimits: limits,
    resolveCostFn: async () => ({ hasCost: false, costPrice: null }),
  });
  assert.equal(badEvalMissingCost.requiresApproval, true);
  assert.equal(badEvalMissingCost.approvalTier, 'EXECUTIVE');
  assert.equal(badEvalMissingCost.missingCostFlag, true);
});

test('cost-authority exempts server-validated promo zero control tickets at price 0 and still blocks normal price 0 below cost', async () => {
  const mockQueryFn = async (sqlText) => {
    if (/FROM dbo\.EMGood/i.test(sqlText)) {
      return { recordset: [{ GoodID: '1001', GoodCode: '18-4-5' }] };
    }
    if (/FROM wf\.CostBookLine/i.test(sqlText)) {
      return { recordset: [{ CostBookId: 1, CostBookName: 'Dec Cost', EffectiveMonth: '2026-12', GoodId: '1001', GoodCode: '18-4-5', GoodName: '18-4-5', CostPrice: 15000 }] };
    }
    return { recordset: [] };
  };

  const lines = [{ goodId: 1001, goodCode: '18-4-5', goodName: '18-4-5', qtyTon: 0.35, pricePerTon: 0 }];

  // Positive
  const ok = await evaluateSellingPriceFloor({
    lines,
    asOfDate: '2026-12-16',
    queryFn: mockQueryFn,
    isPromoZeroControlTicketValidated: true,
  });
  assert.equal(ok.blocked, false);
  assert.equal(ok.violations.length, 0);

  // Negative: unvalidated 0 price STILL blocked against CostBook
  await assert.rejects(
    () =>
      assertPricesAboveCost({
        lines,
        asOfDate: '2026-12-16',
        queryFn: mockQueryFn,
        isPromoZeroControlTicketValidated: false,
      }),
    { code: 'PRICE_BELOW_MIN_THRESHOLD', status: 422 }
  );
});

test('rebate-booking-decisions skips RebatePricingMode for validated K-book promo zero control tickets and rejects invalid cases', async () => {
  const noopQuery = async () => ({ recordset: [] });

  // Positive
  const decisions = await prepareRebateBookingDecisions(noopQuery, {
    draft: {
      Id: 500,
      DocumentRevision: 1,
      CustId: '1086',
      SoPrefix: 'K',
      TruckPlate: 'ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)',
      IsPromoZeroControlTicket: true,
    },
    lines: [{ SoId: 500, LineNum: 1, GoodId: 1001, QtyTon: 0.35, PricePerTon: 0 }],
    saleDate: '2026-12-16',
    isPromoZeroControlTicketValidated: true,
  });
  assert.deepEqual(decisions, []);

  // Negative: normal I-book 0-baht line without RebatePricingMode still fails REBATE_PRICING_MODE_REQUIRED
  await assert.rejects(
    () =>
      prepareRebateBookingDecisions(noopQuery, {
        draft: { Id: 501, DocumentRevision: 1, CustId: '1086', SoPrefix: 'I', TruckPlate: '70-1234', IsPromoZeroControlTicket: false },
        lines: [{ SoId: 501, LineNum: 1, GoodId: 1001, QtyTon: 0.35, PricePerTon: 0 }],
        saleDate: '2026-12-16',
      }),
    { code: 'REBATE_PRICING_MODE_REQUIRED' }
  );

  // Negative: promo zero with non-zero price rejected
  await assert.rejects(
    () =>
      prepareRebateBookingDecisions(noopQuery, {
        draft: { Id: 502, DocumentRevision: 1, CustId: '1086', SoPrefix: 'K', TruckPlate: 'ตั๋วคุม (ส่งเสริมการขาย)', IsPromoZeroControlTicket: true },
        lines: [{ SoId: 502, LineNum: 1, GoodId: 1001, QtyTon: 0.35, PricePerTon: 100 }],
        saleDate: '2026-12-16',
        isPromoZeroControlTicketValidated: true,
      }),
    { code: 'REBATE_NONCOMMERCIAL_PROOF_UNAVAILABLE' }
  );
});

test('native-document-plan allows K-book zero-price lines ONLY when promoZeroControlTicketVerified or rebateTicketVerified is true', () => {
  const baseDelivery = {
    soid: 292999,
    docNo: 'K69-03999',
    gross: '0.0000',
    discount: '0.0000',
    taxBase: '0.0000',
    tax: '0.0000',
    net: '0.0000',
    vatRate: '0.0000',
    vatType: '3',
    lines: [{ lineNo: 1, goodId: 1001, quantity: '0.3500', remaining: '0.3500', price: '0.0000', amount: '0.0000', packKg: '50.0000', promoZeroControlTicketVerified: true }],
  };

  // Positive 104 plan
  const plan104 = planDelivery(baseDelivery);
  assert.equal(plan104.book, 'K');
  assert.equal(plan104.couponSeries, 'D');
  assert.equal(plan104.net, '0.0000');
  assert.equal(plan104.lines[0].sacks, 7);

  // Positive 107 plan
  const plan107 = planInvoice(
    {
      deliveryId: 392999,
      deliveryNo: 'K69-04999',
      docDate: '2026-12-16',
      gross: '0.0000',
      discount: '0.0000',
      taxBase: '0.0000',
      tax: '0.0000',
      net: '0.0000',
      vatRate: '0.0000',
      vatType: '3',
      priorTax: '0.0000',
      lines: [{ lineNo: 1, goodId: 1001, quantity: '0.3500', price: '0.0000', amount: '0.0000', packKg: '50.0000', promoZeroControlTicketVerified: true }],
    },
    [{ redemptionId: 100, lineNo: 1, sourceLineNo: 1, quantity: '0.3500', docDate: '2026-12-16', deliveryId: 392999, uninvoiced: true }]
  );
  assert.equal(plan107.series, 'N');
  assert.equal(plan107.net, '0.0000');

  // Negative: unverified zero line STILL fails ND_ZERO_LINE_UNVERIFIED
  assert.throws(
    () =>
      planDelivery({
        ...baseDelivery,
        lines: [{ ...baseDelivery.lines[0], promoZeroControlTicketVerified: false }],
      }),
    { code: 'ND_ZERO_LINE_UNVERIFIED' }
  );
});

test('routes/so.js, routes/trips.js, and draft-confirmation.js keep SALES draft-only and enforce so.control-ticket on confirm and paid control tickets', () => {
  const soJs = readFile(path.join(__dirname, '../routes/so.js'));
  const tripsJs = readFile(path.join(__dirname, '../routes/trips.js'));
  const confirmJs = readFile(path.join(__dirname, '../services/draft-confirmation.js'));

  assert.match(soJs, /resolvePromoZeroControlTicket/);
  assert.match(soJs, /if \(isControlTicket && !isPromoZeroValidated && !hasPermission\(req\.user, 'so\.control-ticket'\)\)/);
  assert.match(soJs, /CONTROL_TICKET_PERMISSION_REQUIRED/);
  assert.match(soJs, /sql\.NVarChar\(100\)/);
  assert.match(confirmJs, /isControlTicketPlate/);
  assert.match(confirmJs, /sql\.NVarChar\(100\)/);
  assert.match(tripsJs, /so\.control-ticket/);
});
