'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isControlTicketPlate,
  isPlaceholderPlate,
  stripCutTicketSuffix,
  formatCutTicketPlate,
  isCutTicketLine,
  hasCutTicketLines,
  isPureCutTicketLines,
  isMixedCutTicketLines,
  formatPlateForBillLines,
  isControlTicketPlateSql,
  notControlTicketPlateSql,
} = require('../services/plate-utils');

test('isControlTicketPlate recognizes standard and WinSpeed variant control tickets', () => {
  assert.equal(isControlTicketPlate('ตั๋วคุม'), true);
  assert.equal(isControlTicketPlate(' ตั๋วคุม (ปุ๋ยสนับสนุนเป็นรางวัล) '), true);
  assert.equal(isControlTicketPlate('ตั๋วคุม (ส่งเสริมการขาย คืนเป็นตั๋วปุ๋ย)'), true);
  assert.equal(isControlTicketPlate('ตั๋วคุม  (ชุดที่2)'), true);
  assert.equal(isControlTicketPlate('นม71-2050 (ตัดตั๋ว)'), false);
  assert.equal(isControlTicketPlate('ยังไม่ระบุรถ'), false);
  assert.equal(isControlTicketPlate(''), false);
});

test('isPlaceholderPlate treats placeholders and all control ticket variants as non-vehicle', () => {
  assert.equal(isPlaceholderPlate(''), true);
  assert.equal(isPlaceholderPlate('ยังไม่ระบุรถ'), true);
  assert.equal(isPlaceholderPlate('ไม่ระบุทะเบียนรถ'), true);
  assert.equal(isPlaceholderPlate('ตั๋วคุม (ปุ๋ยสนับสนุนเป็นรางวัล)'), true);
  assert.equal(isPlaceholderPlate('70-4375/4703 (ตัดตั๋ว)'), false);
});

test('stripCutTicketSuffix removes (ตัดตั๋ว) with arbitrary spacing', () => {
  assert.equal(stripCutTicketSuffix('นม71-2050  (ตัดตั๋ว)'), 'นม71-2050');
  assert.equal(stripCutTicketSuffix('70-4375/4703(ตัดตั๋ว)'), '70-4375/4703');
  assert.equal(stripCutTicketSuffix('พจ70-1627/28'), 'พจ70-1627/28');
});

test('formatCutTicketPlate appends (ตัดตั๋ว) safely within column limit and avoids duplicates', () => {
  assert.equal(formatCutTicketPlate('นม71-2050', true), 'นม71-2050 (ตัดตั๋ว)');
  assert.equal(formatCutTicketPlate('นม71-2050 (ตัดตั๋ว)', true), 'นม71-2050 (ตัดตั๋ว)');
  assert.equal(formatCutTicketPlate('นม71-2050', false), 'นม71-2050');
  assert.equal(formatCutTicketPlate('ตั๋วคุม', true), 'ตั๋วคุม');
  assert.equal(formatCutTicketPlate('ไม่ระบุรถยาวมากเกินสามสิบตัวอักษรแน่นอน123', true, 30), 'ไม่ระบุรถยาวมากเกินสามสิบตัวอักษรแน่นอน123'.slice(0, 30));
});

test('hasCutTicketLines ignores giveaways and detects coupon/control-ticket/rebate lines', () => {
  assert.equal(hasCutTicketLines([{ isGiveaway: true, isCouponDrawn: true }]), false);
  assert.equal(hasCutTicketLines([{ isGiveaway: false, isCouponDrawn: true }]), true);
  assert.equal(hasCutTicketLines([{ IsGiveaway: 0, RefControlTicketNo: 'K69-00001' }]), true);
  assert.equal(hasCutTicketLines([{ isGiveaway: false, isRebateTicket: true }]), true);
  assert.equal(hasCutTicketLines([{ isGiveaway: false }]), false);
});

test('SQL helpers match LIKE N\'ตั๋วคุม%\' and NOT LIKE N\'ตั๋วคุม%\'', () => {
  assert.equal(isControlTicketPlateSql('hd.TransRegistration'), "LTRIM(RTRIM(ISNULL(hd.TransRegistration, N''))) LIKE N'ตั๋วคุม%'");
  assert.equal(notControlTicketPlateSql('hd.TransRegistration'), "LTRIM(RTRIM(ISNULL(hd.TransRegistration, N''))) NOT LIKE N'ตั๋วคุม%'");
});

test('isCutTicketLine, isPureCutTicketLines, isMixedCutTicketLines, and formatPlateForBillLines distinguish mixed vs pure cut-ticket bills', () => {
  const paidLine = { isGiveaway: false, pricePerTon: 18000 };
  const couponLine = { isGiveaway: false, isCouponDrawn: true, couponReservationId: 16, pricePerTon: 0 };
  const ctrlLine = { IsGiveaway: 0, IsControlTicketDrawn: 1, RefControlTicketNo: 'K69-00001', PricePerTon: 0 };
  const giveawayLine = { isGiveaway: true, isCouponDrawn: false, pricePerTon: 0 };
  const rebateTicketLine = { isGiveaway: false, isRebateTicket: true, pricePerTon: 0 };

  assert.equal(isCutTicketLine(paidLine), false);
  assert.equal(isCutTicketLine(couponLine), true);
  assert.equal(isCutTicketLine(ctrlLine), true);
  assert.equal(isCutTicketLine(giveawayLine), false);
  assert.equal(isCutTicketLine(rebateTicketLine), false);

  // Pure cut-ticket bill -> appends (ตัดตั๋ว)
  assert.equal(isPureCutTicketLines([couponLine, giveawayLine]), true);
  assert.equal(isMixedCutTicketLines([couponLine, giveawayLine]), false);
  assert.equal(formatPlateForBillLines('ชบ 74-1771', [couponLine, giveawayLine], 30), 'ชบ 74-1771 (ตัดตั๋ว)');

  // Mixed purchase + cut-ticket bill -> plain plate, strips stale (ตัดตั๋ว)
  assert.equal(isPureCutTicketLines([paidLine, couponLine, giveawayLine]), false);
  assert.equal(isMixedCutTicketLines([paidLine, couponLine, giveawayLine]), true);
  assert.equal(formatPlateForBillLines('ชบ 74-1771  (ตัดตั๋ว)', [paidLine, couponLine], 30), 'ชบ 74-1771');

  // Paid + rebate-ticket promo line is NOT cut-ticket
  assert.equal(isMixedCutTicketLines([paidLine, rebateTicketLine]), false);
  assert.equal(formatPlateForBillLines('กข 1234', [paidLine, rebateTicketLine], 30), 'กข 1234');
});
