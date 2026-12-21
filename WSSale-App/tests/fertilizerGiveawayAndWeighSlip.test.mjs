import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isFertilizerGiveaway,
  isBagGiveawayLine,
  giveawayUnitLabel,
  formatTonTrimmed,
  formatGiveawayQty,
  linePhysicalTons,
} from '../src/utils/giveaway.ts';
import {
  buildBookingDescriptionPreview,
  syncBillLineOrder,
  normalizeHydratedBillLines,
} from '../src/utils/bookingDescription.ts';
import { splitLinesToTruckBeds } from '../src/utils/visualTruckPlan.ts';
import {
  formatBuddhistDateTime,
  formatBuddhistDateOnly,
  formatStoCodeLabel,
  resolveFmWh018DisplayRowQty,
} from '../src/utils/weighSlipFormat.ts';

test('isFertilizerGiveaway / linePhysicalTons / formatGiveawayQty distinguish fertilizer (1003/1004) from promo (1005) and bag (1000)', () => {
  const fertLine = {
    isGiveaway: true,
    goodGroupId: 1003,
    unitName: 'ตัน',
    qtyTon: 0.05,
    qtyBag: 1,
  };
  const promoLine = {
    isGiveaway: true,
    goodGroupId: 1005,
    unitName: 'ชิ้น',
    qtyTon: 0,
    qtyBag: 5,
  };
  const bagLine = {
    isGiveaway: true,
    goodGroupId: 1000,
    unitName: 'ใบ',
    qtyTon: 0,
    qtyBag: 20,
  };
  const normalLine = {
    isGiveaway: false,
    goodGroupId: 1003,
    qtyTon: 4.85,
    qtyBag: 97,
  };

  assert.equal(isFertilizerGiveaway(fertLine), true);
  assert.equal(isFertilizerGiveaway(promoLine), false);
  assert.equal(isFertilizerGiveaway(bagLine), false);
  assert.equal(isFertilizerGiveaway(normalLine), false);
  assert.equal(isBagGiveawayLine(bagLine), true);

  assert.equal(giveawayUnitLabel(fertLine), 'ตัน');
  assert.equal(giveawayUnitLabel(promoLine), 'ชิ้น');
  assert.equal(giveawayUnitLabel(bagLine), 'ใบ');

  assert.equal(formatTonTrimmed(0.05), '0.05');
  assert.equal(formatTonTrimmed(1.5), '1.5');
  assert.equal(formatTonTrimmed(2.0), '2');
  assert.equal(formatTonTrimmed(0.375), '0.375');

  assert.equal(formatGiveawayQty(fertLine), '0.05 ตัน');
  assert.equal(formatGiveawayQty(promoLine), '5 ชิ้น');
  assert.equal(formatGiveawayQty(bagLine), '20 ใบ');

  assert.equal(Number((linePhysicalTons(normalLine) + linePhysicalTons(fertLine)).toFixed(3)), 4.9);
  assert.equal(linePhysicalTons(promoLine), 0);
  assert.equal(linePhysicalTons(bagLine), 0);
});

test('bookingDescription formats decimal fertilizer giveaway as ตัน, bag as ใบ, promo as ชิ้น, and includes fertilizer giveaway in ขึ้นของตามลำดับ', () => {
  const lines = syncBillLineOrder(
    [
      { tempId: 's1', lineNo: 1, isGiveaway: false, goodName: 'ปุ๋ยเคมี 15-15-15', qtyTon: 4.85, pricePerTon: 12000 },
      { tempId: 'fg1', lineNo: 2, isGiveaway: true, isFertilizerGiveaway: true, goodGroupId: 1003, goodName: '14-4-24 เชิงผสม ตรารถเกษตร', qtyTon: 0.05, qtyBag: 1 },
      { tempId: 'pg1', lineNo: 3, isGiveaway: true, goodGroupId: 1005, goodName: 'เสื้อยืด', pieceQty: 2 },
      { tempId: 'bg1', lineNo: 4, isGiveaway: true, goodGroupId: 1000, goodName: 'กระสอบเปล่า', pieceQty: 10 },
    ],
    true,
  );

  // Sale line gets seq 1, fertilizer giveaway gets seq 2, promo & bag giveaways get undefined
  assert.equal(lines[0].loadSequence, 1);
  assert.equal(lines[1].loadSequence, 2);
  assert.equal(lines[2].loadSequence, undefined);
  assert.equal(lines[3].loadSequence, undefined);

  const hydrated = normalizeHydratedBillLines(
    [
      { tempId: 's1', lineNo: 1, isGiveaway: false, loadSequence: 2 },
      { tempId: 'fg1', lineNo: 2, isGiveaway: true, isFertilizerGiveaway: true, loadSequence: 1 },
      { tempId: 'pg1', lineNo: 3, isGiveaway: true, goodGroupId: 1005, loadSequence: 9 },
    ],
    true,
  );
  assert.equal(hydrated[0].tempId, 'fg1');
  assert.equal(hydrated[0].loadSequence, 1);
  assert.equal(hydrated[1].tempId, 's1');
  assert.equal(hydrated[1].loadSequence, 2);
  assert.equal(hydrated[2].loadSequence, undefined);

  const preview = buildBookingDescriptionPreview({
    truckPlate: 'อน70-1771/1785',
    loadInOrder: true,
    lines,
  });
  const joined = preview.join('\n');
  assert.match(joined, /ขึ้นของตามลำดับ 1\.15-15-15 2\.14-4-24/);
  assert.match(joined, /14-4-24 เชิงผสม ตรารถเกษตร 0\.05 ตัน/);
  assert.match(joined, /เสื้อยืด 2 ชิ้น/);
  assert.match(joined, /กระสอบเปล่า 10 ใบ/);
});

test('visualTruckPlan places fertilizer giveaway onto physical truck bed with isGiveaway flag while excluding piece giveaways', () => {
  const truck = { Id: '10W', Name: '10 ล้อ', MaxWeightMain: 15, MaxWeightTrailer: 0 };
  const { main, trailer } = splitLinesToTruckBeds(
    [
      {
        memberKind: 'DRAFT',
        memberId: '100',
        listNo: 1,
        goodCode: '15-15-15',
        goodName: 'ปุ๋ยเคมี 15-15-15',
        qtyTon: 4.85,
        qtyBag: 97,
        isGiveaway: false,
      },
      {
        memberKind: 'DRAFT',
        memberId: '100',
        listNo: 2,
        goodCode: '14-4-24',
        goodName: '14-4-24 เชิงผสม',
        qtyTon: 0.05,
        qtyBag: 1,
        isGiveaway: true,
        isFertilizerGiveaway: true,
        goodGroupId: 1003,
      },
      {
        memberKind: 'DRAFT',
        memberId: '100',
        listNo: 3,
        goodCode: 'SHIRT-01',
        goodName: 'เสื้อยืดแถม',
        qtyTon: 0,
        qtyBag: 3,
        isGiveaway: true,
        goodGroupId: 1005,
      },
    ],
    truck,
  );

  assert.equal(trailer.length, 0);
  assert.equal(main.length, 2);
  assert.equal(main[0].qtyTon, 4.85);
  assert.equal(main[0].isGiveaway, false);
  assert.equal(main[1].goodCode, '14-4-24');
  assert.equal(main[1].qtyTon, 0.05);
  assert.equal(main[1].qtyBag, 1);
  assert.equal(main[1].isGiveaway, true);
});

test('formatBuddhistDateTime converts Bangkok wall-clock timestamps to BE with zero UTC +7h shift', () => {
  assert.equal(formatBuddhistDateTime('2026-12-18 13:09:43'), '18/12/2569 13:09:43');
  assert.equal(formatBuddhistDateTime('2026-12-18 16:45:04'), '18/12/2569 16:45:04');
  assert.equal(formatBuddhistDateTime('2026-12-18T13:09:43.000Z'), '18/12/2569 13:09:43');
  assert.equal(formatBuddhistDateTime('2026-12-18 13:09'), '18/12/2569 13:09:00');
  assert.equal(formatBuddhistDateTime('2026-12-18'), '18/12/2569');
  assert.equal(formatBuddhistDateTime('18/12/2569 13:09:43'), '18/12/2569 13:09:43');
  assert.equal(formatBuddhistDateTime(null), '-');

  assert.equal(formatBuddhistDateOnly('2026-12-18 13:09:43'), '18/12/2569');
  assert.equal(formatStoCodeLabel('สB'), 'สB (สายพาน (B/B))');
  assert.equal(formatStoCodeLabel('คB'), 'คB (คลัง (B/B))');

  // Contract alignment: resolves both canonical goodKasob/goodTon and shorthand kasob/ton
  assert.deepEqual(resolveFmWh018DisplayRowQty({ goodKasob: 400, goodTon: 20 }), { kasob: 400, ton: 20 });
  assert.deepEqual(resolveFmWh018DisplayRowQty({ kasob: 180, ton: 9 }), { kasob: 180, ton: 9 });
  assert.deepEqual(resolveFmWh018DisplayRowQty({ goodKasob: 41, goodTon: 2.05, kasob: 41, ton: 2.05 }), { kasob: 41, ton: 2.05 });
});
