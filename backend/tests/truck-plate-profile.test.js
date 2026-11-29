'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let profileStore = new Map();
let truckTypesFixture = [
  { Id: '10w', Name: 'รถ 10 ล้อ', MaxWeightMain: 15, MaxWeightTrailer: null, IsActive: 1 },
  { Id: 'trailer', Name: 'รถพ่วง', MaxWeightMain: 18, MaxWeightTrailer: 18, IsActive: 1 },
];
let statsRowsFixture = [];
let tripFixture = null;

const db = h.installDbStub(({ text, inputs }) => {
  if (/SELECT OBJECT_ID\('wf\.TruckPlateProfile', 'U'\) AS oid/i.test(text)) {
    return [{ oid: 999 }];
  }
  if (/FROM wf\.TruckType/i.test(text)) {
    if (inputs?.id != null) {
      return truckTypesFixture.filter(t => t.Id === String(inputs.id) && t.IsActive === 1);
    }
    return truckTypesFixture.filter(t => t.IsActive === 1);
  }
  if (/IF EXISTS \(SELECT 1 FROM wf\.TruckPlateProfile/i.test(text)) {
    const tt = truckTypesFixture.find(t => t.Id === String(inputs.truckTypeId));
    profileStore.set(String(inputs.plateKey), {
      PlateKey: String(inputs.plateKey),
      TruckPlate: String(inputs.truckPlate),
      TruckTypeId: String(inputs.truckTypeId),
      TruckTypeName: tt?.Name || null,
      MaxWeightMain: tt?.MaxWeightMain || 0,
      MaxWeightTrailer: tt?.MaxWeightTrailer || 0,
      UpdatedAt: new Date('2026-11-28T08:00:00Z'),
    });
    return [];
  }
  if (/FROM wf\.TruckPlateProfile p WITH \(NOLOCK\)/i.test(text)) {
    if (inputs?.plateKey) {
      const hit = profileStore.get(String(inputs.plateKey));
      return hit ? [hit] : [];
    }
    return Array.from(profileStore.values());
  }
  if (/TruckPlate AS truckPlate/i.test(text)) {
    return statsRowsFixture;
  }
  if (/SELECT 1 AS ok FROM wf\.SalesTrip t/i.test(text)) {
    return tripFixture ? [{ ok: 1 }] : [];
  }
  if (/SELECT t\.\*, u\.DisplayName AS CreatedByName\s+FROM wf\.SalesTrip t/i.test(text)) {
    return tripFixture ? [tripFixture] : [];
  }
  if (/FROM wf\.v_TripMember m/i.test(text)) {
    return [];
  }
  return [];
}, { activeUserIds: h.TEST_USERS });

const { normalizePlateKey } = require('../services/truck-plate-profile');

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/master', '../../routes/master'],
    ['/api/trips', '../../routes/trips'],
  ]);
});
test.after(async () => { await app.close(); });

test.beforeEach(() => {
  profileStore.clear();
  statsRowsFixture = [];
  tripFixture = null;
  db.calls.length = 0;
});

test('normalizePlateKey trims/uppercases/strips spaces and rejects placeholder strings', () => {
  assert.equal(normalizePlateKey(' นว  71-2302/3 '), 'นว71-2302/3');
  assert.equal(normalizePlateKey('นม71-2050 (ตัดตั๋ว)'), 'นม71-2050');
  assert.equal(normalizePlateKey('ab 1234'), 'AB1234');
  assert.equal(normalizePlateKey('ยังไม่ระบุรถ'), '');
  assert.equal(normalizePlateKey('ตั๋วคุม'), '');
  assert.equal(normalizePlateKey('ตั๋วคุม (ปุ๋ยสนับสนุนเป็นรางวัล)'), '');
  assert.equal(normalizePlateKey(''), '');
});

test('PUT & GET /api/master/truck-plate-profiles validate input and persist master plate profile', async () => {
  const sales = { sub: 12, role: 'SALES' };

  const badPlate = await app.call('PUT', '/api/master/truck-plate-profiles', {
    body: { truckPlate: 'ยังไม่ระบุรถ', truckTypeId: 'trailer' },
    user: sales,
  });
  assert.equal(badPlate.status, 400);

  const badType = await app.call('PUT', '/api/master/truck-plate-profiles', {
    body: { truckPlate: 'นว 71-2302/3', truckTypeId: 'unknown-type' },
    user: sales,
  });
  assert.equal(badType.status, 404);

  const ok = await app.call('PUT', '/api/master/truck-plate-profiles', {
    body: { truckPlate: 'นว 71-2302/3', truckTypeId: 'trailer' },
    user: sales,
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.plateKey, 'นว71-2302/3');
  assert.equal(ok.body.truckTypeId, 'trailer');
  assert.equal(ok.body.truckTypeName, 'รถพ่วง');
  assert.equal(ok.body.maxWeightTotal, 36);

  const list = await app.call('GET', '/api/master/truck-plate-profiles', { user: sales });
  assert.equal(list.status, 200);
  assert.equal(list.body.length, 1);
  assert.equal(list.body[0].truckTypeId, 'trailer');
});

test('GET /api/master/trucks-stats enriches trucks with saved wf.TruckPlateProfile metadata', async () => {
  statsRowsFixture = [{ truckPlate: 'นว 71-2302/3', custName: 'ลูกค้าทดสอบ', count: 5, lastVisit: '2026-11-28' }];
  await app.call('PUT', '/api/master/truck-plate-profiles', {
    body: { truckPlate: 'นว 71-2302/3', truckTypeId: 'trailer' },
    user: { sub: 12, role: 'SALES' },
  });

  const statsRes = await app.call('GET', '/api/master/trucks-stats', { user: { sub: 12, role: 'MANAGER' } });
  assert.equal(statsRes.status, 200);
  assert.equal(statsRes.body.length, 1);
  assert.equal(statsRes.body[0].truckTypeId, 'trailer');
  assert.equal(statsRes.body[0].truckTypeName, 'รถพ่วง');
  assert.equal(statsRes.body[0].maxWeightTotal, 36);
});

test('GET /api/trips/:id/loading-plan resolves vehicle capacity from saved wf.TruckPlateProfile when trip TruckTypeId is unset', async () => {
  await app.call('PUT', '/api/master/truck-plate-profiles', {
    body: { truckPlate: 'นว 71-2302/3', truckTypeId: 'trailer' },
    user: { sub: 12, role: 'SALES' },
  });

  tripFixture = {
    TripId: 25,
    TripCode: 'T6911-0025',
    TransRegistration: 'นว 71-2302/3',
    TruckTypeId: null,
    TruckCapacityTon: null,
    TolerancePct: 5,
    Status: 'CONFIRMED',
  };

  const planRes = await app.call('GET', '/api/trips/25/loading-plan', { user: { sub: 12, role: 'WAREHOUSE' } });
  assert.equal(planRes.status, 200, JSON.stringify(planRes.body));
  assert.equal(planRes.body.capacityInfo.provenance, 'MASTER_TRUCK_PLATE_PROFILE');
  assert.equal(planRes.body.capacityInfo.truckTypeId, 'trailer');
  assert.equal(planRes.body.capacityInfo.ratedCapacityTon, 36);
});
