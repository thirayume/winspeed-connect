'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const h = require('./helpers/route-harness.cjs');

h.installDbStub(() => []);

const reports = require('../routes/reports');
const {
  REPORTS,
  REPORT_ROLES,
  ORDERED_REPORT_KEYS,
  runRemainDeliveryAsOfReport,
} = reports.__testing;
const { applyReportFormulas } = require('../services/report-excel-formulas');

test('remain-delivery-as-of is registered with org scope, catalog order, and no code columns', () => {
  const def = REPORTS['remain-delivery-as-of'];
  assert.ok(def, 'REPORTS must include remain-delivery-as-of');
  assert.equal(def.category, 'sales');
  assert.equal(def.organizationScope, true);
  assert.equal(REPORT_ROLES['remain-delivery-as-of'], null);
  assert.equal(ORDERED_REPORT_KEYS.includes('remain-delivery-as-of'), true);
  assert.equal(ORDERED_REPORT_KEYS.indexOf('remain-delivery-as-of'), 0, 'remain-delivery-as-of must be #1 in default report order');
  assert.equal(ORDERED_REPORT_KEYS.indexOf('sales-performance'), 1, 'sales-performance must be #2 right below remain-delivery-as-of');

  const keys = def.columns.map(c => c.key);
  for (const expected of ['DocuNo', 'DocuDate', 'CustName', 'GoodName', 'SalesName', 'OrderQty', 'PricePerTon', 'OrderAmount', 'ShippedQty', 'ReturnedQty', 'RemainQty', 'RemainAmount']) {
    assert.equal(keys.includes(expected), true, `Missing column ${expected}`);
  }
  for (const forbidden of ['CustCode', 'CustId', 'EmpCode', 'GoodCode', 'GoodId']) {
    assert.equal(keys.includes(forbidden), false, `Must not expose ${forbidden}`);
  }
});

test('runRemainDeliveryAsOfReport queries WFCoupon minus WFRedemtion, WFCrCoupon (109), and WFClearCoupon as of date with Compat 80 SQL', async () => {
  let capturedSql = '';
  let capturedInputs = null;
  const sampleRows = [
    {
      DocuNo: 'I69-04001',
      DocuDate: '2026-11-15',
      CustName: 'ร้านค้าตัวอย่าง',
      GoodName: '16-16-8',
      SalesName: 'พนักงานตัวอย่าง',
      OrderQty: 100,
      PricePerTon: 14000,
      OrderAmount: 1400000,
      ShippedQty: 40,
      ReturnedQty: 10,
      RemainQty: 50,
      RemainAmount: 700000,
    },
  ];
  const queryFn = async (text, inputs) => {
    capturedSql = text;
    capturedInputs = inputs;
    return { recordset: sampleRows };
  };

  const result = await runRemainDeliveryAsOfReport(
    {
      asOfDate: '2026-11-30',
      custCode: 'CUST01',
      goodCode: 'GOOD01',
      sales: 'EMP01',
      salesName: 'พนักงานตัวอย่าง',
      docNo: 'I69-',
    },
    {
      queryFn,
      scopes: [{ all: false, userIds: [10], empIds: ['1010'] }],
    },
  );

  assert.match(capturedSql, /FROM dbo\.WFCoupon cp WITH \(NOLOCK\)/);
  assert.match(capturedSql, /LEFT JOIN wf\.SalesOrderExt ext WITH \(NOLOCK\) ON ext\.SOID = CONVERT\(VARCHAR\(50\), hd\.SOID\)/);
  assert.doesNotMatch(capturedSql, /CONVERT\(VARCHAR\(50\), ext\.SOID\)/);
  assert.match(capturedSql, /FROM dbo\.WFRedemtionDT dt WITH \(NOLOCK\)/);
  assert.match(capturedSql, /FROM dbo\.WFCrCoupon cr WITH \(NOLOCK\)/);
  assert.match(capturedSql, /inv\.Docutype = 109/);
  assert.match(capturedSql, /FROM dbo\.WFClearCouponDT dt WITH \(NOLOCK\)/);
  assert.match(capturedSql, /ISNULL\(hd\.DocuStatus, 'N'\) <> 'C'/);
  assert.match(capturedSql, /ISNULL\(inv\.DocuStatus, 'N'\) <> 'C'/);
  assert.match(capturedSql, /CONVERT\(datetime, @asOfDate, 120\)/);
  assert.match(capturedSql, /TOP \(@limit\)/);
  assert.doesNotMatch(capturedSql, /\b(CONCAT|IIF|TRY_CAST|TRY_CONVERT|FORMAT)\s*\(|\bOFFSET\s+\d+\s+ROWS/i);
  assert.doesNotMatch(capturedSql, /ISNULL\(cp\.RemaQty, 0\) > 0/, 'historical back-date must not filter by current RemaQty');
  assert.equal((capturedSql.match(/cp\.DocuID IN \(SELECT SOID FROM CpAgg\)/g) || []).length, 3, 'scoped historical path must constrain RedAgg/CrAgg/ClAgg to CpAgg');

  assert.equal(capturedInputs.asOfDate.value, '2026-11-30');
  assert.equal(capturedInputs.custFilter.value, 'CUST01');
  assert.equal(capturedInputs.goodFilter.value, 'GOOD01');
  assert.equal(capturedInputs.salesFilter.value, 'EMP01');
  assert.equal(capturedInputs.docNoFilter.value, 'I69-');
  assert.equal(capturedInputs.limit.value, 10000);

  assert.equal(result.meta.dateBasis, 'AS_OF_DATE');
  assert.equal(result.meta.filters.asOfDate, '2026-11-30');
  assert.equal(result.meta.filters.docNo, 'I69-');
  assert.equal(result.meta.salespersonName, 'พนักงานตัวอย่าง');
  assert.equal(result.rows.length, 1);
});

test('runRemainDeliveryAsOfReport uses OpenCoupons fast path (RemaQty > 0) for current/default as-of date and full historical scan for back-date', async () => {
  const captured = [];
  const queryFn = async (text, inputs) => {
    captured.push({ text, inputs });
    return { recordset: [] };
  };

  // 1) Default (today) -> fast path via OpenCoupons with RemaQty > 0
  await runRemainDeliveryAsOfReport(
    {},
    {
      queryFn,
      scopes: [{ all: false, userIds: [10], empIds: ['1010'] }],
    },
  );
  const currentSql = captured[0].text;
  assert.match(currentSql, /WITH OpenCoupons AS \(/);
  assert.match(currentSql, /WHERE ISNULL\(cp\.RemaQty, 0\) > 0/);
  assert.match(currentSql, /LEFT JOIN wf\.SalesOrderExt ext WITH \(NOLOCK\) ON ext\.SOID = CONVERT\(VARCHAR\(50\), hd\.SOID\)/);
  assert.doesNotMatch(currentSql, /CONVERT\(VARCHAR\(50\), ext\.SOID\)/);
  assert.equal((currentSql.match(/cp\.CouponID IN \(SELECT CouponID FROM OpenCoupons\)/g) || []).length, 3);
  assert.doesNotMatch(currentSql, /\b(CONCAT|IIF|TRY_CAST|TRY_CONVERT|FORMAT)\s*\(|\bOFFSET\s+\d+\s+ROWS/i);

  // 2) Historical back-date with global scope -> no RemaQty > 0 and no CpAgg semi-join
  await runRemainDeliveryAsOfReport(
    { asOfDate: '2020-06-30' },
    {
      queryFn,
      scopes: [{ all: true }],
    },
  );
  const globalHistSql = captured[1].text;
  assert.doesNotMatch(globalHistSql, /WITH OpenCoupons AS \(/);
  assert.doesNotMatch(globalHistSql, /ISNULL\(cp\.RemaQty, 0\) > 0/);
  assert.match(globalHistSql, /LEFT JOIN wf\.SalesOrderExt ext WITH \(NOLOCK\) ON ext\.SOID = CONVERT\(VARCHAR\(50\), hd\.SOID\)/);
  assert.doesNotMatch(globalHistSql, /cp\.DocuID IN \(SELECT SOID FROM CpAgg\)/);
});

test('applyReportFormulas emits OrderAmount, RemainQty, RemainAmount, and SUM totals for remain-delivery-as-of', () => {
  const columns = REPORTS['remain-delivery-as-of'].columns;
  const row = {
    DocuNo: 'I69-04001',
    DocuDate: '2026-11-15',
    CustName: 'ร้านค้าตัวอย่าง',
    GoodName: '16-16-8',
    SalesName: 'พนักงานตัวอย่าง',
    OrderQty: 100,
    PricePerTon: 14000,
    OrderAmount: 1400000,
    ShippedQty: 40,
    ReturnedQty: 10,
    RemainQty: 50,
    RemainAmount: 700000,
  };
  const header = columns.map(c => c.label);
  const dataRow = columns.map(c => row[c.key]);
  const totalRow = columns.map((c, idx) => (idx === 0 ? 'รวมทั้งสิ้น' : c.aggregation === 'sum' ? row[c.key] : ''));
  const ws = XLSX.utils.aoa_to_sheet([header, dataRow, totalRow]);

  applyReportFormulas(ws, { type: 'remain-delivery-as-of', columns, rows: [row] }, 1, 2);

  assert.equal(ws.H2.f, 'ROUND(F2*G2,2)');
  assert.equal(ws.K2.f, 'ROUND(F2-I2-J2,3)');
  assert.equal(ws.L2.f, 'ROUND(K2*G2,2)');
  assert.equal(ws.F3.f, 'SUM(F2:F2)');
  assert.equal(ws.K3.f, 'SUM(K2:K2)');
  assert.equal(ws.L3.f, 'SUM(L2:L2)');
});
