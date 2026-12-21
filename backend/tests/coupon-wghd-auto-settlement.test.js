'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const h = require('./helpers/route-harness.cjs');

let customHandler = () => [];
const db = h.installDbStub((call) => {
  if (/COL_LENGTH\('wf\.ChangeEvent'/i.test(call.text)) return [{ HasCol: 1 }];
  if (/COL_LENGTH\('wf\.CouponReservation', 'ConsumedQty'\)/i.test(call.text)) return [{ hasConsumedQty: 8, hasTable: 12345 }];
  const legacy = require('./helpers/native-hold-legacy.cjs')(call.text);
  if (legacy) return legacy.recordset;
  return customHandler(call);
}, { businessDate: '2026-01-01', activeUserIds: h.TEST_USERS });

const windowPath = require.resolve('../services/global-data-window-store');
require.cache[windowPath] = {
  id: windowPath,
  filename: windowPath,
  loaded: true,
  exports: {
    readGlobalDataWindow: async () => require('../services/data-window').boundaries('2026-01-01'),
  },
};

const { matchCutsToReservations } = require('../services/coupon-settlement-matcher');
const couponService = require('../services/coupon-service');
const { createCouponSettlementWorker } = require('../services/coupon-settlement-worker');

test.beforeEach(() => {
  customHandler = () => [];
  db.calls.length = 0;
  couponService._resetMigration139Cache();
});

test('1. Stage 0 WGHD authoritative 1:1 match settles despite plate formatting diffs and pre-synced DRAFT ReservedSOID', async () => {
  // Pure matcher: plate format diff + ReservedSOID match under requireAuthoritativeLink: true
  const pure = matchCutsToReservations(
    [
      {
        id: '38', couponId: 248725, reservedQty: 10, remainingReservedQty: 10,
        carrierSoId: '292044', carrierDocuNo: 'I69-05734', nativeSoid: '292044',
        plate: 'สร.70-3587/3588 (ตัดตั๋ว)', confirmDate: '2026-12-15',
      },
      {
        id: '83', couponId: 248725, reservedQty: 30.5, remainingReservedQty: 30.5,
        carrierSoId: '164', carrierDocuNo: 'I69-05831', nativeSoid: '292162',
        plate: 'นม.70-5931\\9744', confirmDate: '2026-12-22', // later confirmDate does not block authoritative WGHD
      },
    ],
    [
      {
        redemptionId: '190057', couponId: 248725, couponNo: 'C6908592', goodQty: 10,
        docuNo: '6907002', docuDate: '2026-12-15', carLicense: 'สร70-3587/3588',
        authoritativeCarrierDocuNos: ['I69-05734'], authoritativeCarrierSoIds: ['292044'],
      },
      {
        redemptionId: '188137', couponId: 248725, couponNo: 'C6908592', goodQty: 30.5,
        docuNo: '6907311', docuDate: '2026-12-21', carLicense: 'นม70-5931/9744',
        authoritativeCarrierDocuNos: [], authoritativeCarrierSoIds: ['292162'], // matches via ReservedSOID
      },
    ],
    { requireAuthoritativeLink: true, goLiveCutoffDate: '2026-01-01' }
  );

  assert.equal(pure.matches.length, 2);
  assert.equal(pure.ambiguous.length, 0);
  assert.equal(pure.doubleCountedQty, 40.5);
  assert.equal(pure.matches[0].reservationId, '38');
  assert.equal(pure.matches[0].matchMethod, 'WGHD_AUTHORITATIVE');
  assert.equal(pure.matches[0].couponNo, 'C6908592');
  assert.equal(pure.matches[1].reservationId, '83');
  assert.equal(pure.matches[1].matchMethod, 'WGHD_AUTHORITATIVE');

  // Service write path: settleCouponReservations writes AUTO_WGHD note and AUTO_WGHD_SETTLEMENT ChangeEvent
  const inserted = [];
  const updated = [];
  const events = [];
  const mockTx = {
    request() {
      const inputs = {};
      return {
        input(k, _t, v) { inputs[k] = v; return this; },
        async query(text) {
          const legacy = require('./helpers/native-hold-legacy.cjs')(text);
          if (legacy) return legacy;
          if (text.includes('SELECT 1 FROM wf.CouponReservationSettlement')) return { recordset: [] };
          if (text.includes('INSERT INTO wf.CouponReservationSettlement')) {
            inserted.push({ ...inputs });
            return { rowsAffected: [1] };
          }
          if (text.includes('UPDATE wf.CouponReservation')) {
            updated.push({ ...inputs });
            return { rowsAffected: [1] };
          }
          return { recordset: [] };
        },
      };
    },
  };

  const result = await couponService.settleCouponReservations(248725, null, {
    checkMigration139: async () => true,
    settlementPolicy: { settlementWindowDays: 3, goLiveCutoffDate: '2026-01-01' },
    validateSettlementSnapshot: async () => {},
    wfTransaction: async (fn) => fn(mockTx),
    logChangeEvent: async (_tx, ev) => { events.push(ev); },
    wfQuery: async (text) => {
      const legacy = require('./helpers/native-hold-legacy.cjs')(text);
      if (legacy) return legacy;
      if (text.includes('FROM wf.CouponReservation cr')) {
        return {
          recordset: [{
            Id: 38, CouponId: 248725, CarrierSoId: '292044', CarrierDocuNo: 'I69-05734',
            NativeSoid: 292044, ReservedQty: 10, ConsumedQty: 0, RemainingReservedQty: 10,
            CreatedAt: new Date('2026-12-15T01:56:00Z'), TripPlate: 'สร.70-3587/3588',
            ConfirmDate: new Date('2026-12-15T01:58:00Z'),
          }],
        };
      }
      if (text.includes('FROM dbo.WFRedemtionDT rd')) {
        return {
          recordset: [{
            RedemtionID: 190057, CouponID: 248725, CouponNo: 'C6908592', GoodQty: 10,
            DocuNo: '6907002', RedemptionDocuNo: '6907002', DocuDate: new Date('2026-12-15T00:00:00Z'),
            CarLicense: 'สร70-3587/3588', IssueName: null,
          }],
        };
      }
      if (text.includes('FROM dbo.WGHD w')) {
        return {
          recordset: [{ MoveBill: '6907002', DocuNo: 'I69-05734', HeaderSoid: 292044, DetailSoid: null }],
        };
      }
      return { recordset: [] };
    },
  });

  assert.equal(result.settledCount, 1);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].note, 'AUTO_WGHD: 103 I69-05734 -> 116 6907002');
  assert.equal(inserted[0].uid, null);
  assert.equal(updated.length, 1);
  assert.equal(updated[0].qty, 10);
  assert.equal(events.length, 1);
  assert.equal(events[0].reasonCode, 'AUTO_WGHD_SETTLEMENT');
  assert.equal(events[0].afterJson.matchMethod, 'WGHD_AUTHORITATIVE');
  assert.equal(events[0].userId, 'SYSTEM');
});

test('2. Stage 0 WGHD partial cut consumes only cut quantity and leaves remainder RESERVED', () => {
  const res = matchCutsToReservations(
    [{
      id: '53', couponId: 250001, reservedQty: 5, remainingReservedQty: 5,
      carrierSoId: '97', carrierDocuNo: 'K69-03713', nativeSoid: '292095',
      plate: '70-1111', confirmDate: '2026-12-17',
    }],
    [{
      redemptionId: '191685', couponId: 250001, couponNo: 'D6906169', goodQty: 1,
      docuNo: '6907115', docuDate: '2026-12-17', carLicense: '70-1111',
      authoritativeCarrierDocuNos: ['K69-03713'], authoritativeCarrierSoIds: ['292095'],
    }],
    { requireAuthoritativeLink: true }
  );

  assert.equal(res.matches.length, 1);
  assert.equal(res.matches[0].matchedQty, 1);
  assert.equal(res.matches[0].isPartial, true);
  assert.equal(res.matches[0].remainingReservedQty, 4);
  assert.equal(res.matches[0].matchMethod, 'WGHD_AUTHORITATIVE');
  assert.equal(res.unmatchedReservations.length, 1);
  assert.equal(res.unmatchedReservations[0].remainingReservedQty, 4);
});

test('3. Stage 0 WGHD overcut and multiple candidates are held in ambiguous without settling', () => {
  const overcut = matchCutsToReservations(
    [{
      id: '70', couponId: 250002, reservedQty: 4, remainingReservedQty: 4,
      carrierSoId: '300001', carrierDocuNo: 'I69-05900', nativeSoid: '300001',
      plate: '70-2222', confirmDate: '2026-12-18',
    }],
    [{
      redemptionId: '192001', couponId: 250002, couponNo: 'C6909001', goodQty: 5,
      docuNo: '6907200', docuDate: '2026-12-18', carLicense: '70-2222',
      authoritativeCarrierDocuNos: ['I69-05900'], authoritativeCarrierSoIds: ['300001'],
    }],
    { requireAuthoritativeLink: true }
  );

  assert.equal(overcut.matches.length, 0);
  assert.equal(overcut.ambiguous.length, 1);
  assert.equal(overcut.ambiguous[0].reason, 'CUT_EXCEEDS_RESERVATION');
  assert.equal(overcut.ambiguous[0].couponId, 250002);
  assert.equal(overcut.ambiguous[0].couponNo, 'C6909001');
  assert.deepEqual(overcut.ambiguous[0].candidateReservationIds, ['70']);

  const multi = matchCutsToReservations(
    [
      { id: '71', couponId: 250002, reservedQty: 5, remainingReservedQty: 5, carrierDocuNo: 'I69-05901', plate: '70-2222', confirmDate: '2026-12-18' },
      { id: '72', couponId: 250002, reservedQty: 5, remainingReservedQty: 5, carrierDocuNo: 'I69-05901', plate: '70-2222', confirmDate: '2026-12-18' },
    ],
    [{
      redemptionId: '192002', couponId: 250002, couponNo: 'C6909001', goodQty: 5,
      docuNo: '6907201', docuDate: '2026-12-18', carLicense: '70-2222',
      authoritativeCarrierDocuNos: ['I69-05901'], authoritativeCarrierSoIds: [],
    }],
    { requireAuthoritativeLink: true }
  );

  assert.equal(multi.matches.length, 0);
  assert.equal(multi.ambiguous.length, 1);
  assert.equal(multi.ambiguous[0].reason, 'MULTIPLE_CANDIDATE_RESERVATIONS');
  assert.deepEqual(multi.ambiguous[0].candidateReservationIds, ['71', '72']);
});

test('4. Plate-only match without WGHD link remains held as AUTHORITATIVE_LINK_REQUIRED', () => {
  const res = matchCutsToReservations(
    [{
      id: '90', couponId: 250003, reservedQty: 10, remainingReservedQty: 10,
      carrierSoId: '300010', carrierDocuNo: 'I69-05910', plate: '70-3333', confirmDate: '2026-12-18',
    }],
    [{
      redemptionId: '192010', couponId: 250003, couponNo: 'C6909010', goodQty: 10,
      docuNo: '6907210', docuDate: '2026-12-18', carLicense: '70-3333',
      authoritativeCarrierDocuNos: [], authoritativeCarrierSoIds: [],
    }],
    { requireAuthoritativeLink: true }
  );

  assert.equal(res.matches.length, 0);
  assert.equal(res.ambiguous.length, 1);
  assert.equal(res.ambiguous[0].reason, 'AUTHORITATIVE_LINK_REQUIRED');
  assert.equal(res.unmatchedCuts[0].reason, 'AUTHORITATIVE_LINK_REQUIRED');
});

test('5. loadWghdAuthoritativeLinks enforces WGType=SO, Status=3, DateOut IS NOT NULL, isMulti=1, and batches <= 200', async () => {
  const queries = [];
  const docNos = Array.from({ length: 205 }, (_, i) => `690${String(i).padStart(4, '0')}`);
  const map = await couponService.loadWghdAuthoritativeLinks(async (text, inputs) => {
    queries.push({ text, inputs });
    return {
      recordset: [
        { MoveBill: '6900000', DocuNo: 'I69-05734', HeaderSoid: 292044, DetailSoid: 292045 },
      ],
    };
  }, docNos);

  assert.equal(queries.length, 2);
  assert.equal(Object.keys(queries[0].inputs).length, 200);
  assert.equal(Object.keys(queries[1].inputs).length, 5);
  for (const q of queries) {
    assert.match(q.text, /w\.WGType\s*=\s*'SO'/);
    assert.match(q.text, /RTRIM\(w\.Status\)\s*=\s*'3'/);
    assert.match(q.text, /w\.DateOut\s+IS\s+NOT\s+NULL/);
    assert.match(q.text, /ISNULL\(w\.isMulti,\s*0\)\s*=\s*1/);
    assert.doesNotMatch(q.text, /\bTRY_CAST\b|\bCONCAT\b|\bIIF\b/i);
  }
  const hit = map.get('6900000');
  assert.deepEqual(hit.carrierDocuNos, ['I69-05734']);
  assert.deepEqual(hit.carrierSoIds, ['292044', '292045']);
});

test('6. Background worker enforces disabled flags, single-flight lock, primary DB targeting, and per-coupon error isolation', async () => {
  // Disabled flags
  const w1 = createCouponSettlementWorker({ env: { DISABLE_BACKGROUND_WORKERS: 'true' }, logger: { log() {}, error() {} } });
  assert.equal(w1.start(), false);
  const w2 = createCouponSettlementWorker({ env: { COUPON_AUTO_SETTLE_DISABLED: 'true' }, logger: { log() {}, error() {} } });
  assert.equal(w2.start(), false);

  // Single-flight, primary DB routing, and error isolation
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let targetCalls = [];
  const settledCoupons = [];
  const mockDb = {
    DEFAULT_TARGET: 'onprem',
    runWithTarget: async (target, fn, dbName) => {
      targetCalls.push({ target, dbName });
      return fn();
    },
    wfQuery: async (text) => {
      const legacy = require('./helpers/native-hold-legacy.cjs')(text);
      if (legacy) return legacy;
      if (text.includes('SELECT DISTINCT cr.CouponId')) {
        return { recordset: [{ CouponId: 101 }, { CouponId: 102 }] };
      }
      return { recordset: [] };
    },
  };
  const mockCouponService = {
    checkMigration139: async () => true,
    cleanupStaleCouponReservations: async () => ({ cancelledWinspeed103: [], expiredDrafts: [], totalCancelled: 0 }),
    settleCouponReservations: async (couponId) => {
      if (couponId === 101) {
        await firstGate;
        throw Object.assign(new Error('SIMULATED_COUPON_ERROR'), { code: 'SIMULATED_COUPON_ERROR' });
      }
      settledCoupons.push(couponId);
      return { settledCount: 1 };
    },
  };

  const worker = createCouponSettlementWorker({
    env: { ONPREM_DB_NAME: 'dbwins_worldfert9' },
    db: mockDb,
    couponService: mockCouponService,
    activeDb: { primaryDatabase: () => 'dbwins_worldfert9' },
    logger: { log() {}, error() {} },
  });

  const run1 = worker.runOnce();
  const run2 = await worker.runOnce();
  assert.deepEqual(run2, { skipped: true });

  releaseFirst();
  const res1 = await run1;
  assert.equal(res1.skipped, false);
  assert.equal(res1.processedCoupons, 2);
  assert.equal(res1.failedCoupons, 1);
  assert.equal(res1.totalSettled, 1);
  assert.deepEqual(settledCoupons, [102]);
  assert.deepEqual(targetCalls, [{ target: 'onprem', dbName: 'dbwins_worldfert9' }]);
});

test('7. Draft TTL, bind ExpiresAt=NULL in routes/so.js, and cleanupStaleCouponReservations for cancelled 103 + expired/orphan drafts', async () => {
  assert.equal(couponService.isUnboundDraftCarrier(''), true);
  assert.equal(couponService.isUnboundDraftCarrier('DRAFT'), true);
  assert.equal(couponService.isUnboundDraftCarrier('TRIP-3-DRAFT'), true);
  assert.equal(couponService.isUnboundDraftCarrier('292044'), false);

  // Verify routes/so.js clears ExpiresAt = NULL when binding Draft SO on both create and edit
  const soRouteSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'so.js'), 'utf8');
  const clearMatches = soRouteSrc.match(/UPDATE wf\.CouponReservation[\s\S]{0,250}ExpiresAt\s*=\s*NULL/g) || [];
  assert.ok(clearMatches.length >= 2, 'Expected ExpiresAt = NULL in both create and edit Draft SO coupon reservation bindings');

  // Verify cleanupStaleCouponReservations cancels both WinSpeed-cancelled 103 and expired/orphan draft with locked re-checks,
  // and NEVER cancels an expired row that is attached to a saved/confirmed SO.
  const updates = [];
  const auditEvents = [];
  let draftSqlSeen = '';
  const mockTx = {
    request() {
      const args = {};
      return {
        input(k, _t, v) { args[k] = v; return this; },
        async query(text) {
          if (text.includes('CarrierSoId, CarrierDocuNo FROM wf.CouponReservation')) {
            return { recordset: [{ Id: args.id, Status: 'RESERVED', ReservedQty: 10, ConsumedQty: 0, CarrierSoId: '292100', CarrierDocuNo: 'I69-05800' }] };
          }
          if (text.includes('AS VerifiedCancelledSoid')) {
            return { recordset: [{ VerifiedCancelledSoid: args.soid }] };
          }
          if (text.includes('CarrierSoId, ExpiresAt FROM wf.CouponReservation')) {
            if (args.id === 999) {
              // Row with past ExpiresAt that IS attached to a saved SO
              return { recordset: [{ Id: 999, Status: 'RESERVED', ReservedQty: 15, ConsumedQty: 0, CarrierSoId: '292200', ExpiresAt: new Date('2026-12-01T00:00:00Z') }] };
            }
            return { recordset: [{ Id: args.id, Status: 'RESERVED', ReservedQty: 20, ConsumedQty: 0, CarrierSoId: 'TRIP-3-DRAFT', ExpiresAt: null }] };
          }
          if (text.includes('AS IsAttached')) {
            return { recordset: args.id === 999 ? [{ IsAttached: 1 }] : [] };
          }
          if (text.includes('AS HasSettlement')) return { recordset: [] };
          if (text.includes('UPDATE wf.CouponReservation')) {
            updates.push({ text, args: { ...args } });
            return { rowsAffected: [1] };
          }
          return { recordset: [] };
        },
      };
    },
  };

  const cleanupRes = await couponService.cleanupStaleCouponReservations({
    actorUserId: null,
    ttlMinutes: 120,
    deps: {
      assertPrimaryDatabase: async () => {},
      assertNoActiveAuthorization: async () => {},
      wfTransaction: async (fn) => fn(mockTx),
      logChangeEvent: async (_tx, ev) => { auditEvents.push(ev); },
      wfQuery: async (text) => {
        if (text.includes('soh.DocuStatus') && text.includes('CancelledSoid')) {
          return { recordset: [{ Id: 501, CouponId: 248725, CarrierSoId: '292100', CarrierDocuNo: 'I69-05800', ReservedQty: 10, CancelledSoid: 292100, CancelledDocuNo: 'I69-05800' }] };
        }
        if (text.includes('DATEADD(minute, -@ttlMinutes, GETUTCDATE())')) {
          draftSqlSeen = text;
          return {
            recordset: [
              { Id: 1, CouponId: 246977, CarrierSoId: 'TRIP-3-DRAFT', CarrierDocuNo: 'บิลร่าง', ReservedQty: 20, CreatedAt: new Date('2026-11-25T05:08:30Z'), ExpiresAt: null },
              { Id: 999, CouponId: 246977, CarrierSoId: '292200', CarrierDocuNo: 'I69-05999', ReservedQty: 15, CreatedAt: new Date('2026-12-01T00:00:00Z'), ExpiresAt: new Date('2026-12-01T02:00:00Z') },
            ],
          };
        }
        return { recordset: [] };
      },
    },
  });

  // Outer SQL applies NOT EXISTS guards to BOTH ExpiresAt<=now and legacy orphan DRAFT branches
  assert.match(draftSqlSeen, /NOT EXISTS \(SELECT 1 FROM wf\.SalesOrder so[\s\S]+NOT EXISTS \(SELECT 1 FROM wf\.SalesOrderLine sol[\s\S]+NOT EXISTS \(SELECT 1 FROM wf\.SalesOrderLineExt ext[\s\S]+NOT EXISTS \(SELECT 1 FROM dbo\.SOHD soh[\s\S]+cr\.ExpiresAt IS NOT NULL AND cr\.ExpiresAt <= GETUTCDATE\(\)/);

  assert.deepEqual(cleanupRes.cancelledWinspeed103, [501]);
  assert.deepEqual(cleanupRes.expiredDrafts, [1]);
  assert.equal(cleanupRes.cancelledWinSpeedCount, 1);
  assert.equal(cleanupRes.expiredDraftCount, 1);
  assert.equal(cleanupRes.totalCancelled, 2);
  assert.equal(updates.length, 2);
  assert.ok(!updates.some(u => u.args.id === 999), 'Attached reservation with past ExpiresAt must NEVER be cancelled');
  assert.match(updates[0].text, /CancelReason = 'WINSPEED_103_CANCELLED'/);
  assert.match(updates[1].text, /CancelReason = 'UNSAVED_DRAFT_EXPIRED'/);
  assert.equal(auditEvents[0].action, 'AUTO_CANCEL_WINSPEED_103');
  assert.equal(auditEvents[1].action, 'AUTO_EXPIRE_DRAFT');
});

test('8. manualSettleCouponCut supports audited overrideBeneficiary with mandatory reason', async () => {
  const makeFixture = () => {
    const writes = [];
    const req = () => {
      const inputs = {};
      return {
        input(k, _t, v) { inputs[k] = v; return this; },
        async query(text) {
          writes.push({ text, inputs: { ...inputs } });
          const legacy = require('./helpers/native-hold-legacy.cjs')(text);
          if (legacy) return legacy;
          if (/UPDATE wf\.CouponReservation/.test(text)) return { rowsAffected: [1], recordset: [{ Status: 'CONSUMED' }] };
          return { rowsAffected: [1], recordset: [] };
        },
      };
    };
    return {
      writes,
      deps: {
        checkMigration139: async () => true,
        settlementPolicy: { settlementWindowDays: 3, goLiveCutoffDate: '2026-01-01' },
        validateSettlementSnapshot: async () => {},
        validateManualSettlementWindow: async () => {},
        assertSettledSourcesUnchanged: async () => {},
        couponVisible: async () => true,
        reservationsVisible: async () => true,
        wfTransaction: async (fn) => fn({ request: req }),
        wfQuery: async (text) => {
          const legacy = require('./helpers/native-hold-legacy.cjs')(text);
          if (legacy) return legacy;
          if (/FROM wf\.CouponReservation cr/.test(text)) {
            return {
              recordset: [{
                Id: 38, CouponId: 248725, CarrierSoId: '292044', CarrierDocuNo: 'I69-05734', TripId: 51,
                ReservedQty: 10, ConsumedQty: 0, RemainingReservedQty: 10,
                BeneficiaryCustId: '1001', OwnerCustId: '1001', Status: 'RESERVED',
                CreatedAt: new Date('2026-12-15T01:56:00Z'), TripPlate: 'อด70-7220/7221',
                BeneficiaryName: 'สหกรณ์ กขค จำกัด', BeneficiaryCode: '0347004',
              }],
            };
          }
          if (/FROM dbo\.WFRedemtionDT rd/.test(text)) {
            return {
              recordset: [{
                RedemtionID: 190057, CouponID: 248725, OriginalGoodQty: 10, GoodQty: 10,
                DocuNo: '6907002', RedemptionDocuNo: '6907002',
                DocuDate: new Date('2026-12-15T00:00:00Z'), CarLicense: 'อด70-7220/7221',
                IssueName: 'ชื่อคนขับไม่ตรงลูกค้า',
              }],
            };
          }
          if (/FROM wf\.CouponReservationSettlement/.test(text)) return { recordset: [] };
          return { recordset: [] };
        },
      },
    };
  };

  const base = {
    reservationId: 38, redemptionId: 190057,
    reason: 'ตรวจใบชั่งและใบขน 6907002 ตรงกันแล้ว',
    actor: { userId: 40, role: 'ACCOUNTING' },
    dataWindow: { businessDate: '2026-01-01' },
  };

  // Mismatch without override -> 400
  await assert.rejects(
    couponService.manualSettleCouponCut({ ...base, deps: makeFixture().deps }),
    (e) => e.status === 400 && /Beneficiary mismatch/.test(e.message)
  );

  // Override without reason -> 400
  await assert.rejects(
    couponService.manualSettleCouponCut({ ...base, overrideBeneficiary: true, overrideBeneficiaryReason: '   ', deps: makeFixture().deps }),
    (e) => e.status === 400 && /IssueName/.test(e.message)
  );

  // Override with reason -> succeeds and records in Note + ChangeEvent
  const ok = makeFixture();
  const res = await couponService.manualSettleCouponCut({
    ...base,
    overrideBeneficiary: true,
    overrideBeneficiaryReason: 'คนขับรถมารับแทนลูกค้า',
    deps: ok.deps,
  });
  assert.equal(res.success, true);
  assert.equal(res.status, 'CONSUMED');
  const ins = ok.writes.find(w => /INSERT INTO wf\.CouponReservationSettlement/.test(w.text));
  assert.match(ins.inputs.note, /\(ยกเว้นชื่อผู้รับ\): คนขับรถมารับแทนลูกค้า/);
  const ce = ok.writes.find(w => /INSERT INTO wf\.ChangeEvent/.test(w.text));
  const after = JSON.parse(ce.inputs.afterJson);
  assert.equal(after.overrideBeneficiary, true);
  assert.equal(after.overrideBeneficiaryReason, 'คนขับรถมารับแทนลูกค้า');
});

test('9. getCouponsForCustomer returns redeemedQty, consumedQty, and activeReservations[]; previewSettlementQueue is read-only', async () => {
  customHandler = ({ text }) => {
    if (/FROM dbo\.WFCoupon c/i.test(text)) {
      return [{
        couponId: 248725, couponNo: 'C6908592', sourceSoId: 281369, sourceDocuNo: 'I69-04524',
        ownerCustId: '1001', ownerCustName: 'สหกรณ์ ทดสอบ', goodId: 10, goodCode: '15-15-15',
        goodName: '15-15-15', goodPrice: 15000, totalQty: 30, nativeRemainingQty: 10,
        reservedQty: 10, availableQty: 0, rightType: 'OWNER',
        sourceDocuDate: new Date('2026-10-05T00:00:00Z'), sourceWithinWindow: 1, ownerDocumentWithinScope: 1,
      }];
    }
    if (/st\.TripCode AS TripNo/i.test(text)) {
      return [{
        Id: 38, CouponId: 248725, CarrierSoId: '292044', CarrierDocuNo: 'I69-05734',
        TripId: 51, TripNo: 'T6912-0045', TripPlate: 'อด70-7220/7221',
        ReservedQty: 10, ConsumedQty: 0, RemainingReservedQty: 10,
        CreatedAt: new Date('2026-12-15T01:56:00Z'), CarrierWithinWindow: 1, SoStatus: 'APPROVED',
      }];
    }
    if (/FROM dbo\.WFRedemtionDT rd WITH \(NOLOCK\)/i.test(text)) {
      return [{ CouponID: 248725 }];
    }
    return [];
  };

  const rows = await couponService.getCouponsForCustomer('1001');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].redeemedQty, 20);
  assert.equal(rows[0].consumedQty, 20);
  assert.equal(rows[0].hasUnmatchedCuts, true);
  assert.equal(rows[0].activeReservations.length, 1);
  assert.deepEqual(rows[0].activeReservations[0], {
    id: 38,
    carrierSoId: '292044',
    carrierDocuNo: 'I69-05734',
    tripId: 51,
    tripNo: 'T6912-0045',
    tripPlate: 'อด70-7220/7221',
    reservedQty: 10,
    consumedQty: 0,
    remainingReservedQty: 10,
    createdAt: new Date('2026-12-15T01:56:00Z'),
    soStatus: 'APPROVED',
    isOrphanDraft: false,
  });

  // previewSettlementQueue must be strictly read-only (no tx, no INSERT/UPDATE/DELETE)
  db.calls.length = 0;
  const qRes = await couponService.previewSettlementQueue({
    deps: {
      checkMigration139: async () => true,
      wfQuery: async (text) => {
        const legacy = require('./helpers/native-hold-legacy.cjs')(text);
        if (legacy) return legacy;
        if (text.includes('SELECT DISTINCT TOP (@limit) cr.CouponId')) return { recordset: [{ CouponId: 248725 }] };
        if (text.includes('AS CarrierWithinWindow')) {
          return {
            recordset: [{
              Id: 38, CouponId: 248725, CarrierSoId: '292044', CarrierDocuNo: 'I69-05734',
              NativeSoid: 292044, ReservedQty: 10, ConsumedQty: 0, RemainingReservedQty: 10,
              CreatedAt: new Date('2026-12-15T01:56:00Z'), CarrierWithinWindow: 1,
              TripPlate: 'อด70-7220/7221', ConfirmDate: new Date('2026-12-15T01:58:00Z'),
            }],
          };
        }
        if (text.includes('FROM dbo.WFRedemtionDT rd')) {
          return {
            recordset: [{
              RedemtionID: 190057, CouponID: 248725, CouponNo: 'C6908592', GoodQty: 10,
              DocuNo: '6907002', RedemptionDocuNo: '6907002', DocuDate: new Date('2026-12-15T00:00:00Z'),
              CarLicense: 'อด70-7220/7221', IssueName: null,
            }],
          };
        }
        if (text.includes('FROM dbo.WGHD w')) {
          return { recordset: [{ MoveBill: '6907002', DocuNo: 'I69-05734', HeaderSoid: 292044, DetailSoid: null }] };
        }
        if (text.includes('AS AgeMinutes')) {
          return {
            recordset: [{
              Id: 1, CouponId: 246977, CouponNo: 'C6907575', GoodName: '46-0-0',
              CarrierSoId: 'TRIP-3-DRAFT', CarrierDocuNo: 'บิลร่าง', TripId: 3,
              TripNo: 'T6911-0003', TripPlate: 'กทม70-1234', BeneficiaryCustId: '1001', BeneficiaryName: 'สหกรณ์ ทดสอบ',
              ReservedQty: 20, RemainingReservedQty: 20, CreatedAt: new Date('2026-11-25T05:08:30Z'),
              ExpiresAt: null, AgeMinutes: 150, IsExpired: 0,
            }],
          };
        }
        return { recordset: [] };
      },
    },
  });
  assert.equal(qRes.checkedCoupons, 1);
  assert.equal(qRes.autoMatchableCount, 1);
  assert.equal(qRes.staleDraftReservations.length, 1);
  assert.equal(qRes.staleDraftReservations[0].id, 1);
  assert.equal(qRes.staleDraftReservations[0].tripNo, 'T6911-0003');
  assert.equal(qRes.staleDraftReservations[0].tripPlate, 'กทม70-1234');
  assert.equal(qRes.staleDraftReservations[0].beneficiaryCustId, '1001');
  assert.equal(qRes.staleDraftReservations[0].beneficiaryName, 'สหกรณ์ ทดสอบ');
  assert.equal(qRes.staleDraftReservations[0].ageMinutes, 150);
  assert.equal(qRes.staleDraftReservations[0].ageHours, 2.5);
  assert.equal(db.calls.some(c => c.kind === 'tx' || /\b(?:INSERT|UPDATE|DELETE)\b/i.test(c.text)), false);
});

test('10. cancelReservation RBAC: ACCOUNTING may release orphan DRAFTs but gets 409 on active SO attachments while MANAGER may release', async () => {
  const makeTx = (attached) => ({
    request() {
      return {
        input() { return this; },
        async query(text) {
          const legacy = require('./helpers/native-hold-legacy.cjs')(text);
          if (legacy) return legacy;
          if (text.includes('SELECT * FROM wf.CouponReservation')) {
            return { recordset: [{ Id: 77, CouponId: 248725, Status: 'RESERVED', CreatedBy: 99, ReservedQty: 10, ConsumedQty: 0 }] };
          }
          if (text.includes('FROM wf.SalesOrderLine sol')) {
            return {
              recordset: attached
                ? [{ LineId: 1, SoId: 292044, DraftSoId: null, DraftSoStatus: null, NativeSoid: 292044, NativeDocuNo: 'I69-05734', NativeDocuStatus: 'N' }]
                : [],
            };
          }
          return { recordset: [], rowsAffected: [1] };
        },
      };
    },
  });

  // ACCOUNTING can release another user's unattached orphan DRAFT
  const orphanRes = await couponService.cancelReservation(77, 'ปล่อยใบจอง DRAFT ค้างลอย', 40, 'ACCOUNTING', { tx: makeTx(false) });
  assert.equal(orphanRes.status, 'CANCELLED');

  // ACCOUNTING gets 409 when reservation is attached to an active confirmed SO (SalesOrderLineExt)
  await assert.rejects(
    couponService.cancelReservation(77, 'พยายามปล่อยยอดบิลที่ยังเปิดอยู่', 40, 'ACCOUNTING', { tx: makeTx(true) }),
    (e) => e.status === 409 && e.code === 'RESERVATION_ALREADY_ATTACHED_TO_SO'
  );

  // MANAGER (ADMIN/C_LEVEL/MANAGER) may still release with audited reason
  const mgrRes = await couponService.cancelReservation(77, 'ผู้จัดการอนุมัติปล่อยยอดจองขัดแย้ง', 50, 'MANAGER', { tx: makeTx(true) });
  assert.equal(mgrRes.status, 'CANCELLED');
});
