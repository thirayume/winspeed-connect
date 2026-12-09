import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractFormulaName,
  wrapBookingText,
  buildBookingDescriptionPreview,
  syncBillLineOrder,
  normalizeHydratedBillLines,
  moveBillLine,
  moveSaleLineToLoadSequence,
} from '../src/utils/bookingDescription.ts';

test('syncBillLineOrder renumbers lineNo 1..N and assigns loadSequence 1..saleCount for sale lines only', () => {
  const input = [
    { tempId: 's1', lineNo: 9, isGiveaway: false, loadSequence: undefined },
    { tempId: 'g1', lineNo: 8, isGiveaway: true, loadSequence: 5 },
    { tempId: 's2', lineNo: 7, isGiveaway: false, loadSequence: undefined },
    { tempId: 's3', lineNo: 6, isGiveaway: false, loadSequence: undefined },
  ];

  const ordered = syncBillLineOrder(input, true);
  assert.deepEqual(
    ordered.map(l => ({ tempId: l.tempId, lineNo: l.lineNo, loadSequence: l.loadSequence })),
    [
      { tempId: 's1', lineNo: 1, loadSequence: 1 },
      { tempId: 'g1', lineNo: 2, loadSequence: undefined },
      { tempId: 's2', lineNo: 3, loadSequence: 2 },
      { tempId: 's3', lineNo: 4, loadSequence: 3 },
    ]
  );

  const cleared = syncBillLineOrder(ordered, false);
  assert.deepEqual(
    cleared.map(l => ({ tempId: l.tempId, lineNo: l.lineNo, loadSequence: l.loadSequence })),
    [
      { tempId: 's1', lineNo: 1, loadSequence: undefined },
      { tempId: 'g1', lineNo: 2, loadSequence: undefined },
      { tempId: 's2', lineNo: 3, loadSequence: undefined },
      { tempId: 's3', lineNo: 4, loadSequence: undefined },
    ]
  );
});

test('moveBillLine moves items and re-syncs lineNo and sale-only loadSequence', () => {
  const lines = syncBillLineOrder(
    [
      { tempId: 'a', lineNo: 1, isGiveaway: false },
      { tempId: 'g', lineNo: 2, isGiveaway: true },
      { tempId: 'b', lineNo: 3, isGiveaway: false },
      { tempId: 'c', lineNo: 4, isGiveaway: false },
    ],
    true
  );

  const moved = moveBillLine(lines, 3, 0, true);
  assert.deepEqual(
    moved.map(l => ({ tempId: l.tempId, lineNo: l.lineNo, loadSequence: l.loadSequence })),
    [
      { tempId: 'c', lineNo: 1, loadSequence: 1 },
      { tempId: 'a', lineNo: 2, loadSequence: 2 },
      { tempId: 'g', lineNo: 3, loadSequence: undefined },
      { tempId: 'b', lineNo: 4, loadSequence: 3 },
    ]
  );

  // Out-of-bounds move keeps array intact and synced
  const noop = moveBillLine(moved, -1, 2, true);
  assert.deepEqual(noop.map(l => l.tempId), ['c', 'a', 'g', 'b']);
});

test('moveSaleLineToLoadSequence moves a sale line to the target sale slot (clamped 1..saleCount)', () => {
  const lines = syncBillLineOrder(
    [
      { tempId: 's1', lineNo: 1, isGiveaway: false },
      { tempId: 'g1', lineNo: 2, isGiveaway: true },
      { tempId: 's2', lineNo: 3, isGiveaway: false },
      { tempId: 's3', lineNo: 4, isGiveaway: false },
    ],
    true
  );

  // Move s1 from sale #1 -> sale #3 (clamping 99 -> 3)
  const forward = moveSaleLineToLoadSequence(lines, 's1', 99, true);
  assert.deepEqual(
    forward.map(l => ({ tempId: l.tempId, lineNo: l.lineNo, loadSequence: l.loadSequence })),
    [
      { tempId: 'g1', lineNo: 1, loadSequence: undefined },
      { tempId: 's2', lineNo: 2, loadSequence: 1 },
      { tempId: 's3', lineNo: 3, loadSequence: 2 },
      { tempId: 's1', lineNo: 4, loadSequence: 3 },
    ]
  );

  // Move s1 from sale #3 -> slot of 1st sale line (clamping 0 -> 1)
  const backward = moveSaleLineToLoadSequence(forward, 's1', 0, true);
  assert.deepEqual(
    backward.map(l => ({ tempId: l.tempId, lineNo: l.lineNo, loadSequence: l.loadSequence })),
    [
      { tempId: 'g1', lineNo: 1, loadSequence: undefined },
      { tempId: 's1', lineNo: 2, loadSequence: 1 },
      { tempId: 's2', lineNo: 3, loadSequence: 2 },
      { tempId: 's3', lineNo: 4, loadSequence: 3 },
    ]
  );

  // Giveaway tempId is ignored safely
  const ignoreGw = moveSaleLineToLoadSequence(backward, 'g1', 1, true);
  assert.deepEqual(ignoreGw.map(l => l.tempId), ['g1', 's1', 's2', 's3']);
});

test('normalizeHydratedBillLines respects saved loadSequence order and clears giveaways', () => {
  const hydrated = [
    { tempId: 'a', lineNo: 1, isGiveaway: false, loadSequence: 3 },
    { tempId: 'g', lineNo: 2, isGiveaway: true, loadSequence: 2 },
    { tempId: 'b', lineNo: 3, isGiveaway: false, loadSequence: 1 },
  ];
  const normalized = normalizeHydratedBillLines(hydrated, true);
  assert.deepEqual(
    normalized.map(l => ({ tempId: l.tempId, lineNo: l.lineNo, loadSequence: l.loadSequence })),
    [
      { tempId: 'b', lineNo: 1, loadSequence: 1 },
      { tempId: 'g', lineNo: 2, loadSequence: undefined },
      { tempId: 'a', lineNo: 3, loadSequence: 2 },
    ]
  );
});

test('extractFormulaName mirrors SQL wf.fn_ExtractFormulaName', () => {
  assert.equal(extractFormulaName('   '), '');
  assert.equal(extractFormulaName('ปุ๋ยเคมี 15-15-15 ตรารถเกษตร'), '15-15-15');
  assert.equal(extractFormulaName('ยูเรีย 46-0-0 กระสอบ 50 กก.'), '46-0-0');
  assert.equal(extractFormulaName('สูตรพิเศษ 16-16-8-5'), '16-16-8-5');
  assert.equal(extractFormulaName('ปุ๋ย15-15-15/50กก.'), '15-15-15/50กก.');
  assert.equal(extractFormulaName('สารปรับปรุงดิน ไม่มีสูตร'), 'สารปรับปรุงดิน ไม่มีสูตร');
  assert.equal(extractFormulaName('ก'.repeat(130)).length, 100);
});

test('wrapBookingText mirrors SQL wf.fn_BookingNoteRows word-wrapping at 100 chars', () => {
  assert.deepEqual(wrapBookingText(''), []);
  assert.deepEqual(wrapBookingText('บรรทัดหนึ่ง\r\n\t  บรรทัดสอง  \n\nบรรทัดสาม'), [
    'บรรทัดหนึ่ง',
    'บรรทัดสอง',
    'บรรทัดสาม',
  ]);

  const word1 = 'A'.repeat(60);
  const word2 = 'B'.repeat(50);
  const wrapped = wrapBookingText(`${word1} ${word2}`, 100);
  assert.deepEqual(wrapped, [word1, word2]);

  // Exact 100-char line + space + next word stays 100 on line 1
  const exact100 = 'X'.repeat(100);
  assert.deepEqual(wrapBookingText(`${exact100} NEXT`, 100), [exact100, 'NEXT']);

  // Single unbroken token > 100 chars hard-splits at 100
  const unbroken = 'Z'.repeat(125);
  assert.deepEqual(wrapBookingText(unbroken, 100), ['Z'.repeat(100), 'Z'.repeat(25)]);
});

test('buildBookingDescriptionPreview builds packed Lines 1..5 matching Migration 309', () => {
  const preview = buildBookingDescriptionPreview({
    truckPlate: 'กพ 70-2496/7',
    pSling: true,
    isOwnTruck: true,
    noTruckRequired: false,
    loadInOrder: true,
    lines: [
      {
        goodName: 'ปุ๋ยเคมี 15-15-15 ตรารถเกษตร',
        isGiveaway: false,
        loadSequence: 2,
        qtyTon: 10,
        pricePerTon: 1000,
      },
      {
        goodName: 'ปุ๋ยโพแทสเซียม 0-0-60',
        isGiveaway: false,
        loadSequence: 1,
        qtyTon: 5,
        pricePerTon: 1000,
      },
      {
        goodName: 'เสื้อยืดแขนยาว',
        isGiveaway: true,
        loadSequence: 99, // ignored for giveaway
        pieceQty: 3,
      },
      {
        goodName: 'หมวกแก๊ป',
        isGiveaway: true,
        qtyTon: 2,
      },
    ],
    billRemark: 'ส่งด่วนช่วงเช้า',
    tripRemark: 'ส่งด่วนช่วงเช้า', // duplicate should collapse
    controlTicketNo: 'CT-69001',
    rebateDiscountAmt: 1500,
  });

  assert.deepEqual(preview, [
    'กพ 70-2496/7 ขึ้นพีสลิง ลูกค้าติดรถมาเอง',
    'ขึ้นของตามลำดับ 1.0-0-60 2.15-15-15',
    'ส่งด่วนช่วงเช้า',
    'ตั๋วคุม CT-69001',
    'ของแถม: เสื้อยืดแขนยาว 3 ชิ้น, หมวกแก๊ป 2 ชิ้น',
    'หักรีเบท = 1,500.00 บาท  คงเหลือชำระ = 13,500.00 บาท',
  ]);
  for (const row of preview) {
    assert.ok(row.length <= 100, `Row exceeds 100 chars: ${row}`);
  }
});

test('buildBookingDescriptionPreview joins distinct remarks, sorts refControlTicketNos standalone, and packs giveaways greedily at <= 100 chars', () => {
  const giftA = 'เสื้อยืดแขนยาวสีกรมท่า ตรารถเกษตรรุ่นพิเศษ'; // 44 chars + ' 5 ชิ้น' = 51
  const giftB = 'หมวกแก๊ปกันแดด ตรารถเกษตรรุ่นใหม่ล่าสุด'; // 41 chars + ' 2 ชิ้น' = 48
  const giftC = 'แก้วน้ำสแตนเลส'; // 14 chars + ' 1 ชิ้น' = 21

  const preview = buildBookingDescriptionPreview({
    truckPlate: 'ยังไม่ระบุรถ', // stripped placeholder
    noTruckRequired: true,
    loadInOrder: false,
    billRemark: 'หมายเหตุบิล',
    tripRemark: 'หมายเหตุทริป',
    refControlTicketNos: ['CT-002', 'CT-001', 'CT-002'],
    lines: [
      { goodName: '46-0-0', isGiveaway: false, loadSequence: 1, refControlTicketNo: 'CT-003' },
      { goodName: giftA, isGiveaway: true, pieceQty: 5 },
      { goodName: giftB, isGiveaway: true, pieceQty: 2 },
      { goodName: giftC, isGiveaway: true, pieceQty: 1 },
      { goodName: 'ร่มคันใหญ่', isGiveaway: true, pieceQty: 0 },
    ],
  });

  // Check exact expected rows:
  // 'ของแถม: ' (8) + 'เสื้อยืด... 5 ชิ้น' (51) = 59 chars.
  // Adding ', ' (2) + 'หมวกแก๊ป... 2 ชิ้น' (48) = 109 > 100 -> flushes to next line!
  // Next line: 'ของแถม: หมวกแก๊ป... 2 ชิ้น' (56) + ', ' (2) + 'แก้วน้ำสแตนเลส 1 ชิ้น' (21) = 79 <= 100.
  // + ', ' (2) + 'ร่มคันใหญ่' (10) = 91 <= 100!
  assert.deepEqual(preview, [
    'ไม่ใช้รถบรรทุก',
    'หมายเหตุบิล / หมายเหตุทริป',
    'ตั๋วคุม CT-001, CT-002, CT-003',
    `ของแถม: ${giftA} 5 ชิ้น`,
    `ของแถม: ${giftB} 2 ชิ้น, ${giftC} 1 ชิ้น, ร่มคันใหญ่`,
  ]);
  for (const row of preview) {
    assert.ok(row.length <= 100, `Row exceeds 100 chars: ${row}`);
  }
});

test('buildBookingDescriptionPreview collapses upward when plate, order, and remarks are empty', () => {
  const preview = buildBookingDescriptionPreview({
    truckPlate: '',
    loadInOrder: true,
    lines: [
      { goodName: 'เสื้อแถม', isGiveaway: true, pieceQty: 1 },
    ],
  });

  assert.deepEqual(preview, ['ของแถม: เสื้อแถม 1 ชิ้น']);
});
