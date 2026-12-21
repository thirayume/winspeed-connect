'use strict';

/**
 * Tests for:
 *  1. Migration 323 & down/323 static contract (SQL Server 2008 R2 compat 80, wf.* only,
 *     idempotent, preserves 318/316/315 logic, GiveawayQtyTon, fn_FormatQtyTon, v_AllSalesOrderLines,
 *     sp_ConfirmSalesOrder, usp_WriteBookingDescription).
 *  2. Decimal fertilizer giveaway (GoodGroupID 1003/1004: 0.05, 0.25, 1.375 tons) vs piece promo (1005)
 *     and bag (1000) across resolveGiveawayQuantities, POST /api/so, PUT /api/so/:id (draft & native),
 *     GET /api/so/giveaways/pending, and deductGiveawayWithdrawalsAtConfirm.
 *  3. weigh-slip-service.js (FM-WH-018 Rev.00 formatting, STOCode2 dual-bay split into 2 displayRows,
 *     multi-SO WGDT.SPID -> SOHD.DocuNo, Bangkok wall-clock seconds, WGType='SO', GoodTon vs GoodQty2).
 *  4. GET /api/trips/:id/weigh-slips (trip.view + tripScopeSql allows SALES on own trip, blocks out-of-scope,
 *     leaves /api/weighing RBAC intact) and GET /api/weighing/tickets/:id enriched fmWh018 payload.
 */

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

const state = {
  allowScopeTrip: true,
  draftSo: {
    Id: 4050,
    WfRef: 'I69-04050',
    SoPrefix: 'I',
    CustId: '1141',
    CustName: 'ร้านทดสอบปุ๋ยแถม',
    Status: 'DRAFT',
    SalesUserId: 34,
    RebateDiscountAmt: 0,
    TripId: null,
    DocumentRevision: 1,
    PricingFingerprint: 'fp-old',
    RequiresPriceApproval: 0,
    PriceApprovalStatus: 'NONE',
    ReservedSOID: 94050,
    SplitSpecified: 1,
  },
  nativeSo: {
    Id: '292115',
    WfRef: 'I69-05798',
    SoPrefix: 'I',
    CustId: '1141',
    CustName: 'รวมการเกษตรเคมีภัณฑ์',
    Status: 'DRAFT',
    SalesUserId: 34,
    RebateDiscountAmt: 0,
    ImportedDocuNo: 'I69-05798',
    SplitSpecified: 1,
  },
  nativeBeforeLines: [
    { SoId: '292115', LineNum: 1, GoodId: '1118', QtyTon: 4.85, QtyBag: 97, PricePerTon: 17500, IsGiveaway: false },
    { SoId: '292115', LineNum: 2, GoodId: '5001', QtyTon: 0.25, QtyBag: 5, PricePerTon: 0, IsGiveaway: true, GoodGroupId: 1003, GiveawayApprovalStatus: 'APPROVED', GiveawayApprovedBy: 21, GiveawayApprovedAt: '2026-12-20T03:00:00Z' },
  ],
};
let nextSoId = 4500;

const db = h.installDbStub(({ text, inputs }) => {
  const val = (p) => (p && typeof p === 'object' && 'value' in p ? p.value : p);

  // Column feature probes
  if (/SalesOrderLineExt/i.test(text) && /GiveawayQtyTon/i.test(text) && /sys\.columns/i.test(text)) {
    return [{ HasColumns: 1 }];
  }
  if (/SalesOrderLineExt/i.test(text) && /ExcludedGoodId/i.test(text) && /sys\.columns/i.test(text)) {
    return [{ HasColumns: 1 }];
  }
  if (/COL_LENGTH\('wf\.SalesOrderLine', 'GiveawayApprovalStatus'\)/i.test(text)) {
    return [{ HasColumns: 1 }];
  }

  // Scope & customer lookups
  if (text.includes('WHERE CustID=@scopeCustomerId')) return [{ CustID: 1141, CustCode: 'C-1141' }];
  if (text.includes('WHERE c.CustID=@visibilityCustId')) return [{ ok: 1 }];
  if (/FROM dbo\.EMCust\b/i.test(text) && !/dbo\.WGHD/i.test(text)) return [{ CustID: 1141, CustCode: 'C-1141', CustName: 'ร้านทดสอบ' }];
  if (/AS TotalOutstanding/i.test(text)) return [{ TotalOutstanding: 0 }];

  // Catalog classification for giveaways
  if (/IsCatalogGiveaway/i.test(text)) {
    const gid = String(val(inputs.goodId) ?? '');
    if (gid === '5001') {
      return [{ GoodID: '5001', GoodCode: '14-4-24', GoodName: '14-4-24 เชิงผสม ตรารถเกษตร', GoodGroupID: 1003, GoodGroupName: 'ปุ๋ยสูตร', IsCatalogGiveaway: 0 }];
    }
    if (gid === '5002') {
      return [{ GoodID: '5002', GoodCode: '46-0-0', GoodName: '46-0-0 แม่ปุ๋ย', GoodGroupID: 1004, GoodGroupName: 'แม่ปุ๋ย', IsCatalogGiveaway: 0 }];
    }
    if (gid === '9001') {
      return [{ GoodID: '9001', GoodCode: 'BAG-50', GoodName: 'กระสอบเปล่า 50 กก.', GoodGroupID: 1000, GoodGroupName: 'กระสอบ (แถม)', IsCatalogGiveaway: 0 }];
    }
    if (gid === '28000') {
      return [{ GoodID: '28000', GoodCode: 'GW-SHIRT', GoodName: 'เสื้อยืด ตรารถเกษตร', GoodGroupID: 1005, GoodGroupName: 'ของแถม', IsCatalogGiveaway: 1 }];
    }
    return [];
  }
  if (/SettingKey = 'GIVEAWAY_ALLOW_NEGATIVE_QUOTA'/i.test(text)) return [{ SettingValue: 'true' }];
  if (/FROM wf\.GiveawayItemMapping/i.test(text)) return [{ Brand: 'รถเกษตร', ItemName: 'เสื้อยืด' }];
  if (/FROM wf\.v_GiveawayBudgetStatus/i.test(text)) {
    return [{ Region: 'ภาคกลาง', Brand: 'รถเกษตร', ItemName: 'เสื้อยืด', BudgetQty: 100, WithdrawnQty: 10, RemainingQty: 90 }];
  }

  // SO lookups
  if (/FROM wf\.v_AllSalesOrders WHERE CAST\(Id AS INT\) = @id/i.test(text)) {
    const id = Number(val(inputs.id));
    if (id === 292115) return [state.nativeSo];
    if (id === 4050) return [state.draftSo];
    return [];
  }
  if (/FROM wf\.SalesOrder\b/i.test(text) && /WHERE Id\s*=\s*@id/i.test(text)) {
    return Number(val(inputs.id)) === 4050 ? [state.draftSo] : [];
  }
  if (/FROM wf\.v_AllSalesOrderLines WHERE/i.test(text)) return state.nativeBeforeLines;

  // Pending giveaways endpoint
  if (/FROM wf\.SalesOrderLine l[\s\S]*GiveawayApprovalStatus.*PENDING/i.test(text)) {
    return [
      {
        SoId: 4050,
        LineNum: 2,
        GoodId: '5001',
        GoodName: '14-4-24 เชิงผสม ตรารถเกษตร',
        QtyTon: 0.05,
        QtyBag: 1,
        QtyPiece: 0.05,
        GoodGroupId: 1003,
        UnitName: 'ตัน',
        WfRef: 'I69-04050',
        CustName: 'ร้านทดสอบ',
      },
      {
        SoId: 4050,
        LineNum: 3,
        GoodId: '28000',
        GoodName: 'เสื้อยืด ตรารถเกษตร',
        QtyTon: 0,
        QtyBag: 5,
        QtyPiece: 5,
        GoodGroupId: 1005,
        UnitName: 'ชิ้น',
        WfRef: 'I69-04050',
        CustName: 'ร้านทดสอบ',
      },
    ];
  }

  // Trip weigh-slips endpoint
  if (/SELECT st\.TripId, st\.TripCode, st\.TransRegistration[\s\S]*FROM wf\.SalesTrip st/i.test(text)) {
    if (!state.allowScopeTrip) return [];
    return [{ TripId: 88, TripCode: 'T6912-0140', TransRegistration: 'อน70-1771/1785' }];
  }
  if (/SELECT DISTINCT soid\.SOID/i.test(text)) {
    return [{ SOID: 292115 }, { SOID: 292116 }];
  }
  if (/FROM dbo\.WGHD w WITH \(NOLOCK\)/i.test(text)) {
    return [{
      Id: 7270,
      MoveBill: '6907167',
      WGType: 'SO',
      Status: '3',
      CVID: 1158,
      CVCode: '0346001',
      CVName: 'รวมการเกษตรเคมีภัณฑ์',
      CarNo: 'อน70-1771/1785',
      DocuNo: 'I69-05798',
      SPID: 292115,
      HeaderSoDocuNo: 'I69-05798',
      EMDriverId: 33825,
      DriverName: 'สมชาย ใจดี',
      DriverAddress: '179 ม.8 ต.โนนปอแดง อ.ผาขาว จ.เลย',
      DriverTel: '081-000-0000',
      DateRegText: '2026-12-18 13:05:00',
      DateInText: '2026-12-18 13:09:43',
      DateOutText: '2026-12-18 16:45:04',
      WeightIn: 15630,
      WeightOut: 49830,
      WeightNet: 34200,
      TotalKasob: 680,
      TotalTon: 34.0,
    }];
  }
  if (/FROM dbo\.WGDT d WITH \(NOLOCK\)/i.test(text)) {
    return [
      {
        Id: 1001, WGHDId: 7270, ListNo: 1, SPID: 292115, GoodID: 101,
        GoodName: '16-20-0 ตรารถเกษตร', GoodWeight: 50, GoodKasob: 400, GoodTon: 20.0,
        GoodKasob1: 400, GoodTon1: 20.0, GoodKasob2: 0, GoodTon2: 0,
        CouponNo: null, STOCode: 'สB', STOName: 'สายพาน(B/B)', STOCode2: '', STOName2: '',
        SoDocuNo: 'I69-05798',
      },
      {
        Id: 1002, WGHDId: 7270, ListNo: 2, SPID: 292116, GoodID: 102,
        GoodName: '18-4-5 ตรารถเกษตร', GoodWeight: 50, GoodKasob: 240, GoodTon: 12.0,
        GoodKasob1: 41, GoodTon1: 2.05, GoodKasob2: 199, GoodTon2: 9.95,
        CouponNo: 'C6908393', STOCode: 'คB', STOName: 'คลัง(B/B)', STOCode2: 'สB', STOName2: 'สายพาน(B/B)',
        SoDocuNo: 'I69-05799',
      },
    ];
  }

  // /api/weighing/tickets/:id
  if (/FROM dbo\.WGHD h[\s\S]*WHERE h\.Id = @id/i.test(text)) {
    return [{
      Id: 7270, WGType: 'SO', Status: '3', StatusText: 'ชั่งออกแล้ว',
      MoveBill: '6907167', CarNo: 'อน70-1771/1785', EMDriverId: 33825,
      DriverName: 'สมชาย ใจดี', DriverAddress: '179 ม.8 ต.โนนปอแดง อ.ผาขาว จ.เลย', DriverTel: '081-000-0000',
      CVCode: '0346001', CVName: 'รวมการเกษตรเคมีภัณฑ์', SPID: 292115,
      DocuNo: 'I69-05798', SourceDocumentVisible: 1, VerifiedSourceNumber: 'I69-05798',
      DateReg: '2026-12-18 13:05', DateInText: '2026-12-18 13:09', DateOutText: '2026-12-18 16:45',
      DateInFull: '2026-12-18 13:09:43', DateOutFull: '2026-12-18 16:45:04',
      WeightIn: 15630, WeightOut: 49830, WeightNet: 34200, TotalTon: 34, TotalKasob: 680,
      SODocuNo: 'I69-05798', SODocuType: 103, SODate: '2026-12-18',
    }];
  }
  if (/FROM dbo\.WGDT d[\s\S]*WHERE d\.WGHDId = @id/i.test(text)) {
    return [{
      Id: 1001, ListNo: 1, SPID: 292115, GoodID: 101, GoodName: '16-20-0 ตรารถเกษตร',
      GoodQty2: 0, GoodTon: 5.0, GoodKasob: 100, GoodKG: 5000, GoodWeight: 50,
      GoodKasob1: 100, GoodTon1: 5.0, GoodKasob2: 0, GoodTon2: 0,
      StoreCode: 'คB', STOCode: 'คB', StoreName: 'คลัง(B/B)',
      StoreCode2: '', STOCode2: '', StoreName2: '',
      CouponNo: 'C6908393', SoDocuNo: 'I69-05798', RefNo: 'I69-05798',
    }];
  }

  // Insert mocks
  if (/INSERT INTO wf\.SalesOrder\s*\(/i.test(text) && /OUTPUT/i.test(text)) return [{ Id: nextSoId++ }];
  if (/OUTPUT inserted\.Id/i.test(text)) return [{ Id: nextSoId++ }];
  if (/INSERT INTO wf\./i.test(text)) return { rowsAffected: [1] };
  return [];
}, { activeUserIds: h.TEST_USERS });

db.stub.wfTransaction = async (fn) => fn(db.tx);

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
    hasAnnouncedPrice: true,
    isGiveaway: Boolean(line?.isGiveaway),
  }),
  resolveAuthoritativePrice: async () => ({ hasAnnouncedPrice: true, announcedPrice: 17500 }),
};

const {
  isFertilizerGiveawayGroup,
  resolveGiveawayQuantities,
  resolveGiveawayDisplayMeta,
} = require('../services/giveaway-quota');
const { deductGiveawayWithdrawalsAtConfirm } = require('../services/draft-confirmation');
const {
  WEIGH_SLIP_REPORT_KEY,
  DEFAULT_ISO_STAMP,
  FORM_CODE,
  STO_CODE_LABELS,
  formatIsoEffectiveDateBE,
  formatIsoFormCode,
  resolveWeighSlipIsoStamp,
  formatWeighSlipRows,
  fetchWeighSlipsBySoIds,
} = require('../services/weigh-slip-service');
const { splitBatches } = require('../run_migrations');
const { assertNoCrossDbWrite } = require('../safety-validator');

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/so', '../../routes/so'],
    ['/api/trips', '../../routes/trips'],
    ['/api/weighing', '../../routes/weighing'],
    ['/api/reports', '../../routes/reports'],
  ]);
});
test.after(async () => { await app.close(); });

// ── 1. Migration 323 & down/323 Static Contract ────────────────────────────

test('Migration 323 up & down satisfy SQL Server 2008 R2 compat 80, wf.* only, and preserve 318/316/315', () => {
  const upPath = path.join(__dirname, '../migrations/323_fertilizer_giveaway_decimal_qty.sql');
  const downPath = path.join(__dirname, '../migrations/down/323_fertilizer_giveaway_decimal_qty.down.sql');
  const upSql = fs.readFileSync(upPath, 'utf8');
  const downSql = fs.readFileSync(downPath, 'utf8');

  for (const [label, sqlText] of [['up', upSql], ['down', downSql]]) {
    assert.match(sqlText, /^--\s*@transaction/m, `${label} must have -- @transaction`);
    assert.doesNotMatch(sqlText, /\b(CREATE|ALTER|DROP)\s+(TABLE|VIEW|PROCEDURE|FUNCTION|TRIGGER|INDEX)\s+(\[?dbo\]?\.)/i, `${label} must not run dbo.* DDL`);
    for (const forbidden of [
      /\bCREATE\s+OR\s+ALTER\b/i,
      /\bTHROW\s+\d/i,
      /\bTRY_CAST\b/i,
      /\bTRY_CONVERT\b/i,
      /\bCONCAT\s*\(/i,
      /\bIIF\s*\(/i,
      /\bSTRING_AGG\b/i,
      /\bDROP\s+\w+\s+IF\s+EXISTS\b/i,
      /dbwins_worldfert/i,
    ]) {
      assert.doesNotMatch(sqlText, forbidden, `${label} must be SQL Server 2008 R2 compat 80 (${forbidden})`);
    }
    for (const batch of splitBatches(sqlText)) {
      assert.doesNotThrow(() => assertNoCrossDbWrite(batch), `${label} batch must not cross-db write`);
    }
  }

  // Up assertions
  assert.match(upSql, /ADD GiveawayQtyTon DECIMAL\(12,3\) NULL/i);
  assert.match(upSql, /ALTER FUNCTION wf\.fn_FormatQtyTon/i);
  assert.match(upSql, /ALTER VIEW wf\.v_AllSalesOrderLines/i);
  assert.match(upSql, /ISNULL\(ext\.GiveawayQtyTon,\s*CAST\(0 AS DECIMAL\(12,3\)\)\) AS QtyTon/i);
  assert.match(upSql, /ALTER PROCEDURE wf\.sp_ConfirmSalesOrder/i);
  // Preserves Migration 318 sales attribution & 316 promo-zero & 312 mixed cut-ticket & keeping giveaways out of dbo.SODT
  assert.match(upSql, /EXEC wf\.usp_ResolveOrderSalesperson/i);
  assert.match(upSql, /INSERT INTO wf\.SalesAttributionLog/i);
  assert.match(upSql, /IsPromoZeroControlTicket/i);
  assert.match(upSql, /WHERE sol\.SoId = @SoId\s+AND ISNULL\(sol\.IsGiveaway, 0\) = 0/i);
  assert.match(upSql, /GiveawayQtyTon,\s*\r?\n\s*MasterQty,\s*ChildQty/i);
  // Preserves Migration 315/316 booking description and adds ตัน / ใบ / ชิ้น + LoadSequence
  assert.match(upSql, /ALTER PROCEDURE wf\.usp_WriteBookingDescription/i);
  assert.match(upSql, /wf\.fn_FormatQtyTon\(e\.GiveawayQtyTon\)\s*\+\s*N' ตัน'/i);
  assert.match(upSql, /WHEN g\.GoodGroupID = 1000 THEN N' ใบ' ELSE N' ชิ้น'/i);
  assert.match(upSql, /ISNULL\(e\.IsGiveaway, 0\) = 0 OR ISNULL\(e\.GiveawayQtyTon, 0\) > 0/i);

  // Down assertions
  assert.match(downSql, /DROP FUNCTION wf\.fn_FormatQtyTon/i);
  assert.match(downSql, /DROP COLUMN GiveawayQtyTon/i);
  assert.match(downSql, /ALTER PROCEDURE wf\.sp_ConfirmSalesOrder/i);
  assert.match(downSql, /ALTER PROCEDURE wf\.usp_WriteBookingDescription/i);
});

// ── 2. Giveaway Quantity Helpers & Quota Deduction ─────────────────────────

test('isFertilizerGiveawayGroup & resolveGiveawayQuantities preserve decimals for 1003/1004 and integer pieces for 1005/1000', () => {
  assert.equal(isFertilizerGiveawayGroup(1003), true);
  assert.equal(isFertilizerGiveawayGroup(1004), true);
  assert.equal(isFertilizerGiveawayGroup(1005), false);
  assert.equal(isFertilizerGiveawayGroup(1000), false);

  // 0.05 ton = 1 bag (50kg)
  assert.deepEqual(
    resolveGiveawayQuantities({ qtyTon: 0.05, isGiveaway: true, goodGroupId: 1003 }),
    { qtyTon: 0.05, qtyBag: 1, isTonGiveaway: true }
  );
  // 0.25 ton = 5 bags
  assert.deepEqual(
    resolveGiveawayQuantities({ qtyTon: 0.25, isGiveaway: true, goodGroupId: 1004 }),
    { qtyTon: 0.25, qtyBag: 5, isTonGiveaway: true }
  );
  // 1.375 ton = 28 bags (rounded)
  assert.deepEqual(
    resolveGiveawayQuantities({ qtyTon: 1.375, isGiveaway: true }, { found: true, isFertilizerGood: true, goodGroupId: 1003 }),
    { qtyTon: 1.375, qtyBag: 28, isTonGiveaway: true }
  );
  // Promo 1005 -> QtyTon = 0, integer pieces in QtyBag
  assert.deepEqual(
    resolveGiveawayQuantities({ qtyTon: 5, pieceQty: 5, isGiveaway: true }, { found: true, isFertilizerGood: false, goodGroupId: 1005 }),
    { qtyTon: 0, qtyBag: 5, isTonGiveaway: false }
  );
  // Bag 1000 -> QtyTon = 0, integer pieces in QtyBag
  assert.deepEqual(
    resolveGiveawayQuantities({ qtyTon: 10, pieceQty: 10, isGiveaway: true }, { found: true, isFertilizerGood: false, goodGroupId: 1000 }),
    { qtyTon: 0, qtyBag: 10, isTonGiveaway: false }
  );

  // Display meta
  assert.equal(resolveGiveawayDisplayMeta({ isGiveaway: true, goodGroupId: 1003, qtyTon: 0.05 }).giveawayUnit, 'ตัน');
  assert.equal(resolveGiveawayDisplayMeta({ isGiveaway: true, goodGroupId: 1000, qtyBag: 10 }).giveawayUnit, 'ใบ');
  assert.equal(resolveGiveawayDisplayMeta({ isGiveaway: true, goodGroupId: 1005, qtyBag: 5 }).giveawayUnit, 'ชิ้น');
});

test('deductGiveawayWithdrawalsAtConfirm skips fertilizer (1003/1004) & bag (1000) giveaways, deducts only catalog 1005', async () => {
  const insertedGoodIds = [];
  const confirmationQuery = async (sqlText, inputs = {}) => {
    const val = (p) => (p && typeof p === 'object' && 'value' in p ? p.value : p);
    if (/IsCatalogGiveaway/i.test(sqlText)) {
      const gid = String(val(inputs.goodId));
      if (gid === '5001') return { recordset: [{ GoodID: '5001', GoodGroupID: 1003, IsCatalogGiveaway: 0 }] };
      if (gid === '9001') return { recordset: [{ GoodID: '9001', GoodGroupID: 1000, IsCatalogGiveaway: 0 }] };
      if (gid === '28000') return { recordset: [{ GoodID: '28000', GoodGroupID: 1005, IsCatalogGiveaway: 1 }] };
    }
    if (/FROM wf\.GiveawayItemMapping/i.test(sqlText)) return { recordset: [{ Brand: 'รถเกษตร', ItemName: 'เสื้อยืด' }] };
    if (/FROM wf\.GiveawayBudget/i.test(sqlText)) {
      return { recordset: [{ Region: 'ภาคกลาง', EmpId: 'E1', EmpCode: 'E1', Brand: 'รถเกษตร', ItemName: 'เสื้อยืด', SalesUserId: 34, GoodId: '28000' }] };
    }
    if (/COL_LENGTH\('wf\.GiveawayWithdrawal'/i.test(sqlText)) return { recordset: [{ Len: 50 }] };
    if (/INSERT INTO wf\.GiveawayWithdrawal/i.test(sqlText)) {
      insertedGoodIds.push(String(val(inputs.gid)));
      return { rowsAffected: [1] };
    }
    return { recordset: [] };
  };

  await deductGiveawayWithdrawalsAtConfirm({
    confirmationQuery,
    so: { Id: 1, WfRef: 'I69-09999', CustId: '1141', SalesUserId: 34 },
    req: { user: { sub: 34 } },
    newSoid: 99999,
    lines: [
      { GoodId: '5001', GoodName: '14-4-24', QtyTon: 0.05, QtyBag: 1, IsGiveaway: true },
      { GoodId: '9001', GoodName: 'กระสอบเปล่า', QtyTon: 0, QtyBag: 10, IsGiveaway: true },
      { GoodId: '28000', GoodName: 'เสื้อยืด', QtyTon: 0, QtyBag: 3, IsGiveaway: true },
    ],
  });

  assert.deepEqual(insertedGoodIds, ['28000'], 'only catalog promo giveaway (1005) should write GiveawayWithdrawal');
});

// ── 3. SO Routes: Decimal Fertilizer Giveaway Create / Edit / Pending ──────

test('POST /api/so stores decimal QtyTon (0.05, 1.375), MasterQty, ChildQty, LoadSequence for fertilizer giveaways and QtyTon=0 for 1005/1000', async () => {
  const before = db.calls.length;
  const r = await app.call('POST', '/api/so', {
    user: { sub: 34, role: 'SALES' },
    body: {
      soPrefix: 'I',
      custId: '1141',
      custName: 'ร้านทดสอบ',
      truckPlate: '70-1234',
      deliveryDate: '2026-12-21',
      creditDays: 7,
      loadInOrder: true,
      splitSpecified: true,
      lines: [
        { goodId: '5001', goodCode: '14-4-24', goodName: '14-4-24', qtyTon: 4.85, qtyBag: 97, masterQty: 4.85, childQty: 0, pricePerTon: 17500, isGiveaway: false, loadSequence: 1 },
        { goodId: '5001', goodCode: '14-4-24', goodName: '14-4-24', qtyTon: 0.05, masterQty: 0.05, childQty: 0, pricePerTon: 0, isGiveaway: true, goodGroupId: 1003, loadSequence: 2 },
        { goodId: '5002', goodCode: '46-0-0', goodName: '46-0-0', qtyTon: 1.375, masterQty: 1.0, childQty: 0.375, pricePerTon: 0, isGiveaway: true, goodGroupId: 1004, loadSequence: 3 },
        { goodId: '28000', goodCode: 'GW-SHIRT', goodName: 'เสื้อยืด', qtyTon: 5, pieceQty: 5, pricePerTon: 0, isGiveaway: true, goodGroupId: 1005 },
        { goodId: '9001', goodCode: 'BAG-50', goodName: 'กระสอบเปล่า', qtyTon: 10, pieceQty: 10, pricePerTon: 0, isGiveaway: true, goodGroupId: 1000 },
      ],
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  const inserts = db.calls.slice(before).filter(c => /INSERT INTO wf\.SalesOrderLine/i.test(c.text));
  assert.equal(inserts.length, 5);

  const valOf = (ins, k) => ins.inputs[k]?.value ?? ins.inputs[k];
  // Line 2: 0.05 ton fertilizer giveaway
  assert.equal(Number(valOf(inserts[1], 'qtyTon')), 0.05);
  assert.equal(Number(valOf(inserts[1], 'qtyBag')), 1);
  assert.equal(Number(valOf(inserts[1], 'masterQty')), 0.05);
  assert.equal(Number(valOf(inserts[1], 'childQty')), 0);
  assert.equal(Number(valOf(inserts[1], 'loadSequence')), 2);
  // Line 3: 1.375 ton fertilizer giveaway with mother/trailer split
  assert.equal(Number(valOf(inserts[2], 'qtyTon')), 1.375);
  assert.equal(Number(valOf(inserts[2], 'qtyBag')), 28);
  assert.equal(Number(valOf(inserts[2], 'masterQty')), 1);
  assert.equal(Number(valOf(inserts[2], 'childQty')), 0.375);
  assert.equal(Number(valOf(inserts[2], 'loadSequence')), 3);
  // Line 4: promo 1005 -> QtyTon=0, QtyBag=5, MasterQty=0, LoadSequence=null
  assert.equal(Number(valOf(inserts[3], 'qtyTon')), 0);
  assert.equal(Number(valOf(inserts[3], 'qtyBag')), 5);
  assert.equal(Number(valOf(inserts[3], 'masterQty')), 0);
  assert.equal(valOf(inserts[3], 'loadSequence'), null);
  // Line 5: bag 1000 -> QtyTon=0, QtyBag=10, auto-approved
  assert.equal(Number(valOf(inserts[4], 'qtyTon')), 0);
  assert.equal(Number(valOf(inserts[4], 'qtyBag')), 10);
  assert.equal(valOf(inserts[4], 'giveawayApprovalStatus'), 'APPROVED');
});

test('PUT /api/so/:id (draft & unlocked native 103) preserves decimal GiveawayQtyTon, MasterQty, ChildQty', async () => {
  // Draft edit
  let before = db.calls.length;
  const rDraft = await app.call('PUT', '/api/so/4050', {
    user: { sub: 34, role: 'SALES' },
    body: {
      soPrefix: 'I', custId: '1141', custName: 'ร้านทดสอบ', truckPlate: '70-1234',
      deliveryDate: '2026-12-21', creditDays: 7, loadInOrder: true, splitSpecified: true,
      lines: [
        { goodId: '5001', goodCode: '14-4-24', goodName: '14-4-24', qtyTon: 5, masterQty: 5, childQty: 0, pricePerTon: 17500, isGiveaway: false, loadSequence: 1 },
        { goodId: '5001', goodCode: '14-4-24', goodName: '14-4-24', qtyTon: 0.25, masterQty: 0.15, childQty: 0.1, pricePerTon: 0, isGiveaway: true, goodGroupId: 1003, loadSequence: 2 },
      ],
    },
  });
  assert.equal(rDraft.status, 200, JSON.stringify(rDraft.body));
  const draftInserts = db.calls.slice(before).filter(c => /INSERT INTO wf\.SalesOrderLine\b/i.test(c.text));
  assert.equal(Number(draftInserts[1].inputs.qtyTon?.value ?? draftInserts[1].inputs.qtyTon), 0.25);
  assert.equal(Number(draftInserts[1].inputs.qtyBag?.value ?? draftInserts[1].inputs.qtyBag), 5);
  assert.equal(Number(draftInserts[1].inputs.masterQty?.value ?? draftInserts[1].inputs.masterQty), 0.15);
  assert.equal(Number(draftInserts[1].inputs.childQty?.value ?? draftInserts[1].inputs.childQty), 0.1);

  // Unlocked native 103 edit
  before = db.calls.length;
  const rNative = await app.call('PUT', '/api/so/292115', {
    user: { sub: 34, role: 'SALES' },
    body: {
      soPrefix: 'I', custId: '1141', custName: 'รวมการเกษตรเคมีภัณฑ์', truckPlate: '70-1234',
      deliveryDate: '2026-12-21', creditDays: 7, loadInOrder: true, splitSpecified: true,
      lines: [
        { goodId: '1118', goodCode: '16-20-0', goodName: '16-20-0', qtyTon: 4.85, masterQty: 4.85, childQty: 0, pricePerTon: 17500, isGiveaway: false, loadSequence: 1 },
        { goodId: '5001', goodCode: '14-4-24', goodName: '14-4-24', qtyTon: 0.25, masterQty: 0.25, childQty: 0, pricePerTon: 0, isGiveaway: true, goodGroupId: 1003, loadSequence: 2 },
      ],
    },
  });
  assert.equal(rNative.status, 200, JSON.stringify(rNative.body));
  const extGwInsert = db.calls.slice(before).find(c => /INSERT INTO wf\.SalesOrderLineExt/i.test(c.text) && /GiveawayQtyTon/i.test(c.text));
  assert.ok(extGwInsert, 'must persist GiveawayQtyTon in wf.SalesOrderLineExt');
  assert.equal(Number(extGwInsert.inputs.giveawayQtyTon?.value ?? extGwInsert.inputs.giveawayQtyTon), 0.25);
  assert.equal(Number(extGwInsert.inputs.pieces?.value ?? extGwInsert.inputs.pieces), 5);
  assert.equal(Number(extGwInsert.inputs.masterQty?.value ?? extGwInsert.inputs.masterQty), 0.25);
});

test('GET /api/so/giveaways/pending returns decimal QtyTon without INT truncation and includes giveawayUnit', async () => {
  const r = await app.call('GET', '/api/so/giveaways/pending', { user: { sub: 2, role: 'MANAGER' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.length, 2);
  assert.equal(Number(r.body[0].QtyTon), 0.05);
  assert.equal(Number(r.body[0].QtyPiece), 0.05);
  assert.equal(r.body[0].isFertilizerGiveaway, true);
  assert.equal(r.body[0].giveawayUnit, 'ตัน');
  assert.equal(r.body[1].isFertilizerGiveaway, false);
  assert.equal(r.body[1].giveawayUnit, 'ชิ้น');
});

// ── 4. FM-WH-018 Weigh Slip Service & Endpoints ────────────────────────────

test('weigh-slip-service formats FM-WH-018, splits dual-bay STOCode2 into 2 displayRows, uses GoodTon not GoodQty2, and keeps BKK seconds', () => {
  assert.equal(STO_CODE_LABELS['สB'], 'สายพาน(B/B)');
  assert.equal(STO_CODE_LABELS['คB'], 'คลัง(B/B)');

  const slip = formatWeighSlipRows(
    {
      Id: 7270,
      MoveBill: '6907167',
      WGType: 'SO',
      Status: '3',
      CVCode: '0346001',
      CVName: 'รวมการเกษตรเคมีภัณฑ์',
      CarNo: 'อน70-1771/1785',
      DocuNo: 'I69-05798',
      SPID: 292115,
      EMDriverId: 33825,
      DriverName: 'สมชาย ใจดี',
      DriverAddress: '179 ม.8 ต.โนนปอแดง อ.ผาขาว จ.เลย',
      DateInText: '2026-12-18 13:09:43',
      DateOutText: '2026-12-18 16:45:04',
      WeightIn: 15630,
      WeightOut: 49830,
      WeightNet: 34200,
      TotalKasob: 680,
      TotalTon: 34,
    },
    [
      {
        Id: 1, ListNo: 1, SPID: 292115, GoodID: 101, GoodName: '16-20-0',
        GoodWeight: 50, GoodKasob: 400, GoodTon: 20, GoodQty2: 20,
        STOCode: 'สB', STOCode2: '', CouponNo: '', SoDocuNo: 'I69-05798',
      },
      {
        // Dual-bay split + coupon line where GoodQty2 = 0 (must use GoodTon = 12) + multi-SO DocuNo
        Id: 2, ListNo: 2, SPID: 292116, GoodID: 102, GoodName: '16-8-8',
        GoodWeight: 50, GoodKasob: 240, GoodTon: 12, GoodQty2: 0,
        STOCode: 'คB', GoodKasob1: 41, GoodTon1: 2.05,
        STOCode2: 'สB', GoodKasob2: 199, GoodTon2: 9.95,
        CouponNo: 'C6908393', SoDocuNo: 'I69-05799',
      },
    ]
  );

  assert.equal(slip.formCode, FORM_CODE);
  assert.equal(slip.moveBill, '6907167');
  assert.equal(slip.driverAddress, '179 ม.8 ต.โนนปอแดง อ.ผาขาว จ.เลย');
  assert.equal(slip.dateInText, '2026-12-18 13:09:43');
  assert.equal(slip.dateOutText, '2026-12-18 16:45:04');
  assert.equal(slip.items.length, 2);
  assert.equal(slip.items[1].goodTon, 12, 'must use GoodTon even when GoodQty2 is 0');
  // displayRows expands line 2 into 2 split sub-rows
  assert.equal(slip.displayRows.length, 3);
  assert.equal(slip.displayRows[0].rowKey, '1-0');
  assert.equal(slip.displayRows[0].isSplitSubRow, false);
  assert.equal(slip.displayRows[0].stoCode, 'สB');
  assert.equal(slip.displayRows[0].stoLabel, 'สายพาน(B/B)');
  assert.equal(slip.displayRows[0].goodKasob, 400);
  assert.equal(slip.displayRows[0].kasob, 400);
  assert.equal(slip.displayRows[0].goodTon, 20);
  assert.equal(slip.displayRows[0].ton, 20);
  assert.equal(slip.displayRows[1].rowKey, '2-1');
  assert.equal(slip.displayRows[1].isSplitSubRow, true);
  assert.equal(slip.displayRows[1].stoCode, 'คB');
  assert.equal(slip.displayRows[1].stoLabel, 'คลัง(B/B)');
  assert.equal(slip.displayRows[1].goodTon, 2.05);
  assert.equal(slip.displayRows[1].ton, 2.05);
  assert.equal(slip.displayRows[1].goodKasob, 41);
  assert.equal(slip.displayRows[1].kasob, 41);
  assert.equal(slip.displayRows[1].soDocuNo, 'I69-05799');
  assert.equal(slip.displayRows[1].couponNo, 'C6908393');
  assert.equal(slip.displayRows[2].rowKey, '2-2');
  assert.equal(slip.displayRows[2].isSplitSubRow, true);
  assert.equal(slip.displayRows[2].stoCode, 'สB');
  assert.equal(slip.displayRows[2].stoLabel, 'สายพาน(B/B)');
  assert.equal(slip.displayRows[2].goodTon, 9.95);
  assert.equal(slip.displayRows[2].ton, 9.95);
  assert.equal(slip.displayRows[2].goodKasob, 199);
  assert.equal(slip.displayRows[2].kasob, 199);
});

test('fetchWeighSlipsBySoIds filters WGType=SO and Status IN (2,3) and matches both WGHD.SPID and WGDT.SPID', async () => {
  const queries = [];
  const slips = await fetchWeighSlipsBySoIds([292115, 292116], {
    globalStartDate: '2026-01-01',
    queryFn: async (sqlText) => {
      queries.push(sqlText);
      if (/FROM dbo\.WGHD w/i.test(sqlText)) {
        return { recordset: [{ Id: 7270, MoveBill: '6907167', WGType: 'SO', Status: '3', DateInText: '2026-12-18 13:09:43' }] };
      }
      return { recordset: [] };
    },
  });
  assert.equal(slips.length, 1);
  assert.match(queries[0], /w\.WGType = 'SO'/);
  assert.match(queries[0], /RTRIM\(w\.Status\) IN \('2', '3'\)/);
  assert.match(queries[0], /RTRIM\(ISNULL\(w\.Remark,\s*N''\)\) AS Remark/);
  assert.match(queries[0], /EXISTS \(\s*SELECT 1\s*FROM dbo\.WGDT d/i);
});

test('GET /api/trips/:id/weigh-slips allows SALES on in-scope trip, blocks out-of-scope (404), and leaves /api/weighing RBAC intact (403 for SALES)', async () => {
  state.allowScopeTrip = true;
  const rOk = await app.call('GET', '/api/trips/88/weigh-slips', { user: { sub: 34, role: 'SALES' } });
  assert.equal(rOk.status, 200, JSON.stringify(rOk.body));
  assert.equal(rOk.body.ok, true);
  assert.equal(rOk.body.tripId, 88);
  assert.equal(rOk.body.tripCode, 'T6912-0140');
  assert.equal(rOk.body.slips.length, 1);
  assert.equal(rOk.body.slips[0].moveBill, '6907167');
  assert.equal(rOk.body.slips[0].displayRows.length, 3);

  // Out-of-scope trip -> 404
  state.allowScopeTrip = false;
  const rDenied = await app.call('GET', '/api/trips/88/weigh-slips', { user: { sub: 34, role: 'SALES' } });
  assert.equal(rDenied.status, 404);
  state.allowScopeTrip = true;

  // /api/weighing remains forbidden for SALES (403)
  const rWeighDenied = await app.call('GET', '/api/weighing/tickets/7270', { user: { sub: 34, role: 'SALES' } });
  assert.equal(rWeighDenied.status, 403);

  // /api/weighing/tickets/:id for ACCOUNTING returns legacy fields + enriched fmWh018
  const rWeighOk = await app.call('GET', '/api/weighing/tickets/7270', { user: { sub: 12, role: 'ACCOUNTING' } });
  assert.equal(rWeighOk.status, 200, JSON.stringify(rWeighOk.body));
  assert.equal(rWeighOk.body.MoveBill, '6907167');
  assert.equal(rWeighOk.body.DriverAddress, '179 ม.8 ต.โนนปอแดง อ.ผาขาว จ.เลย');
  assert.equal(rWeighOk.body.DateInFull, '2026-12-18 13:09:43');
  assert.equal(rWeighOk.body.fmWh018.formCode, FORM_CODE);
  assert.equal(rWeighOk.body.fmWh018.items[0].goodTon, 5);
  assert.equal(rWeighOk.body.fmWh018.items[0].soDocuNo, 'I69-05798');
});

test('FM-WH-018 ISO stamp formatting, dynamic resolver, and Report Catalog integration', async () => {
  assert.equal(formatIsoEffectiveDateBE('2026-10-08'), '8/10/2569');
  assert.equal(formatIsoEffectiveDateBE('2026-12-21'), '21/12/2569');
  assert.equal(formatIsoEffectiveDateBE(''), '');
  assert.equal(formatIsoEffectiveDateBE('invalid'), '');

  assert.equal(formatIsoFormCode(DEFAULT_ISO_STAMP), 'FM-WH-018 Rev.00 (8/10/2569)');
  assert.equal(
    formatIsoFormCode({ code: 'FM-WH-099', revision: 'Rev.02', effectiveDate: '2026-12-21' }),
    'FM-WH-099 Rev.02 (21/12/2569)'
  );
  assert.equal(formatIsoFormCode({ code: 'FM-WH-018', revision: '', effectiveDate: '' }), 'FM-WH-018');
  assert.equal(formatIsoFormCode(null), '');
  assert.equal(formatIsoFormCode({ code: '', revision: '01', effectiveDate: '2026-12-21' }), '');

  const customStamp = { code: 'FM-WH-018', revision: '01', effectiveDate: '2026-12-21' };
  assert.deepEqual(await resolveWeighSlipIsoStamp({ getCatalogConfig: async () => ({ isoStamps: {} }) }), DEFAULT_ISO_STAMP);
  assert.deepEqual(
    await resolveWeighSlipIsoStamp({ getCatalogConfig: async () => ({ isoStamps: { [WEIGH_SLIP_REPORT_KEY]: customStamp } }) }),
    customStamp
  );
  assert.equal(
    await resolveWeighSlipIsoStamp({ getCatalogConfig: async () => ({ isoStamps: { [WEIGH_SLIP_REPORT_KEY]: null } }) }),
    null
  );

  const customSlip = formatWeighSlipRows({ Id: 1, MoveBill: '6907167', Status: '3' }, [], { isoStamp: customStamp });
  assert.deepEqual(customSlip.isoStamp, customStamp);
  assert.equal(customSlip.formCode, 'FM-WH-018 Rev.01 (21/12/2569)');

  const clearedSlip = formatWeighSlipRows({ Id: 1, MoveBill: '6907167', Status: '3' }, [], { isoStamp: null });
  assert.equal(clearedSlip.isoStamp, null);
  assert.equal(clearedSlip.formCode, '');

  const rCfg = await app.call('GET', '/api/reports/catalog-config', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(rCfg.status, 200, JSON.stringify(rCfg.body));
  const entry = rCfg.body.reports.find(r => r.key === WEIGH_SLIP_REPORT_KEY);
  assert.ok(entry, 'catalog-config must include weigh-slip-fm-wh-018');
  assert.deepEqual(entry.isoStamp, { code: 'FM-WH-018', revision: '00', effectiveDate: '2026-10-08' });

  const rTypes = await app.call('GET', '/api/reports/types', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(rTypes.status, 200);
  assert.ok(!rTypes.body.some(r => r.key === WEIGH_SLIP_REPORT_KEY), 'hideFromReportCenter must exclude weigh-slip-fm-wh-018 from /types');
});
