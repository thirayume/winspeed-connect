'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let tripsFixture = [];
let tripMembersFixture = [];
let tripLinesFixture = [];
let tripWeighFixture = [];
let tripHoldFixture = [];
let standaloneNativeFixture = [];
let standaloneNativeLinesFixture = [];
let standaloneWeighFixture = [];
let standaloneHoldFixture = [];
let weighingRowsFixture = [];

const db = h.installDbStub(({ text }) => {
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
  if (/JOIN dbo\.WGHD w/i.test(text)) {
    return tripWeighFixture;
  }
  if (/FROM wf\.EditRequest r\b/i.test(text) && /r\.TripId IN/i.test(text)) {
    return tripHoldFixture;
  }
  if (/FROM dbo\.SOHD hd WITH \(NOLOCK\)\s+LEFT JOIN wf\.SalesOrderExt ext/i.test(text)) {
    return standaloneNativeFixture;
  }
  if (/FROM dbo\.SODT d WITH \(NOLOCK\)/i.test(text)) {
    return standaloneNativeLinesFixture;
  }
  if (/FROM dbo\.WGHD w WITH \(NOLOCK\)\s+WHERE w\.SPID IN/i.test(text)) {
    return standaloneWeighFixture;
  }
  if (/FROM wf\.EditRequest r WITH \(NOLOCK\)\s+LEFT JOIN wf\.EditReason rs/i.test(text)) {
    return standaloneHoldFixture;
  }
  if (/FROM BookingLinks l\s+LEFT JOIN dbo\.WGHD h/i.test(text)) {
    return weighingRowsFixture;
  }
  if (/FROM dbo\.WGHD h/i.test(text)) {
    return weighingRowsFixture;
  }
  return [];
}, { activeUserIds: h.TEST_USERS });

const { MENUS, capabilitiesFor } = require('../services/role-capabilities');

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/trips', '../../routes/trips'],
    ['/api/weighing', '../../routes/weighing'],
  ]);
});
test.after(async () => { await app.close(); });

test.beforeEach(() => {
  tripsFixture = [];
  tripMembersFixture = [];
  tripLinesFixture = [];
  tripWeighFixture = [];
  tripHoldFixture = [];
  standaloneNativeFixture = [];
  standaloneNativeLinesFixture = [];
  standaloneWeighFixture = [];
  standaloneHoldFixture = [];
  weighingRowsFixture = [];
  db.calls.length = 0;
});

test('Role capabilities consolidate trip-board and scale-reports into store and expose papertrail to all roles', () => {
  assert.equal('trip-board' in MENUS, false);
  assert.equal('scale-reports' in MENUS, false);
  for (const r of ['SALES', 'COUNTER_SALES', 'WAREHOUSE', 'WEIGHBRIDGE', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN']) {
    assert.ok(MENUS.store.includes(r), `${r} should access store hub`);
  }
  assert.ok(MENUS.papertrail.includes('SALES'), 'SALES should see Paper Trail in overview');
  assert.ok(MENUS.papertrail.includes('APPROVER'), 'APPROVER should see Paper Trail in overview');
  assert.ok(!capabilitiesFor('WEIGHBRIDGE').actions.includes('trip.view'));
  assert.ok(capabilitiesFor('WEIGHBRIDGE').menus.includes('store'));
});

test('GET /api/trips/board?warehouseQueue=1 excludes drafts, empty 0-bill trips, and WGHD SHIPPED cards while keeping active 104 PICKING/LOADED and standalone holds', async () => {
  tripsFixture = [
    {
      TripId: 11,
      TripCode: 'T6911-0002',
      TransRegistration: 'ยังไม่ระบุ',
      Status: 'CONFIRMED',
      PickupDueDate: new Date('2026-11-28T00:00:00Z'),
      TruckCapacityTon: 30,
      TolerancePct: 5,
      PreSlingRequired: false,
      CreatedAt: new Date('2026-11-27T01:00:00Z'),
    },
    {
      TripId: 12,
      TripCode: 'T6911-0001',
      TransRegistration: '81-5728',
      Status: 'CONFIRMED',
      PickupDueDate: new Date('2026-11-27T00:00:00Z'),
      TruckCapacityTon: 32,
      TolerancePct: 5,
      PreSlingRequired: false,
      CreatedAt: new Date('2026-11-27T02:00:00Z'),
    },
    {
      TripId: 13,
      TripCode: 'T6911-0009',
      TransRegistration: '81-9999',
      Status: 'CONFIRMED',
      PickupDueDate: new Date('2026-11-27T00:00:00Z'),
      TruckCapacityTon: 32,
      TolerancePct: 5,
      PreSlingRequired: false,
      CreatedAt: new Date('2026-11-27T03:00:00Z'),
    },
  ];
  // Trip 11 has 0 members -> excluded; Trip 12 has PICKING 104 booking -> kept; Trip 13 is SHIPPED (WGHD status 3) -> excluded
  tripMembersFixture = [
    {
      TripId: 12,
      MemberKind: 'CONFIRMED',
      MemberId: '701',
      SOID: 701,
      DocuNo: 'I69-05516',
      DocuDate: new Date('2026-11-27T00:00:00Z'),
      DocuType: 103,
      SoPrefix: 'I',
      CustId: '1086',
      CustCode: '0340001',
      CustName: 'โรงสีกิ่งแก้ว',
      Status: 'CONFIRMED',
      PkgStatus: 'Y',
      AiNo: 'AI69-01001',
      DeliverySOID: 9701,
      DeliveryNo: 'DL69-01001',
      IsLoaded: 0,
    },
    {
      TripId: 13,
      MemberKind: 'CONFIRMED',
      MemberId: '702',
      SOID: 702,
      DocuNo: 'I69-05517',
      DocuDate: new Date('2026-11-27T00:00:00Z'),
      DocuType: 103,
      SoPrefix: 'I',
      CustId: '1087',
      CustCode: '0340002',
      CustName: 'ลูกค้าชั่งออกแล้ว',
      Status: 'CONFIRMED',
      PkgStatus: 'Y',
      AiNo: 'AI69-01002',
      DeliverySOID: 9702,
      DeliveryNo: 'DL69-01002',
      IsLoaded: 1,
    },
  ];
  tripLinesFixture = [
    { TripId: 12, MemberKind: 'CONFIRMED', MemberId: '701', ListNo: 1, GoodId: 111, GoodCode: '15-15-15', GoodName: 'ปุ๋ย 15-15-15', QtyTon: 25, QtyBag: 500, PricePerTon: 16000, LineAmount: 400000, IsGiveaway: 0 },
    { TripId: 13, MemberKind: 'CONFIRMED', MemberId: '702', ListNo: 1, GoodId: 112, GoodCode: '46-0-0', GoodName: 'ยูเรีย', QtyTon: 15, QtyBag: 300, PricePerTon: 15000, LineAmount: 225000, IsGiveaway: 0 },
  ];
  tripWeighFixture = [
    { TripId: 13, MemberId: '702', Id: 5001, CarNo: '81-9999', DateReg: '2026-11-27', Status: '3', WGType: 'SO', WindowEligible: 1, WeightIn: 10000, WeightOut: 25000, WeightNet: 15000, TONNet: 15 },
  ];
  // Standalone unscheduled 103 with HOLD edit request on linked 104 SOID
  standaloneNativeFixture = [
    {
      MemberId: '801',
      MemberKind: 'CONFIRMED',
      DocuNo: 'I69-05599',
      DocuDate: new Date('2026-11-27T00:00:00Z'),
      DocuType: 103,
      CreatedAt: new Date('2026-11-27T04:00:00Z'),
      SoPrefix: 'I',
      CustId: '1090',
      CustCode: '0340090',
      CustName: 'ลูกค้านอกทริปไม่ระบุวันนัด',
      Status: 'CONFIRMED',
      DeliveryDate: null,
      PickupDueDate: null,
      TruckPlate: '70-8888',
      PreSlingRequired: false,
      NoTruckRequired: false,
      SalesUserId: 12,
      SOID: 801,
      PkgStatus: 'Y',
      AiNo: 'AI69-01099',
      DeliverySOID: 9801,
      DeliveryNo: 'DL69-01099',
      IsLoaded: 0,
    },
  ];
  standaloneNativeLinesFixture = [
    { MemberKind: 'CONFIRMED', MemberId: '801', ListNo: 1, GoodId: 113, GoodCode: '21-0-0', GoodName: 'แอมโมเนียม', QtyTon: 10, QtyBag: 200, PricePerTon: 12000, LineAmount: 120000, IsGiveaway: 0 },
  ];
  standaloneHoldFixture = [
    { Id: 901, MemberId: '9801', TripId: null, StageAtRequest: 'PICKING', RequestType: 'CANCEL', ReasonCode: 'CANCEL_ORDER', ReasonDetail: 'ลูกค้าขอยกเลิก', HoldTruck: 1, RequestedAt: new Date('2026-11-27T05:00:00Z'), ReasonText: 'ยกเลิกคำสั่งซื้อ', RequestedByName: 'Sales X' },
  ];

  const res = await app.call('GET', '/api/trips/board?warehouseQueue=1', { user: { sub: 12, role: 'WAREHOUSE' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));

  // Draft trips excluded in SQL and draft standalone skipped
  const tripSql = db.calls.find(c => /SELECT t\.\*, u\.DisplayName AS CreatedByName/i.test(c.text));
  assert.match(tripSql.text, /t\.Status <> 'DRAFT'/);
  assert.equal(db.calls.some(c => /FROM wf\.SalesOrder so WITH \(NOLOCK\)/i.test(c.text)), false);
  assert.equal(db.calls.some(c => /\bext\.TruckTypeId\b/i.test(c.text)), false, 'must not reference non-existent ext.TruckTypeId');

  // Only Trip 12 (scheduled PICKING) and Standalone 801 (unscheduled PICKING+HOLD) remain
  assert.equal(res.body.data.length, 2);
  const scheduled = res.body.data.find(r => !r.isStandalone);
  assert.ok(scheduled);
  assert.equal(scheduled.tripCode, 'T6911-0001');
  assert.equal(String(scheduled.pickupDueDate).slice(0, 10), '2026-11-27');
  assert.equal(scheduled.customers[0].bookings[0].workflowStatus, 'PICKING');
  assert.equal(scheduled.customers[0].bookings[0].deliveryNo, 'DL69-01001');
  assert.equal(scheduled.customers[0].bookings[0].aiNo, 'AI69-01001');

  const unscheduled = res.body.data.find(r => r.isStandalone);
  assert.ok(unscheduled);
  assert.equal(unscheduled.pickupDueDate, null);
  assert.equal(unscheduled.hold.held, true);
  assert.equal(unscheduled.hold.pendingCount, 1);
  assert.equal(unscheduled.customers[0].bookings[0].pendingRequests.length, 1);
  assert.equal(unscheduled.customers[0].bookings[0].pendingRequests[0].requestType, 'CANCEL');
});

test('GET /api/weighing/tickets and /by-so validate status and pass parameterized status + search + DateIn/DateOut', async () => {
  const bad = await app.call('GET', '/api/weighing/tickets?status=9', { user: { sub: 12, role: 'WEIGHBRIDGE' } });
  assert.equal(bad.status, 400);

  weighingRowsFixture = [{ Id: 1, Status: '3', StatusText: 'ชั่งออกแล้ว', Plate: '81-5728', DateIn: '2026-11-26 08:10', DateOut: '2026-11-26 09:05' }];

  const tRes = await app.call('GET', '/api/weighing/tickets?from=2026-11-01&to=2026-11-28&status=3&search=81-5728', { user: { sub: 12, role: 'WEIGHBRIDGE' } });
  assert.equal(tRes.status, 200);
  const tSql = db.calls.find(c => /FROM dbo\.WGHD h/i.test(c.text));
  assert.ok(tSql);
  assert.match(tSql.text, /h\.Status = @wgStatus/);
  assert.match(tSql.text, /h\.CarNo LIKE @wgSearch/);
  assert.equal(tSql.inputs.wgStatus?.value ?? tSql.inputs.wgStatus, '3');
  assert.equal(tSql.inputs.wgSearch?.value ?? tSql.inputs.wgSearch, '%81-5728%');

  db.calls.length = 0;
  const sRes = await app.call('GET', '/api/weighing/by-so?from=2026-11-01&to=2026-11-28&status=3&search=I69-05516', { user: { sub: 12, role: 'WAREHOUSE' } });
  assert.equal(sRes.status, 200);
  const sSql = db.calls.find(c => /h\.Id AS WeighId/i.test(c.text));
  assert.ok(sSql);
  assert.match(sSql.text, /h\.DateIn/);
  assert.match(sSql.text, /h\.DateOut/);
  assert.match(sSql.text, /h\.Status = @wgStatus/);
  assert.match(sSql.text, /bk\.DocuNo LIKE @wgSearch/);
});

test('GET /api/weighing/sales-links resolves WGHD via 103 and exposes an ambiguous or multi-vehicle result without choosing a plate', async () => {
  weighingRowsFixture = [
    { RequestedSOID: 701, RequestedDocuType: 103, BookingSOID: 701, WeighId: 91, Status: '3', StatusText: 'ชั่งออกแล้ว', Plate: 'นว 71-2302/3', MoveBill: '6906106', DateReg: '2026-11-25 16:07', DateIn: '2026-11-25 16:10', DateOut: '2026-11-25 16:44', WeightNet: 15080, TotalTon: 15 },
    { RequestedSOID: 702, RequestedDocuType: 104, BookingSOID: 702, WeighId: 92, Status: '3', StatusText: 'ชั่งออกแล้ว', Plate: 'นว 71-2302/3', MoveBill: '6906107', DateReg: '2026-11-25 16:20', DateIn: '2026-11-25 16:23', DateOut: '2026-11-25 16:54', WeightNet: 14950, TotalTon: 15 },
    { RequestedSOID: 702, RequestedDocuType: 104, BookingSOID: 702, WeighId: 93, Status: '1', StatusText: 'รอเข้าชั่ง', Plate: 'กท 10-9999', MoveBill: '6906108', DateReg: '2026-11-26 08:00', DateIn: null, DateOut: null, WeightNet: null, TotalTon: 5 },
    { RequestedSOID: 703, RequestedDocuType: 104, BookingSOID: 703, WeighId: null },
    { RequestedSOID: 704, RequestedDocuType: 104, BookingSOID: 704, WeighId: 94, Status: '3', StatusText: 'ชั่งออกแล้ว', Plate: 'กท 1-1111', MoveBill: '6906109', DateReg: '2026-11-26 09:00', DateIn: null, DateOut: null, WeightNet: 10000, TotalTon: 10 },
    { RequestedSOID: 704, RequestedDocuType: 104, BookingSOID: 705, WeighId: null },
  ];

  const res = await app.call('GET', '/api/weighing/sales-links?documents=701:103,702:104,703:104,704:104', { user: { sub: 12, role: 'WAREHOUSE' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data['701:103'].linkStatus, 'LINKED');
  assert.equal(res.body.data['701:103'].actualPlate, 'นว 71-2302/3');
  assert.equal(res.body.data['701:103'].weighedOutCount, 1);
  assert.equal(res.body.data['702:104'].vehicleStatus, 'MULTIPLE_VEHICLES');
  assert.equal(res.body.data['702:104'].actualPlate, null);
  assert.equal(res.body.data['703:104'].vehicleStatus, 'NO_WEIGHING');
  assert.equal(res.body.data['704:104'].linkStatus, 'AMBIGUOUS');

  const linkSql = db.calls.find(c => /WITH Requested AS/i.test(c.text));
  assert.ok(linkSql, 'uses the typed 103/104 resolver');
  assert.match(linkSql.text, /h\.SPID = l\.BookingSOID/);
  assert.match(linkSql.text, /d\.RefNo = COALESCE\(NULLIF\(RTRIM\(b\.AppvDocuNo\), ''\), b\.DocuNo\)/);
  assert.doesNotMatch(linkSql.text, /d\.DocuNo = b\.DocuNo/);
});
