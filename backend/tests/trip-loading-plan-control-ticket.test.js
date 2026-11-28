'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');

let queryHandler = () => ({ recordset: [] });
const executedUpdates = [];

class MockRequest {
  constructor() {
    this.inputs = {};
    this.outputs = {};
  }
  input(name, type, val) {
    this.inputs[name] = { type, value: val !== undefined ? val : type };
    return this;
  }
  output(name, type) {
    this.outputs[name] = type;
    return this;
  }
  async query(sqlText) {
    executedUpdates.push({ text: sqlText, inputs: { ...this.inputs } });
    return queryHandler(sqlText, this.inputs);
  }
}

const dbPath = require.resolve('../db');
const originalDb = require('../db');
const plainDbExports = Object.fromEntries(
  Object.entries(Object.getOwnPropertyDescriptors(originalDb))
    .filter(([, desc]) => 'value' in desc)
    .map(([key, desc]) => [key, desc.value])
);
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    ...plainDbExports,
    sql: { ...originalDb.sql, Request: MockRequest },
    query: async (t, i = {}) => queryHandler(t, i),
    wfQuery: async (t, i = {}) => queryHandler(t, i),
    wfTransaction: async (cb) => cb({ request: () => new MockRequest() }),
    closeAll: async () => {},
  },
};

const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
    requireAuth: (req, res, next) => {
      req.user = { sub: 10, role: 'ADMIN', capabilities: ['trip.view', 'so.view', 'so.confirm'] };
      next();
    },
    requireRole: () => (req, res, next) => next(),
    requireCapability: () => (req, res, next) => next(),
    canViewAllRebateAmounts: () => true,
  },
};

const scopePath = require.resolve('../services/trip-record-scope');
require.cache[scopePath] = {
  id: scopePath,
  filename: scopePath,
  loaded: true,
  exports: {
    tripScopeSql: async () => ({ sql: '1=1', inputs: {} }),
    assertTripScopeInTransaction: async () => {},
  },
};

const auditPath = require.resolve('../services/trip-transaction-audit');
require.cache[auditPath] = {
  id: auditPath,
  filename: auditPath,
  loaded: true,
  exports: {
    requireTripAuditIdentity: async () => ({ effective: 10, actor: 10 }),
    logTripChange: async () => {},
  },
};

const profilePath = require.resolve('../services/truck-plate-profile');
const upsertedProfiles = [];
require.cache[profilePath] = {
  id: profilePath,
  filename: profilePath,
  loaded: true,
  exports: {
    findTruckPlateProfile: async () => null,
    upsertTruckPlateProfile: async (arg) => { upsertedProfiles.push(arg); },
  },
};

const tripsRouter = require('../routes/trips');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/trips', tripsRouter);
  return app;
}

function call(app, method, url, body) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const payload = body !== undefined ? JSON.stringify(body) : null;
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: url,
          method,
          headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
        },
        res => {
          let raw = '';
          res.on('data', chunk => (raw += chunk));
          res.on('end', () => {
            server.close(() => {
              try {
                resolve({ status: res.statusCode, body: JSON.parse(raw) });
              } catch {
                resolve({ status: res.statusCode, body: raw });
              }
            });
          });
        },
      );
      req.on('error', err => server.close(() => reject(err)));
      if (payload) req.write(payload);
      req.end();
    });
  });
}

test('GET /api/trips/:id/loading-plan excludes control-ticket purchases from plan and totalTon while keeping normal and redemption cargo', async () => {
  queryHandler = (sqlText) => {
    const q = String(sqlText);
    if (q.includes('sp_getapplock')) return { recordset: [{ LockResult: 0 }] };
    if (q.includes('SELECT 1 AS ok FROM wf.SalesTrip')) return { recordset: [{ ok: 1 }] };
    if (q.includes('FROM wf.SalesTrip t')) {
      return {
        recordset: [{
          TripId: 9901,
          TripCode: 'T6911-0002',
          TransRegistration: 'กพ70-5732/70-5733',
          TruckTypeId: 'trailer',
          TruckCapacityTon: 36,
          LoadPlanRevision: 1,
          LoadPlanStatus: 'DRAFT',
        }],
      };
    }
    if (q.includes('FROM wf.TruckType')) {
      return {
        recordset: [{
          Id: 'trailer',
          Name: 'รถพ่วง (แม่ 18t + ลูก 18t)',
          MaxWeightMain: 18,
          MaxWeightTrailer: 18,
        }],
      };
    }
    if (q.includes('FROM wf.v_TripMember m')) {
      return {
        recordset: [
          { MemberKind: 'DRAFT', MemberId: '1001', DocuNo: 'I69-05518', SoPrefix: 'I', CustId: 'C1', CustName: 'Mock Cust A', DocuType: 0 },
          { MemberKind: 'DRAFT', MemberId: '1002', DocuNo: 'I69-05517', SoPrefix: 'I', CustId: 'C1', CustName: 'Mock Cust A', DocuType: 0 },
          { MemberKind: 'DRAFT', MemberId: '1003', DocuNo: 'K69-03562', SoPrefix: 'K', CustId: 'C2', CustName: 'Mock Cust B', DocuType: 0 },
        ],
      };
    }
    if (q.includes('FROM wf.SalesOrderLine l')) {
      return {
        recordset: [
          {
            MemberKind: 'DRAFT', MemberId: '1001', ListNo: 1, GoodCode: '7-1204260000CAR', GoodName: '12-4-26',
            QtyTon: 100, QtyBag: 2000, IsGiveaway: 0, LoadSequence: null, MasterQty: 100, ChildQty: 0,
            RefControlTicketNo: null, PSling: 0, TruckRemark: null, Remark: null,
            SoPrefix: 'I', TruckPlate: 'ตั๋วคุม', NoTruckRequired: 1,
          },
          {
            MemberKind: 'DRAFT', MemberId: '1002', ListNo: 1, GoodCode: '7-1303230000TEP', GoodName: '13-3-23',
            QtyTon: 12, QtyBag: 240, IsGiveaway: 0, LoadSequence: 1, MasterQty: 12, ChildQty: 0,
            RefControlTicketNo: null, PSling: 1, TruckRemark: null, Remark: null,
            SoPrefix: 'I', TruckPlate: 'กพ70-5732/70-5733', NoTruckRequired: 0,
          },
          {
            MemberKind: 'DRAFT', MemberId: '1003', ListNo: 1, GoodCode: '7-4000000000TEP', GoodName: '40-0-0 (ตัดตั๋ว)',
            QtyTon: 1, QtyBag: 20, IsGiveaway: 0, LoadSequence: 2, MasterQty: 1, ChildQty: 0,
            RefControlTicketNo: 'C690001', PSling: 0, TruckRemark: null, Remark: null,
            SoPrefix: 'K', TruckPlate: 'กพ70-5732/70-5733', NoTruckRequired: 0,
          },
        ],
      };
    }
    return { recordset: [] };
  };

  const res = await call(createApp(), 'GET', '/api/trips/9901/loading-plan');
  assert.equal(res.status, 200);
  assert.equal(res.body.totals.totalTon, 13, 'Physical cargo weight must exclude 100t control-ticket purchase (12 + 1 = 13t)');
  assert.equal(res.body.totals.excludedControlTicketTon, 100);
  assert.equal(res.body.totals.excludedControlTicketBills, 1);
  assert.equal(res.body.plan.length, 2, 'Loading plan must only include the 2 physical cargo rows');
  assert.equal(res.body.totals.over, false);
  assert.ok(res.body.alerts.some(a => a.text.includes('100 ตัน')));
});

test('PUT /api/trips/:id/load-plan persists TruckTypeId, TruckCapacityTon, and updates plate profile', async () => {
  executedUpdates.length = 0;
  upsertedProfiles.length = 0;
  queryHandler = (sqlText) => {
    const q = String(sqlText);
    if (q.includes('sp_getapplock')) return { recordset: [{ LockResult: 0 }] };
    if (q.includes('SELECT 1 AS ok FROM wf.SalesTrip')) return { recordset: [{ ok: 1 }] };
    if (q.includes('SELECT * FROM wf.SalesTrip WITH (UPDLOCK, ROWLOCK)')) {
      return {
        recordset: [{
          TripId: 9901,
          TransRegistration: 'กพ70-5732/70-5733',
          TruckTypeId: null,
          TruckCapacityTon: null,
          LoadPlanRevision: 1,
          LoadPlanStatus: 'DRAFT',
        }],
      };
    }
    if (q.includes('SELECT * FROM wf.v_TripMember')) {
      return { recordset: [{ MemberKind: 'DRAFT', MemberId: '1002' }] };
    }
    if (q.includes('FROM wf.SalesOrderLine l')) {
      return { recordset: [{ MemberId: '1002', LineNum: 1, QtyTon: 12, GoodName: '13-3-23' }] };
    }
    if (q.includes('FROM wf.TruckType')) {
      return { recordset: [{ Id: 'trailer', MaxWeightMain: 18, MaxWeightTrailer: 18 }] };
    }
    return { recordset: [] };
  };

  const res = await call(createApp(), 'PUT', '/api/trips/9901/load-plan', {
    expectedPlanRevision: 1,
    truckTypeId: 'trailer',
    lines: [{ memberKind: 'DRAFT', memberId: '1002', lineNum: 1, loadSequence: 1, masterQty: 12, childQty: 0 }],
    reason: 'test save sequence + truck type',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.truckTypeId, 'trailer');
  assert.equal(res.body.truckCapacityTon, 36);
  assert.equal(upsertedProfiles.length, 1);
  assert.equal(upsertedProfiles[0].truckPlate, 'กพ70-5732/70-5733');
  assert.equal(upsertedProfiles[0].truckTypeId, 'trailer');
});

test('PUT /api/trips/:id updates truckTypeId and calls upsertTruckPlateProfile without ReferenceError', async () => {
  upsertedProfiles.length = 0;
  queryHandler = (sqlText) => {
    const q = String(sqlText);
    if (q.includes('sp_getapplock')) return { recordset: [{ LockResult: 0 }] };
    if (q.includes('SELECT 1 AS ok FROM wf.SalesTrip')) return { recordset: [{ ok: 1 }] };
    if (q.includes('SELECT * FROM wf.SalesTrip WITH (UPDLOCK,HOLDLOCK)')) {
      return {
        recordset: [{
          TripId: 9901,
          TripCode: 'T6911-0002',
          Status: 'DRAFT',
          DocumentRevision: 1,
          TransRegistration: 'กพ70-5732/70-5733',
          TruckTypeId: null,
          TruckCapacityTon: null,
          PickupDueDate: null,
          TripRemark: null,
          PreSlingRequired: 0,
        }],
      };
    }
    if (q.includes('FROM wf.TruckType')) {
      return { recordset: [{ Id: 'trailer', Name: 'รถพ่วง', MaxWeightMain: 18, MaxWeightTrailer: 18 }] };
    }
    return { recordset: [] };
  };

  const res = await call(createApp(), 'PUT', '/api/trips/9901', {
    transRegistration: 'กพ70-5732/70-5733',
    truckTypeId: 'trailer',
    expectedRevision: 1,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.documentRevision, 2);
  assert.equal(upsertedProfiles.length, 1);
  assert.equal(upsertedProfiles[0].truckPlate, 'กพ70-5732/70-5733');
  assert.equal(upsertedProfiles[0].truckTypeId, 'trailer');
});
