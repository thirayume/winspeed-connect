import test from 'node:test';
import assert from 'node:assert/strict';
import {
  splitLinesToTruckBeds,
  aggregateBedsToSequences,
  reSplitLineAcrossBeds,
  detectSalesSplitDeviations,
} from '../src/utils/visualTruckPlan.ts';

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

test('splitLinesToTruckBeds collapses all items onto Main when truck has no trailer (MaxWeightTrailer is null or 0)', () => {
  const tenWheelerNull = { Id: '10w', Name: 'รถ 10 ล้อ', MaxWeightMain: 15, MaxWeightTrailer: null };
  const tenWheelerZero = { Id: '6w', Name: 'รถ 6 ล้อ', MaxWeightMain: 10, MaxWeightTrailer: 0 };
  const lines = [
    {
      memberKind: 'CONFIRMED',
      memberId: '5001',
      listNo: 1,
      goodCode: '16-16-8',
      goodName: '16-16-8 ปุ๋ยเทพ',
      qtyTon: 20,
      qtyBag: 400,
      masterQty: 12,
      childQty: 8,
      splitSpecified: true,
      salesMasterQty: 12,
      salesChildQty: 8,
      loadSequence: 201,
    },
    {
      memberKind: 'CONFIRMED',
      memberId: '5001',
      listNo: 2,
      goodCode: '46-0-0',
      goodName: '46-0-0',
      qtyTon: 5,
      qtyBag: 100,
      masterQty: 0,
      childQty: 5,
      loadSequence: 202,
    },
  ];

  for (const truck of [tenWheelerNull, tenWheelerZero]) {
    const { main, trailer } = splitLinesToTruckBeds(lines, truck);
    assert.equal(trailer.length, 0);
    assert.equal(main.length, 2);
    assert.equal(main[0].qtyTon, 20);
    assert.equal(main[0].qtyBag, 400);
    assert.equal(main[0].splitZone, 'SINGLE');
    assert.equal(main[1].qtyTon, 5);
    assert.equal(main[1].qtyBag, 100);
    assert.equal(main[1].splitZone, 'SINGLE');
  }
});

test('reSplitLineAcrossBeds splits 24t into 18t+6t with proportional bags, adjusts split, and merges back when 0', () => {
  const trailerTruck = { Id: 'trailer', Name: 'รถพ่วง', MaxWeightMain: 18, MaxWeightTrailer: 18 };
  const lines = [
    {
      memberKind: 'CONFIRMED',
      memberId: '7001',
      listNo: 1,
      goodCode: '15-15-15',
      goodName: '15-15-15',
      qtyTon: 24,
      qtyBag: 480,
      masterQty: 24,
      childQty: 0,
      splitSpecified: true,
      salesMasterQty: 24,
      salesChildQty: 0,
    },
  ];

  const initial = splitLinesToTruckBeds(lines, trailerTruck);
  assert.equal(initial.main.length, 1);
  assert.equal(initial.trailer.length, 0);
  const baseKey = initial.main[0].baseKey;

  // Split 24t -> 18t Main + 6t Trailer
  const split1 = reSplitLineAcrossBeds(initial.main, initial.trailer, baseKey, 18, 6);
  assert.equal(split1.main.length, 1);
  assert.equal(split1.trailer.length, 1);
  assert.equal(split1.main[0].qtyTon, 18);
  assert.equal(split1.main[0].qtyBag, 360);
  assert.equal(split1.main[0].splitZone, 'MAIN');
  assert.equal(split1.main[0].splitSpecified, true);
  assert.equal(split1.trailer[0].qtyTon, 6);
  assert.equal(split1.trailer[0].qtyBag, 120);
  assert.equal(split1.trailer[0].splitZone, 'TRAILER');

  // Adjust split -> 10t Main + 14t Trailer
  const split2 = reSplitLineAcrossBeds(split1.main, split1.trailer, baseKey, 10, 14);
  assert.equal(split2.main.length, 1);
  assert.equal(split2.trailer.length, 1);
  assert.equal(split2.main[0].qtyTon, 10);
  assert.equal(split2.main[0].qtyBag, 200);
  assert.equal(split2.trailer[0].qtyTon, 14);
  assert.equal(split2.trailer[0].qtyBag, 280);

  // Merge back onto Main (trailer = 0)
  const merged = reSplitLineAcrossBeds(split2.main, split2.trailer, baseKey, 24, 0);
  assert.equal(merged.main.length, 1);
  assert.equal(merged.trailer.length, 0);
  assert.equal(merged.main[0].qtyTon, 24);
  assert.equal(merged.main[0].qtyBag, 480);
  assert.equal(merged.main[0].splitZone, 'SINGLE');
});

test('detectSalesSplitDeviations reports only splitSpecified lines that deviate beyond 0.001t', () => {
  const sourceLines = [
    {
      memberKind: 'CONFIRMED',
      memberId: '8001',
      listNo: 1,
      goodCode: '16-16-8',
      goodName: 'ปุ๋ย A',
      qtyTon: 20,
      qtyBag: 400,
      splitSpecified: true,
      salesMasterQty: 12,
      salesChildQty: 8,
      docuNo: 'I69-001',
    },
    {
      memberKind: 'CONFIRMED',
      memberId: '8001',
      listNo: 2,
      goodCode: '46-0-0',
      goodName: 'ปุ๋ย B',
      qtyTon: 10,
      qtyBag: 200,
      splitSpecified: true,
      salesMasterQty: 6,
      salesChildQty: 4,
      docuNo: 'I69-001',
    },
    {
      memberKind: 'CONFIRMED',
      memberId: '8001',
      listNo: 3,
      goodCode: '0-0-60',
      goodName: 'ปุ๋ย C (ไม่ระบุ)',
      qtyTon: 10,
      qtyBag: 200,
      splitSpecified: false,
      masterQty: 10,
      childQty: 0,
      docuNo: 'I69-001',
    },
  ];

  const sequences = [
    { memberKind: 'CONFIRMED', memberId: '8001', lineNum: 1, seq: 101, loadSequence: 101, masterQty: 15, childQty: 5 },
    { memberKind: 'CONFIRMED', memberId: '8001', lineNum: 2, seq: 102, loadSequence: 102, masterQty: 6, childQty: 4 },
    { memberKind: 'CONFIRMED', memberId: '8001', lineNum: 3, seq: 201, loadSequence: 201, masterQty: 0, childQty: 10 },
  ];

  const deviations = detectSalesSplitDeviations(sourceLines, sequences);
  assert.equal(deviations.length, 1);
  assert.deepEqual(deviations[0], {
    baseKey: 'CONFIRMED#8001#1',
    goodCode: '16-16-8',
    goodName: 'ปุ๋ย A',
    docuNo: 'I69-001',
    salesMasterQty: 12,
    salesChildQty: 8,
    actualMasterQty: 15,
    actualChildQty: 5,
  });
});
