'use strict';

/**
 * Integration & static-contract tests for Phase 2 fertilizer giveaway 103 -> 107 flow (Migration 329):
 *  1. Migration 329 & down/329 SQL Server 2008 R2 Compat-80 safety & required clauses
 *  2. native-document-plan.js: planDelivery / planInvoice with fertilizerGiveawayVerified
 *  3. warehouse-picking-104.js: pickingErrorToHttp maps FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED -> 409 Thai
 *  4. cost-authority.js: blended whole-bill cost PASS, neutral 422 BLOCK (zero cost leak), summary helper
 *  5. giveaway-quota.js: skips 1003/1004 fertilizer giveaways
 *  6. draft-confirmation.js & routes/so.js: mixed-bill 400, approval gate 409, role-gated pending cost preview,
 *     approve skips 1005 quota & enforces neutral blended cost 422
 *  7. Sales reports (invoice-register, product-profit, unified-sales): isFreeGiveaway & " (แถม ฿0)"
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { splitBatches } = require('../run_migrations');
const { assertNoCrossDbWrite } = require('../safety-validator');
const h = require('./helpers/route-harness.cjs');

// Install mock DB at module top-level BEFORE requiring routes/services
const routeState = {
  soRowForApprove: {
    Id: 9101, WfRef: 'WF-9101', Status: 'DRAFT', SalesUserId: 34, DeliveryDate: '2026-12-31', RebateDiscountAmt: 0,
  },
  confirmMode: false,
  confirmDraftSo: null,
  approveLines: [],
};

const db = h.installDbStub(({ text, inputs }) => {
  if (/v_AllSalesOrders/i.test(text)) return [routeState.soRowForApprove];
  if (/WHERE CustID=@scopeCustomerId/i.test(text)) return [{ CustID: 1141, CustCode: 'QA-1141' }];
  if (/WHERE c\.CustID=@visibilityCustId/i.test(text)) return [{ ok: 1 }];
  if (/AS TotalOutstanding/i.test(text)) return [{ TotalOutstanding: 0 }];
  if (/FROM dbo\.EMGood/i.test(text)) {
    const gid = Number(inputs.gidInt?.value ?? inputs.gidInt ?? inputs.goodId?.value ?? inputs.goodId ?? inputs.g?.value ?? inputs.g ?? 0);
    if (gid === 5001) return [{ GoodID: 5001, GoodCode: '14-4-24', GoodName: 'ปุ๋ย 14-4-24', GoodGroupID: 1003, GoodGroupName: 'ปุ๋ยสำเร็จรูป', IsCatalogGiveaway: 0, UnitName: 'ตัน', BagPerTon: 20 }];
    return [{ GoodID: 1118, GoodCode: '16-20-0', GoodName: 'ปุ๋ย 16-20-0', GoodGroupID: 1003, GoodGroupName: 'ปุ๋ยสำเร็จรูป', IsCatalogGiveaway: 0, UnitName: 'ตัน', BagPerTon: 20 }];
  }
  if (/CostBook|CostPrice/i.test(text)) {
    const gid = String(inputs.goodId?.value ?? inputs.goodId ?? '');
    if (gid === '5001') return [{ GoodId: '5001', GoodCode: '14-4-24', GoodName: 'ปุ๋ย 14-4-24', CostPrice: 14000, CostBookCode: 'CB-1' }];
    return [{ GoodId: '1118', GoodCode: '16-20-0', GoodName: 'ปุ๋ย 16-20-0', CostPrice: 12000, CostBookCode: 'CB-1' }];
  }
  if (/COL_LENGTH\('wf\.SalesOrderLine'/i.test(text)) return [{ HasColumns: 1, c: 1, len: 1, L: 1 }];
  if (/FROM wf\.SalesOrderLine l[\s\S]*GiveawayApprovalStatus[\s\S]*'PENDING'/i.test(text)) {
    return [{
      SoId: 9101, LineNum: 2, GoodId: '5001', GoodCode: '14-4-24', GoodName: 'ปุ๋ย 14-4-24',
      QtyTon: 0.5, QtyBag: 10, PricePerTon: 0, GiveawayApprovalStatus: 'PENDING',
      GiveawayApprovalNote: null, GoodGroupId: 1003, UnitName: 'ตัน',
      WfRef: 'WF-9101', CustName: 'ร้านทดสอบ', CreatedAt: '2026-12-31T00:00:00Z',
      DeliveryDate: '2026-12-31', RebateDiscountAmt: 0, CreatedByName: 'Sales Sample',
    }];
  }
  if (routeState.confirmMode && /FROM wf\.SalesOrder\b/i.test(text) && !/SalesOrderLine/i.test(text)) {
    return [routeState.confirmDraftSo];
  }
  if (/FROM wf\.SalesOrderLine\b/i.test(text) && /WHERE\s+(?:l\.)?SoId/i.test(text)) {
    return routeState.approveLines;
  }
  if (/FROM wf\.v_AllSalesOrder/i.test(text) || (/FROM wf\.SalesOrder\b/i.test(text) && !/SalesOrderLine/i.test(text))) {
    return [routeState.soRowForApprove];
  }
  if (/FROM wf\.SystemSetting/i.test(text)) return [{ SettingKey: 'GLOBAL_DATA_START_DATE', SettingValue: '2026-01-01' }];
  if (/UPDATE wf\.SalesOrderLine/i.test(text)) return { rowsAffected: [1] };
  if (/sp_getapplock/i.test(text)) return [{ LockResult: 0 }];
  return [];
}, { activeUserIds: h.TEST_USERS });
db.stub.wfTransaction = async (fn) => fn(db.tx);

let app;
test.before(async () => { app = await h.startApp([['/api/so', '../../routes/so']]); });
test.after(async () => { if (app) await app.close(); });

// ── 1. Migration 329 & down/329 static SQL safety check ─────────────────────
test('Migration 329 up & down satisfy SQL Server 2008 R2 compat 80 and contain required 103->107 guards', () => {
  const upPath = path.join(__dirname, '../migrations/329_fertilizer_giveaway_103_to_107_flow.sql');
  const downPath = path.join(__dirname, '../migrations/down/329_fertilizer_giveaway_103_to_107_flow.down.sql');
  const upSql = fs.readFileSync(upPath, 'utf8');
  const downSql = fs.readFileSync(downPath, 'utf8');

  const stripComments = (text) => text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--[^\r\n]*/g, '');

  for (const [label, raw] of [['up', upSql], ['down', downSql]]) {
    assert.match(raw, /^--\s*@transaction/m, `${label} must declare -- @transaction`);
    const code = stripComments(raw);
    assert.doesNotMatch(
      code,
      /\b(CREATE|ALTER|DROP)\s+(TABLE|VIEW|PROCEDURE|FUNCTION|TRIGGER|INDEX)\s+(\[?dbo\]?\.)/i,
      `${label} must not perform dbo.* DDL or trigger changes`
    );
    assert.doesNotMatch(code, /\bEXECUTE\s+AS\b/i, `${label} must not use EXECUTE AS`);
    assert.doesNotMatch(code, /\bINSERT\s+INTO\s+wf\.SchemaMigration\b/i, `${label} must not insert into wf.SchemaMigration manually`);
    for (const forbidden of [
      /\bCREATE\s+OR\s+ALTER\b/i,
      /\bTHROW\b/i,
      /\bTRY_CAST\b/i,
      /\bTRY_CONVERT\b/i,
      /\bCONCAT\s*\(/i,
      /\bIIF\s*\(/i,
      /\bFORMAT\s*\(/i,
      /\bSTRING_AGG\s*\(/i,
      /\bOFFSET\s+\d+\s+ROWS\b/i,
      /\bFETCH\s+NEXT\s+\d+\s+ROWS\b/i,
      /\bDROP\s+\w+\s+IF\s+EXISTS\b/i,
    ]) {
      assert.doesNotMatch(code, forbidden, `${label} must not contain Compat-80 forbidden ${forbidden}`);
    }
    assert.doesNotMatch(code, /CREATE\s+(?:UNIQUE\s+)?NONCLUSTERED\s+INDEX[^;]*?\)\s*WHERE\s+/i, `${label} must not create filtered indexes`);
    for (const batch of splitBatches(raw)) {
      assert.doesNotThrow(() => assertNoCrossDbWrite(batch), `${label} batch must not cross-db write`);
    }
  }

  assert.match(upSql, /NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+dbo\.SODT/i);
  assert.match(upSql, /FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED/);
  assert.match(upSql, /1003,\s*1004/);
  assert.match(upSql, /\[แถมปุ๋ย\]/);
  assert.match(upSql, /wf\.usp_WarehouseStartPickingIssue104/);
  assert.match(upSql, /wf\.usp_WriteNativeDelivery/);
  const approveMatches = upSql.match(/GiveawayApprovalStatus[^;\r\n]{0,30}=\s*'APPROVED'/gi) || [];
  assert.ok(approveMatches.length >= 5, `expected >=5 APPROVED guards, got ${approveMatches.length}`);
});

// ── 2. native-document-plan.js & warehouse-picking-104.js ───────────────────
test('planDelivery allows verified zero-price fertilizer giveaway, rejects unverified; planInvoice handles zero-price approved line', () => {
  const { planDelivery, planInvoice } = require('../services/native-document-plan');
  const baseDelivery = (lineExtra) => ({
    soid: 292500,
    docNo: 'I69-09001',
    gross: '17500.0000',
    discount: '0.0000',
    taxBase: '17500.0000',
    tax: '0.0000',
    net: '17500.0000',
    vatRate: '0.0000',
    vatType: '1',
    lines: [
      { lineNo: 1, goodId: 1118, quantity: '1.0000', remaining: '1.0000', price: '17500.0000', amount: '17500.0000', packKg: '50.0000' },
      { lineNo: 2, goodId: 5001, quantity: '0.2500', remaining: '0.2500', price: '0.0000', amount: '0.0000', packKg: '50.0000', ...lineExtra },
    ],
  });

  const ok = planDelivery(baseDelivery({ fertilizerGiveawayVerified: true }));
  assert.equal(ok.lines.length, 2);
  assert.equal(ok.lines[1].price, '0.0000');
  assert.equal(ok.lines[1].gross, '0.0000');
  assert.equal(ok.lines[1].sacks, 5);
  assert.equal(ok.net, '17500.0000');

  assert.throws(
    () => planDelivery(baseDelivery({ fertilizerGiveawayVerified: false })),
    (err) => err.code === 'ND_ZERO_LINE_UNVERIFIED'
  );

  const inv = planInvoice(
    {
      ...baseDelivery({ fertilizerGiveawayVerified: true }),
      deliveryId: 300100,
      deliveryNo: 'I69-09001',
      docDate: '2026-12-31',
      priorTax: '0.0000',
    },
    [
      { redemptionId: 901, lineNo: 1, sourceLineNo: 1, deliveryId: 300100, docDate: '2026-12-31', quantity: '1.0000', uninvoiced: true },
      { redemptionId: 901, lineNo: 2, sourceLineNo: 2, deliveryId: 300100, docDate: '2026-12-31', quantity: '0.2500', uninvoiced: true },
    ]
  );
  assert.equal(inv.kind, 107);
  assert.equal(inv.net, '17500.0000');
  assert.equal(inv.lines.length, 2);
  assert.equal(inv.lines[1].price, '0.0000');
  assert.equal(inv.lines[1].gross, '0.0000');
  assert.equal(inv.lines[1].quantity, '0.2500');
});

test('warehouse-picking-104 pickingErrorToHttp maps FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED to HTTP 409 Thai message', () => {
  const { pickingErrorToHttp } = require('../services/warehouse-picking-104');
  const mapped = pickingErrorToHttp(new Error('FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED'));
  assert.equal(mapped.status, 409);
  assert.equal(mapped.code, 'FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED');
  assert.match(mapped.message, /อนุมัติ/);
});

// ── 3. cost-authority.js: blended cost guard & privileged summary ───────────
test('cost-authority enforces whole-bill blended cost (PASS & neutral 422 BLOCK) and computes privileged summary', async () => {
  const { evaluateSellingPriceFloor, evaluateFertilizerGiveawayCostSummary } = require('../services/cost-authority');
  const costQueryFn = async (text, inputs = {}) => {
    const gid = String(inputs.goodId?.value ?? inputs.goodId ?? inputs.gidInt?.value ?? inputs.gidInt ?? '');
    if (/FROM dbo\.EMGood/i.test(text)) return { recordset: [{ GoodGroupID: 1003 }] };
    if (/CostBook|CostPrice/i.test(text)) {
      if (gid === '1001') return { recordset: [{ GoodId: '1001', GoodCode: '16-20-0', GoodName: 'ปุ๋ย 16-20-0', CostPrice: 12000, CostBookCode: 'CB-1' }] };
      if (gid === '1002') return { recordset: [{ GoodId: '1002', GoodCode: '46-0-0', GoodName: 'ปุ๋ย 46-0-0', CostPrice: 14000, CostBookCode: 'CB-1' }] };
    }
    return { recordset: [] };
  };

  const passLines = [
    { goodId: '1001', goodCode: '16-20-0', qtyTon: 2, pricePerTon: 16000, isGiveaway: false },
    { goodId: '1002', goodCode: '46-0-0', qtyTon: 0.5, pricePerTon: 0, isGiveaway: true, goodGroupId: 1003 },
  ];
  const passRes = await evaluateSellingPriceFloor({ lines: passLines, asOfDate: '2026-12-31', queryFn: costQueryFn });
  assert.equal(passRes.blocked, false);

  const passSummary = await evaluateFertilizerGiveawayCostSummary({ lines: passLines, asOfDate: '2026-12-31', queryFn: costQueryFn });
  assert.equal(passSummary.totalPaidNetRevenue, 32000);
  assert.equal(passSummary.totalPaidCost, 24000);
  assert.equal(passSummary.totalFreeFertilizerCost, 7000);
  assert.equal(passSummary.blendedMargin, 1000);
  assert.equal(passSummary.passesFloor, true);

  const blockLines = [
    { goodId: '1001', goodCode: '16-20-0', qtyTon: 2, pricePerTon: 15000, isGiveaway: false },
    { goodId: '1002', goodCode: '46-0-0', qtyTon: 0.5, pricePerTon: 0, isGiveaway: true, goodGroupId: 1003 },
  ];
  const blockRes = await evaluateSellingPriceFloor({ lines: blockLines, asOfDate: '2026-12-31', queryFn: costQueryFn });
  assert.equal(blockRes.blocked, true);
  const serializedMsgAndViolations = JSON.stringify({ message: blockRes.message, violations: blockRes.violations });
  assert.doesNotMatch(serializedMsgAndViolations, /12000|14000|24000|31000|7000/, 'must NOT leak cost numbers');
  assert.doesNotMatch(serializedMsgAndViolations, /ราคาทุน|cost/i, 'must NOT leak cost words');

  const blockSummary = await evaluateFertilizerGiveawayCostSummary({ lines: blockLines, asOfDate: '2026-12-31', queryFn: costQueryFn });
  assert.equal(blockSummary.blendedMargin, -1000);
  assert.equal(blockSummary.passesFloor, false);
});

// ── 4. giveaway-quota.js skips 1003/1004 fertilizer giveaways ───────────────
test('giveaway-quota skips 1003/1004 fertilizer giveaways in findUncataloguedGiveawayLines and checkGiveawayQuota', async () => {
  const { findUncataloguedGiveawayLines, checkGiveawayQuota } = require('../services/giveaway-quota');
  const q = async (text) => {
    if (/FROM dbo\.EMGood/i.test(text)) {
      return { recordset: [{ GoodID: 5001, GoodCode: '14-4-24', GoodName: 'ปุ๋ย 14-4-24', GoodGroupID: 1003 }] };
    }
    return { recordset: [] };
  };
  const fertLines = [
    { goodId: '5001', goodCode: '14-4-24', qtyTon: 0.25, isGiveaway: true, goodGroupId: 1003 },
  ];
  assert.equal((await findUncataloguedGiveawayLines(q, fertLines)).length, 0);
  const quota = await checkGiveawayQuota({ queryFn: q, salesUserId: 34, lines: fertLines });
  assert.equal(quota.ok, true);
  assert.equal(quota.problems.length, 0);
});

// ── 5. routes/so.js & draft-confirmation.js integration ─────────────────────
test('routes/so enforces mixed-bill 400, role-gated pending cost preview, and blended cost 422 on approve', async () => {
  // (a) Mixed-bill rule
  const rStandalone = await app.call('POST', '/api/so', {
    user: { sub: 34, role: 'SALES' },
    body: {
      soPrefix: 'I', custId: '1141', custName: 'ร้านทดสอบ', truckPlate: '70-1234',
      deliveryDate: '2026-12-31', creditDays: 30,
      lines: [
        { goodId: '5001', goodCode: '14-4-24', goodName: 'ปุ๋ย 14-4-24', qtyTon: 0.5, qtyBag: 10, pricePerTon: 0, isGiveaway: true, goodGroupId: 1003 },
      ],
    },
  });
  assert.equal(rStandalone.status, 400, JSON.stringify(rStandalone.body));
  assert.equal(rStandalone.body.code, 'FERTILIZER_GIVEAWAY_REQUIRES_MIXED_BILL');

  // (b) GET /api/so/giveaways/pending: MANAGER sees cost fields; SALES blocked (403)
  routeState.approveLines = [
    { LineNum: 1, GoodId: '1118', GoodCode: '16-20-0', GoodName: 'ปุ๋ย 16-20-0', QtyTon: 2, PricePerTon: 16000, IsGiveaway: 0 },
    { LineNum: 2, GoodId: '5001', GoodCode: '14-4-24', GoodName: 'ปุ๋ย 14-4-24', QtyTon: 0.5, PricePerTon: 0, IsGiveaway: 1, GoodGroupId: 1003, GiveawayApprovalStatus: 'PENDING' },
  ];
  const rPendingMgr = await app.call('GET', '/api/so/giveaways/pending', { user: { sub: 2, role: 'MANAGER' } });
  assert.equal(rPendingMgr.status, 200, JSON.stringify(rPendingMgr.body));
  assert.equal(rPendingMgr.body.length, 1);
  assert.equal(rPendingMgr.body[0].isFertilizerGiveaway, true);
  assert.equal(rPendingMgr.body[0].estimatedCost, 7000);
  assert.equal(rPendingMgr.body[0].totalPaidNetRevenue, 32000);
  assert.equal(rPendingMgr.body[0].passesCostFloor, true);

  const rPendingSales = await app.call('GET', '/api/so/giveaways/pending', { user: { sub: 34, role: 'SALES' } });
  assert.equal(rPendingSales.status, 403);
  assert.doesNotMatch(JSON.stringify(rPendingSales.body), /estimatedCost|totalPaidCost/);

  // (c) PATCH /api/so/:id/giveaway-lines/:lineNum/approve skips 1005 quota & blocks below blended cost with neutral 422
  routeState.approveLines = [
    { LineNum: 1, GoodId: '1118', GoodCode: '16-20-0', GoodName: 'ปุ๋ย 16-20-0', QtyTon: 2, PricePerTon: 15000, IsGiveaway: 0 },
    { LineNum: 2, GoodId: '5001', GoodCode: '14-4-24', GoodName: 'ปุ๋ย 14-4-24', QtyTon: 0.5, PricePerTon: 0, IsGiveaway: 1, GoodGroupId: 1003, GiveawayApprovalStatus: 'PENDING' },
  ];
  const rApproveFail = await app.call('PATCH', '/api/so/9101/giveaway-lines/2/approve', {
    user: { sub: 12, role: 'ADMIN' },
    body: { approve: true },
  });
  assert.equal(rApproveFail.status, 422, JSON.stringify(rApproveFail.body));
  assert.equal(rApproveFail.body.code, 'PRICE_BELOW_MIN_THRESHOLD');
  assert.doesNotMatch(JSON.stringify(rApproveFail.body), /12000|14000|24000|31000|ราคาทุน|cost/i);
});

test('draft-confirmation confirmDraft blocks unapproved 1003/1004 giveaway with 409 FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED', async () => {
  const { confirmDraft } = require('../services/draft-confirmation');
  routeState.confirmMode = true;
  routeState.confirmDraftSo = {
    Id: 9101, WfRef: 'WF-9101', Status: 'DRAFT', SalesUserId: 34, CustId: '1141',
    CustName: 'ร้านทดสอบ', SoPrefix: 'I', TruckPlate: 'กพ70-1111', NoTruckRequired: 1,
    VerifiedAt: '2026-12-31T00:00:00Z', DeliveryDate: '2026-12-31',
    CreditDays: 30, RebateDiscountAmt: 0, IsPromoZeroControlTicket: 0,
  };
  routeState.approveLines = [
    { LineNum: 1, GoodId: '1118', GoodCode: '16-20-0', GoodName: 'ปุ๋ย 16-20-0', QtyTon: 2, PricePerTon: 16000, IsGiveaway: 0 },
    { LineNum: 2, GoodId: '5001', GoodCode: '14-4-24', GoodName: 'ปุ๋ย 14-4-24', QtyTon: 0.5, QtyBag: 10, PricePerTon: 0, IsGiveaway: 1, GiveawayApprovalStatus: 'PENDING' },
  ];
  try {
    await assert.rejects(
      () => confirmDraft({ tx: db.tx, draftId: 9101, user: { sub: 2, role: 'MANAGER' }, ip: '127.0.0.1' }),
      (err) => err.status === 409 && err.code === 'FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED'
    );
  } finally {
    routeState.confirmMode = false;
    routeState.confirmDraftSo = null;
  }
});

// ── 6. Sales reports: isFreeGiveaway & "(แถม ฿0)" ───────────────────────────
test('sales reports tag free 107 fertilizer giveaway lines with isFreeGiveaway=true and (แถม ฿0) while preserving QtyTon & Amount=0', async () => {
  const invReport = require('../services/invoice-register-report');
  const ppReport = require('../services/product-profit-report');
  const windowFn = async () => ({ businessDate: '2026-01-01' });

  const invNorm = invReport.normalize([
    {
      SOInvID: 7001, ListNo: 1, DocuType: 107, Sign: 1, StockEffc: 'Y',
      DocuNo: 'I69-09001', DocuDate: '2026-12-31', CustID: 1, CustCode: '0001',
      GoodID: 1118, GoodCode: '16-20-0', GoodName: 'ปุ๋ย 16-20-0', QtyTon: 2, PricePerTon: 16000, LineGross: 32000, NetAmnt: 32000, VATAmnt: 0, BillDiscAmnt: 0, IsFreeGiveaway: 0,
    },
    {
      SOInvID: 7001, ListNo: 2, DocuType: 107, Sign: 1, StockEffc: 'Y',
      DocuNo: 'I69-09001', DocuDate: '2026-12-31', CustID: 1, CustCode: '0001',
      GoodID: 5001, GoodCode: '14-4-24', GoodName: 'ปุ๋ย 14-4-24', QtyTon: 0.5, PricePerTon: 0, LineGross: 0, NetAmnt: 32000, VATAmnt: 0, BillDiscAmnt: 0, IsFreeGiveaway: 1,
    },
  ]);
  assert.equal(invNorm[0].isFreeGiveaway, undefined);
  assert.equal(invNorm[0].Amount, 32000);
  assert.equal(invNorm[1].isFreeGiveaway, true);
  assert.equal(invNorm[1].GoodName, 'ปุ๋ย 14-4-24 (แถม ฿0)');
  assert.equal(invNorm[1].QtyTon, 0.5);
  assert.equal(invNorm[1].Amount, 0);

  const ppRes = await ppReport.run(
    { from: '2026-12-01', to: '2026-12-31' },
    {
      readGlobalDataWindow: windowFn,
      queryFn: async (text) => {
        if (/FROM dbo\.SOInvHD/i.test(text)) {
          return {
            recordset: [
              {
                SOInvID: 7001, ListNo: 1, Docutype: 107, ReturnType: null, StockEffc: 'Y',
                DocuNo: 'I69-09001', DocuDate: '2026-12-31', GoodID: 5001, ItemCode: '14-4-24',
                GoodName: 'ปุ๋ย 14-4-24', UnitName: 'ตัน', GoodGroupId: 1003, GoodGroupName: 'ปุ๋ย',
                BrandId: 1, BrandName: 'B', EmpID: 1, EmpCode: 'E1', SalesName: 'S1',
                GoodQty2: 2, LineGross: 32000, GoodDiscAmnt: 0, IsFreeGiveaway: 0,
              },
              {
                SOInvID: 7001, ListNo: 2, Docutype: 107, ReturnType: null, StockEffc: 'Y',
                DocuNo: 'I69-09001', DocuDate: '2026-12-31', GoodID: 5001, ItemCode: '14-4-24',
                GoodName: 'ปุ๋ย 14-4-24', UnitName: 'ตัน', GoodGroupId: 1003, GoodGroupName: 'ปุ๋ย',
                BrandId: 1, BrandName: 'B', EmpID: 1, EmpCode: 'E1', SalesName: 'S1',
                GoodQty2: 0.5, LineGross: 0, GoodDiscAmnt: 0, IsFreeGiveaway: 1,
              },
            ],
          };
        }
        return { recordset: [] };
      },
    }
  );
  const allRows = Array.isArray(ppRes.rows) ? ppRes.rows : (ppRes.groups || []).flatMap((g) => g.rows || []);
  const freeRow = allRows.find((r) => r.isFreeGiveaway === true);
  const paidRow = allRows.find((r) => !r.isFreeGiveaway);
  assert.ok(freeRow, 'must emit separate free giveaway bucket row');
  assert.ok(paidRow, 'must keep paid bucket row separate');
  assert.match(freeRow.GoodName, /\(แถม ฿0\)/);
  assert.equal(Number(freeRow.SaleQty), 0.5);
  assert.equal(Number(freeRow.NetQty), 0.5);
  assert.equal(Number(freeRow.SaleAmt), 0);
  assert.equal(Number(paidRow.SaleQty), 2);
  assert.equal(Number(paidRow.SaleAmt), 32000);

  const usrSrc = fs.readFileSync(path.join(__dirname, '../services/unified-sales-report.js'), 'utf8');
  assert.match(usrSrc, /AS FreeGiveawayTon/);
  assert.match(usrSrc, /d104\.SOID\s*=\s*d\.RefID/);
});
