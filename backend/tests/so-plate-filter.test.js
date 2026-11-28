'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let mainRowsFixture = [];
let fallbackPlateCountRow = { AssignedTotal: 0, UnassignedTotal: 0 };

const db = h.installDbStub(({ text }) => {
  if (/SELECT COUNT_BIG\(\*\) AS TotalCount/i.test(text)) {
    return [{ TotalCount: mainRowsFixture.length }];
  }
  if (/ISNULL\(SUM\(CASE WHEN LTRIM\(RTRIM\(ISNULL\(q\.TruckPlate/i.test(text)) {
    return [fallbackPlateCountRow];
  }
  if (/FROM FilteredOrders fo/i.test(text)) {
    return mainRowsFixture;
  }
  return [];
}, { activeUserIds: h.TEST_USERS });

let app;
test.before(async () => {
  app = await h.startApp([['/api/so', '../../routes/so']]);
});
test.after(async () => { await app.close(); });

test.beforeEach(() => {
  mainRowsFixture = [];
  fallbackPlateCountRow = { AssignedTotal: 0, UnassignedTotal: 0 };
  db.calls.length = 0;
});

test('GET /api/so?plateFilter=assigned&includePlateCounts=1 filters assigned plates, returns plateCounts, and strips internal columns', async () => {
  mainRowsFixture = [{
    Id: '1001',
    WfRef: 'I69-05001',
    SoPrefix: 'I',
    CustId: '10',
    CustName: 'ลูกค้าทดสอบ',
    CustCode: 'C001',
    TruckPlate: 'นว 71-2302/3',
    Status: 'CONFIRMED',
    DocuType: 103,
    DocuDate: new Date('2026-11-28T00:00:00Z'),
    CreatedAt: new Date('2026-11-28T00:00:00Z'),
    FilteredTotal: 5,
    AssignedTotal: 5,
    UnassignedTotal: 8,
  }];

  const r = await app.call('GET', '/api/so?plateFilter=assigned&includePlateCounts=1', {
    user: { sub: 12, role: 'ADMIN' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.plateCounts, { assigned: 5, unassigned: 8 });
  assert.equal(r.body.data.length, 1);
  assert.equal(r.body.data[0].truckPlate, 'นว 71-2302/3');
  assert.equal('assignedTotal' in r.body.data[0], false);
  assert.equal('unassignedTotal' in r.body.data[0], false);

  const mainCall = db.calls.find(c => /FROM FilteredOrders fo/i.test(c.text));
  assert.ok(mainCall, 'main query executed');
  assert.match(mainCall.text, /BaseOrders AS/i);
  assert.match(mainCall.text, /WHERE NOT \(LTRIM\(RTRIM\(ISNULL\(q\.TruckPlate, N''\)\)\) IN \(N'', N'ยังไม่ระบุรถ', N'ไม่ระบุทะเบียนรถ', N'ไม่ต้องระบุรถ'\)\)/);
});

test('GET /api/so?plateFilter=unassigned&includePlateCounts=1 filters unassigned plates and reads fallback counts when page is empty', async () => {
  mainRowsFixture = [];
  fallbackPlateCountRow = { AssignedTotal: 14, UnassignedTotal: 0 };

  const r = await app.call('GET', '/api/so?plateFilter=unassigned&includePlateCounts=1', {
    user: { sub: 12, role: 'ADMIN' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.plateCounts, { assigned: 14, unassigned: 0 });
  assert.equal(r.body.data.length, 0);

  const mainCall = db.calls.find(c => /FROM FilteredOrders fo/i.test(c.text));
  assert.ok(mainCall, 'main query executed');
  assert.match(mainCall.text, /WHERE \(LTRIM\(RTRIM\(ISNULL\(q\.TruckPlate, N''\)\)\) IN \(N'', N'ยังไม่ระบุรถ', N'ไม่ระบุทะเบียนรถ', N'ไม่ต้องระบุรถ'\)\)/);

  const fallbackCall = db.calls.find(c => /ISNULL\(SUM\(CASE WHEN LTRIM\(RTRIM\(ISNULL\(q\.TruckPlate/i.test(c.text));
  assert.ok(fallbackCall, 'fallback plate count query executed');
});

test('GET /api/so without plateFilter or includePlateCounts preserves standard query without plateCounts', async () => {
  const r = await app.call('GET', '/api/so?page=1&limit=20', {
    user: { sub: 12, role: 'ADMIN' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal('plateCounts' in r.body, false);

  const mainCall = db.calls.find(c => /FROM FilteredOrders fo/i.test(c.text));
  assert.ok(mainCall, 'main query executed');
  assert.doesNotMatch(mainCall.text, /BaseOrders AS/i);
  assert.doesNotMatch(mainCall.text, /LTRIM\(RTRIM\(ISNULL\(q\.TruckPlate/);
});
