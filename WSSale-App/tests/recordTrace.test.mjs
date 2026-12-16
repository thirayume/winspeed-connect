import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveSaleOwners,
  formatSaleOwnersSummary,
  isCreatedOnBehalf,
  hasMeaningfulUpdate,
  formatTraceActorLabel,
  formatEmpIdSourceLabel,
} from '../src/utils/recordTrace.ts';

test('deriveSaleOwners deduplicates by userId, empId, and name preserving order', () => {
  const owners = deriveSaleOwners([
    { salesUserId: 101, salesName: 'Sales Rep A', salesEmpCode: 'EMP-90001' },
    { userId: 101, displayName: 'Sales Rep A Duplicate' },
    { empId: 5002, displayName: 'Native Rep B' },
    { empId: 5002, displayName: 'Native Rep B Again' },
    { displayName: '  Counter Staff C  ' },
    { displayName: 'counter staff c' },
    { salesUserId: 102, salesName: '   ' },
    null,
  ]);

  assert.deepEqual(owners, [
    { userId: 101, empId: null, empCode: 'EMP-90001', displayName: 'Sales Rep A' },
    { userId: null, empId: 5002, empCode: null, displayName: 'Native Rep B' },
    { userId: null, empId: null, empCode: null, displayName: 'Counter Staff C' },
  ]);
});

test('deriveSaleOwners uses fallbackCreator only when bill owners are empty', () => {
  const withFallback = deriveSaleOwners(
    [{ salesUserId: null, salesName: '' }],
    { userId: 46, displayName: 'Counter User' },
  );
  assert.deepEqual(withFallback, [
    { userId: 46, empId: null, empCode: null, displayName: 'Counter User' },
  ]);

  const ignoredFallback = deriveSaleOwners(
    [{ salesUserId: 36, salesName: 'Sales User' }],
    { userId: 46, displayName: 'Counter User' },
  );
  assert.deepEqual(ignoredFallback, [
    { userId: 36, empId: null, empCode: null, displayName: 'Sales User' },
  ]);
});

test('formatSaleOwnersSummary handles 0, 1, and multiple owners', () => {
  assert.deepEqual(formatSaleOwnersSummary([]), {
    text: null,
    isMultiple: false,
    count: 0,
    names: [],
  });

  assert.deepEqual(
    formatSaleOwnersSummary([{ userId: 1, displayName: 'Rep One' }]),
    {
      text: 'Rep One',
      isMultiple: false,
      count: 1,
      names: ['Rep One'],
    },
  );

  assert.deepEqual(
    formatSaleOwnersSummary([
      { userId: 1, displayName: 'Rep One' },
      { userId: 2, displayName: 'Rep Two' },
      { userId: 1, displayName: 'Rep One' },
    ]),
    {
      text: 'หลายผู้ขาย (2)',
      isMultiple: true,
      count: 2,
      names: ['Rep One', 'Rep Two'],
    },
  );
});

test('isCreatedOnBehalf detects difference by ID first, then by name', () => {
  assert.equal(isCreatedOnBehalf(36, 46, 'Rep A', 'Counter B'), true);
  assert.equal(isCreatedOnBehalf(36, 36, 'Rep A', 'Different Label'), false);
  assert.equal(isCreatedOnBehalf(null, null, 'Rep A', 'Counter B'), true);
  assert.equal(isCreatedOnBehalf(null, null, 'Rep A', ' rep a '), false);
  assert.equal(isCreatedOnBehalf(null, 46, null, 'Counter B'), false);
});

test('hasMeaningfulUpdate suppresses missing data and same-user updates within 2 seconds', () => {
  assert.equal(
    hasMeaningfulUpdate({
      createdAt: '2026-12-09T07:56:22.000Z',
      updatedAt: null,
      createdByUserId: 46,
      updatedByUserId: 46,
      createdByName: 'Counter User',
      updatedByName: 'Counter User',
    }),
    false,
  );

  assert.equal(
    hasMeaningfulUpdate({
      createdAt: '2026-12-09T07:56:22.000Z',
      updatedAt: '2026-12-09T07:56:24.000Z',
      createdByUserId: 46,
      updatedByUserId: 46,
      createdByName: 'Counter User',
      updatedByName: 'Counter User',
    }),
    false,
  );

  assert.equal(
    hasMeaningfulUpdate({
      createdAt: '2026-12-09T07:56:22.000Z',
      updatedAt: '2026-12-09T07:56:24.001Z',
      createdByUserId: 46,
      updatedByUserId: 46,
      createdByName: 'Counter User',
      updatedByName: 'Counter User',
    }),
    true,
  );

  // Different updater even within 2 seconds IS meaningful
  assert.equal(
    hasMeaningfulUpdate({
      createdAt: '2026-12-09T07:56:22.000Z',
      updatedAt: '2026-12-09T07:56:23.000Z',
      createdByUserId: 46,
      updatedByUserId: 99,
      createdByName: 'Counter User',
      updatedByName: 'Manager User',
    }),
    true,
  );

  // Name-based comparison when IDs are absent
  assert.equal(
    hasMeaningfulUpdate({
      createdAt: '2026-12-09T07:56:22.000Z',
      updatedAt: '2026-12-09T07:56:22.500Z',
      createdByName: 'Counter User',
      updatedByName: 'counter user',
    }),
    false,
  );
});

test('formatTraceActorLabel appends actor attribution only when actor differs', () => {
  assert.equal(formatTraceActorLabel('Sales User', null), 'Sales User');
  assert.equal(formatTraceActorLabel('Sales User', 'Sales User'), 'Sales User');
  assert.equal(formatTraceActorLabel('Sales User', ' sales user '), 'Sales User');
  assert.equal(
    formatTraceActorLabel('Sales User', 'Admin Support'),
    'Sales User (โดย Admin Support)',
  );
  assert.equal(formatTraceActorLabel(null, 'Admin Support'), 'Admin Support');
});

test('formatEmpIdSourceLabel maps fallback and over-access-as sources concisely', () => {
  assert.equal(formatEmpIdSourceLabel(null), null);
  assert.equal(formatEmpIdSourceLabel('SELF_SALES'), null);
  assert.equal(formatEmpIdSourceLabel('CUSTOMER_PRIMARY_OVER_ACCESS_AS'), 'ประจำลูกค้า (แทน Access As)');
  assert.equal(formatEmpIdSourceLabel('CUSTOMER_PRIMARY_FALLBACK'), 'ประจำลูกค้า');
  assert.equal(formatEmpIdSourceLabel('ACCESS_AS_SALES'), 'ผู้ขาย Access As');
  assert.equal(formatEmpIdSourceLabel('ON_BEHALF_SALES'), 'สร้างแทนผู้ขายประจำลูกค้า');
  assert.equal(formatEmpIdSourceLabel('ACCESS_AS_SALES_FALLBACK'), 'ผู้ขาย Access As');
  assert.equal(formatEmpIdSourceLabel('ON_BEHALF_SALES_FALLBACK'), 'ผู้ขายที่ระบุแทน');
  assert.equal(formatEmpIdSourceLabel('UNRESOLVED'), 'ไม่พบใน EMSales');
});
