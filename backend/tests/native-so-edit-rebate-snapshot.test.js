'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./helpers/route-harness.cjs');
const {
  getLatestBookingPriceSnapshots,
  assertBookingSnapshotRevisable,
  saveBookingPriceSnapshots,
} = require('../services/rebate-booking-snapshot');
const { stageNativeEditInvoicePrices } = require('../services/rebate-booking-transaction');
const {
  SALE_APP_BOOKING_FOR_116_LINE,
  SALE_APP_BOOKING_FOR_EVIDENCE,
  isSaleAppBookingLine,
} = require('../services/rebate-booking-origin');
const { lockShipmentBookingSnapshot } = require('../services/rebate-shipment-booking-snapshot');
const { accrueVerifiedShipment } = require('../services/rebate-shipment-accrual');
const {
  previewBookingReconcile,
  executeBookingReconcile,
} = require('../services/rebate-booking-reconcile');
const { BOOKING_LINES_SQL } = require('../services/rule-incidents');
const { calculateOrderPricingAndRebate } = require('../services/rebate-calculator-service');
const { fingerprintRebateDecision, limitOptions } = require('../services/rebate-price-authority');

function makePriorSnapshot(overrides = {}) {
  const limits = { standard: overrides.standard ?? 200, max: overrides.max ?? 300 };
  const saleDate = overrides.saleDate || '2026-12-21';
  const basePrice = overrides.basePrice || '15000.00';
  const sellingPrice = overrides.sellingPrice || '15000.00';
  const quantity = overrides.quantity || '11.000';
  const isCashDiscount = Boolean(overrides.isCashDiscount);
  const calc = calculateOrderPricingAndRebate(basePrice, sellingPrice, quantity, isCashDiscount, limitOptions(limits));
  const decision = {
    draftId: overrides.draftId ?? 150,
    lineNo: overrides.lineNo ?? 1,
    revision: overrides.documentRevision ?? 1,
    goodId: overrides.goodId ?? 5003,
    saleDate,
    source: {
      server: 'R740-SRV',
      database: 'dbwins_worldfert9_uat',
      setPriceId: overrides.setPriceId ?? 3002,
      listNo: overrides.setPriceListNo ?? 1,
      goodId: overrides.goodId ?? 5003,
      saleDate,
      beginDate: '2026-12-01',
      endDate: '2026-12-31',
      basePrice,
    },
    quantity,
    sellingPrice,
    isCashDiscount,
    limits,
    calculation: calc,
  };
  const fingerprint = fingerprintRebateDecision(decision);
  return {
    BookingSOID: overrides.bookingSoId ?? 292148,
    SnapshotRevision: overrides.snapshotRevision ?? 1,
    LineNo: decision.lineNo,
    DraftId: decision.draftId,
    DocumentRevision: decision.revision,
    GoodId: decision.goodId,
    SaleDate: decision.saleDate,
    SourceServer: decision.source.server,
    SourceDatabase: decision.source.database,
    SetPriceId: decision.source.setPriceId,
    SetPriceListNo: decision.source.listNo,
    PriceBegin: decision.source.beginDate,
    PriceEnd: decision.source.endDate,
    BasePrice: decision.source.basePrice,
    SellingPrice: decision.sellingPrice,
    InvoicePrice: calc.invoiceUnitPrice.toFixed(2),
    QuantityTon: decision.quantity,
    IsCashDiscount: isCashDiscount ? 1 : 0,
    RebatePerTon: calc.rebatePerTon.toFixed(2),
    TotalRebate: calc.totalRebateEarned.toFixed(2),
    RequiresManagerApproval: calc.requiresManagerApproval ? 1 : 0,
    ApprovalEvidenceId: null,
    DecisionFingerprint: fingerprint,
    StandardLimitPerTon: limits.standard,
    MaxLimitPerTon: limits.max,
    RevisionSource: overrides.revisionSource || 'CONFIRM',
  };
}

test('Migration 324 and rollback obey SQL Server 2008 R2 compat 80 and guard SnapshotRevision > 1', () => {
  const up = fs.readFileSync(path.join(__dirname, '../migrations/324_rebate_booking_snapshot_revisions.sql'), 'utf8');
  const down = fs.readFileSync(path.join(__dirname, '../migrations/down/324_rebate_booking_snapshot_revisions.sql'), 'utf8');
  for (const sqlText of [up, down]) {
    assert.match(sqlText, /^-- @transaction/m);
    assert.ok(!/\b(CONCAT|THROW|TRY_CAST|IIF)\s*\(/i.test(sqlText), 'must avoid post-2008R2 functions');
    assert.ok(!/\bCREATE\s+(UNIQUE\s+)?INDEX\b[^;]+\bWHERE\b/is.test(sqlText), 'must not add filtered indexes');
  }
  assert.match(up, /PRIMARY KEY CLUSTERED \(BookingSOID, SnapshotRevision, \[LineNo\]\)/);
  assert.match(up, /Cannot revise rebate booking price snapshot after shipment accrual exists/);
  assert.match(up, /MAX\(s2\.SnapshotRevision\)/);
  assert.match(down, /Cannot rollback migration 324 while SnapshotRevision > 1 rows exist/);
});

test('Active-revision SQL fragments filter MAX(SnapshotRevision) at BookingSOID level and RebatePerTon > 0', async () => {
  for (const frag of [SALE_APP_BOOKING_FOR_116_LINE, SALE_APP_BOOKING_FOR_EVIDENCE]) {
    assert.match(frag, /MAX\(\w+\.SnapshotRevision\)/);
    assert.match(frag, /RebatePerTon>0/);
  }
  assert.match(BOOKING_LINES_SQL, /MAX\(sx\.SnapshotRevision\)/);
  assert.match(BOOKING_LINES_SQL, /sx\.BookingSOID = h\.SOID/);

  let seenSql = '';
  const ok = await isSaleAppBookingLine(async text => { seenSql = text; return { recordset: [{ FromSaleApp: 1 }] }; }, { sourceSOID: 100, sourceListNo: 1 });
  assert.equal(ok, true);
  assert.match(seenSql, /MAX\(x\.SnapshotRevision\)/);
  assert.match(seenSql, /RebatePerTon>0/);
});

test('stageNativeEditInvoicePrices preserves BasePrice by GoodId, looks up DocuDate price for new goods, and enforces D5', async () => {
  const prior = [
    makePriorSnapshot({ lineNo: 1, goodId: 5003, basePrice: '15000.00', sellingPrice: '15000.00', quantity: '11.000' }),
    makePriorSnapshot({ lineNo: 2, goodId: 1118, basePrice: '16000.00', sellingPrice: '15800.00', quantity: '5.000', isCashDiscount: false }),
    makePriorSnapshot({ lineNo: 3, goodId: 25018, basePrice: '18200.00', sellingPrice: '18200.00', quantity: '1.000' }),
  ];

  const query = async (text, params) => {
    if (/SELECT DB_NAME\(\)/.test(text)) return { recordset: [{ DatabaseName: 'dbwins_worldfert9_uat', ServerName: 'R740-SRV' }] };
    if (/FROM dbo\.EMSetPriceHD/.test(text)) {
      // Newly added good 1097 resolved at booking DocuDate (2026-12-21)
      assert.equal(params.goodId, 1097);
      assert.equal(params.saleDate, '2026-12-21');
      return {
        recordset: [{
          SetPriceID: 4001, ListNo: 2, GoodId: 1097, CustomerPrice: 0,
          BeginDate: '2026-12-15', EndDate: '2026-12-31', BasePrice: '17000.00',
          DatabaseName: 'dbwins_worldfert9_uat', ServerName: 'R740-SRV',
        }],
      };
    }
    throw new Error(`unexpected SQL: ${text}`);
  };

  // I69-05820 + toggle line 2 POOL->CASH + add new good 1097 + drop good 25018
  const staged = await stageNativeEditInvoicePrices(query, {
    custId: 113013,
    saleDate: '2026-12-21',
    priorSnapshots: prior,
    lines: [
      { goodId: 5003, goodCode: '30-0-0', qtyTon: 6, pricePerTon: 15000, rebatePricingMode: 'POOL', isGiveaway: false },
      { goodId: 1118, goodCode: '16-8-8', qtyTon: 10, pricePerTon: 15800, rebatePricingMode: 'CASH', isGiveaway: false },
      { goodId: 1097, goodCode: '15-15-15', qtyTon: 2, pricePerTon: 17000, rebatePricingMode: 'POOL', isGiveaway: false },
    ],
    limits: { standard: 200, max: 300 },
  });

  assert.equal(staged.nextSnapshotRevision, 2);
  assert.equal(staged.stagedSnapshots.length, 3);
  // Line 1: existing good 5003 preserved SetPriceId 3002 & BasePrice 15000
  assert.equal(staged.stagedSnapshots[0].source.setPriceId, 3002);
  assert.equal(staged.stagedSnapshots[0].source.basePrice, '15000.00');
  assert.equal(staged.invoicePriceByLineNo.get(1), 15000);
  // Line 2: toggled POOL -> CASH so InvoicePrice becomes 15800 and RebatePerTon becomes 0
  assert.equal(staged.stagedSnapshots[1].isCashDiscount, true);
  assert.equal(staged.invoicePriceByLineNo.get(2), 15800);
  assert.equal(staged.stagedSnapshots[1].calculation.rebatePerTon, 0);
  // Line 3: newly added good 1097 used DocuDate lookup (SetPriceId 4001)
  assert.equal(staged.stagedSnapshots[2].source.setPriceId, 4001);
  assert.equal(staged.stagedSnapshots[2].source.basePrice, '17000.00');

  // D5: Over-standard-limit POOL discount (250 > 200) must be rejected with 409 UNLOCKED_EDIT_NEEDS_APPROVAL
  await assert.rejects(
    stageNativeEditInvoicePrices(query, {
      custId: 113013,
      saleDate: '2026-12-21',
      priorSnapshots: prior,
      lines: [
        { goodId: 1118, goodCode: '16-8-8', qtyTon: 5, pricePerTon: 15750, rebatePricingMode: 'POOL', isGiveaway: false },
      ],
      limits: { standard: 200, max: 300 },
    }),
    err => err.code === 'UNLOCKED_EDIT_NEEDS_APPROVAL' && err.status === 409
  );
});

test('getLatestBookingPriceSnapshots & assertBookingSnapshotRevisable enforce accrual/evidence guards', async () => {
  let latestSql = '';
  const latest = await getLatestBookingPriceSnapshots(async text => {
    latestSql = text;
    return { recordset: [makePriorSnapshot({ snapshotRevision: 2, lineNo: 1 }), makePriorSnapshot({ snapshotRevision: 2, lineNo: 2 })] };
  }, 292148);
  assert.equal(latest.snapshotRevision, 2);
  assert.equal(latest.rows.length, 2);
  assert.match(latestSql, /MAX\(x\.SnapshotRevision\)/);

  // Accrual always blocks (both direct edit and reconcile)
  const accrualQuery = async text => {
    if (/FROM wf\.RebateShipmentAccrual/.test(text)) return { recordset: [{ Id: 1 }] };
    return { recordset: [] };
  };
  await assert.rejects(
    assertBookingSnapshotRevisable(accrualQuery, 292148, { allowDownstreamDelivery: false }),
    { code: 'REBATE_BOOKING_ACCRUED', status: 409 }
  );
  await assert.rejects(
    assertBookingSnapshotRevisable(accrualQuery, 292148, { allowDownstreamDelivery: true }),
    { code: 'REBATE_BOOKING_ACCRUED', status: 409 }
  );

  // Evidence blocks direct edit (allowDownstreamDelivery: false) but NOT reconcile (true)
  const evidenceQuery = async text => {
    if (/FROM wf\.RebateShipmentAccrual/.test(text)) return { recordset: [] };
    if (/FROM wf\.RebateShipmentEvidence/.test(text)) return { recordset: [{ Id: 7 }] };
    return { recordset: [] };
  };
  await assert.rejects(
    assertBookingSnapshotRevisable(evidenceQuery, 292148, { allowDownstreamDelivery: false }),
    { code: 'REBATE_BOOKING_EVIDENCE_EXISTS', status: 409 }
  );
  await assertBookingSnapshotRevisable(evidenceQuery, 292148, { allowDownstreamDelivery: true });
});

test('accrueVerifiedShipment cleanly skips RebatePerTon=0 even when WinSpeed changed booking qty', async () => {
  const zeroSnap = makePriorSnapshot({ lineNo: 1, goodId: 5003, basePrice: '15000.00', sellingPrice: '15000.00', quantity: '11.000' });
  const shipment = {
    evidenceId: 90,
    sourceSOID: 300001,
    sourceListNo: 1,
    couponId: 555,
    goodId: 5003,
    quantityTon: '6.000',
    occurredAtUtc: '2026-12-22T02:00:00Z',
  };
  const epoch = { environment: 'UAT', resetId: 'r1', generation: 1, lastResetAtUtc: '2026-12-01T00:00:00Z' };
  const query = async text => {
    if (/SELECT \* FROM wf\.RebateShipmentAccrual/.test(text)) return { recordset: [] };
    if (/SELECT h\.SOID AS DeliveryId/.test(text)) {
      // BookingQty changed from 11 -> 6 in WinSpeed while RebatePerTon = 0
      return {
        recordset: [{
          DeliveryId: 300001, DeliveryCustId: 113013, DeliveryLineNo: 1, DeliveryGoodId: 5003,
          DeliveryQty: '6.000', DeliveryPrice: '15000.00', DeliveryUnitId: 1002,
          BookingId: 292148, BookingCustId: 113013, BookingStatus: 'N', BookingDate: '2026-12-21',
          BookingLineNo: 1, BookingGoodId: 5003, BookingQty: '6.000', BookingPrice: '15000.00', BookingUnitId: 1002,
          DatabaseName: 'dbwins_worldfert9_uat', ServerName: 'R740-SRV',
          ...zeroSnap,
        }],
      };
    }
    throw new Error(`unexpected SQL: ${text}`);
  };
  const res = await accrueVerifiedShipment(query, epoch, { redemptionId: 1, listNo: 1 }, {
    lockShipment: async () => shipment,
  });
  assert.deepEqual(res, { skipped: true, reason: 'NO_REBATE' });
});

test('Reconcile handles all 5 real PROD patterns (292018 stale ACK, 292131 DocRev=2+104, 292148 qty swap, 292157 DocuNo+insert+200->0, 292159 line added)', async () => {
  const scenarios = [
    // 292018: Already matches snapshot, only stale LineExt MasterQty & OPEN incident
    {
      name: '292018 stale ACK',
      sohd: { SOID: 292018, DocuNo: 'K69-03634', DocuType: 103, DocuStatus: 'Y', CustID: 1, CustName: 'C', EmpID: 10, SaleDate: '2026-12-09' },
      ext: { SOID: '292018', WfRef: 'K69-03634', SalesUserId: 2 },
      prior: [makePriorSnapshot({ bookingSoId: 292018, lineNo: 1, goodId: 5003, basePrice: '15000.00', sellingPrice: '15000.00', quantity: '20.000' })],
      sodt: [{ SOID: 292018, ListNo: 1, GoodID: 5003, GoodCode: '30-0-0', GoodName: '30-0-0', GoodQty2: '20.000', GoodPrice2: '15000.00', MasterQty: 0, ChildQty: 0 }],
      lineExt: [{ ListNo: 1, IsGiveaway: 0, MasterQty: 20, ChildQty: 0, LoadSequence: 1, NetPricePerTon: 15000 }],
      expectSnapshotCreated: false,
      expectDocuNoDrift: false,
    },
    // 292131: DocumentRevision=2, already has 104 / DocuStatus='Y'
    {
      name: '292131 DocRev=2 closed',
      sohd: { SOID: 292131, DocuNo: 'I69-05811', DocuType: 103, DocuStatus: 'Y', CustID: 1, CustName: 'C', EmpID: 10, SaleDate: '2026-12-19' },
      ext: { SOID: '292131', WfRef: 'I69-05811', SalesUserId: 2 },
      prior: [makePriorSnapshot({ bookingSoId: 292131, documentRevision: 2, saleDate: '2026-12-19', lineNo: 1, goodId: 1114, basePrice: '20200.00', sellingPrice: '20200.00', quantity: '14.000' })],
      sodt: [{ SOID: 292131, ListNo: 1, GoodID: 1114, GoodCode: '15-15-15', GoodName: '15-15-15', GoodQty2: '4.000', GoodPrice2: '20200.00', MasterQty: 0, ChildQty: 0 }],
      lineExt: [{ ListNo: 1, IsGiveaway: 0, MasterQty: 14, ChildQty: 0, LoadSequence: 1, NetPricePerTon: 20200 }],
      expectSnapshotCreated: true,
      expectDocuNoDrift: false,
    },
    // 292148: I69-05820 qty swap
    {
      name: '292148 I69-05820',
      sohd: { SOID: 292148, DocuNo: 'I69-05820', DocuType: 103, DocuStatus: 'N', CustID: 113013, CustName: 'C', EmpID: 10, SaleDate: '2026-12-21' },
      ext: { SOID: '292148', WfRef: 'I69-05820', SalesUserId: 34 },
      prior: [
        makePriorSnapshot({ bookingSoId: 292148, lineNo: 1, goodId: 5003, basePrice: '15000.00', sellingPrice: '15000.00', quantity: '11.000' }),
        makePriorSnapshot({ bookingSoId: 292148, lineNo: 2, goodId: 1118, basePrice: '16000.00', sellingPrice: '16000.00', quantity: '5.000' }),
      ],
      sodt: [
        { SOID: 292148, ListNo: 1, GoodID: 5003, GoodCode: '30-0-0', GoodName: '30-0-0', GoodQty2: '6.000', GoodPrice2: '15000.00', MasterQty: 0, ChildQty: 0 },
        { SOID: 292148, ListNo: 2, GoodID: 1118, GoodCode: '16-8-8', GoodName: '16-8-8', GoodQty2: '10.000', GoodPrice2: '16000.00', MasterQty: 0, ChildQty: 0 },
      ],
      lineExt: [
        { ListNo: 1, IsGiveaway: 0, MasterQty: 11, ChildQty: 0, LoadSequence: 1, NetPricePerTon: 15000 },
        { ListNo: 2, IsGiveaway: 0, MasterQty: 5, ChildQty: 0, LoadSequence: 2, NetPricePerTon: 16000 },
      ],
      expectSnapshotCreated: true,
      expectDocuNoDrift: false,
    },
    // 292157: DocuNo changed K69-03734 -> I69-05827 + line inserted at ListNo=1 + RebatePerTon 200->0
    {
      name: '292157 I69-05827',
      sohd: { SOID: 292157, DocuNo: 'I69-05827', DocuType: 103, DocuStatus: 'N', CustID: 1, CustName: 'C', EmpID: 10, SaleDate: '2026-12-21' },
      ext: { SOID: '292157', WfRef: 'K69-03734', SalesUserId: 2 },
      prior: [
        makePriorSnapshot({ bookingSoId: 292157, lineNo: 1, goodId: 1108, basePrice: '18000.00', sellingPrice: '18200.00', quantity: '15.000' }),
      ],
      sodt: [
        { SOID: 292157, ListNo: 1, GoodID: 3008, GoodCode: 'NEW', GoodName: 'NEW', GoodQty2: '4.500', GoodPrice2: '11500.00', MasterQty: null, ChildQty: 0 },
        { SOID: 292157, ListNo: 2, GoodID: 1108, GoodCode: '1108', GoodName: '1108', GoodQty2: '15.000', GoodPrice2: '18000.00', MasterQty: 0, ChildQty: 0 },
      ],
      lineExt: [{ ListNo: 1, IsGiveaway: 0, MasterQty: 15, ChildQty: 0, LoadSequence: 1, NetPricePerTon: 18000 }],
      expectSnapshotCreated: true,
      expectDocuNoDrift: true,
    },
    // 292159: Line 2 added
    {
      name: '292159 K69-03735',
      sohd: { SOID: 292159, DocuNo: 'K69-03735', DocuType: 103, DocuStatus: 'N', CustID: 1, CustName: 'C', EmpID: 10, SaleDate: '2026-12-21' },
      ext: { SOID: '292159', WfRef: 'K69-03735', SalesUserId: 2 },
      prior: [makePriorSnapshot({ bookingSoId: 292159, lineNo: 1, goodId: 5003, basePrice: '15000.00', sellingPrice: '15000.00', quantity: '31.000' })],
      sodt: [
        { SOID: 292159, ListNo: 1, GoodID: 5003, GoodCode: '30-0-0', GoodName: '30-0-0', GoodQty2: '26.000', GoodPrice2: '15000.00', MasterQty: 0, ChildQty: 0 },
        { SOID: 292159, ListNo: 2, GoodID: 1097, GoodCode: '1097', GoodName: '1097', GoodQty2: '5.000', GoodPrice2: '16000.00', MasterQty: null, ChildQty: 0 },
      ],
      lineExt: [{ ListNo: 1, IsGiveaway: 0, MasterQty: 31, ChildQty: 0, LoadSequence: 1, NetPricePerTon: 15000 }],
      expectSnapshotCreated: true,
      expectDocuNoDrift: false,
    },
  ];

  for (const sc of scenarios) {
    const events = [];
    const insertedSnapshots = [];
    const txQuery = async (text, params = {}) => {
      if (/FROM wf\.RebateShipmentAccrual/.test(text) && /SELECT TOP 1 Id/.test(text)) return { recordset: [] };
      if (/SELECT COUNT\(\*\) AS Cnt/.test(text) && /RebateShipmentAccrual/.test(text)) return { recordset: [{ Cnt: 0 }] };
      if (/FROM dbo\.SOHD h/.test(text) && /h\.DocuType=103/.test(text) && /SELECT h\.SOID, RTRIM\(h\.DocuNo\)/.test(text)) return { recordset: [sc.sohd] };
      if (/FROM wf\.SalesOrderExt/.test(text) && /SELECT SOID/.test(text)) return { recordset: [sc.ext] };
      if (/FROM dbo\.SODT d/.test(text) && /SELECT d\.SOID, d\.ListNo/.test(text)) return { recordset: sc.sodt };
      if (/FROM wf\.SalesOrderLineExt/.test(text) && /SELECT ListNo, IsGiveaway/.test(text)) return { recordset: sc.lineExt };
      if (/FROM wf\.RebateBookingPriceSnapshot s/.test(text)) return { recordset: sc.prior };
      if (/FROM wf\.RuleIncident/.test(text) && /SELECT Id, IncidentType/.test(text)) return { recordset: [{ Id: 900, IncidentType: 'BOOKING_CHANGED_IN_WINSPEED', Severity: 'HIGH', Detail: 'diff', OccurredAt: new Date() }] };
      if (/SELECT DB_NAME\(\)/.test(text)) return { recordset: [{ DatabaseName: 'dbwins_worldfert9_uat', ServerName: 'R740-SRV' }] };
      if (/FROM dbo\.EMSetPriceHD/.test(text)) {
        return { recordset: [{ SetPriceID: 5000, ListNo: 1, GoodId: params.goodId, CustomerPrice: 0, BeginDate: '2026-12-01', EndDate: '2026-12-31', BasePrice: params.goodId === 3008 ? '11500.00' : '16000.00', DatabaseName: 'dbwins_worldfert9_uat', ServerName: 'R740-SRV' }] };
      }
      if (/SELECT h\.SOID,h\.DocuType/.test(text)) {
        return {
          recordset: sc.sodt.map(d => ({
            SOID: sc.sohd.SOID, DocuType: '103', SaleDate: sc.sohd.SaleDate,
            ListNo: d.ListNo, GoodID: d.GoodID, GoodQty2: d.GoodQty2, GoodPrice2: d.GoodPrice2,
            DatabaseName: 'dbwins_worldfert9_uat', ServerName: 'R740-SRV',
          })),
        };
      }
      if (/SELECT DecisionFingerprint,ApprovalEvidenceId/.test(text)) return { recordset: [] };
      if (/INSERT INTO wf\.RebateBookingPriceSnapshot/.test(text)) { insertedSnapshots.push(params); return { rowsAffected: [1] }; }
      if (/UPDATE wf\.SalesOrderLineExt|INSERT INTO wf\.SalesOrderLineExt|DELETE FROM wf\.SalesOrderLineExt|UPDATE wf\.SalesOrderExt/.test(text)) return { rowsAffected: [1] };
      if (/UPDATE wf\.RuleIncident/.test(text)) return { recordset: [{ Id: 900 }] };
      throw new Error(`unexpected SQL in ${sc.name}: ${text}`);
    };

    const preview = await previewBookingReconcile(txQuery, sc.sohd.SOID, { limits: { standard: 200, max: 300 } });
    assert.equal(preview.canReconcile, true, sc.name);
    assert.equal(preview.hasSnapshotDrift, sc.expectSnapshotCreated, sc.name);
    assert.equal(preview.hasDocuNoDrift, sc.expectDocuNoDrift, sc.name);

    const exec = await executeBookingReconcile({
      txQuery,
      tx: {},
      bookingSoId: sc.sohd.SOID,
      reason: 'verified against WinSpeed',
      limits: { standard: 200, max: 300 },
      user: { sub: 1, role: 'ACCOUNTING', businessUserId: 1 },
      ipAddress: '127.0.0.1',
      logChangeEvent: async (_tx, ev) => events.push(ev),
    });
    assert.equal(exec.snapshotCreated, sc.expectSnapshotCreated, sc.name);
    assert.equal(insertedSnapshots.length > 0, sc.expectSnapshotCreated, sc.name);
    assert.deepEqual(exec.ackedIncidentIds, [900], sc.name);
    assert.equal(events.length, 1, sc.name);
    assert.equal(events[0].action, 'RECONCILE', sc.name);
  }
});

test('Reconcile routes enforce REVIEW_ROLES (reject SALES and WAREHOUSE)', async () => {
  const db = h.installDbStub(() => [], { activeUserIds: h.TEST_USERS, strictTypedInputs: true });
  const app = await h.startApp([['/api/incidents', '../../routes/incidents']]);
  try {
    for (const role of ['SALES', 'WAREHOUSE']) {
      const prev = await app.call('GET', '/api/incidents/booking-reconcile/292148/preview', { user: { sub: 1, role } });
      assert.equal(prev.status, 403, `${role} preview`);
      const post = await app.call('POST', '/api/incidents/booking-reconcile/292148', { user: { sub: 1, role }, body: { reason: 'ok reason' } });
      assert.equal(post.status, 403, `${role} post`);
    }
  } finally {
    await app.close();
    assert.ok(db);
  }
});
