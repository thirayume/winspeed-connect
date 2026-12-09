'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sql = require('mssql');

const { assertNoCrossDbWrite } = require('../safety-validator');

let wfQueryHandler = () => ({ recordset: [] });
let rawQueryHandler = () => [];

const dbPath = require.resolve('../db');
const originalDb = require('../db');
const plainDbExports = Object.fromEntries(
  Object.entries(Object.getOwnPropertyDescriptors(originalDb))
    .filter(([, desc]) => 'value' in desc)
    .map(([key, desc]) => [key, desc.value])
);

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    ...plainDbExports,
    sql,
    query: async (text, inputs = {}) => rawQueryHandler(text, inputs),
    wfQuery: async (text, inputs = {}) => {
      const legacy = require('./helpers/native-hold-legacy.cjs')(text);
      if (legacy) return legacy;
      return wfQueryHandler(text, inputs);
    },
    closeAll: async () => {},
  },
};

const windowPath = require.resolve('../services/global-data-window-store');
require.cache[windowPath] = {
  id: windowPath,
  filename: windowPath,
  loaded: true,
  exports: {
    readGlobalDataWindow: async () => require('../services/data-window').boundaries('2026-01-01'),
  },
};

delete require.cache[require.resolve('../services/coupon-service')];
delete require.cache[require.resolve('../services/control-ticket-list')];
const couponService = require('../services/coupon-service');
const { readControlTickets } = require('../services/control-ticket-list');

const ROOT = path.resolve(__dirname, '../..');
const MIGRATION_311 = path.join(ROOT, 'backend/migrations/311_smid_master_id_allocation.sql');
const DOWN_311 = path.join(ROOT, 'backend/migrations/down/311_smid_master_id_allocation.down.sql');

test('getCouponsForCustomer exposes hasShortfall, shortfallQty, hasConflict and clamps availableQty >= 0', async () => {
  couponService._resetMigration139Cache();
  wfQueryHandler = (text) => {
    if (text.includes('COUPON_SOURCE_CONFLICTS_V1')) return { recordset: [] };
    if (text.includes('COL_LENGTH')) return { recordset: [{ hasConsumedQty: 8, hasTable: 12345 }] };
    if (text.includes('wf.SystemSetting')) return { recordset: [] };
    if (text.includes('FROM dbo.WFCoupon c')) {
      return {
        recordset: [
          {
            couponId: 50001,
            couponNo: 'C69-50001',
            sourceSoId: 1001,
            sourceDocuNo: 'I69-01001',
            ownerCustId: 100,
            ownerCustName: 'Cust A',
            goodId: 1,
            goodCode: 'G1',
            goodName: 'Fertilizer A',
            goodPrice: 1000,
            totalQty: 10,
            nativeRemainingQty: 3,
            reservedQty: 8,
            availableQty: -5,
            rightType: 'OWNER',
            sourceDocuDate: '2026-10-01',
            sourceWithinWindow: 1,
            ownerDocumentWithinScope: 1,
          },
          {
            couponId: 50002,
            couponNo: 'C69-50002',
            sourceSoId: 1002,
            sourceDocuNo: 'I69-01002',
            ownerCustId: 100,
            ownerCustName: 'Cust A',
            goodId: 1,
            goodCode: 'G1',
            goodName: 'Fertilizer A',
            goodPrice: 1000,
            totalQty: 10,
            nativeRemainingQty: 10,
            reservedQty: 5,
            availableQty: 5,
            rightType: 'OWNER',
            sourceDocuDate: '2026-10-02',
            sourceWithinWindow: 1,
            ownerDocumentWithinScope: 1,
          },
        ],
      };
    }
    return { recordset: [] };
  };

  const rows = await couponService.getCouponsForCustomer('100');
  assert.equal(rows.length, 2);

  const conflicted = rows.find(r => r.couponId === 50001);
  assert.equal(conflicted.availableQty, 0);
  assert.equal(conflicted.hasShortfall, true);
  assert.equal(conflicted.shortfallQty, 5);
  assert.equal(conflicted.hasConflict, true);
  assert.equal(conflicted.overcutNotice, 'รอตรวจการตัดตั๋ว');

  const healthy = rows.find(r => r.couponId === 50002);
  assert.equal(healthy.availableQty, 5);
  assert.equal(healthy.hasShortfall, false);
  assert.equal(healthy.shortfallQty, 0);
  assert.equal(healthy.hasConflict, false);
});

test('reconcileCoupon returns window-safe activeReservations and WinSpeed movements on shortfall', async () => {
  couponService._resetMigration139Cache();
  wfQueryHandler = (text) => {
    if (text.includes('COUPON_SOURCE_CONFLICTS_V1')) return { recordset: [] };
    if (text.includes('COL_LENGTH')) return { recordset: [{ hasConsumedQty: 8, hasTable: 12345 }] };
    if (text.includes('FROM dbo.WFCoupon WHERE')) {
      return { recordset: [{ CouponID: 60001, CouponNo: 'C69-60001', NativeRemaQty: 2 }] };
    }
    if (text.includes('FROM wf.CouponReservation cr')) {
      return {
        recordset: [
          {
            Id: 901,
            CouponId: 60001,
            CarrierSoId: '2001',
            CarrierDocuNo: 'AI69-02001',
            TripId: 11,
            ReservedQty: 5,
            ConsumedQty: 0,
            RemainingReservedQty: 5,
            BeneficiaryCustId: '100',
            OwnerCustId: '100',
            CreatedAt: new Date('2026-12-08T00:00:00Z'),
            CarrierWithinWindow: 1,
            TripPlate: '80-1234',
            ConfirmDate: new Date('2026-12-08T00:00:00Z'),
            BeneficiaryName: 'Customer Alpha',
            BeneficiaryCode: '0333010',
          },
          {
            Id: 902,
            CouponId: 60001,
            CarrierSoId: '1990',
            CarrierDocuNo: 'OLD-1990',
            TripId: 10,
            ReservedQty: 2,
            ConsumedQty: 0,
            RemainingReservedQty: 2,
            BeneficiaryCustId: '100',
            OwnerCustId: '100',
            CreatedAt: new Date('2025-11-01T00:00:00Z'),
            CarrierWithinWindow: 0,
            TripPlate: '80-0000',
            ConfirmDate: new Date('2025-11-01T00:00:00Z'),
            BeneficiaryName: 'Customer Alpha',
            BeneficiaryCode: '0333010',
          },
        ],
      };
    }
    if (text.includes('FROM dbo.WFRedemtionDT rd')) {
      return {
        recordset: [
          {
            RedemtionID: 7701,
            CouponID: 60001,
            GoodQty: 3,
            DocuNo: 'R69-001',
            RedemptionDocuNo: 'R69-001',
            DocuDate: '2026-12-07',
            CarLicense: '80-1234',
            IssueName: 'Plant A',
            CutWithinWindow: 1,
          },
        ],
      };
    }
    if (text.includes('FROM dbo.WFCrCoupon cr')) {
      return {
        recordset: [
          { DocuID: 8801, DocuNo: 'CRI69-046', DocuDate: '2026-12-08', GoodQty: 5, WithinWindow: 1 },
        ],
      };
    }
    if (text.includes('FROM dbo.WFClearCouponDT dt')) {
      return {
        recordset: [
          { DocuID: 8802, DocuNo: 'CLR69-002', DocuDate: '2026-12-09', ClearQty: 1, WithinWindow: 1 },
        ],
      };
    }
    return { recordset: [] };
  };

  const summary = await couponService.reconcileCoupon(60001, { settle: false });
  assert.equal(summary.hasShortfall, true);
  assert.equal(summary.shortfallQty, 5);
  assert.equal(summary.hasConflict, true);
  assert.equal(summary.activeReservations.length, 2);
  assert.equal(summary.activeReservations[0].carrierDocuNo, 'AI69-02001');
  assert.equal(summary.activeReservations[0].carrierDocumentHidden, false);
  assert.equal(summary.activeReservations[1].carrierDocuNo, null);
  assert.equal(summary.activeReservations[1].carrierDocumentHidden, true);

  assert.equal(summary.nativeMovements.length, 3);
  assert.ok(summary.nativeMovements.some(m => m.type === 'REDEMPTION_116' && m.docuNo === 'R69-001' && m.qty === 3));
  assert.ok(summary.nativeMovements.some(m => m.type === 'CREDIT_NOTE_RETURN' && m.docuNo === 'CRI69-046' && m.qty === 5));
  assert.ok(summary.nativeMovements.some(m => m.type === 'COUPON_CLEAR' && m.docuNo === 'CLR69-002' && m.qty === 1));
});

test('reconcileCoupon degrades gracefully if WFCrCoupon / WFClearCouponDT query throws', async () => {
  couponService._resetMigration139Cache();
  wfQueryHandler = (text) => {
    if (text.includes('COUPON_SOURCE_CONFLICTS_V1')) return { recordset: [] };
    if (text.includes('COL_LENGTH')) return { recordset: [{ hasConsumedQty: 8, hasTable: 12345 }] };
    if (text.includes('FROM dbo.WFCoupon WHERE')) {
      return { recordset: [{ CouponID: 60002, CouponNo: 'C69-60002', NativeRemaQty: 0 }] };
    }
    if (text.includes('FROM wf.CouponReservation cr')) {
      return {
        recordset: [{ Id: 903, CouponId: 60002, ReservedQty: 4, ConsumedQty: 0, RemainingReservedQty: 4, CarrierWithinWindow: 1 }],
      };
    }
    if (text.includes('FROM dbo.WFCrCoupon cr') || text.includes('FROM dbo.WFClearCouponDT dt')) {
      throw new Error('Mock table unavailable');
    }
    return { recordset: [] };
  };

  const summary = await couponService.reconcileCoupon(60002, { settle: false });
  assert.equal(summary.hasShortfall, true);
  assert.equal(summary.shortfallQty, 4);
  assert.deepEqual(summary.nativeMovements, []);
});

test('control-ticket-list enriches rows with hasShortfall, shortfallQty, and hasConflict', async () => {
  wfQueryHandler = (text) => {
    if (text.includes('COL_LENGTH')) return { recordset: [{ ConsumedQtyColumn: 8, SettlementTable: 12345 }] };
    if (text.includes('COUPON_SOURCE_CONFLICTS_V1')) return { recordset: [] };
    return { recordset: [] };
  };
  rawQueryHandler = () => [
    {
      CouponID: 70001,
      CouponNo: 'C69-70001',
      DocuNo: 'C69-70001',
      CustID: 100,
      CustName: 'Cust A',
      GoodID: 1,
      GoodName: 'NPK',
      GoodUnitName: 'ตัน',
      TotalQtyTon: 10,
      IssuedQtyTon: 10,
      NativeRemainingQtyTon: 2,
      ReservedQtyTon: 6,
      AvailableQtyTon: -4,
      BalanceState: 'NEGATIVE',
      Lifecycle: 'ISSUED',
      ExpiryDate: '2027-01-01',
      TotalFilteredCount: 2,
    },
    {
      CouponID: 70002,
      CouponNo: 'C69-70002',
      DocuNo: 'C69-70002',
      CustID: 100,
      CustName: 'Cust A',
      GoodID: 1,
      GoodName: 'NPK',
      GoodUnitName: 'ตัน',
      TotalQtyTon: 10,
      IssuedQtyTon: 10,
      NativeRemainingQtyTon: 8,
      ReservedQtyTon: 3,
      AvailableQtyTon: 5,
      BalanceState: 'POSITIVE',
      Lifecycle: 'ISSUED',
      ExpiryDate: '2027-01-01',
      TotalFilteredCount: 2,
    },
  ];

  const page = await readControlTickets({ role: 'ADMIN', sub: 1 }, { tab: 'ALL', paginated: 'true' });
  assert.equal(page.data.length, 2);

  assert.equal(page.data[0].hasShortfall, true);
  assert.equal(page.data[0].shortfallQty, 4);
  assert.equal(page.data[0].hasConflict, true);

  assert.equal(page.data[1].hasShortfall, false);
  assert.equal(page.data[1].shortfallQty, 0);
  assert.equal(page.data[1].hasConflict, false);
});

test('migration 311 and down script follow SQL Server 2008 R2 compat 80 and upgrade all master ID allocators to SMID', () => {
  const up = fs.readFileSync(MIGRATION_311, 'utf8');
  const down = fs.readFileSync(DOWN_311, 'utf8');

  for (const script of [up, down]) {
    assert.match(script, /^-- @transaction\b/m);
    assertNoCrossDbWrite(script);
    assert.doesNotMatch(script, /\bdbwins_worldfert9\b/i);
    const cleanSql = script.replace(/--.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(cleanSql, /\bCREATE\s+OR\s+ALTER\b/i);
    assert.doesNotMatch(cleanSql, /\bDROP\s+[A-Z]+\s+IF\s+EXISTS\b/i);
    assert.doesNotMatch(cleanSql, /\bTHROW\b/i);
    assert.doesNotMatch(cleanSql, /\bTRY_CAST\s*\(/i);
    assert.doesNotMatch(cleanSql, /\bCONCAT\s*\(/i);
    assert.doesNotMatch(cleanSql, /\bIIF\s*\(/i);
    assert.doesNotMatch(cleanSql, /\bMERGE\b/i);
    assert.doesNotMatch(cleanSql, /\+=/);
    assert.doesNotMatch(cleanSql, /\b(CREATE|ALTER|DROP)\s+(TABLE|TRIGGER|VIEW|FUNCTION|PROCEDURE|INDEX)\s+dbo\./i);
  }

  for (const tbl of ["N'sohd'", "N'smaudit'", "N'wfcoupon'", "N'soinvhd'", "N'emgood'", "N'emgoodgroup'", "N'emsetpricehd'"]) {
    assert.ok(up.includes(tbl), `migration 311 missing supported table ${tbl}`);
  }
  assert.ok(!up.includes('CHARINDEX('), 'migration 311 must use suffix pattern instead of CHARINDEX');
  assert.ok(up.includes("SET @SuffixPattern = '%/' + @BareName;"));
  assert.ok(up.includes('(@MaxData / 1000) * 1000'));
  assert.ok(!up.includes('ISNULL(MAX(SetPriceID), 1000) + 1'));
  assert.ok(!up.includes('ISNULL(MAX(GoodGroupID), 999) + 1'));
  assert.ok(!up.includes('ISNULL(MAX(GoodID), 999) + 1'));
  assert.ok(up.includes("EXEC wf.usp_AllocateWinspeedId @TableName = N'EMSetPriceHD'"));
  assert.ok(up.includes("EXEC wf.usp_AllocateWinspeedId @TableName = N'EMGoodGroup'"));
  assert.ok(up.includes("EXEC wf.usp_AllocateWinspeedId @TableName = N'EMGood'"));
});
