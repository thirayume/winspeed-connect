import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveCustomerBillType } from '../src/utils/customer-bill-type.ts';
import { filterTruckPlates, normalizePlateText } from '../src/utils/truck-picker.ts';

test('resolveCustomerBillType resolves locked I/K types and leaves III or empty unlocked', () => {
  const typeI = resolveCustomerBillType({ CustTypeID: 1000, CustTypeCode: 'I', CustTypeName: 'บัญชี-(I)' });
  assert.equal(typeI.defaultBillPrefix, 'I');
  assert.equal(typeI.locked, true);

  const typeK = resolveCustomerBillType({ CustTypeID: 1001, CustTypeCode: 'II', CustTypeName: 'บัญชี-(K)' });
  assert.equal(typeK.defaultBillPrefix, 'K');
  assert.equal(typeK.locked, true);

  const typeExplicit = resolveCustomerBillType({ DefaultBillPrefix: 'K', CustTypeName: 'บัญชี-(K)' });
  assert.equal(typeExplicit.defaultBillPrefix, 'K');
  assert.equal(typeExplicit.locked, true);

  const typeIII = resolveCustomerBillType({ CustTypeID: 1002, CustTypeCode: 'III', CustTypeName: 'บัญชี-(III)' });
  assert.equal(typeIII.defaultBillPrefix, null);
  assert.equal(typeIII.locked, false);

  const typeEmpty = resolveCustomerBillType(null);
  assert.equal(typeEmpty.defaultBillPrefix, null);
  assert.equal(typeEmpty.locked, false);
});

test('filterTruckPlates supports normalized partial autocomplete matching', () => {
  const plates = ['กจ70-4088', 'กจ70-8479', 'กจ71-1594', 'กจ71-2467', '70-1234 กทม'];
  assert.equal(normalizePlateText(' 71-2467 '), '712467');
  assert.deepEqual(filterTruckPlates(plates, ''), plates);
  assert.deepEqual(filterTruckPlates(plates, '71-2467'), ['กจ71-2467']);
  assert.deepEqual(filterTruckPlates(plates, '712467'), ['กจ71-2467']);
  assert.deepEqual(filterTruckPlates(plates, 'กจ71'), ['กจ71-1594', 'กจ71-2467']);
  assert.deepEqual(filterTruckPlates(plates, '70'), ['กจ70-4088', 'กจ70-8479', '70-1234 กทม']);
  assert.deepEqual(filterTruckPlates(plates, '99-9999'), []);
});
