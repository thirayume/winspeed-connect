import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findGiveawayCatalogMatch,
  isGiveawayCatalogGood,
  stripGiveawayLabel,
} from '../src/utils/giveawayCatalog.ts';

const catalog = [
  { GoodID: '28000', GoodCode: 'GW-46-0-0', GoodName: 'ปุ๋ยยูเรีย 46-0-0 (ของแถม)', ItemName: 'ปุ๋ยยูเรีย 46-0-0' },
  { GoodID: '28001', GoodCode: 'GW-SHIRT', GoodName: 'เสื้อยืดแขนยาว ตรารถเกษตร', ItemName: 'เสื้อยืดแขนยาว' },
];

test('stripGiveawayLabel removes giveaway suffix/prefix markers cleanly', () => {
  assert.equal(stripGiveawayLabel('ปุ๋ยยูเรีย 46-0-0 (ของแถม)'), 'ปุ๋ยยูเรีย 46 0 0');
  assert.equal(stripGiveawayLabel('ของแถม เสื้อยืดแขนยาว'), 'เสื้อยืดแขนยาว');
});

test('findGiveawayCatalogMatch matches exact GoodID, GoodCode, and normalized GoodName', () => {
  const byId = findGiveawayCatalogMatch({ goodId: '28001', goodCode: '', goodName: 'ชื่อใดๆ' }, catalog);
  assert.equal(byId?.GoodID, '28001');

  const byCode = findGiveawayCatalogMatch({ goodId: '9999', goodCode: '  gw-46-0-0 ', goodName: 'ไม่ระบุ' }, catalog);
  assert.equal(byCode?.GoodID, '28000');

  const byName = findGiveawayCatalogMatch({ goodId: '1001', goodCode: 'FG-4600', goodName: 'ปุ๋ยยูเรีย 46-0-0' }, catalog);
  assert.equal(byName?.GoodID, '28000');

  const byShirtName = findGiveawayCatalogMatch({ goodId: '1002', goodCode: 'FG-SHIRT', goodName: 'เสื้อยืดแขนยาว' }, catalog);
  assert.equal(byShirtName?.GoodID, '28001');
});

test('findGiveawayCatalogMatch returns null when product is absent from giveaway catalog', () => {
  const missing = findGiveawayCatalogMatch(
    { goodId: '5001', goodCode: '46-0-0-XXX', goodName: '46-0-0 XXX' },
    catalog
  );
  assert.equal(missing, null);
  assert.equal(isGiveawayCatalogGood('5001', catalog), false);
  assert.equal(isGiveawayCatalogGood('28000', catalog), true);
});
