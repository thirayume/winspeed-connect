'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let unmatchedRowsFixture = [];
let goLiveCutoffFixture = null;

const db = h.installDbStub(({ text }) => {
  if (/COL_LENGTH\('wf\.CouponReservation', 'ConsumedQty'\)/i.test(text)) {
    return [{ hasConsumedQty: 1, hasTable: 1 }];
  }
  if (/OBJECT_ID\('wf\.CouponReservationSettlement'/i.test(text)) {
    return [{ ok: 1 }];
  }
  if (/COUPON_GOLIVE_CUTOFF_DATE/i.test(text)) {
    return goLiveCutoffFixture
      ? [{ SettingKey: 'COUPON_GOLIVE_CUTOFF_DATE', SettingValue: goLiveCutoffFixture }]
      : [];
  }
  if (/FROM dbo\.WFCoupon c/i.test(text)) {
    return [{
      couponId: 4015,
      couponNo: 'C6907575',
      sourceSoId: 1001,
      sourceDocuNo: 'I69-04015',
      ownerCustId: '1086',
      ownerCustName: 'บริษัท ทดสอบ จำกัด',
      goodId: 10,
      goodCode: '46-0-0',
      goodName: '46-0-0 โฟม ตรารถเกษตร',
      goodPrice: 15000,
      totalQty: 600,
      nativeRemainingQty: 538.75,
      reservedQty: 20,
      availableQty: 518.75,
      rightType: 'OWNER',
      beneficiaryReason: null,
      beneficiaryExpiry: null,
      sourceDocuDate: new Date('2026-09-15T00:00:00Z'),
      controlExpiryDate: new Date('2026-12-14T00:00:00Z'),
      controlExpiryOverride: 0,
      sourceWithinWindow: 1,
      ownerDocumentWithinScope: 1,
    }];
  }
  if (/FROM dbo\.WFRedemtionDT rd WITH \(NOLOCK\)/i.test(text)) {
    return unmatchedRowsFixture;
  }
  return [];
}, { businessDate: '2026-06-01', activeUserIds: h.TEST_USERS });

const windowPath = require.resolve('../services/global-data-window-store');
require.cache[windowPath] = {
  id: windowPath,
  filename: windowPath,
  loaded: true,
  exports: {
    readGlobalDataWindow: async () => require('../services/data-window').boundaries('2026-06-01'),
  },
};

const { getCouponsForCustomer } = require('../services/coupon-service');

test.beforeEach(() => {
  unmatchedRowsFixture = [];
  goLiveCutoffFixture = null;
  db.calls.length = 0;
});

test('hasUnmatchedCuts filters out cancelled 116s, pre-reservation 116s, and cuts before cutoff/window floor', async () => {
  goLiveCutoffFixture = '2026-11-01';
  unmatchedRowsFixture = []; // Only historical pre-reservation 116 existed -> DB returns 0 rows after filtering

  const res = await getCouponsForCustomer('1086', { goodId: 10 });
  assert.equal(res.length, 1);
  assert.equal(res[0].couponNo, 'C6907575');
  assert.equal(res[0].hasUnmatchedCuts, false);

  const unQ = db.calls.find(c => /FROM dbo\.WFRedemtionDT rd WITH \(NOLOCK\)/i.test(c.text));
  assert.ok(unQ, 'should query WFRedemtionDT with reservation and floor filters');
  assert.match(unQ.text, /rh\.DocuType = 116/);
  assert.match(unQ.text, /ISNULL\(LTRIM\(RTRIM\(rh\.DocuStatus\)\), ''\) IN \('N', 'Y'\)/);
  assert.match(unQ.text, /MIN\(CAST\(DATEADD\(hour, 7, cr\.CreatedAt\) AS DATE\)\) AS EarliestResDate/);
  assert.match(unQ.text, /CAST\(rh\.DocuDate AS DATE\) >= ar\.EarliestResDate/);
  assert.match(unQ.text, /CAST\(rh\.DocuDate AS DATE\) >= @unmatchedFloorDate/);
  assert.equal(unQ.inputs.unmatchedFloorDate, '2026-11-01');
});

test('hasUnmatchedCuts sets true and uses businessDate floor when go-live cutoff is unset', async () => {
  goLiveCutoffFixture = null;
  unmatchedRowsFixture = [{ CouponID: 4015 }];

  const res = await getCouponsForCustomer('1086', { goodId: 10 });
  assert.equal(res.length, 1);
  assert.equal(res[0].hasUnmatchedCuts, true);

  const unQ = db.calls.find(c => /FROM dbo\.WFRedemtionDT rd WITH \(NOLOCK\)/i.test(c.text));
  assert.ok(unQ);
  assert.equal(unQ.inputs.unmatchedFloorDate, '2026-06-01');
});
