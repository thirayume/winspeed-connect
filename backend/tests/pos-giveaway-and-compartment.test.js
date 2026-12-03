'use strict';

/**
 * Tests for:
 *  1. Migration 306 SQL Server 2008 R2 compat 80 and removal of Mother + Trailer sum-equality enforcement.
 *  2. Compartment weight relaxation on POST /api/so, PUT /api/so/:id, and PUT /api/trips/:id/load-plan (negatives still rejected).
 *  3. Uncatalogued giveaway concession (allowed even when GIVEAWAY_ALLOW_NEGATIVE_QUOTA='false'),
 *     dual normal+giveaway rows for the same GoodID, and GIVEAWAY_UNCATALOGUED_ITEM incident logging.
 */

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

const state = {
  allowNegativeGiveaway: 'false',
  catalogRemaining: 10,
  trip: { TripId: 55, LoadPlanStatus: 'DRAFT', LoadPlanRevision: 1, CreatedBy: 34, TruckTypeId: 'T1', TruckCapacityTon: 30 },
  draftSo: {
    Id: 4001,
    WfRef: 'I69-04001',
    SoPrefix: 'I',
    CustId: '1141',
    CustName: 'ร้านทดสอบ',
    Status: 'DRAFT',
    SalesUserId: 34,
    RebateDiscountAmt: 0,
    TripId: 55,
    DocumentRevision: 1,
    PricingFingerprint: 'fp-old',
    RequiresPriceApproval: 0,
    PriceApprovalStatus: 'NONE',
    ReservedSOID: 94001,
  },
};
let nextSoId = 4100;

const db = h.installDbStub(({ text, inputs }) => {
  if (text.includes('WHERE CustID=@scopeCustomerId')) return [{ CustID: 1141, CustCode: 'C-1141' }];
  if (text.includes('WHERE c.CustID=@visibilityCustId')) return [{ ok: 1 }];
  if (text.includes('FROM wf.SalesOrder') && text.includes('Status') && /WHERE Id\s*=\s*@id/i.test(text)) {
    return [state.draftSo];
  }
  if (/SELECT Id,\s*WfRef[\s\S]*FROM wf\.SalesOrder/i.test(text) || /FROM wf\.v_AllSalesOrders/i.test(text)) {
    return [state.draftSo];
  }
  if (/SettingKey = 'GIVEAWAY_ALLOW_NEGATIVE_QUOTA'/.test(text)) {
    return [{ SettingValue: state.allowNegativeGiveaway }];
  }
  if (/IsCatalogGiveaway/.test(text)) {
    const gid = String(inputs.goodId?.value ?? inputs.goodId ?? '');
    if (gid === '5001') {
      return [{
        GoodID: '5001',
        GoodCode: '46-0-0-XXX',
        GoodName: '46-0-0 XXX',
        GoodGroupID: 1003,
        GoodGroupName: 'ปุ๋ยสูตร บรรจุกระสอบ',
        IsCatalogGiveaway: 0,
      }];
    }
    if (gid === '28000') {
      return [{
        GoodID: '28000',
        GoodCode: 'GW-28000',
        GoodName: 'เสื้อยืดแขนยาว ตรารถเกษตร',
        GoodGroupID: 1005,
        GoodGroupName: 'ของแถม',
        IsCatalogGiveaway: 1,
      }];
    }
    return [];
  }
  if (/FROM wf\.GiveawayItemMapping/.test(text)) {
    return [{ Brand: 'รถเกษตร', ItemName: 'เสื้อยืดแขนยาว' }];
  }
  if (/FROM wf\.v_GiveawayBudgetStatus\s+WHERE SalesUserId = @su AND PeriodYear = @y/.test(text)) {
    return [{
      Region: 'ภาคกลาง',
      Brand: 'รถเกษตร',
      ItemName: 'เสื้อยืดแขนยาว',
      BudgetQty: 100,
      WithdrawnQty: 100 - state.catalogRemaining,
      RemainingQty: state.catalogRemaining,
    }];
  }
  if (/JOIN wf\.SalesOrder s ON s\.Id = l\.SoId/.test(text)) return [];
  if (/AS TotalOutstanding/.test(text)) return [{ TotalOutstanding: 0 }];
  if (/INSERT INTO wf\.SalesOrder\s*\(/i.test(text) && /OUTPUT/i.test(text)) return [{ Id: nextSoId++ }];
  if (/OUTPUT inserted\.Id/i.test(text)) return [{ Id: nextSoId++ }];
  if (/INSERT INTO wf\.SalesOrderAudit/i.test(text)) return { rowsAffected: [1] };
  if (/INSERT INTO wf\.RuleIncident/i.test(text)) return { rowsAffected: [1] };

  // Trip load plan & membership lock queries
  if (text.includes('SELECT 1 AS ok FROM wf.SalesTrip')) return [{ ok: 1 }];
  if (/FROM wf\.SalesTrip\b/i.test(text)) return [state.trip];
  if (text.includes('SELECT * FROM wf.v_TripMember')) return [{ MemberKind: 'DRAFT', MemberId: '4001' }];
  if (text.includes('SELECT CAST(l.SoId AS VARCHAR(50))')) return [{ MemberId: '4001', LineNum: 1, QtyTon: 20 }];
  if (text.includes('SELECT CAST(d.SOID AS VARCHAR(50))')) return [];
  if (text.includes('FROM wf.TruckType')) return [{ Id: 'T1', MaxWeightMain: 12, MaxWeightTrailer: 18 }];
  if (text.includes("COL_LENGTH('wf.ChangeEvent'")) return [{ HasCol: 1 }];
  if (text.includes('UPDATE wf.SalesOrderLine')) return { rowsAffected: [1] };
  if (text.includes('UPDATE wf.SalesTrip')) return { rowsAffected: [1] };
  if (text.includes('INSERT INTO wf.ChangeEvent')) return { rowsAffected: [1] };
  return [];
}, { activeUserIds: h.TEST_USERS });

db.stub.wfTransaction = async fn => fn(db.tx);

const pricePath = require.resolve('../services/price-authority');
const priceOrig = require(pricePath);
require.cache[pricePath].exports = {
  ...priceOrig,
  evaluateLinePrice: async (line) => ({
    requiresApproval: false,
    announcedPrice: Number(line?.pricePerTon) || 17500,
    requestedPrice: Number(line?.pricePerTon) || 17500,
    deviationPerTon: 0,
    totalDeviation: 0,
    priceSource: 'STANDARD',
  }),
  resolveAuthoritativePrice: async () => ({ hasAnnouncedPrice: true, announcedPrice: 17500 }),
  priceRuleError: () => null,
};

const costPath = require.resolve('../services/cost-authority');
const costOrig = require(costPath);
require.cache[costPath].exports = {
  ...costOrig,
  assertPriceBookLinesSellable: async () => {},
  assertPricesAboveCost: async () => ({ ok: true }),
};

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/so', '../../routes/so'],
    ['/api/trips', '../../routes/trips'],
  ]);
});
test.after(async () => {
  await app.close();
});

test('Migration 306 relaxes Mother + Trailer sum equality in both procs and follows SQL 2008 R2 rules', () => {
  const upPath = path.join(__dirname, '../migrations/306_relax_compartment_weight_rule.sql');
  const downPath = path.join(__dirname, '../migrations/down/306_relax_compartment_weight_rule.down.sql');
  const upSql = fs.readFileSync(upPath, 'utf8');
  const downSql = fs.readFileSync(downPath, 'utf8');

  assert.match(upSql, /^--\s*@transaction/m);
  assert.match(downSql, /^--\s*@transaction/m);
  assert.match(upSql, /ALTER PROCEDURE wf\.sp_SyncDraftNative103/);
  assert.match(upSql, /ALTER PROCEDURE wf\.sp_ConfirmSalesOrder/);
  assert.doesNotMatch(upSql, /Mother plus trailer quantity must equal line quantity in tons/);
  assert.match(upSql, /Mother and trailer quantities must be nonnegative/);

  // SQL Server 2008 R2 (compat 80) guardrails
  for (const forbidden of [/\bCREATE\s+OR\s+ALTER\b/i, /\bTHROW\b/i, /\bTRY_CAST\b/i, /\bTRY_CONVERT\b/i, /\bCONCAT\s*\(/i, /\bIIF\s*\(/i, /\bDROP\s+\w+\s+IF\s+EXISTS\b/i, /dbwins_worldfert9/i]) {
    assert.doesNotMatch(upSql, forbidden, `Forbidden SQL construct in 306 up migration: ${forbidden}`);
  }
});

test('POST /api/so accepts uncatalogued giveaway with normal sale row of the same GoodID and logs GIVEAWAY_UNCATALOGUED_ITEM incident', async () => {
  state.allowNegativeGiveaway = 'false';
  const before = db.calls.length;
  const body = {
    soPrefix: 'I',
    custId: '1141',
    custName: 'ร้านทดสอบ',
    truckPlate: '70-5430',
    deliveryDate: '2026-12-03',
    creditDays: 7,
    lines: [
      {
        goodId: '5001',
        goodCode: '46-0-0-XXX',
        goodName: '46-0-0 XXX',
        qtyTon: 10,
        qtyBag: 200,
        masterQty: 10,
        childQty: 0,
        pricePerTon: 17500,
        netPricePerTon: 17500,
        isGiveaway: false,
      },
      {
        goodId: '5001',
        goodCode: '46-0-0-XXX',
        goodName: '46-0-0 XXX',
        qtyTon: 2,
        qtyBag: 2,
        pieceQty: 2,
        masterQty: 2,
        childQty: 0,
        pricePerTon: 0,
        netPricePerTon: 0,
        isGiveaway: true,
        giveawayApprovalStatus: 'PENDING',
      },
    ],
  };

  const r = await app.call('POST', '/api/so', { body, user: { sub: 34, role: 'SALES' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  const calls = db.calls.slice(before);
  const lineInserts = calls.filter(c => /INSERT INTO wf\.SalesOrderLine/i.test(c.text));
  assert.equal(lineInserts.length, 2, 'must insert both normal sale row and giveaway row for the same GoodID');
  assert.equal(Number(lineInserts[0].inputs.isGiveaway?.value ?? lineInserts[0].inputs.isGiveaway), 0);
  assert.equal(Number(lineInserts[0].inputs.qtyTon?.value ?? lineInserts[0].inputs.qtyTon), 10);
  assert.equal(Number(lineInserts[1].inputs.isGiveaway?.value ?? lineInserts[1].inputs.isGiveaway), 1);
  assert.equal(Number(lineInserts[1].inputs.qtyTon?.value ?? lineInserts[1].inputs.qtyTon), 0);
  assert.equal(Number(lineInserts[1].inputs.qtyBag?.value ?? lineInserts[1].inputs.qtyBag), 2);

  const incidentInserts = calls.filter(c => /INSERT INTO wf\.RuleIncident/i.test(c.text));
  assert.equal(incidentInserts.length, 1, 'must log audit incident for uncatalogued giveaway');
  const incInputs = incidentInserts[0].inputs;
  assert.equal(incInputs.type?.value ?? incInputs.type, 'GIVEAWAY_UNCATALOGUED_ITEM');
  assert.match(String(incInputs.detail?.value ?? incInputs.detail), /46-0-0 XXX/);
});

test('POST /api/so still blocks catalogued giveaway (group 1005) over quota when negative quota is disallowed', async () => {
  state.allowNegativeGiveaway = 'false';
  state.catalogRemaining = 1;
  const before = db.calls.length;
  const r = await app.call('POST', '/api/so', {
    body: {
      soPrefix: 'I',
      custId: '1141',
      custName: 'ร้านทดสอบ',
      truckPlate: '70-5430',
      deliveryDate: '2026-12-03',
      creditDays: 7,
      lines: [
        {
          goodId: '28000',
          goodCode: 'GW-28000',
          goodName: 'เสื้อยืดแขนยาว ตรารถเกษตร',
          qtyTon: 5,
          qtyBag: 5,
          pieceQty: 5,
          pricePerTon: 0,
          isGiveaway: true,
        },
      ],
    },
    user: { sub: 34, role: 'SALES' },
  });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'GIVEAWAY_OVER_QUOTA');
  assert.equal(db.calls.slice(before).filter(c => /INSERT INTO wf\.RuleIncident/i.test(c.text)).length, 0);
});

test('Mother + Trailer compartment weights need not sum to qtyTon across SO create, SO edit, and trip load-plan, but negatives remain blocked', async () => {
  const baseLine = {
    goodId: '5001',
    goodCode: '46-0-0-XXX',
    goodName: '46-0-0 XXX',
    qtyTon: 10,
    qtyBag: 200,
    pricePerTon: 17500,
    netPricePerTon: 17500,
    isGiveaway: false,
  };

  // POST /api/so: all in trailer or arbitrary mother+child sum != qtyTon
  const rCreate = await app.call('POST', '/api/so', {
    body: {
      soPrefix: 'I',
      custId: '1141',
      custName: 'ร้านทดสอบ',
      truckPlate: '70-5430',
      deliveryDate: '2026-12-03',
      creditDays: 7,
      lines: [{ ...baseLine, masterQty: 10, childQty: 5 }],
    },
    user: { sub: 34, role: 'SALES' },
  });
  assert.equal(rCreate.status, 200, JSON.stringify(rCreate.body));

  const rCreateNeg = await app.call('POST', '/api/so', {
    body: {
      soPrefix: 'I',
      custId: '1141',
      custName: 'ร้านทดสอบ',
      truckPlate: '70-5430',
      deliveryDate: '2026-12-03',
      creditDays: 7,
      lines: [{ ...baseLine, masterQty: -1, childQty: 11 }],
    },
    user: { sub: 34, role: 'SALES' },
  });
  assert.equal(rCreateNeg.status, 400);

  // PUT /api/so/:id
  const rEdit = await app.call('PUT', '/api/so/4001', {
    body: {
      soPrefix: 'I',
      custId: '1141',
      custName: 'ร้านทดสอบ',
      truckPlate: '70-5430',
      deliveryDate: '2026-12-03',
      creditDays: 7,
      lines: [{ ...baseLine, masterQty: 0, childQty: 12 }],
    },
    user: { sub: 34, role: 'SALES' },
  });
  assert.equal(rEdit.status, 200, JSON.stringify(rEdit.body));

  const rEditNeg = await app.call('PUT', '/api/so/4001', {
    body: {
      soPrefix: 'I',
      custId: '1141',
      custName: 'ร้านทดสอบ',
      truckPlate: '70-5430',
      deliveryDate: '2026-12-03',
      creditDays: 7,
      lines: [{ ...baseLine, masterQty: 10, childQty: -2 }],
    },
    user: { sub: 34, role: 'SALES' },
  });
  assert.equal(rEditNeg.status, 400);

  // PUT /api/trips/:id/load-plan: master 15 + child 10 on a 20t line allowed, negative rejected
  const rPlan = await app.call('PUT', '/api/trips/55/load-plan', {
    body: {
      expectedPlanRevision: 1,
      lines: [{ memberKind: 'DRAFT', memberId: '4001', lineNum: 1, loadSequence: 1, masterQty: 15, childQty: 10 }],
    },
    user: { sub: 34, role: 'SALES' },
  });
  assert.equal(rPlan.status, 200, JSON.stringify(rPlan.body));

  const rPlanNeg = await app.call('PUT', '/api/trips/55/load-plan', {
    body: {
      expectedPlanRevision: 1,
      lines: [{ memberKind: 'DRAFT', memberId: '4001', lineNum: 1, loadSequence: 1, masterQty: -5, childQty: 25 }],
    },
    user: { sub: 34, role: 'SALES' },
  });
  assert.equal(rPlanNeg.status, 400);
});
