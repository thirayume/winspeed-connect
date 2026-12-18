'use strict';
// Owner, 18 Nov 2026: below the announced price by up to 200 baht/ton needs no approval, up to 300 needs a manager,
// beyond 300 the bill cannot be saved; prices move up or down from the announced price in steps of 100 baht.
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

const settings = { REBATE_STANDARD_LIMIT_PER_TON: '200', REBATE_MAX_LIMIT_PER_TON: '300' };
const costByGood = { '1114': 18400 };
h.installDbStub(({ text, inputs }) => {
  if (/FROM wf\.SystemSetting WHERE SettingKey = @k/.test(text)) return settings[inputs.k] ? [{ SettingValue: settings[inputs.k] }] : [];
  if (/FROM dbo\.EMCust/.test(text)) return [{ CustID: 1078 }];
  if (/FROM dbo\.EMSetPriceHD/.test(text)) {
    if (inputs.goodId === 1114) return [{ SetPriceID: 1, ListNo: 1, AnnouncedPrice: 19000, PriceSource: 'EMSetPrice' }];
    if (inputs.goodId === 1200) return [{ SetPriceID: 1, ListNo: 2, AnnouncedPrice: 17250, PriceSource: 'EMSetPrice' }];
  }
  if (/FROM wf\.CostBookLine cbl/.test(text)) {
    const cost = costByGood[String(inputs.goodId || '')];
    return cost ? [{ CostBookId: 1, CostBookName: 'Dec', EffectiveMonth: '2026-12', EffectiveFrom: '2026-12-01', EffectiveTo: '2026-12-31', GoodId: String(inputs.goodId), GoodCode: `G-${inputs.goodId}`, GoodName: `สินค้า ${inputs.goodId}`, CostPrice: cost }] : [];
  }
  return [];
});
const { evaluateLinePrice, priceRuleError, readDiscountLimits } = require('../services/price-authority');
const { clearSettingCache } = require('../services/policy-contract');
const line = (goodId, pricePerTon) => ({ goodId: String(goodId), goodName: `สินค้า ${goodId}`, pricePerTon, qtyTon: 1 });

test('discount bands follow the App Settings limits and two-tier Costlist escalation', async () => {
  clearSettingCache?.();
  const at = async price => evaluateLinePrice(line(1114, price), '1078', '2026-12-01');
  for (const [price, approval, tier, belowCost] of [
    [19100, false, null, false],
    [19000, false, null, false],
    [18900, false, null, false],
    [18800, false, null, false],
    [18700, true, 'MANAGER', false],
    [18600, true, 'EXECUTIVE', false],
    [18400, true, 'EXECUTIVE', false],
    [18000, true, 'EXECUTIVE', true],
  ]) {
    const ev = await at(price);
    assert.equal(ev.requiresApproval, approval, `price ${price} approval`);
    assert.equal(ev.approvalTier, tier, `price ${price} tier`);
    assert.equal(ev.overMaxDiscount, false, `price ${price} no longer hard-blocked on >300 alone`);
    assert.equal(ev.belowCostFloor, belowCost, `price ${price} belowCostFloor`);
    assert.equal(ev.offPriceStep, false, `price ${price} step`);
  }
  // Missing Costlist for >300 saves neutrally with EXECUTIVE tier + missingCostFlag = true
  const missingCostEv = await evaluateLinePrice(line(1200, 16750), '1078', '2026-12-01');
  assert.equal(missingCostEv.requiresApproval, true);
  assert.equal(missingCostEv.approvalTier, 'EXECUTIVE');
  assert.equal(missingCostEv.belowCostFloor, false);
  assert.equal(missingCostEv.missingCostFlag, true);
});

test('steps of 100 count from the announced price, also when it is not a whole hundred', async () => {
  assert.equal((await evaluateLinePrice(line(1114, 18950), '1078', '2026-12-01')).offPriceStep, true);
  assert.equal((await evaluateLinePrice(line(1114, 19050), '1078', '2026-12-01')).offPriceStep, true);
  assert.equal((await evaluateLinePrice(line(1200, 17050), '1078', '2026-12-01')).offPriceStep, false);
  assert.equal((await evaluateLinePrice(line(1200, 17000), '1078', '2026-12-01')).offPriceStep, true);
});

test('a bill with an off-step price or below daily Costlist floor is refused with a neutral Thai message, while >300 above Costlist saves for EXECUTIVE approval', async () => {
  const limits = await readDiscountLimits();
  assert.deepEqual(limits, { standard: 200, max: 300, step: 100 });
  const ok = await Promise.all([line(1114, 18800), line(1114, 18700), line(1114, 18500)].map(l => evaluateLinePrice(l, '1078', '2026-12-01')));
  assert.equal(priceRuleError(ok, limits), null);
  const belowFloor = await evaluateLinePrice(line(1114, 18000), '1078', '2026-12-01');
  const floorErr = priceRuleError([belowFloor], limits);
  assert.equal(floorErr.code, 'PRICE_BELOW_MIN_THRESHOLD');
  assert.equal(floorErr.status, 422);
  assert.doesNotMatch(floorErr.message, /ราคาทุน|cost|18,?400|19,?000/i, 'cost and announced prices are never revealed');
  const step = priceRuleError([await evaluateLinePrice(line(1114, 18950), '1078', '2026-12-01')], limits);
  assert.equal(step.code, 'PRICE_STEP_REQUIRED');
  assert.match(step.message, /ทีละ 100 บาท\/ตัน/);
});

test('giveaway lines and lines without an announced price are not held to the step or the ceiling', async () => {
  const give = await evaluateLinePrice({ ...line(1114, 0), isGiveaway: true }, '1078', '2026-12-01');
  assert.equal(give.requiresApproval, false);
  assert.equal(Boolean(give.overMaxDiscount || give.offPriceStep), false);
  const none = await evaluateLinePrice(line(9999, 12345), '1078', '2026-12-01');
  assert.equal(none.requiresApproval, true);
  assert.equal(Boolean(none.overMaxDiscount || none.offPriceStep), false);
});

test('the save path applies the rule on create and on a priced edit, and keeps old prices on an unpriced edit', () => {
  const src = require('fs').readFileSync(require.resolve('../routes/so.js'), 'utf8');
  assert.match(src, /const priceRule = priceRuleError\(lineEvaluations, discountLimits\);\s+if \(priceRule\) throw priceRule;/);
  assert.match(src, /const priceRule = pricingChanged \? priceRuleError\(lineEvaluations, discountLimits\) : null;/);
});
// Owner, 21 Nov 2026: the step is App Setting PRICE_STEP_PER_TON; a discount that is not a whole step is refused.
test('the price step follows App Settings: 130, 15, 180, 220, 175 and 275 are refused at a step of 100; at 50 only whole fifties pass', async () => {
  const { evaluateLinePrice: evaluate, priceRuleError: ruleError } = require('../services/price-authority');
  const check = async (discount, limits) => ruleError([await evaluate(line(1114, 19000 - discount), '1078', '2026-12-01', { discountLimits: limits })], limits);
  const step100 = { standard: 200, max: 300, step: 100 };
  for (const d of [130, 15, 180, 220, 175, 275]) {
    const err = await check(d, step100);
    assert.equal(err?.code, 'PRICE_STEP_REQUIRED', String(d)); assert.match(err.message, /ได้ทีละ 100 บาท\/ตัน/);
  }
  for (const d of [0, 100, 200, 300]) assert.equal(await check(d, step100), null, String(d));
  const step50 = { standard: 200, max: 300, step: 50 };
  assert.equal(await check(150, step50), null);
  assert.match((await check(175, step50)).message, /ได้ทีละ 50 บาท\/ตัน/);
  settings.PRICE_STEP_PER_TON = '50';
  require('../services/policy-contract').clearSettingCache?.();
  assert.equal((await readDiscountLimits()).step, 50);
  delete settings.PRICE_STEP_PER_TON;
  require('../services/policy-contract').clearSettingCache?.();
});
