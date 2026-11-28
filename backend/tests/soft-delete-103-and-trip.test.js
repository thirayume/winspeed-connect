'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let bills = {};
let trips = {};
let extTripBySoid = {};
let cancelledReservedSoid = null;

const db = h.installDbStub(({ text, inputs, proc }) => {
  if (/FROM wf\.v_AllSalesOrders WHERE (CAST\(Id AS INT\)|Id) = @id/.test(text)) {
    const row = bills[String(inputs.id)];
    return row ? [row] : [];
  }
  if (/FROM wf\.EditReason\s+WHERE ReasonCode = @code/.test(text)) {
    return [{ ReasonCode: inputs.code, ReasonText: 'ยกเลิกทดสอบ', AppliesTo: 'SO_CANCEL,SO_DELETE', IsActive: 1 }];
  }
  if (/OBJECT_ID\('wf\.sp_SyncDraftNative103'/.test(text)) {
    return [{ HasProcs: 1 }];
  }
  if (proc === 'wf.sp_CancelDraftNative103') {
    return { output: { CancelledSoid: cancelledReservedSoid } };
  }
  if (/SELECT TripId FROM wf\.SalesOrderExt WHERE SOID = @soid/.test(text)) {
    const tid = extTripBySoid[String(inputs.soid)] ?? null;
    return tid ? [{ TripId: tid }] : [];
  }
  if (/SELECT TripId, Status FROM wf\.SalesTrip WITH \(UPDLOCK, HOLDLOCK\) WHERE TripId = @tripLockId/.test(text)) {
    const t = trips[Number(inputs.tripLockId)];
    return t ? [t] : [];
  }
  if (/SELECT COUNT\(\*\) AS Cnt\s+FROM \(/i.test(text) && text.includes('wf.SalesOrder so')) {
    return [{ Cnt: 0 }];
  }
  if (/UPDATE wf\.SalesTrip SET Status = 'DELETED'/.test(text)) {
    const t = trips[Number(inputs.tripDeleteId)];
    if (t) t.Status = 'DELETED';
    return { recordset: [], rowsAffected: [1] };
  }
  if (/SELECT COUNT_BIG\(\*\) AS TotalCount\s+FROM/i.test(text)) {
    return [{ TotalCount: 0 }];
  }
  if (/SELECT \* FROM wf\.SalesTrip st WHERE/.test(text)) {
    return [{ TripId: Number(inputs.id), TripCode: 'T6911-0001', Status: 'DRAFT', CreatedBy: 12 }];
  }
  if (/SELECT Id, EmpId, PositionCode/.test(text)) {
    return [{ Id: inputs.id, EmpId: null, PositionCode: null }];
  }
  return [];
}, { activeUserIds: h.TEST_USERS });

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/so', '../../routes/so'],
    ['/api/trips', '../../routes/trips'],
    ['/api/papertrail', '../../routes/papertrail'],
  ]);
});
test.after(async () => { await app.close(); });

test.beforeEach(() => {
  cancelledReservedSoid = null;
  extTripBySoid = {};
  trips = {
    77: { TripId: 77, Status: 'DRAFT' },
    78: { TripId: 78, Status: 'CONFIRMED' },
    79: { TripId: 79, Status: 'DRAFT' },
    80: { TripId: 80, Status: 'CONFIRMED' },
  };
  bills = {
    '701': { Id: 701, Status: 'DRAFT', SalesUserId: 34, ImportedDocuNo: null, WfRef: 'I69-07010', SoPrefix: 'I', CustId: '1078', TripId: 77 },
    '702': { Id: '702', Status: 'PENDING_APPROVAL', SalesUserId: 34, ImportedDocuNo: 'I69-05515', WfRef: 'I69-05515', SoPrefix: 'I', CustId: '1078', TripId: 78 },
    '703': { Id: 703, Status: 'DRAFT', SalesUserId: 34, ImportedDocuNo: null, WfRef: 'I69-07030', SoPrefix: 'I', CustId: '1078', TripId: 79 },
    '704': { Id: '704', Status: 'CONFIRMED', SalesUserId: 34, ImportedDocuNo: 'I69-05516', WfRef: 'I69-05516', SoPrefix: 'I', CustId: '1078', TripId: null },
  };
  db.calls.length = 0;
});

test('PATCH /api/so/:id/cancel soft-deletes draft + reserved 103 + empty trip', async () => {
  cancelledReservedSoid = 99701;
  const r = await app.call('PATCH', '/api/so/701/cancel', {
    body: { reasonCode: 'SO_CANCELLED', reason: 'ยกเลิกรายการ 103' },
    user: { sub: 12, role: 'ADMIN' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.deleted, true);

  assert.ok(db.calls.some(c => /UPDATE wf\.SalesOrder SET Status='DELETED'/.test(c.text)));
  const mergeExt = db.calls.find(c => /MERGE wf\.SalesOrderExt AS target/i.test(c.text));
  assert.ok(mergeExt && String(mergeExt.inputs.id) === '99701');
  assert.equal(trips[77].Status, 'DELETED');
});

test('PATCH /api/so/:id/cancel on confirmed 103 cancels SOHD, soft-deletes SalesOrderExt, and deletes empty trip', async () => {
  const r = await app.call('PATCH', '/api/so/702/cancel', {
    body: { reasonCode: 'SO_CANCELLED', reason: 'ยกเลิก 103 ยืนยันแล้ว' },
    user: { sub: 12, role: 'ADMIN' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.deleted, true);

  assert.ok(db.calls.some(c => /UPDATE dbo\.SOHD SET DocuStatus='C'/.test(c.text)));
  const mergeExt = db.calls.find(c => /MERGE wf\.SalesOrderExt AS target/i.test(c.text));
  assert.ok(mergeExt && String(mergeExt.inputs.id) === '702');
  assert.equal(trips[78].Status, 'DELETED');
});

test('DELETE /api/so/:id soft-deletes draft instead of hard DELETE and deletes empty trip', async () => {
  const r = await app.call('DELETE', '/api/so/703', {
    body: { reasonCode: 'SO_DELETED', reason: 'ลบใบสั่งจอง 103' },
    user: { sub: 12, role: 'ADMIN' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  assert.ok(db.calls.some(c => /UPDATE wf\.SalesOrder SET Status='DELETED'/.test(c.text)));
  assert.equal(db.calls.some(c => /DELETE FROM wf\.SalesOrder\b/i.test(c.text)), false);
  assert.equal(trips[79].Status, 'DELETED');
});

test('POST /api/so/bulk-cancel-delete resolves TripId from SalesOrderExt, soft-deletes 103, and deletes empty trip', async () => {
  extTripBySoid['704'] = 80;
  const r = await app.call('POST', '/api/so/bulk-cancel-delete', {
    body: { soIds: ['704'], action: 'CANCEL', reasonCode: 'SO_CANCELLED', reasonText: 'ยกเลิกทั้งทริป' },
    user: { sub: 12, role: 'ADMIN' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  assert.ok(db.calls.some(c => /UPDATE dbo\.SOHD SET DocuStatus='C'/.test(c.text)));
  const mergeExt = db.calls.find(c => /MERGE wf\.SalesOrderExt AS target/i.test(c.text));
  assert.ok(mergeExt && String(mergeExt.inputs.id) === '704');
  assert.equal(trips[80].Status, 'DELETED');
});

test('read endpoints exclude CANCELLED/DELETED drafts, cancelled 103s, and dead trips', async () => {
  const user = { sub: 12, role: 'ADMIN' };

  const soRes = await app.call('GET', '/api/so?page=1&limit=20', { user });
  assert.equal(soRes.status, 200);
  const soQuery = db.calls.find(c => /WITH Orders AS/i.test(c.text));
  assert.match(soQuery.text, /WHERE so\.Status <> 'DELETED' AND so\.Status <> 'CANCELLED'/);
  assert.match(soQuery.text, /NOT \(hd\.DocuType = 103 AND ISNULL\(hd\.DocuStatus, ''\) = 'C'\)/);

  db.calls.length = 0;
  const statsRes = await app.call('GET', '/api/so/stats?bust=1', { user });
  assert.equal(statsRes.status, 200);
  const statsQuery = db.calls.find(c => /SELECT Status, COUNT\(\*\) AS Cnt/i.test(c.text));
  assert.match(statsQuery.text, /so\.Status <> 'DELETED' AND so\.Status <> 'CANCELLED'/);
  assert.match(statsQuery.text, /NOT \(hd\.DocuType = 103 AND ISNULL\(hd\.DocuStatus, ''\) = 'C'\)/);

  db.calls.length = 0;
  const tripsRes = await app.call('GET', '/api/trips', { user });
  assert.equal(tripsRes.status, 200);
  const tripsQuery = db.calls.find(c => /FROM wf\.SalesTrip t/.test(c.text));
  assert.match(tripsQuery.text, /t\.Status NOT IN \('DELETED', 'CANCELLED'\)/);
  assert.match(tripsQuery.text, /so_act\.Status NOT IN \('CANCELLED', 'DELETED'\)/);
  assert.match(tripsQuery.text, /NOT \(hd_act\.DocuType = 103 AND ISNULL\(hd_act\.DocuStatus, ''\) = 'C'\)/);

  db.calls.length = 0;
  const boardRes = await app.call('GET', '/api/trips/board', { user });
  assert.equal(boardRes.status, 200);
  const boardQuery = db.calls.find(c => /FROM wf\.SalesTrip t/.test(c.text));
  assert.match(boardQuery.text, /t\.Status NOT IN \('DELETED', 'CANCELLED'\)/);
  assert.match(boardQuery.text, /NOT \(hd_act\.DocuType = 103 AND ISNULL\(hd_act\.DocuStatus, ''\) = 'C'\)/);

  db.calls.length = 0;
  const tripOneRes = await app.call('GET', '/api/trips/1', { user });
  assert.equal(tripOneRes.status, 200);
  const tripHeaderQuery = db.calls.find(c => /FROM wf\.SalesTrip st WHERE/.test(c.text));
  assert.match(tripHeaderQuery.text, /st\.Status NOT IN \('DELETED', 'CANCELLED'\)/);
  const tripMembersQuery = db.calls.find(c => /FROM wf\.SalesOrderExt soe/.test(c.text));
  assert.match(tripMembersQuery.text, /o\.Status NOT IN \('CANCELLED', 'DELETED'\)/);
  assert.match(tripMembersQuery.text, /NOT \(soh\.DocuType = 103 AND ISNULL\(soh\.DocuStatus, ''\) = 'C'\)/);

  db.calls.length = 0;
  const ptRes = await app.call('GET', '/api/papertrail/board', { user });
  assert.equal(ptRes.status, 200);
  const ptQuery = db.calls.find(c => /WITH Orders AS/i.test(c.text));
  assert.match(ptQuery.text, /NOT \(hd\.DocuType = 103 AND ISNULL\(hd\.DocuStatus, ''\) = 'C'\)/);
});
