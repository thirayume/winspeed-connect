'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');
const {
  validateAndLockCouponReservations,
  healStaleDraftCarrierReservations,
  releaseUnconsumedShippedReservations,
} = require('../services/coupon-service');
const { INCIDENT_TYPES, detectScaleIncidents } = require('../services/rule-incidents');
const { POLICY_DEFINITIONS } = require('../services/policy-contract');

function mockTx(handler) {
  return {
    request() {
      const inputs = {};
      const req = {
        input(name, _type, value) { inputs[name] = value; return req; },
        async query(text) { return handler(text, inputs); },
      };
      return req;
    },
  };
}

test('POLICY_DEFINITIONS includes BOOKING_MIN_LEAD_TIME_MINUTES (0..240, default 15)', () => {
  const def = POLICY_DEFINITIONS.BOOKING_MIN_LEAD_TIME_MINUTES;
  assert.ok(def);
  assert.equal(def.policyName, 'PICKUP_POLICY');
  assert.equal(def.type, 'INT');
  assert.equal(def.min, 0);
  assert.equal(def.max, 240);
  assert.equal(def.default, 15);
});

test('INCIDENT_TYPES registers all 3 new WARN incident types within varchar(40)', () => {
  for (const key of ['COUPON_SHORT_OR_SWAPPED_AT_SHIP', 'BOOKING_AFTER_TRUCK_ARRIVAL', 'BOOKING_SHORT_LEAD_TIME']) {
    assert.ok(key.length <= 40, key);
    assert.ok(INCIDENT_TYPES[key]?.label, key);
    assert.equal(INCIDENT_TYPES[key].severity, 'WARN', key);
  }
});

test('validateAndLockCouponReservations supports in-place resize (shrinks before grows) and blocks insufficient quota', async () => {
  const reservations = new Map([
    [1, { Id: 1, CouponId: 248400, CouponNo: 'C6908393', GoodId: 1118, GoodUnit: 'ตัน', ReservedQty: 20, ConsumedQty: 0, Status: 'RESERVED', BeneficiaryCustId: '100', OwnerCustId: '100', CarrierSoId: '500', ExpiresAt: null, CreatedBy: 1 }],
    [2, { Id: 2, CouponId: 248400, CouponNo: 'C6908393', GoodId: 1118, GoodUnit: 'ตัน', ReservedQty: 10, ConsumedQty: 0, Status: 'RESERVED', BeneficiaryCustId: '100', OwnerCustId: '100', CarrierSoId: '500', ExpiresAt: null, CreatedBy: 1 }],
  ]);
  const nativeRema = 30; // 20 + 10 already reserved -> available = 0
  const events = [];
  const tx = mockTx((text, p) => {
    if (/FROM wf\.CouponReservation WITH \(UPDLOCK, ROWLOCK\)/.test(text)) {
      const r = reservations.get(p.resId);
      return { recordset: r ? [{ ...r }] : [] };
    }
    if (/FROM wf\.CouponAuthorization|CouponAuth/i.test(text)) return { recordset: [] };
    if (/wf\.CouponExpiry|EMCust|WFCoupon.*DocuDate|ISNULL\(c\.ExpireDate/i.test(text)) return { recordset: [] };
    if (/FROM wf\.SalesOrderLine|FROM wf\.SalesOrderLineExt/i.test(text)) return { recordset: [] };
    if (/SELECT CouponID, RemaQty FROM dbo\.WFCoupon/.test(text)) return { recordset: [{ CouponID: 248400, RemaQty: nativeRema }] };
    if (/AS ActiveReserved/.test(text)) {
      let sum = 0;
      for (const r of reservations.values()) if (r.Status === 'RESERVED') sum += (r.ReservedQty - r.ConsumedQty);
      return { recordset: [{ ActiveReserved: sum }] };
    }
    if (/UPDATE wf\.CouponReservation/.test(text)) {
      const r = reservations.get(p.resId);
      r.ReservedQty = p.newQty;
      return { rowsAffected: [1] };
    }
    if (/SELECT.*RemaQty/i.test(text)) {
      let sum = 0;
      for (const r of reservations.values()) if (r.Status === 'RESERVED') sum += (r.ReservedQty - r.ConsumedQty);
      return { recordset: [{ RemaQty: nativeRema, ActiveReserved: sum, GoodQty: 100 }] };
    }
    return { recordset: [] };
  });

  // Shrink Res#1 (20 -> 15) frees 5t so Res#2 can grow (10 -> 15) in the SAME call even though available was 0!
  const lines = [
    { goodId: 1118, qtyTon: 15, couponReservationId: 2, isCouponDrawn: true }, // grow listed FIRST
    { goodId: 1118, qtyTon: 15, couponReservationId: 1, isCouponDrawn: true }, // shrink listed SECOND
  ];
  const validated = await validateAndLockCouponReservations(
    tx, lines, '100', '500', { userId: 1, role: 'ADMIN' }, 'I',
    { allowResize: true, logChangeEvent: async (_tx, ev) => events.push(ev), assertNoActiveAuthorization: async () => {}, assertCouponReservationCoverage: async () => {} }
  );
  assert.equal(validated.size, 2);
  assert.equal(reservations.get(1).ReservedQty, 15);
  assert.equal(reservations.get(2).ReservedQty, 15);
  assert.equal(events.length, 2);
  assert.equal(events[0].action, 'RESIZE');

  // Growing beyond remaining available (15 -> 20 when available = 0) MUST fail with COUPON_INSUFFICIENT_QTY
  await assert.rejects(
    validateAndLockCouponReservations(
      tx,
      [{ goodId: 1118, qtyTon: 20, couponReservationId: 1, isCouponDrawn: true }],
      '100', '500', { userId: 1, role: 'ADMIN' }, 'I',
      { allowResize: true, logChangeEvent: async () => {}, assertNoActiveAuthorization: async () => {}, assertCouponReservationCoverage: async () => {} }
    ),
    { code: 'COUPON_INSUFFICIENT_QTY' }
  );

  // Shrinking below ConsumedQty MUST fail with COUPON_RESIZE_BELOW_CONSUMED
  reservations.get(1).ConsumedQty = 8;
  await assert.rejects(
    validateAndLockCouponReservations(
      tx,
      [{ goodId: 1118, qtyTon: 5, couponReservationId: 1, isCouponDrawn: true }],
      '100', '500', { userId: 1, role: 'ADMIN' }, 'I',
      { allowResize: true, logChangeEvent: async () => {}, assertNoActiveAuthorization: async () => {}, assertCouponReservationCoverage: async () => {} }
    ),
    { code: 'COUPON_RESIZE_BELOW_CONSUMED' }
  );
});

test('healStaleDraftCarrierReservations heals confirmed OnHold=N carriers and skips active DRAFT (Res #16 pattern)', async () => {
  const rows = [
    { Id: 16, CarrierSoId: '18', CarrierDocuNo: 'I69-05657', isDraft: true, nativeMatch: [] }, // active DRAFT
    { Id: 99, CarrierSoId: '42', CarrierDocuNo: 'I69-05999', isDraft: false, nativeMatch: [{ SOID: 292999, DocuNo: 'I69-05999', OnHold: 'N' }] },
  ];
  const updates = [];
  const events = [];
  const res = await healStaleDraftCarrierReservations({}, {
    wfQuery: async () => ({ recordset: rows.map(r => ({ Id: r.Id, CarrierSoId: r.CarrierSoId, CarrierDocuNo: r.CarrierDocuNo })) }),
    assertPrimaryDatabase: async () => {},
    assertNoActiveAuthorization: async () => {},
    logChangeEvent: async (_tx, ev) => events.push(ev),
    wfTransaction: async fn => {
      let current = null;
      const tx = mockTx((text, p) => {
        if (/SELECT Id, Status, CarrierSoId/.test(text)) {
          current = rows.find(r => r.Id === p.id);
          return { recordset: [{ Id: current.Id, Status: 'RESERVED', CarrierSoId: current.CarrierSoId, CarrierDocuNo: current.CarrierDocuNo }] };
        }
        if (/FROM wf\.SalesOrder/.test(text)) return { recordset: current.isDraft ? [{ Id: 18 }] : [] };
        if (/FROM dbo\.SOHD WITH \(HOLDLOCK\)/.test(text) && /CONVERT\(VARCHAR\(50\), SOID\)/.test(text)) return { recordset: [] };
        if (/SELECT TOP 2 SOID/.test(text)) return { recordset: current.nativeMatch };
        if (/UPDATE wf\.CouponReservation/.test(text)) { updates.push(p); return { rowsAffected: [1] }; }
        return { recordset: [] };
      });
      return fn(tx);
    },
  });
  assert.equal(res.healedCount, 1);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].id, 99);
  assert.equal(updates[0].soid, '292999');
  assert.equal(events[0].action, 'HEAL_CARRIER_SOID');
});

test('releaseUnconsumedShippedReservations handles Consumed=0 (CANCELLED) and partial (CONSUMED) with incident + ChangeEvent', async () => {
  const candidates = [
    { Id: 51, CouponId: 1001, CouponNo: 'D6906171', GoodId: 1114, ReservedQty: 1, ConsumedQty: 0, CarrierSoId: '292095', CarrierDocuNo: 'K69-03713', BookingSOID: 292095, BookingDocuNo: 'K69-03713', WghdId: 7218, DateOut: new Date('2026-12-17T19:56:00Z'), MoveBill: '6907115', RedemtionID: 191685 },
    { Id: 53, CouponId: 1002, CouponNo: 'D6906169', GoodId: 1126, ReservedQty: 5, ConsumedQty: 1, CarrierSoId: '292095', CarrierDocuNo: 'K69-03713', BookingSOID: 292095, BookingDocuNo: 'K69-03713', WghdId: 7218, DateOut: new Date('2026-12-17T19:56:00Z'), MoveBill: '6907115', RedemtionID: 191685 },
  ];
  const updates = [];
  const events = [];
  const incidents = [];
  const res = await releaseUnconsumedShippedReservations({}, {
    settlementSource: 'wf.CouponReservationSettlement',
    wfQuery: async () => ({ recordset: candidates }),
    assertPrimaryDatabase: async () => {},
    assertNoActiveAuthorization: async () => {},
    logChangeEvent: async (_tx, ev) => events.push(ev),
    recordIncidentTx: async (_tx, inc) => incidents.push(inc),
    wfTransaction: async fn => {
      let cur = null;
      const tx = mockTx((text, p) => {
        if (/SELECT Id, CouponId, RTRIM\(CouponNo\)/.test(text)) {
          cur = candidates.find(c => c.Id === p.id);
          return { recordset: [{ ...cur, Status: 'RESERVED' }] };
        }
        if (/FROM dbo\.WGHD w2/.test(text)) return { recordset: [] }; // no other open WGHD
        if (/FROM dbo\.WFRedemtionDT rd WITH \(HOLDLOCK\)/.test(text) && /TotalSettled/.test(text)) return { recordset: [] }; // no unsettled
        if (/FROM dbo\.WFRedemtionDT rd WITH \(HOLDLOCK\)/.test(text) && /ORDER BY rd\.Listno/.test(text)) {
          return {
            recordset: cur.Id === 51
              ? [{ CouponNo: 'D6905119', GoodQty: 1, GoodID: 1114 }]
              : [{ CouponNo: 'D6906169', GoodQty: 1, GoodID: 1126 }, { CouponNo: 'C6906768', GoodQty: 4, GoodID: 1126 }],
          };
        }
        if (/UPDATE wf\.CouponReservation/.test(text)) { updates.push(p); return { rowsAffected: [1] }; }
        return { recordset: [] };
      });
      return fn(tx);
    },
  });

  assert.equal(res.releasedCount, 2);
  assert.equal(updates[0].newStatus, 'CANCELLED'); // Res #51 (0/1t)
  assert.equal(updates[1].newStatus, 'CONSUMED');  // Res #53 (1/5t)
  assert.equal(events.length, 2);
  assert.equal(incidents.length, 2);
  assert.equal(incidents[0].type, 'COUPON_SHORT_OR_SWAPPED_AT_SHIP');
  assert.match(incidents[0].detail, /D6905119/);
  assert.match(incidents[1].detail, /C6906768/);
});

test('detectScaleIncidents catches BOOKING_AFTER_TRUCK_ARRIVAL and BOOKING_SHORT_LEAD_TIME with UTC vs BKK+7 math', async () => {
  const recorded = [];
  // Order created at 02:00:00Z (= 09:00:00 BKK)
  // Row 1: truck registered at 08:55 BKK (before order -> -5 min -> BOOKING_AFTER_TRUCK_ARRIVAL)
  // Row 2: truck registered at 09:06 BKK (+6 min -> BOOKING_SHORT_LEAD_TIME with coupon tag)
  // Row 3: truck registered at 10:00 BKK (+60 min -> OK)
  const scaleRows = [
    { WghdId: 1, SPID: 10, CarNo: '1กข1111', BillPlate: '1กข1111', DateReg: '2026-12-22T08:55:00Z', DateIn: '2026-12-22T08:56:00Z', DateOut: '2026-12-22T09:30:00Z', WeightNet: 10000, TotalTon: 10, DocuNo: 'I69-1', AppvFlag: 'Y', ApprovedAt: '2026-12-22T08:50:00Z', SoCreatedAtUtc: '2026-12-22T02:00:00Z', HasCouponDrawn: 0 },
    { WghdId: 2, SPID: 11, CarNo: '2กข2222', BillPlate: '2กข2222', DateReg: '2026-12-22T09:06:00Z', DateIn: '2026-12-22T09:10:00Z', DateOut: '2026-12-22T09:40:00Z', WeightNet: 10000, TotalTon: 10, DocuNo: 'I69-2', AppvFlag: 'Y', ApprovedAt: '2026-12-22T09:02:00Z', SoCreatedAtUtc: '2026-12-22T02:00:00Z', HasCouponDrawn: 1 },
    { WghdId: 3, SPID: 12, CarNo: '3กข3333', BillPlate: '3กข3333', DateReg: '2026-12-22T10:00:00Z', DateIn: '2026-12-22T10:05:00Z', DateOut: '2026-12-22T10:30:00Z', WeightNet: 10000, TotalTon: 10, DocuNo: 'I69-3', AppvFlag: 'Y', ApprovedAt: '2026-12-22T09:30:00Z', SoCreatedAtUtc: '2026-12-22T02:00:00Z', HasCouponDrawn: 0 },
  ];
  await detectScaleIncidents('2026-12-01', { minPct: -2, maxPct: 2 }, {
    query: async () => ({ recordset: scaleRows }),
    record: async inc => recorded.push(inc),
    readMinLeadMinutes: async () => 15,
  });
  assert.equal(recorded.length, 2);
  assert.equal(recorded[0].type, 'BOOKING_AFTER_TRUCK_ARRIVAL');
  assert.match(recorded[0].detail, /5 นาที/);
  assert.equal(recorded[1].type, 'BOOKING_SHORT_LEAD_TIME');
  assert.match(recorded[1].detail, /6 นาที/);
  assert.match(recorded[1].detail, /ตัดตั๋วปุ๋ย/);

  // Setting = 0 disables BOOKING_SHORT_LEAD_TIME (still records BOOKING_AFTER_TRUCK_ARRIVAL)
  const recOff = [];
  await detectScaleIncidents('2026-12-01', { minPct: -2, maxPct: 2 }, {
    query: async () => ({ recordset: scaleRows }),
    record: async inc => recOff.push(inc),
    readMinLeadMinutes: async () => 0,
  });
  assert.equal(recOff.length, 1);
  assert.equal(recOff[0].type, 'BOOKING_AFTER_TRUCK_ARRIVAL');
});

test('GET /api/so/truck-on-scale-check is accessible to SALES role (no 403)', async () => {
  const db = h.installDbStub(({ text }) => {
    if (/FROM dbo\.WGHD w WITH \(NOLOCK\)/.test(text)) {
      return [{ WghdId: 7489, Status: '2', CarNo: 'อย71-6264', SPID: 292190, DateReg: new Date(), DateIn: new Date() }];
    }
    return [];
  }, { activeUserIds: h.TEST_USERS, strictTypedInputs: true });
  const app = await h.startApp([['/api/so', '../../routes/so']]);
  try {
    const res = await app.call('GET', '/api/so/truck-on-scale-check?plate=%E0%B8%AD%E0%B8%A271-6264', { user: { sub: 1, role: 'SALES' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.onScale, true);
    assert.equal(res.body.matches[0].wghdId, 7489);
  } finally {
    await app.close();
    assert.ok(db);
  }
});
