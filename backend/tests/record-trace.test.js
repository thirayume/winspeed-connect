'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  resolveActorIfDifferent,
  resolveTraceStamp,
  normalizeLocalBangkokTimestampToUtcIso,
  dedupeSaleOwners,
  extractTraceFields,
} = require('../services/record-trace');

const {
  runWithUser,
  currentEffectiveId,
  currentActorId,
  currentIdentity,
} = require('../services/request-context');

test('resolveActorIfDifferent returns actor only when positive and distinct from effectiveId', () => {
  assert.equal(resolveActorIfDifferent(10, 10), null);
  assert.equal(resolveActorIfDifferent('10', '10'), null);
  assert.equal(resolveActorIfDifferent(10, 99), 99);
  assert.equal(resolveActorIfDifferent('10', '99'), 99);
  assert.equal(resolveActorIfDifferent(10, null), null);
  assert.equal(resolveActorIfDifferent(10, undefined), null);
  assert.equal(resolveActorIfDifferent(10, 0), null);
  assert.equal(resolveActorIfDifferent(10, -5), null);
  assert.equal(resolveActorIfDifferent(null, null), null);
  assert.equal(resolveActorIfDifferent(null, 42), 42);
});

test('normalizeLocalBangkokTimestampToUtcIso shifts Bangkok wall-clock timestamps by -7h without double-shifting offset strings', () => {
  // Raw tedious useUTC:true Date from SQL Server GETDATE() (14:56:22 Bangkok -> 07:56:22 UTC)
  const rawDate = new Date('2026-12-09T14:56:22.000Z');
  assert.equal(normalizeLocalBangkokTimestampToUtcIso(rawDate), '2026-12-09T07:56:22.000Z');

  // ISO-Z string serialized from tedious useUTC:true Bangkok wall clock
  assert.equal(normalizeLocalBangkokTimestampToUtcIso('2026-12-09T14:56:22.000Z'), '2026-12-09T07:56:22.000Z');

  // Naive SQL datetime string representing Bangkok local wall clock
  assert.equal(normalizeLocalBangkokTimestampToUtcIso('2026-12-09 14:56:22'), '2026-12-09T07:56:22.000Z');

  // Already timezone-aware offset string (+07:00) must convert once, not double-shift
  assert.equal(normalizeLocalBangkokTimestampToUtcIso('2026-12-09T14:56:22+07:00'), '2026-12-09T07:56:22.000Z');

  // Null/empty/invalid inputs
  assert.equal(normalizeLocalBangkokTimestampToUtcIso(null), null);
  assert.equal(normalizeLocalBangkokTimestampToUtcIso(''), null);
  assert.equal(normalizeLocalBangkokTimestampToUtcIso('not-a-date'), null);
});

test('dedupeSaleOwners preserves first-seen order, skips empty names, and uses fallback only when empty', () => {
  const owners = dedupeSaleOwners(
    [
      { userId: 11, empId: 101, empCode: 'S001', displayName: 'Sales User A' },
      { userId: 11, empId: 101, empCode: 'S001', displayName: 'Sales User A' },
      { userId: null, empId: 101, empCode: 'S001', displayName: 'Sales User A' },
      { userId: 12, empId: 102, empCode: 'S002', displayName: '  Sales User B  ' },
      { userId: 13, empId: 103, empCode: 'S003', displayName: '   ' },
      { userId: null, empId: null, empCode: null, displayName: 'sales user b' },
    ],
    { userId: 99, displayName: 'Fallback Creator' }
  );

  assert.deepEqual(owners, [
    { userId: 11, empId: 101, empCode: 'S001', displayName: 'Sales User A' },
    { userId: 12, empId: 102, empCode: 'S002', displayName: 'Sales User B' },
  ]);

  const fallbackOnly = dedupeSaleOwners(
    [{ userId: 13, displayName: '' }, null],
    { userId: 99, displayName: 'Fallback Creator' }
  );
  assert.deepEqual(fallbackOnly, [
    { userId: 99, empId: null, empCode: null, displayName: 'Fallback Creator' },
  ]);

  assert.deepEqual(dedupeSaleOwners([], null), []);
});

test('extractTraceFields maps bill rows and suppresses redundant actor fields', () => {
  const createdAt = new Date('2026-12-09T07:00:00.000Z');
  const updatedAt = new Date('2026-12-09T08:30:00.000Z');

  // Impersonated create (Access As), non-impersonated update
  const bill = extractTraceFields({
    SalesUserId: 21,
    SalesName: 'Sales User A',
    SalesEmpCode: 'E021',
    EnteredByUserId: 22,
    CreatedByName: 'Counter User B',
    EnteredActorUserId: 1,
    CreatedByActorName: 'Admin Actor',
    CreatedAt: createdAt,
    UpdatedBy: 22,
    UpdatedByName: 'Counter User B',
    UpdatedActorUserId: 22,
    UpdatedByActorName: 'Counter User B',
    UpdatedAt: updatedAt,
  });

  assert.deepEqual(bill, {
    salesUserId: 21,
    salesName: 'Sales User A',
    salesEmpCode: 'E021',
    enteredByUserId: 22,
    createdByUserId: 22,
    createdByName: 'Counter User B',
    createdByActorUserId: 1,
    createdByActorName: 'Admin Actor',
    createdAt: '2026-12-09T07:00:00.000Z',
    updatedByUserId: 22,
    updatedByName: 'Counter User B',
    updatedByActorUserId: null,
    updatedByActorName: null,
    updatedAt: '2026-12-09T08:30:00.000Z',
  });

  assert.equal(extractTraceFields(null).createdByName, null);
});

test('extractTraceFields for trips uses CreatedAtUtc without double-shifting and normalizes raw CreatedAt fallback', () => {
  // SQL already projected DATEADD(hour, -7, t.CreatedAt) AS CreatedAtUtc
  const fromSqlUtc = extractTraceFields({
    CreatedBy: 31,
    CreatedByName: 'Sales User C',
    CreatedActorUserId: 1,
    CreatedByActorName: 'Admin Actor',
    CreatedAt: new Date('2026-12-09T14:56:22.000Z'), // raw Bangkok wall clock
    CreatedAtUtc: new Date('2026-12-09T07:56:22.000Z'), // SQL-normalized true UTC
    UpdatedBy: 40,
    UpdatedByName: 'Warehouse User D',
    UpdatedActorUserId: 1,
    UpdatedByActorName: 'Admin Actor',
    UpdatedAt: new Date('2026-12-09T09:15:00.000Z'),
  }, { isTrip: true });

  assert.equal(fromSqlUtc.createdByUserId, 31);
  assert.equal(fromSqlUtc.createdAt, '2026-12-09T07:56:22.000Z');
  assert.equal(fromSqlUtc.createdByActorUserId, 1);
  assert.equal(fromSqlUtc.createdByActorName, 'Admin Actor');
  assert.equal(fromSqlUtc.updatedByUserId, 40);
  assert.equal(fromSqlUtc.updatedByActorUserId, 1);
  assert.equal(fromSqlUtc.updatedAt, '2026-12-09T09:15:00.000Z');

  // Fallback when CreatedAtUtc is not provided
  const fromRawFallback = extractTraceFields({
    CreatedBy: 31,
    CreatedByName: 'Sales User C',
    CreatedAt: new Date('2026-12-09T14:56:22.000Z'),
  }, { isTrip: true });
  assert.equal(fromRawFallback.createdAt, '2026-12-09T07:56:22.000Z');
});

test('request-context currentEffectiveId/currentIdentity and resolveTraceStamp handle normal and Access As sessions', () => {
  assert.deepEqual(currentIdentity(), { effectiveId: null, actorId: null });
  assert.equal(currentEffectiveId(), null);
  assert.equal(currentActorId(), null);

  runWithUser({ sub: 55, role: 'SALES' }, () => {
    assert.equal(currentEffectiveId(), 55);
    assert.equal(currentActorId(), 55);
    assert.deepEqual(currentIdentity(), { effectiveId: 55, actorId: 55 });
    assert.deepEqual(resolveTraceStamp(), { userId: 55, actorUserId: null });
  });

  runWithUser({ sub: 55, actorSub: 1, isImpersonating: true, role: 'SALES' }, () => {
    assert.equal(currentEffectiveId(), 55);
    assert.equal(currentActorId(), 1);
    assert.deepEqual(currentIdentity(), { effectiveId: 55, actorId: 1 });
    assert.deepEqual(resolveTraceStamp(), { userId: 55, actorUserId: 1 });
  });

  // Direct user argument overrides context
  assert.deepEqual(
    resolveTraceStamp({ sub: 77, actorSub: 2, isImpersonating: true }),
    { userId: 77, actorUserId: 2 }
  );
  assert.deepEqual(
    resolveTraceStamp({ sub: 77 }),
    { userId: 77, actorUserId: null }
  );
});

test('redactSoForRole preserves owner and trace fields for non-rebate roles', () => {
  const soRouter = require('../routes/so');
  const redact = soRouter.redactSoForRoleForTest;
  assert.equal(typeof redact, 'function');

  const sample = {
    id: '1001',
    salesUserId: 21,
    salesName: 'Sales User A',
    salesEmpCode: 'E021',
    enteredByUserId: 22,
    createdByUserId: 22,
    createdByName: 'Counter User B',
    createdByActorUserId: 1,
    createdByActorName: 'Admin Actor',
    createdAt: '2026-12-09T07:00:00.000Z',
    updatedByUserId: 40,
    updatedByName: 'Warehouse User D',
    updatedByActorUserId: null,
    updatedByActorName: null,
    updatedAt: '2026-12-09T09:00:00.000Z',
    rebateDiscountAmt: 500,
  };

  for (const role of ['SALES', 'WAREHOUSE', 'COUNTER_SALES']) {
    const out = redact({ user: { sub: 99, role } }, sample);
    assert.equal(out.salesName, 'Sales User A');
    assert.equal(out.createdByName, 'Counter User B');
    assert.equal(out.createdByActorName, 'Admin Actor');
    assert.equal(out.updatedByName, 'Warehouse User D');
    assert.equal(out.rebateDiscountAmt, null);
  }
});
