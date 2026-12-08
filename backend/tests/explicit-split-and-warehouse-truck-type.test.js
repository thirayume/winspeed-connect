'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

const state = {
  hasVerifiedCols: 1,
  plateProfiles: new Map(),
  truckTypes: [
    { Id: '10w', Name: 'รถ 10 ล้อ', MaxWeightMain: 15, MaxWeightTrailer: null, IsActive: 1 },
    { Id: 'trailer', Name: 'รถพ่วง', MaxWeightMain: 18, MaxWeightTrailer: 18, IsActive: 1 },
  ],
  trip: {
    TripId: 88,
    TripCode: 'T6912-0088',
    TransRegistration: '70-5555',
    TruckTypeId: null,
    TruckCapacityTon: null,
    LoadPlanStatus: 'DRAFT',
    LoadPlanRevision: 1,
    PreSlingRequired: 0,
    Status: 'CONFIRMED',
    CreatedBy: 12,
    WarehouseAckAt: null,
  },
  soDraft: {
    Id: 7001,
    WfRef: 'I69-07001',
    SoPrefix: 'I',
    CustId: '1141',
    CustName: 'ร้านทดสอบ',
    Status: 'DRAFT',
    SalesUserId: 12,
    RebateDiscountAmt: 0,
    TripId: 88,
    TruckPlate: '70-5555',
    DocumentRevision: 1,
    PricingFingerprint: 'fp-1',
    RequiresPriceApproval: 0,
    PriceApprovalStatus: 'NONE',
    SplitSpecified: 1,
  },
  soConfirmed: {
    Id: '97002',
    WfRef: 'I69-07002',
    SoPrefix: 'I',
    CustId: '1141',
    CustName: 'ร้านทดสอบ',
    Status: 'CONFIRMED',
    SalesUserId: 12,
    ImportedDocuNo: 'I69-07002',
    TripId: 88,
    TruckPlate: '70-5555',
    SplitSpecified: 1,
  },
  soMode: 'DRAFT',
  soLines: [],
  lineExtRows: [],
  auditInserts: [],
  changeEvents: [],
  tripUpdates: [],
  soExtUpdates: [],
  lineUpdates: [],
};

let nextDraftId = 7100;

const db = h.installDbStub(({ text, inputs }) => {
  const q = String(text || '');

  if (/SELECT OBJECT_ID\('wf\.TruckPlateProfile', 'U'\) AS oid/i.test(q)) {
    return [{ oid: 999 }];
  }
  if (/SELECT COL_LENGTH\('wf\.TruckPlateProfile', 'WarehouseVerifiedAt'\) AS colLen/i.test(q)) {
    return [{ colLen: state.hasVerifiedCols ? 8 : null }];
  }
  if (/FROM wf\.TruckType/i.test(q)) {
    if (inputs?.id != null) {
      return state.truckTypes.filter(t => t.Id === String(inputs.id) && t.IsActive === 1);
    }
    return state.truckTypes.filter(t => t.IsActive === 1);
  }
  if (/IF EXISTS \(SELECT 1 FROM wf\.TruckPlateProfile/i.test(q)) {
    const plateKey = String(inputs.plateKey);
    const prev = state.plateProfiles.get(plateKey);
    const tt = state.truckTypes.find(t => t.Id === String(inputs.truckTypeId));
    const setsVerified = /WarehouseVerifiedAt\s*=\s*GETUTCDATE\(\)/i.test(q);
    const resetsOnChange = /CASE WHEN ISNULL\(TruckTypeId/i.test(q);
    let verifiedAt = null;
    let verifiedBy = null;
    if (setsVerified) {
      verifiedAt = new Date('2026-12-08T10:00:00Z');
      verifiedBy = inputs.userId ?? null;
    } else if (resetsOnChange && prev) {
      if (String(prev.TruckTypeId) === String(inputs.truckTypeId)) {
        verifiedAt = prev.WarehouseVerifiedAt || null;
        verifiedBy = prev.WarehouseVerifiedBy ?? null;
      }
    }
    state.plateProfiles.set(plateKey, {
      PlateKey: plateKey,
      TruckPlate: String(inputs.truckPlate),
      TruckTypeId: String(inputs.truckTypeId),
      TruckTypeName: tt?.Name || null,
      MaxWeightMain: tt?.MaxWeightMain ?? 0,
      MaxWeightTrailer: tt?.MaxWeightTrailer ?? 0,
      WarehouseVerifiedAt: verifiedAt,
      WarehouseVerifiedBy: verifiedBy,
      UpdatedAt: new Date('2026-12-08T10:00:00Z'),
    });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/SELECT TOP 1 WarehouseVerifiedAt, WarehouseVerifiedBy FROM wf\.TruckPlateProfile/i.test(q)) {
    const hit = state.plateProfiles.get(String(inputs.plateKey));
    return hit ? [{ WarehouseVerifiedAt: hit.WarehouseVerifiedAt, WarehouseVerifiedBy: hit.WarehouseVerifiedBy }] : [];
  }
  if (/FROM wf\.TruckPlateProfile p WITH \(NOLOCK\)/i.test(q)) {
    if (inputs?.plateKey) {
      const hit = state.plateProfiles.get(String(inputs.plateKey));
      return hit ? [hit] : [];
    }
    const pkInputs = Object.entries(inputs || {}).filter(([k]) => /^pk\d+$/.test(k)).map(([, v]) => String(v));
    if (pkInputs.length > 0) {
      return pkInputs.map(k => state.plateProfiles.get(k)).filter(Boolean);
    }
    return Array.from(state.plateProfiles.values());
  }

  // Scope / customer / price mocks
  if (q.includes('WHERE CustID=@scopeCustomerId')) return [{ CustID: 1141, CustCode: 'C-1141' }];
  if (q.includes('WHERE c.CustID=@visibilityCustId')) return [{ ok: 1 }];
  if (/AS LockResult/i.test(q)) return [{ LockResult: 0 }];
  if (/FROM dbo\.EMCust/i.test(q)) return [{ CustID: 1141, CustCode: 'C-1141', CustName: 'ร้านทดสอบ', CustDocName: 'บจก. ร้านทดสอบ' }];
  if (/FROM dbo\.EMSetPriceHD/i.test(q)) return [{ SetPriceID: 1, ListNo: 1, AnnouncedPrice: 17500, PriceSource: 'EMSetPrice' }];
  if (/AS TotalOutstanding/i.test(q)) return [{ TotalOutstanding: 0 }];
  if (/SELECT TOP 1 DocuType, DocuStatus FROM dbo\.SOHD/i.test(q)) return [{ DocuType: 103, DocuStatus: 'N' }];
  if (/SELECT SOID FROM dbo\.SOHD\s+WITH\(UPDLOCK,HOLDLOCK\)\s+WHERE SOID=@id AND DocuType=103/i.test(q)) return [{ SOID: 97002 }];
  if (/SELECT 1 AS ok FROM wf\.SalesTrip/i.test(q)) return [{ ok: 1 }];
  if (/SELECT \* FROM wf\.SalesTrip WITH \(UPDLOCK, ROWLOCK\)/i.test(q)) return [{ ...state.trip }];
  if (/SELECT TOP 1 TripId, TruckTypeId, LoadPlanStatus, WarehouseAckAt FROM wf\.SalesTrip/i.test(q)) return [{ ...state.trip }];
  if (/SELECT TOP 1 TripId, TruckTypeId, WarehouseAckAt FROM wf\.SalesTrip/i.test(q)) return [{ ...state.trip }];
  if (/FROM wf\.SalesTrip t/i.test(q)) return [{ ...state.trip }];
  if (/SELECT \* FROM wf\.SalesTrip st/i.test(q)) return [{ ...state.trip }];
  if (/FROM wf\.v_TripMember/i.test(q)) {
    return [
      { TripId: 88, MemberKind: 'CONFIRMED', MemberId: '97002', SOID: 97002, DocuNo: 'I69-07002', SoPrefix: 'I', CustId: '1141', CustName: 'ร้านทดสอบ', Status: 'CONFIRMED', ExtSplitSpecified: state.soConfirmed.SplitSpecified },
    ];
  }
  if (/FROM wf\.SalesOrderLine l/i.test(q)) return [];
  if (/FROM wf\.SalesOrderExt e/i.test(q) && /JOIN dbo\.SODT d/i.test(q)) {
    return state.soLines.map(l => ({ ...l }));
  }
  if (/SELECT o\.Id, o\.WfRef/i.test(q) && /FROM wf\.SalesOrder o/i.test(q)) {
    return [{ Id: '97002', WfRef: 'I69-07002', SoPrefix: 'I', CustId: '1141', CustName: 'ร้านทดสอบ', TruckPlate: '70-5555', Status: 'CONFIRMED', TripId: 88, SplitSpecified: state.soConfirmed.SplitSpecified, ImportedDocuNo: 'I69-07002' }];
  }
  if (/FROM wf\.v_AllSalesOrders WHERE (CAST\(Id AS INT\)|Id) = @id/i.test(q)) {
    const active = state.soMode === 'CONFIRMED' ? state.soConfirmed : state.soDraft;
    return [{ ...active }];
  }
  if (/SELECT TOP 2 so\.SalesUserId/i.test(q)) {
    return [{ SalesUserId: 12, EmpID: '12', InWindow: 1 }];
  }
  if (/SELECT TOP 2 so\.Id, so\.WfRef/i.test(q)) {
    return [{ ...state.soConfirmed, SalesName: 'Sales A' }];
  }
  if (/SELECT TOP 1 TripId, SplitSpecified FROM wf\.SalesOrderExt/i.test(q)) {
    return [{ TripId: state.soConfirmed.TripId, SplitSpecified: state.soConfirmed.SplitSpecified }];
  }
  if (/SELECT TOP 1 TripId, SplitSpecified FROM wf\.SalesOrder/i.test(q)) {
    return [{ TripId: state.soDraft.TripId, SplitSpecified: state.soDraft.SplitSpecified }];
  }
  if (/FROM wf\.v_AllSalesOrderLines/i.test(q)) {
    return state.soLines.map(l => ({ ...l }));
  }
  if (/SELECT ListNo, SalesMasterQty, SalesChildQty FROM wf\.SalesOrderLineExt/i.test(q)) {
    return state.lineExtRows.map(r => ({ ...r }));
  }
  if (/FROM wf\.SalesOrder so/i.test(q) && /WHERE so\.Id = @id/i.test(q)) return [{ ...state.soDraft }];
  if (/EXEC wf\.sp_ConfirmSalesOrder/i.test(q)) {
    return { output: { NewSoid: '98001' }, recordset: [] };
  }
  if (/FROM wf\.SalesOrder WITH \(UPDLOCK,\s*HOLDLOCK\)/i.test(q)) return [{ ...state.soDraft }];
  if (/FROM wf\.SalesOrderLine WITH \(UPDLOCK,\s*HOLDLOCK\)/i.test(q)) {
    return [
      { LineNum: 1, GoodId: 5001, QtyTon: 24, PricePerTon: 17500, MasterQty: 18, ChildQty: 6, IsGiveaway: 0 },
      { LineNum: 2, GoodId: 28000, QtyTon: 0, QtyBag: 2, PricePerTon: 0, MasterQty: 0, ChildQty: 0, IsGiveaway: 1, GiveawayApprovalStatus: 'APPROVED' },
    ];
  }
  if (/HasProc/i.test(q)) return [{ HasProc: 0 }];
  if (/INSERT INTO wf\.SalesOrder\s*\(/i.test(q) && /OUTPUT/i.test(q)) return [{ Id: nextDraftId++ }];
  if (/INSERT INTO wf\.SalesOrderExt/i.test(q)) {
    state.soExtUpdates.push({ text: q, inputs: { ...inputs } });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/UPDATE wf\.SalesOrderExt/i.test(q)) {
    state.soExtUpdates.push({ text: q, inputs: { ...inputs } });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/INSERT INTO wf\.SalesOrderLineExt|UPDATE wf\.SalesOrderLineExt|IF EXISTS \(SELECT 1 FROM wf\.SalesOrderLineExt/i.test(q)) {
    state.lineUpdates.push({ text: q, inputs: { ...inputs } });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/UPDATE wf\.SalesOrderLine\b/i.test(q)) {
    state.lineUpdates.push({ text: q, inputs: { ...inputs } });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/UPDATE wf\.SalesTrip/i.test(q)) {
    state.tripUpdates.push({ text: q, inputs: { ...inputs } });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/INSERT INTO wf\.SalesOrderAudit/i.test(q)) {
    state.auditInserts.push({ text: q, inputs: { ...inputs } });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/INSERT INTO wf\.ChangeEvent/i.test(q)) {
    state.changeEvents.push({ text: q, inputs: { ...inputs } });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/WITH Orders AS/i.test(q)) {
    return [{
      Id: '97002',
      WfRef: 'I69-07002',
      SoPrefix: 'I',
      CustId: '1141',
      CustName: 'ร้านทดสอบ',
      TruckPlate: '70-5555',
      Status: 'CONFIRMED',
      ImportedDocuNo: 'I69-07002',
      SplitSpecified: 1,
      TotalCount: 1,
      FilteredTotal: 1,
    }];
  }
  if (/FROM wf\.SalesOrderLine sol WITH \(NOLOCK\)/i.test(q) && /UNION ALL/i.test(q)) {
    return state.soLines.map(l => ({ ...l, SoId: '97002' }));
  }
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
    priceSource: 'EMSetPrice',
  }),
  resolveAuthoritativePrice: async () => ({ hasAnnouncedPrice: true, announcedPrice: 17500 }),
  readDiscountLimits: async () => ({ stepPerTon: 100, maxDiscountPerTon: 500 }),
  priceRuleError: () => null,
};

const costPath = require.resolve('../services/cost-authority');
const costOrig = require(costPath);
require.cache[costPath].exports = {
  ...costOrig,
  assertPriceBookLinesSellable: async () => {},
  assertPricesAboveCost: async () => {},
};

const couponPath = require.resolve('../services/coupon-service');
const couponOrig = require(couponPath);
require.cache[couponPath].exports = {
  ...couponOrig,
  validateAndLockCouponReservations: async () => new Set(),
};

const giveawayPath = require.resolve('../services/giveaway-quota');
const giveawayOrig = require(giveawayPath);
require.cache[giveawayPath].exports = {
  ...giveawayOrig,
  checkGiveawayQuota: async () => ({ ok: true, problems: [], uncataloguedLines: [] }),
};

const tpp = require('../services/truck-plate-profile');

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/so', '../../routes/so'],
    ['/api/trips', '../../routes/trips'],
    ['/api/master', '../../routes/master'],
    ['/api/papertrail', '../../routes/papertrail'],
  ]);
});
test.after(async () => { await app.close(); });

test.beforeEach(() => {
  state.hasVerifiedCols = 1;
  state.plateProfiles.clear();
  state.soMode = 'DRAFT';
  state.soConfirmed.SplitSpecified = 1;
  state.soDraft.SplitSpecified = 1;
  state.trip.TruckTypeId = null;
  state.trip.TruckCapacityTon = null;
  state.trip.WarehouseAckAt = null;
  state.trip.LoadPlanStatus = 'DRAFT';
  state.trip.LoadPlanRevision = 1;
  state.soLines = [
    {
      MemberKind: 'CONFIRMED',
      MemberId: '97002',
      SoId: '97002',
      LineNum: 1,
      ListNo: 1,
      GoodId: '5001',
      GoodCode: '46-0-0',
      GoodName: 'ยูเรีย 46-0-0',
      QtyTon: 24,
      QtyBag: 480,
      MasterQty: 18,
      ChildQty: 6,
      SalesMasterQty: 18,
      SalesChildQty: 6,
      SplitSpecified: 1,
      IsGiveaway: 0,
      LoadSequence: 1,
    },
  ];
  state.lineExtRows = [{ ListNo: 1, SalesMasterQty: 18, SalesChildQty: 6 }];
  state.auditInserts.length = 0;
  state.changeEvents.length = 0;
  state.tripUpdates.length = 0;
  state.soExtUpdates.length = 0;
  state.lineUpdates.length = 0;
  db.calls.length = 0;
});

test('Migration 308 up/down follow SQL Server 2008 R2 compat 80 rules with COL_LENGTH guards', () => {
  const upSql = fs.readFileSync(
    path.join(__dirname, '../migrations/308_explicit_split_and_warehouse_truck_verify.sql'),
    'utf8',
  );
  const downSql = fs.readFileSync(
    path.join(__dirname, '../migrations/down/308_explicit_split_and_warehouse_truck_verify.down.sql'),
    'utf8',
  );
  assert.match(upSql, /-- @transaction/);
  assert.match(upSql, /SET ANSI_NULLS ON;/);
  assert.match(upSql, /SET QUOTED_IDENTIFIER ON;/);
  assert.match(upSql, /COL_LENGTH\('wf\.SalesOrder', 'SplitSpecified'\)/);
  assert.match(upSql, /COL_LENGTH\('wf\.SalesOrderExt', 'SplitSpecified'\)/);
  assert.match(upSql, /COL_LENGTH\('wf\.SalesOrderLineExt', 'SalesMasterQty'\)/);
  assert.match(upSql, /COL_LENGTH\('wf\.SalesOrderLineExt', 'SalesChildQty'\)/);
  assert.match(upSql, /COL_LENGTH\('wf\.TruckPlateProfile', 'WarehouseVerifiedAt'\)/);
  assert.match(upSql, /EXEC sp_executesql N'UPDATE wf\.TruckPlateProfile SET WarehouseVerifiedAt = UpdatedAt/);

  for (const sqlText of [upSql, downSql]) {
    assert.doesNotMatch(sqlText, /\b(CONCAT|IIF|THROW|TRY_CAST|TRY_CONVERT|CREATE OR ALTER|STRING_AGG)\b/i);
  }
  assert.match(downSql, /DROP CONSTRAINT DF_wf_SalesOrder_SplitSpecified/);
  assert.match(downSql, /DROP CONSTRAINT DF_wf_SalesOrderExt_SplitSpecified/);
});

test('truck-plate-profile supports batch lookup and preserves/resets WarehouseVerifiedAt cleanly', async () => {
  const sales = 12;
  const wh = 99;

  const s1 = await tpp.upsertTruckPlateProfile({ truckPlate: '70-5555', truckTypeId: 'trailer', userId: sales, warehouseVerified: false });
  assert.equal(s1.isTrailerTruck, true);
  assert.equal(s1.warehouseVerifiedAt, null);

  const w1 = await tpp.upsertTruckPlateProfile({ truckPlate: '70-5555', truckTypeId: 'trailer', userId: wh, warehouseVerified: true });
  assert.ok(w1.warehouseVerifiedAt);
  assert.equal(w1.warehouseVerifiedBy, wh);

  // Sales saving same truckTypeId preserves WarehouseVerifiedAt
  const s2 = await tpp.upsertTruckPlateProfile({ truckPlate: '70-5555', truckTypeId: 'trailer', userId: sales, warehouseVerified: false });
  assert.ok(s2.warehouseVerifiedAt);

  // Sales changing truckTypeId resets WarehouseVerifiedAt to NULL
  const s3 = await tpp.upsertTruckPlateProfile({ truckPlate: '70-5555', truckTypeId: '10w', userId: sales, warehouseVerified: false });
  assert.equal(s3.isTrailerTruck, false);
  assert.equal(s3.warehouseVerifiedAt, null);

  // Batch lookup
  const batch = await tpp.findTruckPlateProfilesByPlates(['70-5555', 'ยังไม่ระบุรถ', '70-5555']);
  assert.equal(batch.size, 1);
  assert.equal(batch.get('70-5555').truckTypeId, '10w');
});

test('POST /api/so & PUT /api/so/:id enforce sum equality ONLY when splitSpecified is true', async () => {
  const user = { sub: 12, role: 'SALES' };
  const baseBody = {
    soPrefix: 'I',
    custId: '1141',
    custName: 'ร้านทดสอบ',
    truckPlate: '70-5555',
    lines: [
      { goodId: '5001', goodCode: '46-0-0', goodName: 'ยูเรีย 46-0-0', qtyTon: 24, masterQty: 10, childQty: 5, pricePerTon: 17500, isGiveaway: false },
    ],
  };

  // splitSpecified omitted -> sum mismatch allowed
  const okUnspecified = await app.call('POST', '/api/so', { body: baseBody, user });
  assert.equal(okUnspecified.status, 200, JSON.stringify(okUnspecified.body));

  // splitSpecified true -> sum mismatch rejected with item name
  const badSpecified = await app.call('POST', '/api/so', { body: { ...baseBody, splitSpecified: true }, user });
  assert.equal(badSpecified.status, 400);
  assert.match(badSpecified.body.message, /ยูเรีย 46-0-0/);

  // splitSpecified true with valid split + giveaway -> accepted
  const okSpecified = await app.call('POST', '/api/so', {
    body: {
      ...baseBody,
      splitSpecified: true,
      lines: [
        { goodId: '5001', goodCode: '46-0-0', goodName: 'ยูเรีย 46-0-0', qtyTon: 24, masterQty: 18, childQty: 6, pricePerTon: 17500, isGiveaway: false },
        { goodId: '28000', goodCode: 'GW', goodName: 'เสื้อ', qtyTon: 0, qtyBag: 5, pricePerTon: 0, isGiveaway: true },
      ],
    },
    user,
  });
  assert.equal(okSpecified.status, 200, JSON.stringify(okSpecified.body));

  // Confirmed 103 edit with splitSpecified: true ensures SalesOrderExt and saves SalesMasterQty/SalesChildQty
  state.soMode = 'CONFIRMED';
  const admin = { sub: 12, role: 'ADMIN' };
  const editConf = await app.call('PUT', '/api/so/97002', {
    body: {
      soPrefix: 'I',
      custId: '1141',
      custName: 'ร้านทดสอบ',
      truckPlate: '70-5555',
      splitSpecified: true,
      lines: [
        { goodId: '5001', goodCode: '46-0-0', goodName: 'ยูเรีย 46-0-0', qtyTon: 24, masterQty: 18, childQty: 6, pricePerTon: 17500, isGiveaway: false },
      ],
    },
    user: admin,
  });
  assert.equal(editConf.status, 200, JSON.stringify(editConf.body));
  assert.ok(state.soExtUpdates.some(u => /INSERT INTO wf\.SalesOrderExt/i.test(u.text)));
  assert.ok(state.soExtUpdates.some(u => /SplitSpecified=@splitSpecified/i.test(u.text) && u.inputs.splitSpecified === 1));
  const leInsert = state.lineUpdates.find(u => /INSERT INTO wf\.SalesOrderLineExt/i.test(u.text));
  assert.ok(leInsert);
  assert.equal(leInsert.inputs.salesMasterQty, 18);
  assert.equal(leInsert.inputs.salesChildQty, 6);
});

test('GET /api/so, GET /api/so/:id, PATCH /api/so/:id/load, and GET /api/papertrail/document/:soId return split and truck type metadata', async () => {
  await tpp.upsertTruckPlateProfile({ truckPlate: '70-5555', truckTypeId: 'trailer', userId: 99, warehouseVerified: true });
  state.soMode = 'CONFIRMED';

  const listRes = await app.call('GET', '/api/so?page=1&limit=20', { user: { sub: 12, role: 'ADMIN' } });
  assert.equal(listRes.status, 200, JSON.stringify(listRes.body));
  assert.equal(listRes.body.data[0].splitSpecified, true);
  assert.equal(listRes.body.data[0].lines[0].masterQty, 18);
  assert.equal(listRes.body.data[0].lines[0].salesMasterQty, 18);
  const listLineSql = db.calls.find(c => /ISNULL\(le\.MasterQty, dt\.MasterQty\)/i.test(c.text));
  assert.ok(listLineSql, 'GET /api/so must join wf.SalesOrderLineExt for MasterQty/ChildQty');

  const detailRes = await app.call('GET', '/api/so/97002', { user: { sub: 12, role: 'ADMIN' } });
  assert.equal(detailRes.status, 200, JSON.stringify(detailRes.body));
  assert.equal(detailRes.body.splitSpecified, true);
  assert.equal(detailRes.body.truckTypeId, 'trailer');
  assert.equal(detailRes.body.isTrailerTruck, true);
  assert.equal(detailRes.body.truckTypeVerifiedByWarehouse, true);
  assert.equal(detailRes.body.lines[0].salesMasterQty, 18);
  assert.equal(detailRes.body.lines[0].salesChildQty, 6);

  const ptRes = await app.call('GET', '/api/papertrail/document/97002', { user: { sub: 12, role: 'ADMIN' } });
  assert.equal(ptRes.status, 200, JSON.stringify(ptRes.body));
  assert.equal(ptRes.body.SplitSpecified, true);
  assert.equal(ptRes.body.TruckTypeId, 'trailer');
  assert.equal(ptRes.body.IsTrailerTruck, true);
  assert.equal(ptRes.body.WarehouseConfirmed, true);
  assert.equal(ptRes.body.lines[0].MasterQty, 18);

  // PATCH /api/so/:id/load as non-trailer normalizes MasterQty=24, ChildQty=0 and logs WAREHOUSE_SPLIT_OVERRIDE
  state.soConfirmed.Status = 'PICKING';
  const loadRes = await app.call('PATCH', '/api/so/97002/load', {
    body: {
      truckTypeId: '10w',
      lines: [{ lineNum: 1, loadSequence: 1, masterQty: 18, childQty: 6 }],
      splitOverrideAcknowledged: true,
      splitOverrideSummary: 'เปลี่ยนเป็นรถ 10 ล้อ',
    },
    user: { sub: 99, role: 'WAREHOUSE' },
  });
  assert.equal(loadRes.status, 200, JSON.stringify(loadRes.body));
  const leUpd = state.lineUpdates.find(u => /SalesOrderLineExt/i.test(u.text));
  assert.equal(leUpd.inputs.mq, 24);
  assert.equal(leUpd.inputs.cq, 0);
  assert.ok(state.auditInserts.some(a => a.inputs.action === 'WAREHOUSE_SPLIT_OVERRIDE'));
  const verifiedProfile = await tpp.findTruckPlateProfile('70-5555');
  assert.equal(verifiedProfile.truckTypeId, '10w');
  assert.ok(verifiedProfile.warehouseVerifiedAt);
});

test('trips loading-plan, warehouse-confirm, board, and master plate profile support split & warehouse verification', async () => {
  await tpp.upsertTruckPlateProfile({ truckPlate: '70-5555', truckTypeId: 'trailer', userId: 12, warehouseVerified: false });

  const planRes = await app.call('GET', '/api/trips/88/loading-plan', { user: { sub: 99, role: 'WAREHOUSE' } });
  assert.equal(planRes.status, 200, JSON.stringify(planRes.body));
  assert.equal(planRes.body.trip.anySplitSpecified, true);
  assert.equal(planRes.body.capacityInfo.isTrailerTruck, true);
  assert.equal(planRes.body.capacityInfo.plateProfileVerified, false);
  assert.equal(planRes.body.capacityInfo.truckTypeVerifiedByWarehouse, false);
  assert.equal(planRes.body.plan[0].splitSpecified, true);
  assert.equal(planRes.body.plan[0].salesMasterQty, 18);
  assert.equal(planRes.body.plan[0].salesChildQty, 6);

  // Confirm as non-trailer 10w: normalizes masterQty=24, childQty=0, increments revision, updates snapshot, logs override
  const wcRes = await app.call('POST', '/api/trips/88/load-plan/warehouse-confirm', {
    body: {
      truckTypeId: '10w',
      sequences: [{ memberKind: 'CONFIRMED', memberId: '97002', listNo: 1, loadSequence: 1, masterQty: 18, childQty: 6 }],
      splitOverrideAcknowledged: true,
      splitOverrideSummary: 'ยืนยันรถ 10 ล้อ',
    },
    user: { sub: 99, role: 'WAREHOUSE' },
  });
  assert.equal(wcRes.status, 200, JSON.stringify(wcRes.body));
  assert.equal(wcRes.body.loadPlanRevision, 2);
  const tripUpd = state.tripUpdates.find(u => /LoadPlanSnapshot/i.test(u.text));
  assert.ok(tripUpd);
  assert.match(String(tripUpd.inputs.snapshot), /"masterQty":24,"childQty":0/);
  assert.ok(state.changeEvents.some(e => e.inputs.action === 'WAREHOUSE_SPLIT_OVERRIDE'));
  const verifiedProfile = await tpp.findTruckPlateProfile('70-5555');
  assert.ok(verifiedProfile.warehouseVerifiedAt);

  // Board & Trip detail enrichment (never references ext.TruckTypeId)
  const boardRes = await app.call('GET', '/api/trips/board', { user: { sub: 12, role: 'ADMIN' } });
  assert.equal(boardRes.status, 200, JSON.stringify(boardRes.body));
  assert.equal(db.calls.some(c => /\bext\.TruckTypeId\b/i.test(c.text)), false);
  assert.equal(boardRes.body.data[0].truckTypeId, '10w');
  assert.equal(boardRes.body.data[0].truckTypeVerifiedByWarehouse, true);
  assert.equal(boardRes.body.data[0].anySplitSpecified, true);
  assert.equal(boardRes.body.data[0].customers[0].bookings[0].splitSpecified, true);

  const tripDetailRes = await app.call('GET', '/api/trips/88', { user: { sub: 12, role: 'ADMIN' } });
  assert.equal(tripDetailRes.status, 200, JSON.stringify(tripDetailRes.body));
  assert.equal(tripDetailRes.body.truckTypeId, '10w');
  assert.equal(tripDetailRes.body.anySplitSpecified, true);

  // PUT /api/master/truck-plate-profiles marks warehouseVerified=true
  const masterPut = await app.call('PUT', '/api/master/truck-plate-profiles', {
    body: { truckPlate: '70-9999', truckTypeId: 'trailer' },
    user: { sub: 99, role: 'WAREHOUSE' },
  });
  assert.equal(masterPut.status, 200);
  assert.ok(masterPut.body.warehouseVerifiedAt);
});

test('draft-confirmation confirmDraft persists SplitSpecified and SalesMasterQty/SalesChildQty on wf.SalesOrderLineExt', async () => {
  const { confirmDraft } = require('../services/draft-confirmation');

  // Stub pickup policy & outbox/audit/cost dependencies cleanly
  const pickupPath = require.resolve('../services/so-pickup-policy');
  const origPickup = require.cache[pickupPath].exports;
  const outboxPath = require.resolve('../services/outbox');
  const origOutbox = require.cache[outboxPath].exports;
  const auditPath = require.resolve('../services/winspeed-audit');
  const origAudit = require.cache[auditPath].exports;
  const counterPath = require.resolve('../services/winspeed-counter');
  const origCounter = require.cache[counterPath].exports;
  const identPath = require.resolve('../services/business-identity');
  const origIdent = require.cache[identPath].exports;
  const prevRebate = process.env.REBATE_POOL_103_ENABLED;
  process.env.REBATE_POOL_103_ENABLED = 'false';

  require.cache[pickupPath].exports = {
    ...origPickup,
    calculateConfirmationPickupDue: async () => ({
      pickupDueDate: '2026-12-10',
      pickupDueType: 'POLICY',
      confirmedAt: new Date('2026-12-08T10:00:00Z'),
      pickupPolicySnapshotId: 1,
      policy: { strictMode: false },
    }),
  };
  require.cache[outboxPath].exports = { ...origOutbox, enqueue: async () => {} };
  require.cache[auditPath].exports = { ...origAudit, writeAudit: async () => 1 };
  require.cache[counterPath].exports = {
    ...origCounter,
    advanceDocuNoCounter: async () => {},
    readBookCounter: async () => ({ lastNo: null }),
  };
  require.cache[identPath].exports = {
    ...origIdent,
    businessIds: () => ({ effective: 12, actor: 12 }),
  };

  try {
    state.soDraft.VerifiedAt = new Date();
    const beforeCalls = db.calls.length;
    await confirmDraft({
      tx: db.tx,
      draftId: 7001,
      user: { sub: 12, role: 'ADMIN' },
      ip: '127.0.0.1',
    });
    const seenQueries = db.calls.slice(beforeCalls);
    const extUpd = seenQueries.find(q => /UPDATE wf\.SalesOrderExt/i.test(q.text));
    assert.ok(extUpd);
    assert.equal(extUpd.inputs.splitSpecified, 1);
    const lineExtUpd = seenQueries.find(q => /wf\.SalesOrderLineExt/i.test(q.text) && /SalesMasterQty/i.test(q.text));
    assert.ok(lineExtUpd);
    assert.equal(lineExtUpd.inputs.listNo, 1);
    assert.equal(lineExtUpd.inputs.masterQty, 18);
    assert.equal(lineExtUpd.inputs.childQty, 6);
    assert.equal(lineExtUpd.inputs.salesMasterQty, 18);
    assert.equal(lineExtUpd.inputs.salesChildQty, 6);
  } finally {
    delete state.soDraft.VerifiedAt;
    process.env.REBATE_POOL_103_ENABLED = prevRebate;
    require.cache[pickupPath].exports = origPickup;
    require.cache[outboxPath].exports = origOutbox;
    require.cache[auditPath].exports = origAudit;
    require.cache[counterPath].exports = origCounter;
    require.cache[identPath].exports = origIdent;
  }
});
