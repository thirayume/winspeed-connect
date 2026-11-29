'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');
const {
  enrichNativeOrdersWithBookingPlateAndWghd,
  reconcileStatusWithWghd,
} = require('../services/native-plate-and-wghd');
const { sql } = require('../db');

test('104 delivery inherits plate from linked 103 booking and WGHD Option 2A advances status automatically', async () => {
  const dataWindow = { businessDate: '2026-11-01', utcInstant: '2026-10-31T17:00:00Z' };
  const rows = [
    // Case 1: 104 blank plate + 103 has plate + WGHD Status=2 (weighed in) -> LOADED
    {
      id: '901104',
      docuType: 104,
      importedDocuNo: 'I69-09001',
      status: 'PICKING',
      truckPlate: '',
      docStage: { code: 'TICKET_ISSUED', docType: 104 },
    },
    // Case 2: 104 blank plate + 103 blank plate + WGHD Status=3 + CarNo -> SHIPPED & WGHD plate fallback on PaperTrail
    {
      id: '901105',
      docuType: 104,
      importedDocuNo: 'I69-09002',
      status: 'PICKING',
      truckPlate: '',
      docStage: { code: 'TICKET_ISSUED', docType: 104 },
    },
    // Case 3: 104 already invoiced (107) stays IMPORTED even with WGHD Status=3
    {
      id: '901106',
      docuType: 104,
      importedDocuNo: 'I69-09003',
      status: 'PICKING',
      truckPlate: '',
      docStage: { code: 'INVOICED', docType: 107 },
    },
    // Case 4: Ambiguous booking match never guesses plate or WGHD status
    {
      id: '901107',
      docuType: 104,
      importedDocuNo: 'I69-09004',
      status: 'PICKING',
      truckPlate: '',
      docStage: { code: 'TICKET_ISSUED', docType: 104 },
    },
  ];

  const stubQuery = async () => ({
    recordset: [
      {
        RequestedSOID: 901104,
        RequestedDocuType: 104,
        BookingSOID: 800103,
        BookingPlate: '80-1234',
        WeighId: 501,
        WghdStatus: '2',
        WghdPlate: '80-1234',
        MoveBill: '6906001',
      },
      {
        RequestedSOID: 901105,
        RequestedDocuType: 104,
        BookingSOID: 800104,
        BookingPlate: '',
        WeighId: 502,
        WghdStatus: '3',
        WghdPlate: '70-6771/83-2303',
        MoveBill: '6906023',
      },
      {
        RequestedSOID: 901106,
        RequestedDocuType: 104,
        BookingSOID: 800105,
        BookingPlate: '81-9999',
        WeighId: 503,
        WghdStatus: '3',
        WghdPlate: '81-9999',
        MoveBill: '6906030',
      },
      {
        RequestedSOID: 901107,
        RequestedDocuType: 104,
        BookingSOID: 800106,
        BookingPlate: '82-1111',
        WeighId: 504,
        WghdStatus: '3',
        WghdPlate: '82-1111',
        MoveBill: '6906040',
      },
      {
        RequestedSOID: 901107,
        RequestedDocuType: 104,
        BookingSOID: 800107,
        BookingPlate: '82-2222',
        WeighId: 505,
        WghdStatus: '3',
        WghdPlate: '82-2222',
        MoveBill: '6906041',
      },
    ],
  });

  // Sale Portal mode (allowWghdPlateFallback: false)
  const portalRows = rows.map(r => ({ ...r }));
  await enrichNativeOrdersWithBookingPlateAndWghd(portalRows, {
    query: stubQuery,
    sql,
    dataWindow,
    allowWghdPlateFallback: false,
  });
  for (const r of portalRows) {
    r.status = reconcileStatusWithWghd(r.status, r.docStage, r.wghd);
  }
  assert.equal(portalRows[0].truckPlate, '80-1234');
  assert.equal(portalRows[0].truckPlateSource, 'BOOKING_103');
  assert.equal(portalRows[0].status, 'LOADED');
  assert.equal(portalRows[0].wghdStatus, 2);

  // Sale Portal keeps unassigned 104 blank when only WGHD has CarNo so Sales can confirm it
  assert.equal(portalRows[1].truckPlate, '');
  assert.equal(portalRows[1].status, 'SHIPPED');

  // PaperTrail mode (allowWghdPlateFallback: true) fills real WGHD plate on unassigned card
  const boardRows = rows.map(r => ({ ...r }));
  await enrichNativeOrdersWithBookingPlateAndWghd(boardRows, {
    query: stubQuery,
    sql,
    dataWindow,
    allowWghdPlateFallback: true,
  });
  for (const r of boardRows) {
    r.status = reconcileStatusWithWghd(r.status, r.docStage, r.wghd);
  }
  assert.equal(boardRows[1].truckPlate, '70-6771/83-2303');
  assert.equal(boardRows[1].truckPlateSource, 'WGHD');
  assert.equal(boardRows[1].status, 'SHIPPED');
  assert.equal(boardRows[1].wghdMoveBill, '6906023');

  // Terminal 107 stays IMPORTED
  assert.equal(boardRows[2].status, 'IMPORTED');
  assert.equal(boardRows[2].truckPlate, '81-9999');

  // Ambiguous link never guesses
  assert.equal(boardRows[3].truckPlate, '');
  assert.equal(boardRows[3].status, 'PICKING');
});

let routeStubMode = 'confirm';
const sharedDbCalls = [];
const sharedDb = h.installDbStub(({ kind, text, inputs }) => {
  sharedDbCalls.push({ kind, text, inputs });
  if (text.includes('WHERE CustID=@scopeCustomerId')) {
    return [{ CustID: 12002, CustCode: 'C12002' }];
  }
  if (text.includes('WHERE c.CustID=@visibilityCustId')) {
    return [{ ok: 1 }];
  }
  if (routeStubMode === 'detail') {
    if (/FROM wf\.v_AllSalesOrders WHERE CAST\(Id AS INT\) = @id/.test(text)) {
      return [{
        Id: '283019',
        WfRef: 'I69-05509',
        Status: 'PENDING_APPROVAL',
        SalesUserId: 43,
        CustId: '12002',
        TruckPlate: 'สพ84-8622',
        ImportedDocuNo: 'I69-05509',
        CreatedAt: '2026-11-25T00:00:00Z',
      }];
    }
    if (/AS NativeDocuType/.test(text)) {
      return [{ NativeDocuDate: '2026-11-25', NativeDocuType: 103, CustCode: 'C12002', SalesName: 'Sales User' }];
    }
    if (/FROM dbo\.SOHD h WITH \(NOLOCK\)/.test(text)) {
      return [{ SOID: 283019, DocuNo: 'I69-05509', DocuType: 103, DocuStatus: 'N', AppvFlag: 'W', HasApproval: 0 }];
    }
    if (/FROM Requested r/.test(text)) {
      return [{
        RequestedSOID: 283019,
        RequestedDocuType: 103,
        BookingSOID: 283019,
        BookingPlate: 'สพ84-8622',
        WeighId: 8801,
        WghdStatus: '3',
        WghdPlate: 'สพ84-8622',
        MoveBill: '6906075',
        WghdLastAt: '2026-11-25 13:31:00',
      }];
    }
    return [];
  }

  if (/SELECT TOP 1 CAST\(EmpID AS VARCHAR\(20\)\) AS EmpID FROM dbo\.SOHD/.test(text)) {
    return [{ EmpID: '4301' }];
  }
  if (/FROM wf\.v_AllSalesOrders WHERE CAST\(Id AS INT\) = @id/.test(text)) {
    return [{
      Id: '901104',
      WfRef: 'I69-09002',
      Status: 'SHIPPED',
      SalesUserId: 43,
      CustId: '12002',
      ImportedDocuNo: 'I69-09002',
      CreatedAt: '2026-11-28T01:00:00Z',
    }];
  }
  if (/SELECT TOP 1 SOID, DocuType, RTRIM\(DocuNo\)/.test(text)) {
    return [{
      SOID: 901104,
      DocuType: 104,
      DocuNo: 'I69-09002',
      AiNo: '',
      RefNo: 'AI69-00010',
      CustID: 12002,
      BrchID: 1,
    }];
  }
  if (/WHERE object_id = OBJECT_ID\('wf\.SalesOrder'\) AND name = 'ReservedSOID'/.test(text)) {
    return [{ 1: 1 }];
  }
  if (/SELECT TOP 1 TripId FROM wf\.SalesOrderExt/.test(text)) {
    return [{ TripId: 77 }];
  }
  return [];
}, { activeUserIds: h.TEST_USERS });

test('POST /api/so/:id/confirm-wghd-plate updates WinSpeed SOHD and wf.SalesTrip safely', async () => {
  routeStubMode = 'confirm';
  sharedDbCalls.length = 0;
  const app = await h.startApp([['/api/so', '../../routes/so']]);
  try {
    const res = await app.call('POST', '/api/so/901104/confirm-wghd-plate', {
      user: { sub: 43, role: 'SALES' },
      body: { actualPlate: '70-6771/83-2303' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.truckPlate, '70-6771/83-2303');
    assert.ok(sharedDb.calls.some(c => /UPDATE wf\.SalesTrip SET TransRegistration = @plate/.test(c.text)));
    assert.ok(!sharedDb.calls.some(c => /UPDATE wf\.Trip\b/.test(c.text)));
  } finally {
    await app.close();
  }
});

test('GET /api/so/:id reconciles 103 booking with WGHD Status=3 to SHIPPED and exposes scale metadata', async () => {
  routeStubMode = 'detail';
  const app = await h.startApp([['/api/so', '../../routes/so']]);
  try {
    const res = await app.call('GET', '/api/so/283019', { user: { sub: 43, role: 'ADMIN' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, 'SHIPPED');
    assert.equal(res.body.wghdStatus, 3);
    assert.equal(res.body.wghdMoveBill, '6906075');
    assert.equal(res.body.wghdLastAt, '2026-11-25 13:31:00');
  } finally {
    routeStubMode = 'confirm';
    await app.close();
  }
});
