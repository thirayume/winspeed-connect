import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROMO_CONTROL_TICKET_PRESETS,
  isControlTicketPlate,
  isPromoControlTicketPlate,
} from '../src/utils/plate.ts';
import {
  BOOKING_DESC_MAX_LINE_LEN,
  BOOKING_DESC_PRINT_LINE_LIMIT,
  extractFormulaName,
  formatShortCutTicketGoodName,
  buildCutTicketReferenceText,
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
  assert.deepEqual(wrapBookingText('Z'.repeat(125), 120), ['Z'.repeat(120), 'Z'.repeat(5)]);
});

test('exports Migration 315 constants BOOKING_DESC_MAX_LINE_LEN=120 and BOOKING_DESC_PRINT_LINE_LIMIT=3', () => {
  assert.equal(BOOKING_DESC_MAX_LINE_LEN, 120);
  assert.equal(BOOKING_DESC_PRINT_LINE_LIMIT, 3);
});

test('formatShortCutTicketGoodName mirrors SQL wf.fn_ShortCutTicketGoodName', () => {
  assert.equal(formatShortCutTicketGoodName('   '), '');
  assert.equal(formatShortCutTicketGoodName('ปุ๋ยเคมีเชิงผสม 15-3-3 ตรารถเกษตร'), '15-3-3 รถเกษตร');
  assert.equal(formatShortCutTicketGoodName('  ปุ๋ยเคมี 16-8-8 เชิงผสม ตรารถเกษตร  '), '16-8-8 รถเกษตร');
  assert.equal(formatShortCutTicketGoodName('ปุ๋ยเคมี เชิงประกอบ สูตร 18-4-5 ตราเทพ'), '18-4-5 เทพ');
  assert.equal(formatShortCutTicketGoodName('สูตรพิเศษ 46-0-0'), 'สูตรพิเศษ 46-0-0');
  // Fallback to original trimmed name if stripping removes everything
  assert.equal(formatShortCutTicketGoodName('  ปุ๋ยเคมี  '), 'ปุ๋ยเคมี');
});

test('buildCutTicketReferenceText groups by I/K preserving first-seen order and handles fallbacks', () => {
  assert.equal(buildCutTicketReferenceText([]), '');
  assert.equal(buildCutTicketReferenceText([{ goodName: '15-15-15' }]), '');

  // Single I/K with multiple deduplicated C tickets
  assert.equal(
    buildCutTicketReferenceText([
      { refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: 'C6908595' },
      { refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: 'C6908592' },
      { refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: 'C6908595' },
      { refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: 'C6908591' },
    ]),
    'อ้างอิง I69-04524 (C6908595, C6908592, C6908591)'
  );

  // Multi-I/K grouping preserving first-seen order of both I/K and C/D
  assert.equal(
    buildCutTicketReferenceText([
      { refCouponSourceDocuNo: 'K69-02979', refCouponDocuNo: 'D6906135' },
      { refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: 'C6908595' },
      { refCouponSourceDocuNo: 'K69-02979', refCouponDocuNo: 'D6906136' },
      { refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: 'C6908592' },
    ]),
    'อ้างอิง K69-02979 (D6906135, D6906136), I69-04524 (C6908595, C6908592)'
  );

  // Missing C/D under I/K and missing I/K fallback
  assert.equal(
    buildCutTicketReferenceText([
      { refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: null },
      { refCouponSourceDocuNo: null, refCouponDocuNo: 'C6909001' },
      { refCouponSourceDocuNo: '', refCouponDocuNo: 'C6909001' },
      { refCouponSourceDocuNo: '', refCouponDocuNo: 'C6909002' },
    ]),
    'อ้างอิง I69-04524, C6909001, C6909002'
  );
});

test('buildBookingDescriptionPreview matches I69-05734 (mixed 3 cut-tickets -> exact 3 lines)', () => {
  const preview = buildBookingDescriptionPreview({
    truckPlate: 'กพ 70-1234 (ตัดตั๋ว)',
    lines: [
      { goodName: 'ปุ๋ยเคมี 16-8-8 ตรารถเกษตร', isGiveaway: false, qtyTon: 5, pricePerTon: 12000 },
      {
        goodName: 'ปุ๋ยเคมีเชิงผสม 15-3-3 ตรารถเกษตร',
        isGiveaway: false,
        isCouponDrawn: true,
        qtyTon: 10,
        refCouponDocuNo: 'C6908595',
        refCouponSourceDocuNo: 'I69-04524',
      },
      {
        goodName: 'ปุ๋ยเคมีเชิงผสม 15-15-15 ตรารถเกษตร',
        isGiveaway: false,
        isCouponDrawn: true,
        qtyTon: 10,
        refCouponDocuNo: 'C6908592',
        refCouponSourceDocuNo: 'I69-04524',
      },
      {
        goodName: 'ปุ๋ยเคมีเชิงผสม 15-7-18 ตรารถเกษตร',
        isGiveaway: false,
        isCouponDrawn: true,
        qtyTon: 12,
        refCouponDocuNo: 'C6908591',
        refCouponSourceDocuNo: 'I69-04524',
      },
    ],
  });

  assert.deepEqual(preview, [
    'กพ 70-1234',
    'รับพร้อม 15-3-3 รถเกษตร 10 ตัน, 15-15-15 รถเกษตร 10 ตัน, 15-7-18 รถเกษตร 12 ตัน ตัดตั๋ว',
    'อ้างอิง I69-04524 (C6908595, C6908592, C6908591)',
  ]);
  assert.equal(preview.length, 3);
  for (const row of preview) {
    assert.ok(row.length <= 120, `Row exceeds 120 chars: ${row}`);
  }
});

test('buildBookingDescriptionPreview matches I69-05725 (mixed 1 cut-ticket -> 2 lines with inline ref)', () => {
  const preview = buildBookingDescriptionPreview({
    truckPlate: 'กพ 70-5555',
    lines: [
      { goodName: 'ปุ๋ยเคมี 15-15-15 ตรารถเกษตร', isGiveaway: false, qtyTon: 10, pricePerTon: 12000 },
      {
        goodName: 'ปุ๋ยเคมี 16-8-8 เชิงผสม ตรารถเกษตร',
        isGiveaway: false,
        isCouponDrawn: true,
        qtyTon: 19.5,
        refCouponDocuNo: 'C6908526',
        refCouponSourceDocuNo: 'I69-04498',
      },
    ],
  });

  assert.deepEqual(preview, [
    'กพ 70-5555',
    'รับพร้อม 16-8-8 รถเกษตร 19.5 ตัน ตัดตั๋ว อ้างอิง I69-04498 (C6908526)',
  ]);
  assert.equal(preview.length, 2);
});

test('buildBookingDescriptionPreview matches I69-05689 (pure multi-cut -> 2 lines)', () => {
  const preview = buildBookingDescriptionPreview({
    truckPlate: 'กทม67-9626/3658',
    lines: [
      {
        goodName: 'ปุ๋ยเคมี 16-16-8 เชิงผสม ตรารถเกษตร',
        isGiveaway: false,
        isCouponDrawn: true,
        qtyTon: 10,
        refCouponDocuNo: 'C6908594',
        refCouponSourceDocuNo: 'I69-04524',
      },
      {
        goodName: 'ปุ๋ยเคมี 16-8-8 เชิงผสม ตรารถเกษตร',
        isGiveaway: false,
        isCouponDrawn: true,
        qtyTon: 23.5,
        refCouponDocuNo: 'C6908590',
        refCouponSourceDocuNo: 'I69-04524',
      },
    ],
  });

  assert.deepEqual(preview, [
    'กทม67-9626/3658 (ตัดตั๋ว)',
    'อ้างอิง I69-04524 (C6908594, C6908590)',
  ]);
  assert.equal(preview.length, 2);
});

test('buildBookingDescriptionPreview matches I69-05747 (pure + giveaway -> 3 lines)', () => {
  const preview = buildBookingDescriptionPreview({
    truckPlate: 'นม.71-6370\\6371',
    lines: [
      {
        goodName: 'ปุ๋ยเคมี 18-4-5 เชิงผสม ตรารถเกษตร',
        isGiveaway: false,
        isCouponDrawn: true,
        qtyTon: 35.5,
        refCouponDocuNo: 'C6908653',
        refCouponSourceDocuNo: 'I69-04559',
      },
      {
        goodName: 'กระเป๋า สูตร 20-5-5 ตรารถเกษตร',
        isGiveaway: true,
        pieceQty: 100,
      },
    ],
  });

  assert.deepEqual(preview, [
    'นม.71-6370\\6371 (ตัดตั๋ว)',
    'อ้างอิง I69-04559 (C6908653)',
    'ของแถม: กระเป๋า สูตร 20-5-5 ตรารถเกษตร 100 ชิ้น',
  ]);
  assert.equal(preview.length, 3);
});

test('buildBookingDescriptionPreview handles pure cut-ticket plate rules (existing tag, ตั๋วคุม, unassigned)', () => {
  const withTag = buildBookingDescriptionPreview({
    truckPlate: 'สฎ70-5588 (ตัดตั๋ว)',
    lines: [{ goodName: '15-15-15', isCouponDrawn: true, refCouponDocuNo: 'C1', refCouponSourceDocuNo: 'I1' }],
  });
  assert.equal(withTag[0], 'สฎ70-5588 (ตัดตั๋ว)');

  const controlPrefixPlate = buildBookingDescriptionPreview({
    truckPlate: 'ตั๋วคุม CT-001',
    lines: [{ goodName: '15-15-15', isCouponDrawn: true, refCouponDocuNo: 'C1', refCouponSourceDocuNo: 'I1' }],
  });
  assert.equal(controlPrefixPlate[0], 'ตั๋วคุม CT-001');

  const unassignedPlate = buildBookingDescriptionPreview({
    truckPlate: 'ยังไม่ระบุรถ',
    lines: [{ goodName: '15-15-15', isCouponDrawn: true, refCouponDocuNo: 'C1', refCouponSourceDocuNo: 'I1' }],
  });
  assert.deepEqual(unassignedPlate, ['อ้างอิง I1 (C1)']);
});

test('buildBookingDescriptionPreview packs secondary parts greedily with " / " <= 120 chars and keeps ตั๋วคุม standalone', () => {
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

  // Load order (36) + ' / ' (3) + Giveaway (46) + ' / ' (3) + Remark (15) = 103 <= 120!
  // + ' / ' (3) + Rebate (52) = 158 > 120 -> Rebate flushes to next line!
  // ตั๋วคุม is always standalone at the end, never merged into ' / ' pack.
  assert.deepEqual(preview, [
    'กพ 70-2496/7 ขึ้นพีสลิง ลูกค้าติดรถมาเอง',
    'ขึ้นของตามลำดับ 1.0-0-60 2.15-15-15 / ของแถม: เสื้อยืดแขนยาว 3 ชิ้น, หมวกแก๊ป 2 ชิ้น / ส่งด่วนช่วงเช้า',
    'หักรีเบท = 1,500.00 บาท  คงเหลือชำระ = 13,500.00 บาท',
    'ตั๋วคุม CT-69001',
  ]);
  for (const row of preview) {
    assert.ok(row.length <= 120, `Row exceeds 120 chars: ${row}`);
  }
});

test('buildBookingDescriptionPreview chunks giveaways at <= 120 chars, packs with remarks, and sorts refControlTicketNos standalone', () => {
  const giftA = 'เสื้อยืดแขนยาวสีกรมท่า ตรารถเกษตรรุ่นพิเศษสำหรับเกษตรกรมืออาชีพ'; // 64 + ' 5 ชิ้น' = 71
  const giftB = 'หมวกแก๊ปกันแดด ตรารถเกษตรรุ่นใหม่ล่าสุด'; // 41 + ' 2 ชิ้น' = 48
  const giftC = 'แก้วน้ำสแตนเลส'; // 14 + ' 1 ชิ้น' = 21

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

  // Chunk 1: 'ของแถม: ' (8) + 71 = 79 chars. Adding ', ' + 48 = 129 > 120 -> new chunk!
  // Chunk 2: 'ของแถม: ' (8) + 48 + ', ' + 21 + ', ร่มคันใหญ่' (10) = 91 <= 120.
  // Secondary pack:
  //   Chunk 1 (79) + ' / ' + Chunk 2 (91) > 120 -> flush Chunk 1!
  //   Chunk 2 (91) + ' / ' (3) + 'หมายเหตุบิล' (11) = 105 <= 120!
  //   105 + ' / ' (3) + 'หมายเหตุทริป' (12) = 120 <= 120!
  // Standalone: 'ตั๋วคุม CT-001, CT-002, CT-003'
  assert.deepEqual(preview, [
    'ไม่ใช้รถบรรทุก',
    `ของแถม: ${giftA} 5 ชิ้น`,
    `ของแถม: ${giftB} 2 ชิ้น, ${giftC} 1 ชิ้น, ร่มคันใหญ่ / หมายเหตุบิล / หมายเหตุทริป`,
    'ตั๋วคุม CT-001, CT-002, CT-003',
  ]);
  for (const row of preview) {
    assert.ok(row.length <= 120, `Row exceeds 120 chars: ${row}`);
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

test('buildBookingDescriptionPreview wraps standalone ตั๋วคุม at 100 chars matching wf.usp_WriteControlTicketRemark', () => {
  const tickets = Array.from({ length: 10 }, (_, i) => `I69-${String(i + 1).padStart(5, '0')}`);
  const preview = buildBookingDescriptionPreview({
    truckPlate: '',
    refControlTicketNos: tickets,
    lines: [{ goodName: '15-15-15', isGiveaway: false }],
  });

  // 'ตั๋วคุม ' + 10 tickets (>100 chars) must wrap at <= 100 chars per row
  assert.ok(preview.length >= 2);
  for (const row of preview) {
    assert.ok(row.length <= 100, `Control ticket row exceeds 100 chars (${row.length}): ${row}`);
  }
});

test('isPromoControlTicketPlate identifies promotional zero-price control-ticket plates and preserves presets', () => {
  assert.equal(PROMO_CONTROL_TICKET_PRESETS.length, 4);
  for (const preset of PROMO_CONTROL_TICKET_PRESETS) {
    assert.equal(isControlTicketPlate(preset), true);
    assert.equal(isPromoControlTicketPlate(preset), true);
  }
  assert.equal(isPromoControlTicketPlate('ตั๋วคุม (สนับสนุนทำแปลงทดลอง)'), true);
  assert.equal(isPromoControlTicketPlate('ตั๋วคุม ค่าเดินทางร่วมงาน'), true);
  assert.equal(isPromoControlTicketPlate('ตั๋วคุม'), false);
  assert.equal(isPromoControlTicketPlate('ตั๋วคุม (ชุดที่1)'), false);
  assert.equal(isPromoControlTicketPlate('ส่งเสริมการขาย'), false);
});

test('buildBookingDescriptionPreview renders control-ticket Line 1 without ไม่ใช้รถบรรทุก (Migration 316 parity)', () => {
  const preview = buildBookingDescriptionPreview({
    truckPlate: 'ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)',
    isControlTicket: true,
    noTruckRequired: true,
    lines: [
      { goodName: 'ปุ๋ยเคมี 18-4-5 เชิงผสม ตรารถเกษตร', isGiveaway: false, qtyTon: 0.35, pricePerTon: 0 },
    ],
  });

  assert.deepEqual(preview, ['ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)']);

  const withRemark = buildBookingDescriptionPreview({
    truckPlate: 'ตั๋วคุม (ปุ๋ยสนับสนุนเป็นรางวัล)',
    isControlTicket: true,
    noTruckRequired: true,
    billRemark: 'สนับสนุนเป็นรางวัล',
    lines: [
      { goodName: '14-3-3', isGiveaway: false, qtyTon: 0.05, pricePerTon: 0 },
    ],
  });

  assert.deepEqual(withRemark, [
    'ตั๋วคุม (ปุ๋ยสนับสนุนเป็นรางวัล)',
    'สนับสนุนเป็นรางวัล',
  ]);
});
