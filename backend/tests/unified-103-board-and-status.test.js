'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let tripsFixture = [];
let tripMembersFixture = [];
let tripLinesFixture = [];
let standaloneDraftsFixture = [];
let standaloneNativeFixture = [];
let standaloneDraftLinesFixture = [];
let standaloneNativeLinesFixture = [];
let paperBoardRowsOverride = null;
let paperSohdHeadsOverride = null;
let paperCouponsOverride = [];
let paperCutsOverride = [];

const db = h.installDbStub(({ text }) => {
  if (/WITH Orders AS/i.test(text) && /RANK|RankedSO|ActiveSO/i.test(text)) {
    if (paperBoardRowsOverride) return paperBoardRowsOverride;
    return [{
      Id: '501',
      WfRef: 'I69-05555',
      CustId: '1086',
      CustCode: '0340001',
      CustName: 'Customer A',
      Status: 'PENDING_APPROVAL',
      TruckPlate: '81-5728',
      ControlTicketNo: null,
      ImportedDocuNo: 'I69-05555',
      CreatedAt: new Date('2026-11-27T01:00:00Z'),
      DocuDate: new Date('2026-11-27T00:00:00Z'),
      DeliveryDate: null,
      SalesName: 'Sales',
      DocuType: 103,
      TripId: 10,
      TripCode: 'T6911-0001',
      TripPickupDueDate: null,
      SoPrefix: 'I',
      NoTruckRequired: 0,
      TotalQtyTon: 10,
      DrawnQtyTon: null,
      LineCnt: 1,
      CopyCnt: 0,
      LostCnt: 0,
      VerifiedAt: null,
      CouponNo: null,
      BeneficiaryCustName: null,
      OwnerCustCode: null,
    }];
  }
  if (/FROM dbo\.SOHD h WITH \(NOLOCK\)/i.test(text)) {
    if (paperSohdHeadsOverride) return paperSohdHeadsOverride;
    return [{ SOID: 501, DocuNo: 'I69-05555', DocuType: 103, DocuStatus: 'N', AppvFlag: 'W', HasApproval: 0 }];
  }
  if (/FROM dbo\.WFCoupon c/i.test(text)) {
    return paperCouponsOverride;
  }
  if (/FROM dbo\.WFRedemtionDT rd/i.test(text)) {
    return paperCutsOverride;
  }
  if (/SELECT t\.\*, u\.DisplayName AS CreatedByName/i.test(text)) {
    return tripsFixture;
  }
  if (/FROM wf\.v_TripMember m/i.test(text)) {
    return tripMembersFixture;
  }
  if (/FROM wf\.SalesOrderLine l\s+JOIN wf\.SalesOrder o/i.test(text)) {
    return [];
  }
  if (/FROM wf\.SalesOrderExt e\s+JOIN dbo\.SODT d/i.test(text)) {
    return tripLinesFixture;
  }
  if (/FROM wf\.SalesOrder so WITH \(NOLOCK\)\s+LEFT JOIN dbo\.EMCust cu/i.test(text)) {
    return standaloneDraftsFixture;
  }
  if (/FROM dbo\.SOHD hd WITH \(NOLOCK\)\s+LEFT JOIN wf\.SalesOrderExt ext/i.test(text)) {
    return standaloneNativeFixture;
  }
  if (/FROM wf\.SalesOrderLine l WITH \(NOLOCK\)/i.test(text)) {
    return standaloneDraftLinesFixture;
  }
  if (/FROM dbo\.SODT d WITH \(NOLOCK\)/i.test(text)) {
    return standaloneNativeLinesFixture;
  }
  return [];
}, { activeUserIds: h.TEST_USERS });

const { nativeStatusSql } = require('../services/native-status');

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/papertrail', '../../routes/papertrail'],
    ['/api/trips', '../../routes/trips'],
  ]);
});
test.after(async () => { await app.close(); });

test.beforeEach(() => {
  tripsFixture = [];
  tripMembersFixture = [];
  tripLinesFixture = [];
  standaloneDraftsFixture = [];
  standaloneNativeFixture = [];
  standaloneDraftLinesFixture = [];
  standaloneNativeLinesFixture = [];
  paperBoardRowsOverride = null;
  paperSohdHeadsOverride = null;
  paperCouponsOverride = [];
  paperCutsOverride = [];
  db.calls.length = 0;
});

test('nativeStatusSql keeps a 103 without AI in PENDING_APPROVAL and routes 104 to PICKING', () => {
  const sqlExpr = nativeStatusSql('hd', 'ext');
  assert.match(sqlExpr, /PENDING_APPROVAL/);
  assert.match(sqlExpr, /AppvFlag/);
  assert.match(sqlExpr, /AppvDocuNo/);
  assert.match(sqlExpr, /ELSE 'CONFIRMED'/);
  assert.match(sqlExpr, /WHEN hd\.PkgStatus = 'Y' OR hd\.DocuType = 104 THEN 'PICKING'/);
  assert.doesNotMatch(sqlExpr, /WHEN hd\.DocuType = 104 THEN 'IMPORTED'/);
});

test('GET /api/papertrail/board merges 103 stages into CONFIRMED column', async () => {
  const res = await app.call('GET', '/api/papertrail/board?fresh=1', { user: { sub: 12, role: 'ADMIN' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.stages.includes('PENDING_APPROVAL'), false);
  assert.deepEqual(res.body.stages, ['DRAFT', 'CONFIRMED', 'PICKING', 'LOADED', 'SHIPPED', 'IMPORTED']);
  assert.equal(res.body.board.CONFIRMED.length, 1);
  assert.equal(res.body.board.CONFIRMED[0].docStage.code, 'BOOKING_WAITING_APPROVAL');
});

test('GET /api/trips/board without includeStandalone103 keeps existing empty response when 0 trips', async () => {
  const res = await app.call('GET', '/api/trips/board', { user: { sub: 12, role: 'ADMIN' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data, []);
  assert.equal(db.calls.some(c => /WHERE so\.TripId IS NULL/i.test(c.text)), false);
});

test('GET /api/trips/board?includeStandalone103=1 returns trips with totalAmt plus standalone draft/native 103 cards', async () => {
  tripsFixture = [{
    TripId: 10,
    TripCode: 'T6911-0001',
    TransRegistration: '81-5728',
    DriverName: null,
    Status: 'CONFIRMED',
    PickupDueDate: new Date('2026-11-28T00:00:00Z'),
    TruckCapacityTon: 32,
    TolerancePct: 5,
    PreSlingRequired: false,
    TripRemark: null,
    CreatedByName: 'Sales A',
    CreatedAt: new Date('2026-11-27T02:00:00Z'),
  }];
  tripMembersFixture = [{
    TripId: 10,
    MemberKind: 'CONFIRMED',
    MemberId: '501',
    SOID: 501,
    DocuNo: 'I69-05516',
    DocuDate: new Date('2026-11-27T00:00:00Z'),
    DocuType: 103,
    SoPrefix: 'I',
    CustId: '1086',
    CustCode: '0340001',
    CustName: 'บริษัท ทดสอบ',
    Status: 'PENDING_APPROVAL',
  }];
  tripLinesFixture = [{
    TripId: 10,
    MemberKind: 'CONFIRMED',
    MemberId: '501',
    ListNo: 1,
    GoodCode: 'G01',
    GoodName: '15-15-15',
    QtyTon: 10,
    QtyBag: 200,
    PricePerTon: 15000,
    NetPricePerTon: 15000,
    LineAmount: 150000,
    IsGiveaway: false,
  }];
  standaloneNativeFixture = [{
    MemberId: '601',
    MemberKind: 'CONFIRMED',
    DocuNo: 'I69-05520',
    DocuDate: new Date('2026-11-27T00:00:00Z'),
    DocuType: 103,
    CreatedAt: new Date('2026-11-27T05:00:00Z'),
    SoPrefix: 'I',
    CustId: '1087',
    CustCode: '0340002',
    CustName: 'ลูกค้านอกทริป',
    Status: 'CONFIRMED',
    DeliveryDate: null,
    PickupDueDate: new Date('2026-11-29T00:00:00Z'),
    TruckPlate: '70-9999',
    PreSlingRequired: false,
    NoTruckRequired: false,
    SalesUserId: 12,
    SOID: 601,
  }];
  standaloneNativeLinesFixture = [{
    MemberKind: 'CONFIRMED',
    MemberId: '601',
    ListNo: 1,
    GoodCode: 'G02',
    GoodName: '46-0-0',
    QtyTon: 5,
    QtyBag: 100,
    PricePerTon: 12000,
    NetPricePerTon: 12000,
    LineAmount: 60000,
    IsGiveaway: false,
  }];

  const res = await app.call('GET', '/api/trips/board?includeStandalone103=1', { user: { sub: 12, role: 'ADMIN' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.length, 2);

  const realTrip = res.body.data[0];
  assert.equal(realTrip.tripCode, 'T6911-0001');
  assert.equal(realTrip.isStandalone, false);
  assert.equal(realTrip.totalAmt, 150000);
  assert.equal(realTrip.customers[0].bookings[0].status, 'PENDING_APPROVAL');
  assert.equal(realTrip.customers[0].bookings[0].totalAmt, 150000);

  const standaloneCard = res.body.data[1];
  assert.equal(standaloneCard.isStandalone, true);
  assert.equal(standaloneCard.status, 'CONFIRMED');
  assert.equal(standaloneCard.transRegistration, '70-9999');
  assert.equal(standaloneCard.totalAmt, 60000);
  assert.equal(standaloneCard.capacity.plannedTon, 5);
  assert.equal(standaloneCard.customers[0].bookings[0].docuNo, 'I69-05520');
});

test('GET /api/papertrail/board reconciles 104/116/107 docStage into PICKING, SHIPPED, IMPORTED without duplicates', async () => {
  paperBoardRowsOverride = [
    { Id: '701', WfRef: 'I69-09001', ImportedDocuNo: 'I69-09001', Status: 'PICKING', DocuType: 104, TotalQtyTon: 10, LineCnt: 1, CreatedAt: new Date('2026-11-27T01:00:00Z'), DocuDate: new Date('2026-11-27T00:00:00Z'), TripId: 21 },
    { Id: '702', WfRef: 'I69-09002', ImportedDocuNo: 'I69-09002', Status: 'PICKING', DocuType: 104, TotalQtyTon: 10, LineCnt: 1, CreatedAt: new Date('2026-11-27T02:00:00Z'), DocuDate: new Date('2026-11-27T00:00:00Z'), TripId: 22 },
    { Id: '703', WfRef: 'I69-09003', ImportedDocuNo: 'I69-09003', Status: 'SHIPPED', DocuType: 104, TotalQtyTon: 10, LineCnt: 1, CreatedAt: new Date('2026-11-27T03:00:00Z'), DocuDate: new Date('2026-11-27T00:00:00Z'), TripId: 23 },
  ];
  paperSohdHeadsOverride = [
    { SOID: 701, DocuNo: 'I69-09001', DocuType: 104, DocuStatus: 'Y', AppvFlag: 'Y', HasApproval: 1 },
    { SOID: 702, DocuNo: 'I69-09002', DocuType: 104, DocuStatus: 'Y', AppvFlag: 'Y', HasApproval: 1 },
    { SOID: 703, DocuNo: 'I69-09003', DocuType: 104, DocuStatus: 'Y', AppvFlag: 'Y', HasApproval: 1 },
  ];
  paperCouponsOverride = [
    { CouponID: 9001, DocuID: 701, GoodQty: 10, RemaQty: 10 },
    { CouponID: 9002, DocuID: 702, GoodQty: 10, RemaQty: 0 },
    { CouponID: 9003, DocuID: 703, GoodQty: 10, RemaQty: 0 },
  ];
  paperCutsOverride = [
    { CouponID: 9002, PostInv: 'N', SOInvID: null, SOListNo: null, CutQty: 10, HasOutsideWindow: 0, InvoiceOrderId: null, InvoiceQty: null, InvoiceBook: null },
    { CouponID: 9003, PostInv: 'Y', SOInvID: 801, SOListNo: 1, CutQty: 10, HasOutsideWindow: 0, InvoiceOrderId: 703, InvoiceQty: 10, InvoiceBook: 'J' },
  ];

  const res = await app.call('GET', '/api/papertrail/board?fresh=1', { user: { sub: 12, role: 'ADMIN' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.board.PICKING.map(c => c.id), ['701']);
  assert.deepEqual(res.body.board.SHIPPED.map(c => c.id), ['702']);
  assert.deepEqual(res.body.board.IMPORTED.map(c => c.id), ['703']);
  assert.equal(res.body.board.PICKING[0].docStage.code, 'TICKET_ISSUED');
  assert.equal(res.body.board.SHIPPED[0].docStage.code, 'CUT_WAITING_INVOICE');
  assert.equal(res.body.board.IMPORTED[0].docStage.code, 'INVOICED');
});
