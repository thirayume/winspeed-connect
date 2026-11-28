'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let user = { sub: 7, id: 7, role: 'SALES', permissions: ['trip.view', 'so.create', 'so.edit'] };
const syncCalls = [];
const tripUpdates = [];
const memberUpdates = [];
const plateQueries = [];

const authPath = require.resolve('../middleware/auth');
const draftNativePath = require.resolve('../services/draft-native-103');
const pickupPolicyPath = require.resolve('../services/so-pickup-policy');
const draftConfPath = require.resolve('../services/draft-confirmation');
const tripScopePath = require.resolve('../services/trip-record-scope');
const secScopePath = require.resolve('../services/secondary-customer-scope');
const visiblePath = require.resolve('../services/visible-scope');
const dataWinPath = require.resolve('../services/global-data-window-store');
const bizPath = require.resolve('../services/business-identity');

const backups = new Map();
for (const p of [authPath, draftNativePath, pickupPolicyPath, draftConfPath, tripScopePath, secScopePath, visiblePath, dataWinPath, bizPath]) {
  backups.set(p, require.cache[p]);
}

require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    requireAuth: (req, _res, next) => { req.user = user; next(); },
    requireRole: () => (_req, _res, next) => next(),
    requireCapability: () => (_req, _res, next) => next(),
    canViewAllRebateAmounts: () => true,
  },
};

const db = h.installDbStub(({ text, inputs }) => {
  if (/SELECT 1 AS ok FROM wf\.SalesTrip/i.test(text)) return [{ ok: 1 }];
  if (/SELECT \* FROM wf\.SalesTrip/i.test(text)) {
    return [{
      TripId: 15,
      TripCode: 'TRIP-15',
      Status: 'DRAFT',
      DocumentRevision: 2,
      CreatedBy: 7,
      TransRegistration: 'OLD-111',
      DriverName: null,
      TruckCapacityTon: 30,
      TruckTypeId: null,
      PickupDueDate: new Date('2026-11-29T00:00:00Z'),
      TripRemark: null,
      PreSlingRequired: false,
    }];
  }
  if (/FROM wf\.SalesOrder WITH \(UPDLOCK, HOLDLOCK\)/i.test(text)) {
    return [
      { Id: 101, Status: 'DRAFT', WfRef: 'I69-00101', DeliveryDate: new Date('2026-11-27T00:00:00Z'), CustId: '3001', NoTruckRequired: false, SoPrefix: 'I', TruckPlate: 'OLD-111', ReservedSOID: 9901 },
      { Id: 102, Status: 'DRAFT', WfRef: 'AI69-00001', DeliveryDate: new Date('2026-11-27T00:00:00Z'), CustId: '3001', NoTruckRequired: true, SoPrefix: 'AI', TruckPlate: 'ตั๋วคุม', ReservedSOID: null },
    ];
  }
  if (/UPDATE wf\.SalesTrip SET/i.test(text)) {
    tripUpdates.push({ text, inputs });
    return [];
  }
  if (/UPDATE wf\.SalesOrder SET/i.test(text)) {
    memberUpdates.push({ text, inputs });
    return [];
  }
  if (/SELECT CustID, RTRIM\(CustCode\) AS CustCode FROM dbo\.EMCust/i.test(text)) {
    return [{ CustID: 100, CustCode: '0462002-1' }];
  }
  if (/SELECT CustID FROM dbo\.EMCust/i.test(text)) {
    return [{ CustID: 100 }, { CustID: 101 }];
  }
  if (/SELECT DISTINCT Plate FROM/i.test(text)) {
    plateQueries.push({ text, inputs });
    return [{ Plate: '70-1234' }];
  }
  return [];
});

require.cache[draftNativePath] = {
  id: draftNativePath, filename: draftNativePath, loaded: true,
  exports: {
    syncDraftNative103: async (_tx, arg) => { syncCalls.push(arg); return { synced: true, reservedSoid: 9901 }; },
    cancelDraftNative103: async () => ({ cancelled: false, reservedSoid: null }),
  },
};
require.cache[pickupPolicyPath] = {
  id: pickupPolicyPath, filename: pickupPolicyPath, loaded: true,
  exports: {
    resolvePickupPolicy: async () => ({ leadTimeDays: 0, strictMode: false }),
    evaluateTripLeadTime: () => ({ valid: true, warning: null }),
    getBangkokDateString: () => '2026-11-27',
  },
};
require.cache[draftConfPath] = {
  id: draftConfPath, filename: draftConfPath, loaded: true,
  exports: {
    lockConfirmationResource: async () => {},
    confirmDraft: async () => ({}),
  },
};
require.cache[tripScopePath] = {
  id: tripScopePath, filename: tripScopePath, loaded: true,
  exports: {
    tripScopeSql: async () => ({ sql: '1=1', inputs: {} }),
    assertTripScopeInTransaction: async () => {},
  },
};
require.cache[secScopePath] = {
  id: secScopePath, filename: secScopePath, loaded: true,
  exports: { customerPredicate: () => ({ sql: '1=1', inputs: {} }), customerVisible: async () => true },
};
require.cache[visiblePath] = {
  id: visiblePath, filename: visiblePath, loaded: true,
  exports: { getVisibleScope: async () => ({ all: true }), scopeFilter: () => ({ sql: '1=1', inputs: {} }) },
};
require.cache[dataWinPath] = {
  id: dataWinPath, filename: dataWinPath, loaded: true,
  exports: { readGlobalDataWindow: async () => ({ utcInstant: new Date('2026-01-01T00:00:00Z'), businessDate: '2026-01-01' }) },
};
require.cache[bizPath] = {
  id: bizPath, filename: bizPath, loaded: true,
  exports: { businessIds: () => ({ effective: 1, actor: 1 }), actorPerspective: u => u },
};

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/trips', '../../routes/trips'],
    ['/api/master', '../../routes/master'],
  ]);
});
test.after(async () => {
  if (app) await app.close();
  for (const [p, v] of backups) {
    if (v) require.cache[p] = v; else delete require.cache[p];
  }
});

test.beforeEach(() => {
  syncCalls.length = 0;
  tripUpdates.length = 0;
  memberUpdates.length = 0;
  plateQueries.length = 0;
  db.calls.length = 0;
  user = { sub: 7, id: 7, role: 'SALES', permissions: ['trip.view', 'so.create', 'so.edit'] };
});

test('PUT /api/trips/:id sets/clears PickupDueDate on trip only, syncs truck plate across drafts and reserved 103s', async () => {
  const res = await app.call('PUT', '/api/trips/15', {
    body: {
      expectedRevision: 2,
      transRegistration: 'NEW-999',
      pickupDueDate: null,
      pSling: false,
      loadInOrder: false,
      remark: '',
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.pickupDueDate, null);
  assert.equal(tripUpdates.length, 1);
  assert.match(tripUpdates[0].text, /PickupDueDate=@pickupDueDate/);
  assert.equal(tripUpdates[0].inputs.pickupDueDate, null);
  assert.equal(memberUpdates.length, 2);
  assert.doesNotMatch(memberUpdates[0].text, /DeliveryDate=/, 'PUT /trips/:id must not overwrite wf.SalesOrder.DeliveryDate');
  assert.equal(memberUpdates[0].inputs.plate, 'NEW-999');
  assert.equal(memberUpdates[1].inputs.plate, 'ตั๋วคุม');
  assert.equal(syncCalls.length, 1);
  assert.equal(syncCalls[0].soId, 101);
  assert.equal(syncCalls[0].isCreate, false);
});

test('GET /api/master/truck-plates expands same base CustCode sibling accounts and supports custIds', async () => {
  const res1 = await app.call('GET', '/api/master/truck-plates?custId=100');
  assert.equal(res1.status, 200);
  assert.deepEqual(res1.body, ['70-1234']);
  assert.equal(plateQueries.length, 1);
  assert.equal(plateQueries[0].inputs.cid0, '100');
  assert.equal(plateQueries[0].inputs.cid1, '101');
  assert.equal(plateQueries[0].inputs.cno0, 100);
  assert.equal(plateQueries[0].inputs.cno1, 101);

  const res2 = await app.call('GET', '/api/master/truck-plates?custIds=100,200');
  assert.equal(res2.status, 200);
  assert.equal(plateQueries.length, 2);
  assert.match(plateQueries[1].text, /s\.CustId IN \(@cid0,@cid1/);
});
