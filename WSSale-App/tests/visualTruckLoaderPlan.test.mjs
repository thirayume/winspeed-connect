import test from 'node:test';
import assert from 'node:assert/strict';
import { splitLinesToTruckBeds, aggregateBedsToSequences } from '../src/utils/visualTruckPlan.ts';

test('splitLinesToTruckBeds splits master/child quantities onto Main and Trailer beds and excludes giveaways', () => {
  const trailerTruck = { Id: 'trailer', Name: 'รถพ่วง', MaxWeightMain: 18, MaxWeightTrailer: 18 };
  const lines = [
    {
      memberKind: 'CONFIRMED',
      memberId: '9001',
      listNo: 1,
      goodCode: '16-16-8',
      goodName: '16-16-8 ปุ๋ยเทพ',
      qtyTon: 20,
      qtyBag: 400,
      masterQty: 12,
      childQty: 8,
      loadSequence: 1,
      docuNo: 'I69-05501',
      deliveryNo: 'C69-01001',
    },
    {
      memberKind: 'CONFIRMED',
      memberId: '9001',
      listNo: 2,
      goodCode: '46-0-0',
      goodName: '46-0-0 โฟม',
      qtyTon: 5,
      qtyBag: 100,
      masterQty: 0,
      childQty: 5,
      loadSequence: 2,
      docuNo: 'I69-05501',
    },
    {
      memberKind: 'CONFIRMED',
      memberId: '9001',
      listNo: 3,
      goodCode: 'GIFT-01',
      goodName: 'เสื้อแถม',
      qtyTon: 0,
      qtyBag: 10,
      isGiveaway: true,
    },
  ];

  const { main, trailer } = splitLinesToTruckBeds(lines, trailerTruck);
  assert.equal(main.length, 1);
  assert.equal(trailer.length, 2);
  assert.equal(main[0].qtyTon, 12);
  assert.equal(main[0].qtyBag, 240);
  assert.equal(main[0].splitZone, 'MAIN');
  assert.equal(trailer[0].qtyTon, 8);
  assert.equal(trailer[0].qtyBag, 160);
  assert.equal(trailer[0].splitZone, 'TRAILER');
  assert.equal(trailer[1].qtyTon, 5);
  assert.equal(trailer[1].goodCode, '46-0-0');

  const aggregated = aggregateBedsToSequences(main, trailer);
  assert.equal(aggregated.length, 2);
  assert.deepEqual(aggregated[0], {
    memberKind: 'CONFIRMED',
    memberId: '9001',
    lineNum: 1,
    seq: 101,
    loadSequence: 101,
    masterQty: 12,
    childQty: 8,
  });
  assert.deepEqual(aggregated[1], {
    memberKind: 'CONFIRMED',
    memberId: '9001',
    lineNum: 2,
    seq: 202,
    loadSequence: 202,
    masterQty: 0,
    childQty: 5,
  });
});

test('splitLinesToTruckBeds auto-overflows cargo onto Trailer when Main capacity is exceeded', () => {
  const trailerTruck = { Id: 'trailer', Name: 'รถพ่วง', MaxWeightMain: 15, MaxWeightTrailer: 15 };
  const lines = [
    { memberKind: 'CONFIRMED', memberId: '10', listNo: 1, goodCode: 'A', goodName: 'Item A', qtyTon: 12, qtyBag: 240 },
    { memberKind: 'CONFIRMED', memberId: '10', listNo: 2, goodCode: 'B', goodName: 'Item B', qtyTon: 10, qtyBag: 200 },
  ];
  const { main, trailer } = splitLinesToTruckBeds(lines, trailerTruck);
  assert.equal(main.length, 1);
  assert.equal(main[0].goodCode, 'A');
  assert.equal(trailer.length, 1);
  assert.equal(trailer[0].goodCode, 'B');
});
