'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let lockResult = 0;
let existingTripCodes = [];
let insertedTrips = [];

const user = {
  sub: 43,
  id: 43,
  actorSub: 12,
  role: 'ADMIN',
  actorRole: 'SALES',
  isImpersonating: true,
  identityMapping: {
    primaryActorUserId: 12,
    primaryEffectiveUserId: 43,
    businessActorUserId: 102,
    businessEffectiveUserId: 103,
  },
};

const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
    requireAuth: (req, _res, next) => { req.user = user; next(); },
    requireRole: () => (_req, _res, next) => next(),
    requireCapability: () => (_req, _res, next) => next(),
    canViewAllRebateAmounts: () => true,
  },
};

const policyPath = require.resolve('../services/so-pickup-policy');
const realPolicy = require(policyPath);
require.cache[policyPath] = {
  id: policyPath,
  filename: policyPath,
  loaded: true,
  exports: {
    ...realPolicy,
    resolvePickupPolicy: async () => ({ leadTimeDays: 1, strictMode: false }),
  },
};

const db = h.installDbStub(({ text, inputs, kind }) => {
  if (text.includes('sp_getapplock')) {
    return [{ LockResult: lockResult }];
  }
  if (/FROM wf\.SalesTrip WITH \(UPDLOCK, HOLDLOCK\)/.test(text) && text.includes('TripCode LIKE @prefixLike')) {
    const rawPrefix = String(inputs.prefixLike || '').replace(/%$/, '').toUpperCase();
    return existingTripCodes
      .filter(code => String(code || '').toUpperCase().startsWith(rawPrefix))
      .map(TripCode => ({ TripCode }));
  }
  if (/INSERT INTO wf\.SalesTrip/.test(text)) {
    assert.equal(kind, 'tx');
    const code = inputs.tripCode ?? inputs.code;
    insertedTrips.push(code);
    existingTripCodes.push(code);
    return [{ TripId: insertedTrips.length }];
  }
  if (/SELECT Id, EmpId, PositionCode/.test(text)) {
    return [{ Id: inputs.id, EmpId: null, PositionCode: null }];
  }
  if (/FROM wf\.PolicyAuditLog|INSERT INTO wf\.PolicyAuditLog/.test(text)) {
    return [];
  }
  return [];
});

const auditPath = require.resolve('../services/policy-contract');
require.cache[auditPath] = {
  id: auditPath,
  filename: auditPath,
  loaded: true,
  exports: {
    logChangeEvent: async () => {},
  },
};

const { formatTripCodePrefix, parseTripCodeSeq, generateNextTripCode } = require('../services/trip-code');
const { createDraftTrip } = require('../services/draft-trip-create');

let app;
test.before(async () => {
  app = await h.startApp([['/api/trips', '../../routes/trips']]);
});
test.after(async () => {
  await app.close();
});
test.beforeEach(() => {
  lockResult = 0;
  existingTripCodes = [];
  insertedTrips = [];
  db.calls.length = 0;
});

test('formatTripCodePrefix uses Bangkok (UTC+7) Buddhist year and month', () => {
  assert.equal(formatTripCodePrefix(new Date('2026-10-31T16:59:59Z')), 'T6910-');
  assert.equal(formatTripCodePrefix(new Date('2026-10-31T17:00:00Z')), 'T6911-');
  assert.equal(formatTripCodePrefix(new Date('2026-12-31T17:30:00Z')), 'T7001-');
});

test('parseTripCodeSeq parses matching numeric suffixes and ignores residuals and UUIDs', () => {
  assert.equal(parseTripCodeSeq('T6911-0001', 'T6911-'), 1);
  assert.equal(parseTripCodeSeq('t6911-0042', 'T6911-'), 42);
  assert.equal(parseTripCodeSeq('T6911-10000', 'T6911-'), 10000);
  assert.equal(parseTripCodeSeq('T6911-0001-R', 'T6911-'), 0);
  assert.equal(parseTripCodeSeq('T6911-0001-R2', 'T6911-'), 0);
  assert.equal(parseTripCodeSeq('TRIP-9c0b3afa-3a1c-4a84-b2ff-aa89861001ef', 'T6911-'), 0);
  assert.equal(parseTripCodeSeq('T6910-0099', 'T6911-'), 0);
  assert.equal(parseTripCodeSeq(null, 'T6911-'), 0);
});

test('generateNextTripCode acquires applock, uses MAX+1, handles rollover, and fails closed on lock timeout', async () => {
  const fixedNow = new Date('2026-11-27T07:00:00Z');
  assert.equal(await generateNextTripCode(db.tx, fixedNow), 'T6911-0001');
  const lockCall = db.calls.find(c => c.text.includes('sp_getapplock'));
  assert.equal(lockCall.kind, 'tx');
  assert.equal(lockCall.inputs.lockResource, 'WF_TRIP_CODE_T6911');

  existingTripCodes = ['T6911-0001', 'T6911-0001-R', 'T6911-0004', 'TRIP-old-uuid'];
  assert.equal(await generateNextTripCode(db.tx, fixedNow), 'T6911-0005');

  existingTripCodes = ['T6911-9999'];
  assert.equal(await generateNextTripCode(db.tx, fixedNow), 'T6911-10000');

  lockResult = -1;
  await assert.rejects(
    generateNextTripCode(db.tx, fixedNow),
    err => err.status === 503
  );
});

test('createDraftTrip generates short T{YY}{MM}-0001 code instead of UUID', async () => {
  const expectedPrefix = formatTripCodePrefix();
  const orders = [{ pSling: false }];
  const created = await createDraftTrip(db.tx, { sub: 63, role: 'ADMIN' }, orders, {});
  assert.equal(created.tripCode, `${expectedPrefix}0001`);
  assert.match(created.tripCode, /^T\d{4}-\d{4}$/);
  assert.equal(insertedTrips[0], created.tripCode);
});

test('POST /api/trips generates short code inside transaction when omitted and validates caller code', async () => {
  const expectedPrefix = formatTripCodePrefix();
  const r1 = await app.call('POST', '/api/trips', { body: { transRegistration: '82-1111' } });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(r1.body.tripCode, `${expectedPrefix}0001`);
  assert.ok(db.calls.some(c => c.kind === 'tx' && c.text.includes('sp_getapplock')));

  const r2 = await app.call('POST', '/api/trips', { body: { transRegistration: '82-2222' } });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.tripCode, `${expectedPrefix}0002`);

  db.calls.length = 0;
  const r3 = await app.call('POST', '/api/trips', { body: { tripCode: '  MANUAL-01  ' } });
  assert.equal(r3.status, 200, JSON.stringify(r3.body));
  assert.equal(r3.body.tripCode, 'MANUAL-01');
  assert.equal(db.calls.some(c => c.text.includes('sp_getapplock')), false);

  const rTooLong = await app.call('POST', '/api/trips', { body: { tripCode: 'X'.repeat(51) } });
  assert.equal(rTooLong.status, 400);
});
