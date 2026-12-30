'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const XLSX = require('xlsx');
const h = require('./helpers/route-harness.cjs');

const EXPECTED_PRINT_FORMS = [
  ['so-booking-a4', 'sales-trip', 'หน้าขาย & Sale Trip'],
  ['paper-trail-4color', 'sales-trip', 'หน้าขาย & Sale Trip'],
  ['quotation-a4', 'quotation', 'หน้าใบเสนอราคา'],
  ['weigh-slip-fm-wh-018', 'warehouse-scale', 'คลังสินค้า & ตราชั่ง'],
  ['scale-delivery-note', 'warehouse-scale', 'คลังสินค้า & ตราชั่ง'],
  ['budget-plan-approval', 'budget', 'งบประมาณ (Budget Plan)'],
  ['budget-promo-breakdown', 'budget', 'งบประมาณ (Budget Plan)'],
  ['budget-disbursement', 'budget', 'งบประมาณ (Budget Plan)'],
  ['accounting-summary-print', 'accounting-rebate', 'บัญชี & รีเบท'],
  ['accounting-bill-detail', 'accounting-rebate', 'บัญชี & รีเบท'],
  ['rebate-claim-form', 'accounting-rebate', 'บัญชี & รีเบท'],
  ['native-doc-104', 'native-winspeed', 'เอกสาร WinSpeed Native'],
  ['native-doc-116', 'native-winspeed', 'เอกสาร WinSpeed Native'],
  ['native-doc-107', 'native-winspeed', 'เอกสาร WinSpeed Native'],
  ['giveaway-issue-703', 'warehouse-scale', 'ของแถม / คลัง'],
  ['org-hierarchy-chart', 'admin', 'ผู้ดูแลระบบ'],
];

const settingsStore = new Map();

const dbHarness = h.installDbStub(({ text, inputs }) => {
  if (/SELECT\s+SettingKey,\s*SettingValue\s+FROM\s+wf\.SystemSetting/i.test(text)) {
    return Array.from(settingsStore.entries())
      .filter(([k]) => k.startsWith('REPORT_CFG_'))
      .map(([SettingKey, SettingValue]) => ({ SettingKey, SettingValue }));
  }
  if (/SELECT\s+SettingValue\s+FROM\s+wf\.SystemSetting/i.test(text)) {
    const val = settingsStore.get(inputs.k);
    return val === undefined ? [] : [{ SettingValue: val }];
  }
  if (/MERGE\s+wf\.SystemSetting/i.test(text)) {
    settingsStore.set(inputs.k, inputs.v);
    return [];
  }
  if (/INSERT\s+INTO\s+wf\.AdminChangeAudit/i.test(text)) {
    return [];
  }
  if (/FROM\s+wf\.RoleProfile/i.test(text)) {
    return [
      { Code: 'ADMIN', Name: 'Admin' },
      { Code: 'SALES', Name: 'Sales' },
      { Code: 'WAREHOUSE', Name: 'Warehouse' },
    ];
  }
  return [];
}, { activeUserIds: [1, 2, 3, 4] });

const db = dbHarness.stub;

const reportsRoute = require('../routes/reports');
const secondaryAccess = require('../services/secondary-budget-report-access');
const promoBreakdownWorkbook = require('../services/promo-breakdown-workbook');
const budgetDisbursementWorkbook = require('../services/budget-disbursement-workbook');
const { formatIsoFormCode, formatIsoEffectiveDateBE } = require('../services/iso-stamp-format');

let app;

test.before(async () => {
  app = await h.startApp([['/api/reports', '../../routes/reports']]);
});

test.after(async () => {
  if (app) await app.close();
});

test.beforeEach(async () => {
  settingsStore.clear();
  // Reset in-memory catalog cache cleanly between tests
  const keys = reportsRoute.__testing.ORDERED_REPORT_KEYS;
  await reportsRoute.__testing.reportCatalog.save({
    order: keys,
    visibility: Object.fromEntries(keys.map((k) => [k, true])),
  }, 1);
  settingsStore.clear();
});

test('16 print forms are registered with valid SystemSetting keys, sourceGroup/sourcePageLabel, and Report Center stays at 38', async () => {
  const { REPORTS, DEFAULT_REPORT_ORDER, ORDERED_REPORT_KEYS } = reportsRoute.__testing;

  // All keys fit SettingKey NVARCHAR(50) with 'REPORT_CFG_' (11 chars) => <= 39 chars
  for (const key of Object.keys(REPORTS)) {
    assert.ok(key.length <= 39, `key "${key}" exceeds 39 chars (${key.length})`);
    assert.match(key, /^[a-z0-9_-]+$/, `key "${key}" must match [a-z0-9_-]+`);
    assert.ok(DEFAULT_REPORT_ORDER.includes(key), `key "${key}" missing from DEFAULT_REPORT_ORDER`);
    assert.ok(ORDERED_REPORT_KEYS.includes(key), `key "${key}" missing from ORDERED_REPORT_KEYS`);
  }

  // Visible vs hidden counts
  const visibleKeys = Object.keys(REPORTS).filter((k) => !REPORTS[k].hideFromReportCenter);
  const printFormKeys = Object.keys(REPORTS).filter((k) => REPORTS[k].isPrintForm);
  assert.equal(visibleKeys.length, 38);
  assert.equal(printFormKeys.length, 16);

  // Only pricelist_sheet and weigh-slip-fm-wh-018 carry a defaultIsoStamp
  const withDefault = Object.keys(REPORTS).filter((k) => REPORTS[k].defaultIsoStamp != null).sort();
  assert.deepEqual(withDefault, ['pricelist_sheet', 'weigh-slip-fm-wh-018']);

  // Reset in-memory catalog cache via atomic save (which calls cache.clear())
  // and clear settingsStore so GET reads an empty DB state (unpersisted defaults).
  await reportsRoute.__testing.reportCatalog.save({
    order: ORDERED_REPORT_KEYS,
    visibility: Object.fromEntries(ORDERED_REPORT_KEYS.map((k) => [k, true])),
  }, 1);
  settingsStore.clear();

  const rCfg = await app.call('GET', '/api/reports/catalog-config', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(rCfg.status, 200, JSON.stringify(rCfg.body));
  assert.equal(rCfg.body.reports.length, 54);

  const byKey = new Map(rCfg.body.reports.map((r) => [r.key, r]));
  for (const [key, expectedGroup, expectedLabel] of EXPECTED_PRINT_FORMS) {
    const item = byKey.get(key);
    assert.ok(item, `catalog-config missing print form ${key}`);
    assert.equal(item.hideFromReportCenter, true, `${key} must be hideFromReportCenter=true`);
    assert.equal(item.isPrintForm, true, `${key} must be isPrintForm=true`);
    assert.equal(item.sourceGroup, expectedGroup, `${key} sourceGroup mismatch`);
    assert.equal(item.sourcePageLabel, expectedLabel, `${key} sourcePageLabel mismatch`);
    if (key === 'weigh-slip-fm-wh-018') {
      assert.deepEqual(item.isoStamp, { code: 'FM-WH-018', revision: '00', effectiveDate: '2026-10-08' });
      assert.deepEqual(item.defaultIsoStamp, { code: 'FM-WH-018', revision: '00', effectiveDate: '2026-10-08' });
    } else {
      assert.equal(item.isoStamp, null, `${key} default isoStamp should be null`);
      assert.equal(item.defaultIsoStamp, null, `${key} defaultIsoStamp should be null`);
    }
  }

  // Report Center items carry report-center metadata
  const rcItem = byKey.get('remain-delivery-as-of');
  assert.equal(rcItem.hideFromReportCenter, false);
  assert.equal(rcItem.isPrintForm, false);
  assert.equal(rcItem.sourceGroup, 'report-center');
  assert.equal(rcItem.sourcePageLabel, 'คลังรายงาน');

  const plItem = byKey.get('pricelist_sheet');
  assert.deepEqual(plItem.isoStamp, { code: 'SD-SA-001', revision: '00', effectiveDate: '2026-10-08' });
  assert.deepEqual(plItem.defaultIsoStamp, { code: 'SD-SA-001', revision: '00', effectiveDate: '2026-10-08' });

  // /types and /admin/access-rules stay at EXACTLY 38
  const rTypes = await app.call('GET', '/api/reports/types', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(rTypes.status, 200);
  assert.equal(rTypes.body.length, 38);
  for (const [key] of EXPECTED_PRINT_FORMS) {
    assert.ok(!rTypes.body.some((x) => x.key === key), `/types must not expose print form ${key}`);
  }

  const rRules = await app.call('GET', '/api/reports/admin/access-rules', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(rRules.status, 200);
  assert.equal(rRules.body.reports.length, 38);
});

test('GET /api/reports/iso-stamps allows SALES/WAREHOUSE/CO2 and immediately reflects PUT /catalog-config updates and null clears', async () => {
  // Secondary DB (CO2) classification must whitelist GET /api/reports/iso-stamps
  assert.equal(
    secondaryAccess.classify({ baseUrl: '/api/reports', path: '/iso-stamps', method: 'GET' }),
    'report-read'
  );
  assert.equal(
    secondaryAccess.classify({ baseUrl: '/api/reports', path: '/iso-stamps', method: 'PUT' }),
    null
  );

  // Non-admin roles (SALES, WAREHOUSE) can read /iso-stamps without reports.manage
  const rSales = await app.call('GET', '/api/reports/iso-stamps', { user: { sub: 2, role: 'SALES' } });
  assert.equal(rSales.status, 200, JSON.stringify(rSales.body));
  assert.deepEqual(rSales.body.isoStamps['weigh-slip-fm-wh-018'], {
    code: 'FM-WH-018',
    revision: '00',
    effectiveDate: '2026-10-08',
  });
  assert.deepEqual(rSales.body.isoStamps['pricelist_sheet'], {
    code: 'SD-SA-001',
    revision: '00',
    effectiveDate: '2026-10-08',
  });
  assert.equal(rSales.body.isoStamps['so-booking-a4'], null);
  assert.equal(rSales.body.isoStamps['budget-promo-breakdown'], null);

  const rWh = await app.call('GET', '/api/reports/iso-stamps', { user: { sub: 3, role: 'WAREHOUSE' } });
  assert.equal(rWh.status, 200);
  assert.equal(Object.keys(rWh.body.isoStamps).length, 54);

  // Admin updates ISO stamps AND explicitly clears weigh-slip-fm-wh-018 to null
  const keys = reportsRoute.__testing.ORDERED_REPORT_KEYS;
  const putRes = await app.call('PUT', '/api/reports/catalog-config', {
    user: { sub: 1, role: 'ADMIN' },
    body: {
      order: keys,
      visibility: Object.fromEntries(keys.map((k) => [k, true])),
      isoStamps: {
        'so-booking-a4': { code: 'FM-SL-001', revision: '02', effectiveDate: '2026-12-21' },
        'budget-promo-breakdown': { code: 'FM-MK-002', revision: '01', effectiveDate: '2026-12-21' },
        'budget-disbursement': { code: 'FM-MK-003', revision: '00', effectiveDate: '2026-10-08' },
        'weigh-slip-fm-wh-018': null,
        'pricelist_sheet': null,
      },
    },
  });
  assert.equal(putRes.status, 200, JSON.stringify(putRes.body));

  // Cache was cleared atomically — SALES immediately sees the updated stamps & explicit null clear
  const rAfter = await app.call('GET', '/api/reports/iso-stamps', { user: { sub: 2, role: 'SALES' } });
  assert.equal(rAfter.status, 200);
  assert.deepEqual(rAfter.body.isoStamps['so-booking-a4'], {
    code: 'FM-SL-001',
    revision: '02',
    effectiveDate: '2026-12-21',
  });
  assert.deepEqual(rAfter.body.isoStamps['budget-promo-breakdown'], {
    code: 'FM-MK-002',
    revision: '01',
    effectiveDate: '2026-12-21',
  });
  assert.deepEqual(rAfter.body.isoStamps['budget-disbursement'], {
    code: 'FM-MK-003',
    revision: '00',
    effectiveDate: '2026-10-08',
  });
  assert.equal(rAfter.body.isoStamps['weigh-slip-fm-wh-018'], null);
  assert.equal(rAfter.body.isoStamps['pricelist_sheet'], null);
});

test('routes/budget.js uses shared report catalog cache (no isolated createReportCatalog instance)', () => {
  const budgetSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'budget.js'), 'utf8');
  assert.equal(
    budgetSrc.includes('createReportCatalog'),
    false,
    'routes/budget.js must not instantiate an isolated createReportCatalog cache'
  );
  assert.ok(budgetSrc.includes('reports.getReportCatalogConfig()'), 'routes/budget.js must read shared getReportCatalogConfig');
  assert.ok(budgetSrc.includes('reports.resolveIsoStamp('), 'routes/budget.js must resolve ISO stamp via shared helper');
  assert.equal(typeof reportsRoute.getReportCatalogConfig, 'function');
  assert.equal(typeof reportsRoute.resolveIsoStamp, 'function');
});

test('promo-breakdown-workbook and budget-disbursement-workbook emit ISO footer row iff isoStamp has non-empty code', () => {
  assert.equal(formatIsoEffectiveDateBE('2026-12-21'), '21/12/2569');
  assert.equal(
    formatIsoFormCode({ code: 'FM-MK-002', revision: '01', effectiveDate: '2026-12-21' }),
    'FM-MK-002 Rev.01 (21/12/2569)'
  );
  assert.equal(formatIsoFormCode(null), '');
  assert.equal(formatIsoFormCode({ code: '   ', revision: '01', effectiveDate: '2026-12-21' }), '');

  const samplePlan = {
    PlanId: 42,
    PeriodYear: 2569,
    Title: 'แผนส่งเสริมการขายปี 2569',
    allocations: [{ Region: 'ภาคเหนือ', Amount: 100000 }],
    document: {
      annualSections: [{ key: 'promo_gifts', title: '1. ส่งเสริมการขาย', amount: 100000 }],
      promoBreakdown: {
        bagSectionSubtitle: 'ขนาด 12x3x17',
        bagUnitPrice: 11,
        bagUnitPriceLabel: '11 บาท/ใบ',
        bagItems: [{ goodName: 'ปุ๋ยสูตร 15-15-15', qtyByRegion: { 'ภาคเหนือ': 100 } }],
        bagAmountByRegion: { 'ภาคเหนือ': 1100 },
        shirtUnitPrice: 37,
        shirtUnitPriceLabel: '37 บาท/ตัว',
        shirtQtyByRegion: { 'ภาคเหนือ': 10 },
        shirtAmountByRegion: { 'ภาคเหนือ': 370 },
        salesEvents: [{ region: 'ภาคเหนือ', custName: 'ร้านทดสอบ', amount: 5000 }],
        radioByRegion: { 'ภาคเหนือ': 2000 },
        otherByRegion: { 'ภาคเหนือ': 500 },
        remark: 'ทดสอบ',
      },
    },
  };

  const sampleDisbursements = [
    {
      disburseMonth: 3,
      disburseDate: '2026-03-15',
      pvNumber: 'PV-6903-001',
      scopeType: 'PROMO_CATEGORY',
      region: 'ภาคเหนือ',
      description: 'เบิกค่าจัดงานขาย',
      remark: '',
      items: [{ targetKey: 'promo_event', targetLabel: '1.3 จัดงานขาย', region: 'ภาคเหนือ', quantity: 1, amount: 2500, note: '' }],
    },
  ];

  const extractAllStrings = (wb) =>
    wb.SheetNames.map((name) => {
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '' });
      return { name, rows, flat: rows.flat().map((v) => String(v)) };
    });

  // 1) promo-breakdown-workbook WITH isoStamp vs WITHOUT isoStamp
  const promoStamp = { code: 'FM-MK-002', revision: '01', effectiveDate: '2026-12-21' };
  const wbPromoWith = promoBreakdownWorkbook.workbook(samplePlan, { isoStamp: promoStamp });
  const wbPromoWithout = promoBreakdownWorkbook.workbook(samplePlan, { isoStamp: null });

  const promoWithSheets = extractAllStrings(wbPromoWith);
  const promoWithoutSheets = extractAllStrings(wbPromoWithout);
  assert.equal(promoWithSheets.length, 2);
  for (let i = 0; i < promoWithSheets.length; i++) {
    assert.ok(
      promoWithSheets[i].flat.includes('FM-MK-002 Rev.01 (21/12/2569)'),
      `promo sheet ${promoWithSheets[i].name} missing ISO footer`
    );
    assert.ok(
      !promoWithoutSheets[i].flat.some((s) => s.includes('FM-MK-002')),
      `promo sheet ${promoWithoutSheets[i].name} should omit ISO footer when null`
    );
    assert.equal(promoWithSheets[i].rows.length, promoWithoutSheets[i].rows.length + 2);
  }

  // 2) budget-disbursement-workbook WITH isoStamp vs WITHOUT isoStamp (incl. optional matrix sheet)
  const disbStamp = { code: 'FM-MK-003', revision: '00', effectiveDate: '2026-10-08' };
  const wbDisbWith = budgetDisbursementWorkbook.workbook(samplePlan, sampleDisbursements, {
    mode: 'promo_category',
    region: 'ภาคเหนือ',
    isoStamp: disbStamp,
  });
  const wbDisbWithout = budgetDisbursementWorkbook.workbook(samplePlan, sampleDisbursements, {
    mode: 'promo_category',
    region: 'ภาคเหนือ',
    isoStamp: null,
  });

  const disbWithSheets = extractAllStrings(wbDisbWith);
  const disbWithoutSheets = extractAllStrings(wbDisbWithout);
  assert.equal(disbWithSheets.length, 4);
  for (let i = 0; i < disbWithSheets.length; i++) {
    assert.ok(
      disbWithSheets[i].flat.includes('FM-MK-003 Rev.00 (8/10/2569)'),
      `disbursement sheet ${disbWithSheets[i].name} missing ISO footer`
    );
    assert.ok(
      !disbWithoutSheets[i].flat.some((s) => s.includes('FM-MK-003')),
      `disbursement sheet ${disbWithoutSheets[i].name} should omit ISO footer when null`
    );
    assert.equal(disbWithSheets[i].rows.length, disbWithoutSheets[i].rows.length + 2);
  }
});
