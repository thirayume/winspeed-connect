'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let currentSo = {
  Id: '289031',
  Status: 'CONFIRMED',
  SalesUserId: 10,
  WfRef: 'I69-05288',
  CustId: '1086',
  ImportedDocuNo: 'I69-05288',
  SoPrefix: 'I',
  TripId: 15,
};
let mockSohdDocuType = 103;
let mockWeighRow = null;
let mockTripStatus = 'CONFIRMED';

const capturedQueries = [];

const db = h.installDbStub(({ text, inputs }) => {
  capturedQueries.push({ text, inputs });

  if (/AS LockResult/i.test(text)) return [{ LockResult: 0 }];
  if (/SELECT 1 AS ok FROM wf\.SalesTrip/i.test(text)) return [{ ok: 1 }];
  if (/SELECT \* FROM wf\.SalesTrip WITH \(UPDLOCK,HOLDLOCK\) WHERE TripId=@id/i.test(text)) {
    return [{
      TripId: 15,
      TripCode: 'TRIP-15',
      Status: mockTripStatus,
      DocumentRevision: 3,
      CreatedBy: 10,
      TransRegistration: 'OLD-1',
      DriverName: null,
      TruckCapacityTon: 30,
      TruckTypeId: null,
      PickupDueDate: new Date('2026-11-28T00:00:00Z'),
      TripRemark: null,
      PreSlingRequired: false,
    }];
  }
  if (/FROM wf\.SalesOrder WITH \(UPDLOCK, HOLDLOCK\)\s*WHERE TripId = @id/i.test(text)) {
    return [];
  }
  if (/FROM wf\.SalesOrderExt e WITH \(UPDLOCK, HOLDLOCK\)/i.test(text)) {
    return [{
      SOID: '289031',
      NoTruckRequired: 0,
      SoPrefix: 'I',
      DocuType: mockSohdDocuType,
      DocuStatus: 'N',
      TruckPlate: 'OLD-1',
    }];
  }
  if (/SELECT TOP 1 DocuType, DocuStatus FROM dbo\.SOHD/i.test(text)) {
    return [{ DocuType: mockSohdDocuType, DocuStatus: 'N' }];
  }
  if (/FROM dbo\.WGHD w WITH \(NOLOCK\)/i.test(text)) {
    return mockWeighRow ? [mockWeighRow] : [];
  }
  if (/FROM wf\.v_AllSalesOrders WHERE CAST\(Id AS INT\) = @id/i.test(text)) return [currentSo];
  if (/FROM wf\.v_AllSalesOrderLines WHERE/i.test(text)) {
    return [{ SoId: '289031', LineNum: 1, GoodId: 1118, QtyTon: 2, QtyBag: 40, PricePerTon: 18200, IsGiveaway: false }];
  }
  if (/FROM dbo\.EMCust/i.test(text)) return [{ CustID: 1086, CustCode: '0340001' }];
  if (/FROM dbo\.EMSetPriceHD/i.test(text)) return [{ SetPriceID: 1, ListNo: 1, AnnouncedPrice: 18200, PriceSource: 'EMSetPrice' }];
  if (/FROM wf\.SalesTrip t/i.test(text) && /ORDER BY ISNULL\(t\.PickupDueDate, '9999-12-31'\)/i.test(text)) {
    return [];
  }
  if (/WITH Orders AS/i.test(text) && /TripPickupDueDate/i.test(text)) {
    return [{
      Id: '289031',
      WfRef: 'I69-05288',
      CustId: '1086',
      CustCode: '0340001',
      CustName: 'Customer A',
      Status: 'CONFIRMED',
      TruckPlate: '70-1234',
      ControlTicketNo: null,
      ImportedDocuNo: 'I69-05288',
      CreatedAt: new Date('2026-11-27T01:00:00Z'),
      DocuDate: new Date('2026-11-27T00:00:00Z'),
      DeliveryDate: null,
      SalesName: 'Sales',
      DocuType: 103,
      TripId: 15,
      TripCode: 'TRIP-15',
      TripPickupDueDate: new Date('2026-11-29T00:00:00Z'),
      SoPrefix: 'I',
      NoTruckRequired: 0,
      TotalQtyTon: 5,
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
  return [];
}, { activeUserIds: h.TEST_USERS });

const { capabilitiesFor } = require('../services/role-capabilities');

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/so', '../../routes/so'],
    ['/api/trips', '../../routes/trips'],
    ['/api/papertrail', '../../routes/papertrail'],
  ]);
});
test.after(async () => {
  if (app) await app.close();
});

test.beforeEach(() => {
  capturedQueries.length = 0;
  db.calls.length = 0;
  mockSohdDocuType = 103;
  mockWeighRow = null;
  mockTripStatus = 'CONFIRMED';
  currentSo = {
    Id: '289031',
    Status: 'CONFIRMED',
    SalesUserId: 10,
    WfRef: 'I69-05288',
    CustId: '1086',
    ImportedDocuNo: 'I69-05288',
    SoPrefix: 'I',
    TripId: 15,
  };
});

test('Policy 1: so.cancel granted to MANAGER & COUNTER_SALES, trip-board exposed to WAREHOUSE only where allowed', () => {
  assert.ok(capabilitiesFor('MANAGER').actions.includes('so.cancel'));
  assert.ok(capabilitiesFor('COUNTER_SALES').actions.includes('so.cancel'));
  assert.ok(!capabilitiesFor('WAREHOUSE').actions.includes('so.cancel'));
  assert.ok(capabilitiesFor('WAREHOUSE').menus.includes('store'));
  assert.ok(capabilitiesFor('WEIGHBRIDGE').menus.includes('store'), 'WEIGHBRIDGE opens store for WGHD tab');
  assert.ok(!capabilitiesFor('WEIGHBRIDGE').actions.includes('trip.view'), 'WEIGHBRIDGE must stay off warehouse trip queue');
  assert.ok(!capabilitiesFor('APPROVER').menus.includes('store'));
});

test('Policy 1: PUT /api/so/:id allows direct edit of CONFIRMED 103 and blocks once 104 or WGHD exists', async () => {
  const manager = { sub: 10, role: 'MANAGER' };
  const body = {
    soPrefix: 'I',
    custId: '1086',
    custName: 'Customer A',
    truckPlate: '70-9999',
    lines: [{ goodId: '1118', goodName: 'NPK', qtyTon: 3, pricePerTon: 18200, isGiveaway: false }],
  };

  const okRes = await app.call('PUT', '/api/so/289031', { body, user: manager });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.id, '289031');
  const auditCall = capturedQueries.find(q => /SalesOrderAudit/i.test(q.text) && q.inputs?.action === 'UPDATED');
  assert.ok(auditCall);
  assert.equal(auditCall.inputs.fromStatus, 'CONFIRMED');
  assert.equal(auditCall.inputs.toStatus, 'CONFIRMED');

  mockWeighRow = { Id: 99, Status: '1' };
  const weighedRes = await app.call('PUT', '/api/so/289031', { body, user: manager });
  assert.equal(weighedRes.status, 409);
  assert.equal(weighedRes.body.code, 'WINSPEED_WEIGHING_STARTED');

  mockWeighRow = null;
  mockSohdDocuType = 104;
  const doc104Res = await app.call('PUT', '/api/so/289031', { body, user: manager });
  assert.equal(doc104Res.status, 409);
  assert.equal(doc104Res.body.code, 'NOT_EDITABLE_103');
});

test('Policy 1: PUT /api/trips/:id allows editing CONFIRMED 103 trip and blocks when 104 or WGHD exists', async () => {
  const manager = { sub: 10, role: 'MANAGER' };
  const body = {
    expectedRevision: 3,
    transRegistration: 'NEW-888',
    pickupDueDate: '2026-12-01',
    pSling: true,
    loadInOrder: true,
    remark: 'updated confirmed 103 trip',
  };

  const okRes = await app.call('PUT', '/api/trips/15', { body, user: manager });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.pickupDueDate, '2026-12-01');
  const sohdUpdate = capturedQueries.find(q => /UPDATE dbo\.SOHD SET TransRegistration=@plate/i.test(q.text));
  assert.ok(sohdUpdate);
  assert.equal(sohdUpdate.inputs.plate, 'NEW-888');

  mockWeighRow = { Id: 12 };
  const weighBlocked = await app.call('PUT', '/api/trips/15', { body, user: manager });
  assert.equal(weighBlocked.status, 409);

  mockWeighRow = null;
  mockSohdDocuType = 104;
  const doc104Blocked = await app.call('PUT', '/api/trips/15', { body, user: manager });
  assert.equal(doc104Blocked.status, 409);
});

test('Policy 2: GET /api/trips/board filters pickup date range and broadens search to customer/code/bill', async () => {
  const wh = { sub: 2, role: 'WAREHOUSE' };
  const bad = await app.call('GET', '/api/trips/board?dateFrom=27-11-2026', { user: wh });
  assert.equal(bad.status, 400);

  const res = await app.call('GET', '/api/trips/board?status=CONFIRMED&dateFrom=2026-11-27&dateTo=2026-12-05&search=0340001', { user: wh });
  assert.equal(res.status, 200);
  const q = capturedQueries.find(x => /FROM wf\.SalesTrip t/i.test(x.text));
  assert.ok(q);
  assert.match(q.text, /t\.PickupDueDate >= @dateFrom/);
  assert.match(q.text, /t\.PickupDueDate <= @dateTo/);
  assert.match(q.text, /m\.DocuNo LIKE @search OR m\.CustName LIKE @search OR c\.CustCode LIKE @search/);
  assert.match(q.text, /ORDER BY ISNULL\(t\.PickupDueDate, '9999-12-31'\), t\.CreatedAt DESC/);
  assert.equal(q.inputs.dateFrom, '2026-11-27');
  assert.equal(q.inputs.dateTo, '2026-12-05');
});

test('Policy 2: GET /api/papertrail/board exposes tripPickupDueDate, tripCode, custCode and supports date filters', async () => {
  const wh = { sub: 2, role: 'WAREHOUSE' };
  const bad = await app.call('GET', '/api/papertrail/board?pickupFrom=invalid', { user: wh });
  assert.equal(bad.status, 400);

  const res = await app.call('GET', '/api/papertrail/board?pickupFrom=2026-11-27&pickupTo=2026-12-01&fresh=1', { user: wh });
  assert.equal(res.status, 200);
  assert.equal(res.body.board.CONFIRMED.length, 1);
  const card = res.body.board.CONFIRMED[0];
  assert.equal(card.custCode, '0340001');
  assert.equal(card.tripCode, 'TRIP-15');
  assert.ok(card.tripPickupDueDate);
});
