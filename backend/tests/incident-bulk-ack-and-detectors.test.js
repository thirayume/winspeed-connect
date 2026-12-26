'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { plateMatches, detectScaleIncidents } = require('../services/rule-incidents');
const { scaleProblems } = require('../services/scale-ship-sync');
const { createBulkIncidentAcknowledger } = require('../services/incident-ack');

test('plateMatches ignores parenthetical suffixes and punctuation variants while catching real mismatches', () => {
  assert.equal(plateMatches('ชบ74-5445', 'ชบ74-5445 (ตัดตั๋ว)'), true);
  assert.equal(plateMatches('ชบ 74-5445 (ตั๋วคุม)', 'ชบ74-5445'), true);
  assert.equal(plateMatches('กพ 70-4499,500', 'กพ 70-4499/500'), true);
  assert.equal(plateMatches('อด70-5432\\5433', 'อด70-5432/5433'), true);
  assert.equal(plateMatches('ชบ 74-5115', 'นม 71-5115'), false);
  assert.equal(plateMatches('70-1234', 'ยังไม่ระบุรถ'), true);
});

test('scaleProblems compares multi-bill truck total instead of single SO billTon', () => {
  const tolerance = { minPct: -2, maxPct: 2 };
  // Multi-bill truck: 2 bills (10t + 15t = 25t), truck PlannedTon=25t, NetKg=25100
  const multiRow = {
    EventId: 1001, SOID: 1, DocuNo: 'I69-00001',
    TruckPlate: '70-1111', BillPlate: '70-1111',
    PlannedTon: 25, NetKg: 25100,
    BillTon: 10, TruckBillCount: 2, TruckTotalBillTon: 25,
  };
  assert.deepEqual(scaleProblems(multiRow, tolerance), []);

  // Genuine mismatch on multi-bill truck: TruckTotalBillTon=20 vs PlannedTon=25
  const badMulti = { ...multiRow, TruckTotalBillTon: 20 };
  const probs = scaleProblems(badMulti, tolerance);
  assert.equal(probs.length, 1);
  assert.equal(probs[0].type, 'SCALE_TONS_MISMATCH');
  assert.match(probs[0].detail, /รถหลายบิล 2 ใบ/);

  // Mixed coupon order where BillTon already includes ExcludedQtyTon
  const mixedCoupon = {
    EventId: 1002, SOID: 2, DocuNo: 'I69-05857',
    TruckPlate: 'สน 70-1795/1796', BillPlate: 'สน 70-1795/1796',
    PlannedTon: 16, NetKg: 16080,
    BillTon: 16, TruckBillCount: 1, TruckTotalBillTon: 16,
  };
  assert.deepEqual(scaleProblems(mixedCoupon, tolerance), []);
});

test('detectScaleIncidents does not retroactively raise SHIP_BEFORE_AI when booking was approved before weigh-out and later edited', async () => {
  const recorded = [];
  const fakeRow = {
    WghdId: 500, SPID: 292148, DocuNo: 'I69-05820',
    CarNo: 'อย71-6264', BillPlate: 'อย71-6264 (ตัดตั๋ว)',
    DateReg: new Date('2026-12-20T09:00:00Z'),
    DateIn: new Date('2026-12-20T09:05:00Z'),
    DateOut: new Date('2026-12-20T10:00:00Z'),
    WeightNet: 17050, TotalTon: 17,
    AppvFlag: 'W', // reset by post-weigh edit
    AppvDocuNo: null,
    ApprovedAt: new Date('2026-12-20T08:30:00Z'), // approved BEFORE DateOut!
    SoCreatedAtUtc: new Date('2026-12-20T01:00:00Z'),
    HasCouponDrawn: 0,
  };
  await detectScaleIncidents('2026-11-01', { minPct: -2, maxPct: 2 }, {
    query: async () => ({ recordset: [fakeRow] }),
    record: async (item) => recorded.push(item),
    readMinLeadMinutes: async () => 15,
  });
  assert.equal(recorded.filter(r => r.type === 'SHIP_BEFORE_AI').length, 0);
  assert.equal(recorded.filter(r => r.type === 'PLATE_MISMATCH').length, 0);

  // Real breach: never approved (ApprovedAt null, AppvFlag='W')
  recorded.length = 0;
  await detectScaleIncidents('2026-11-01', { minPct: -2, maxPct: 2 }, {
    query: async () => ({ recordset: [{ ...fakeRow, ApprovedAt: null }] }),
    record: async (item) => recorded.push(item),
    readMinLeadMinutes: async () => 15,
  });
  assert.equal(recorded.filter(r => r.type === 'SHIP_BEFORE_AI').length, 1);

  // Real breach: approved AFTER DateOut
  recorded.length = 0;
  await detectScaleIncidents('2026-11-01', { minPct: -2, maxPct: 2 }, {
    query: async () => ({ recordset: [{ ...fakeRow, AppvFlag: 'Y', ApprovedAt: new Date('2026-12-20T11:00:00Z') }] }),
    record: async (item) => recorded.push(item),
    readMinLeadMinutes: async () => 15,
  });
  assert.equal(recorded.filter(r => r.type === 'SHIP_BEFORE_AI').length, 1);
});

test('acknowledgeIncidentsBulk skips BOOKING_CHANGED_IN_WINSPEED, updates eligible rows, and logs ChangeEvent', async () => {
  const rows = [
    { Id: 1, Status: 'OPEN', IncidentType: 'SHIP_BEFORE_AI', InScope: 1 },
    { Id: 2, Status: 'OPEN', IncidentType: 'BOOKING_CHANGED_IN_WINSPEED', InScope: 1 },
    { Id: 3, Status: 'ACK', IncidentType: 'PLATE_MISMATCH', InScope: 1 },
    { Id: 4, Status: 'OPEN', IncidentType: 'PLATE_MISMATCH', InScope: 0 },
  ];
  const events = [];
  const updatedSqls = [];
  const sql = {
    Int: 'int', DateTime2: 'datetime2', VarChar: n => `varchar(${n})`, NVarChar: n => `nvarchar(${n})`,
    ISOLATION_LEVEL: { SERIALIZABLE: 'serializable' },
  };
  const tx = {
    request() {
      const inputs = {};
      return {
        input(k, _t, v) { inputs[k] = v; return this; },
        async query(text) {
          if (/SELECT i\.Id, i\.Status, i\.IncidentType/.test(text)) {
            return { recordset: rows };
          }
          if (/UPDATE wf\.RuleIncident/.test(text)) {
            updatedSqls.push({ text, inputs });
            return { recordset: [] };
          }
          return { recordset: [] };
        },
      };
    },
  };
  const bulkAck = createBulkIncidentAcknowledger({
    sql,
    wfQuery: async () => ({}),
    wfTransaction: async fn => fn(tx),
    hasColumn: async () => true,
    currentActorId: () => 63,
    getVisibleScope: async () => ({ all: true, userIds: [], empIds: [] }),
    scopeFilter: () => ({ sql: '1=1', inputs: {} }),
    logChangeEvent: async (_tx, evt) => events.push(evt),
  });

  const res = await bulkAck({
    ids: [1, 2, 3, 4],
    note: 'ตรวจสอบย้อนหลังแล้ว',
    user: { sub: 63, role: 'ADMIN' },
    startUtc: new Date('2025-12-31T17:00:00Z'),
    ipAddress: '127.0.0.1',
  });
  assert.equal(res.ackedCount, 1);
  assert.deepEqual(res.ackedIds, [1]);
  assert.equal(res.skippedReconcileRequired, 1);
  assert.equal(res.skippedAlreadyAcked, 1);
  assert.equal(res.skippedOutOfScope, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'BULK_ACK');
  assert.equal(events[0].reasonCode, 'INCIDENT_BULK_ACK');
  assert.match(updatedSqls[0].text, /BOOKING_CHANGED_IN_WINSPEED/);

  // Validation: too short note
  await assert.rejects(
    bulkAck({ ids: [1], note: 'abc', user: { sub: 63, role: 'ADMIN' }, startUtc: new Date() }),
    e => e.status === 400,
  );
  // Validation: >500 ids
  await assert.rejects(
    bulkAck({ ids: Array.from({ length: 501 }, (_, i) => i + 1), note: 'ok note', user: { sub: 63, role: 'ADMIN' }, startUtc: new Date() }),
    e => e.status === 400,
  );
});
