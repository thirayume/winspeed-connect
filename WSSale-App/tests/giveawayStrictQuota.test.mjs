import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateGiveawayAvailability,
  resolveGiveawayCentralNet,
  resolveGiveawayPersonalNet,
} from '../src/utils/giveaway.ts';

test('resolveGiveawayPersonalNet prefers NetAvailable, falls back to RemainingQty - OwnOpenDraftQty', () => {
  assert.equal(resolveGiveawayPersonalNet({ NetAvailable: 12, RemainingQty: 20, OwnOpenDraftQty: 8 }), 12);
  assert.equal(resolveGiveawayPersonalNet({ RemainingQty: 20, OwnOpenDraftQty: 5 }), 15);
  assert.equal(resolveGiveawayPersonalNet({ RemainingQty: 0 }), 0);
  assert.equal(resolveGiveawayPersonalNet(null), 0);
});

test('resolveGiveawayCentralNet prefers CentralNetStock, falls back to wsStock - unmatchedApp - openDrafts', () => {
  assert.equal(
    resolveGiveawayCentralNet({ CentralNetStock: 42, WarehouseStockQty: 100, UnmatchedAppQty: 10, OpenDraftQty: 5 }),
    42
  );
  assert.equal(
    resolveGiveawayCentralNet({ WarehouseStockQty: 100, UnmatchedAppQty: 15, OpenDraftQty: 25 }),
    60
  );
  assert.equal(
    resolveGiveawayCentralNet({ StockQty: 50, UnmatchedAppQty: 0, OpenDraftQty: 10 }),
    40
  );
  assert.equal(resolveGiveawayCentralNet({}), null);
});

test('evaluateGiveawayAvailability blocks Tier 1 when central net stock is short and disables borrow', () => {
  const res = evaluateGiveawayAvailability({
    requestedQty: 10,
    personalNetAvailable: 50,
    centralNetStock: 4,
  });
  assert.equal(res.allowed, false);
  assert.equal(res.tier, 'CENTRAL_STOCK_SHORT');
  assert.equal(res.canBorrow, false);
  assert.equal(res.shortage, 6);
  assert.match(res.message, /สต็อคกลางคงเหลือสุทธิไม่พอ \(เหลือ 4 ชิ้น\)/);
  assert.match(res.message, /ไม่สามารถเบิกหรือขอยืมได้/);
});

test('evaluateGiveawayAvailability clamps displayed negative central stock to 0', () => {
  const res = evaluateGiveawayAvailability({
    requestedQty: 5,
    personalNetAvailable: 10,
    centralNetStock: -3,
  });
  assert.equal(res.allowed, false);
  assert.equal(res.tier, 'CENTRAL_STOCK_SHORT');
  assert.equal(res.canBorrow, false);
  assert.match(res.message, /เหลือ 0 ชิ้น/);
});

test('evaluateGiveawayAvailability blocks Tier 2 when personal quota is short but central stock covers it', () => {
  const res = evaluateGiveawayAvailability({
    requestedQty: 15,
    personalNetAvailable: 5,
    centralNetStock: 100,
  });
  assert.equal(res.allowed, false);
  assert.equal(res.tier, 'PERSONAL_QUOTA_SHORT');
  assert.equal(res.canBorrow, true);
  assert.equal(res.shortage, 10);
});

test('evaluateGiveawayAvailability allows exact boundary match on both tiers', () => {
  const res = evaluateGiveawayAvailability({
    requestedQty: 20,
    personalNetAvailable: 20,
    centralNetStock: 20,
  });
  assert.equal(res.allowed, true);
  assert.equal(res.tier, 'OK');
  assert.equal(res.canBorrow, false);
  assert.equal(res.shortage, 0);
});

test('evaluateGiveawayAvailability skips Tier 1 only when centralNetStock is null/unknown', () => {
  const ok = evaluateGiveawayAvailability({ requestedQty: 5, personalNetAvailable: 5, centralNetStock: null });
  assert.equal(ok.allowed, true);
  const short = evaluateGiveawayAvailability({ requestedQty: 6, personalNetAvailable: 5, centralNetStock: null });
  assert.equal(short.allowed, false);
  assert.equal(short.tier, 'PERSONAL_QUOTA_SHORT');
  assert.equal(short.canBorrow, true);
});
