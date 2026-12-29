'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const XLSX = require('xlsx');
const h = require('./helpers/route-harness.cjs');

let currentRole = 'ADMIN';
let expensesRows = [];
let auditEvents = [];
let capturedSql = [];
let policyRows = [{ Id: 1, CaseType: 'CREDIT_OVERRIDE', RequiredRole: 'MANAGER', IsActive: 1 }];

const mockWindow = async () => ({
  businessDate: '2026-01-01',
  utcInstant: '2025-12-31T17:00:00.000Z',
});

function buildSampleSalesLines() {
  return [
    {
      SOInvID: 1001, Docutype: 107, ReturnType: null, StockEffc: 'Y',
      BillDiscAmnt: 100, SumGoodAmnt: 16000, ListNo: 1,
      ItemCode: '7-16080800BBCAR', GoodName: '16-8-8 เชิงผสม ตรารถเกษตร', UnitName: 'ตัน',
      GoodGroupCode: '7', GoodGroupName: 'ปุ๋ยสูตร บรรจุกระสอบ',
      GoodCateCode: 'C1', GoodCateName: 'ปุ๋ยผสม',
      CustCode: 'C001', CustName: 'บจก. เกษตรดี',
      EmpCode: 'E01', SalesName: 'สมชาย ขายดี',
      GoodQty2: 10, LineGross: 10000, GoodDiscAmnt: 200,
    },
    {
      SOInvID: 1001, Docutype: 107, ReturnType: null, StockEffc: 'Y',
      BillDiscAmnt: 100, SumGoodAmnt: 16000, ListNo: 2,
      ItemCode: '9-4600000600CAR', GoodName: '46-0-0 โฟม ตรารถเกษตร', UnitName: 'ตัน',
      GoodGroupCode: '9', GoodGroupName: 'แม่ปุ๋ย บรรจุกระสอบ',
      GoodCateCode: 'C2', GoodCateName: 'แม่ปุ๋ย',
      CustCode: 'C001', CustName: 'บจก. เกษตรดี',
      EmpCode: 'E01', SalesName: 'สมชาย ขายดี',
      GoodQty2: 5, LineGross: 6000, GoodDiscAmnt: 0,
    },
    {
      SOInvID: 1002, Docutype: 109, ReturnType: 'G', StockEffc: 'Y',
      BillDiscAmnt: 0, SumGoodAmnt: 2000, ListNo: 1,
      ItemCode: '7-16080800BBCAR', GoodName: '16-8-8 เชิงผสม ตรารถเกษตร', UnitName: 'ตัน',
      GoodGroupCode: '7', GoodGroupName: 'ปุ๋ยสูตร บรรจุกระสอบ',
      GoodCateCode: 'C1', GoodCateName: 'ปุ๋ยผสม',
      CustCode: 'C001', CustName: 'บจก. เกษตรดี',
      EmpCode: 'E01', SalesName: 'สมชาย ขายดี',
      GoodQty2: 2, LineGross: 2000, GoodDiscAmnt: 0,
    },
    {
      SOInvID: 1003, Docutype: 110, ReturnType: null, StockEffc: 'N',
      BillDiscAmnt: 0, SumGoodAmnt: 500, ListNo: 1,
      ItemCode: '7-16080800BBCAR', GoodName: '16-8-8 เชิงผสม ตรารถเกษตร', UnitName: 'ตัน',
      GoodGroupCode: '7', GoodGroupName: 'ปุ๋ยสูตร บรรจุกระสอบ',
      GoodCateCode: 'C1', GoodCateName: 'ปุ๋ยผสม',
      CustCode: 'C002', CustName: 'ร้านเกษตรรุ่งเรือง',
      EmpCode: 'E02', SalesName: 'สมหญิง เก่งขาย',
      GoodQty2: 0, LineGross: 500, GoodDiscAmnt: 0,
    },
  ];
}

const db = h.installDbStub(({ kind, text, inputs }) => {
  capturedSql.push({ kind, text, inputs });
  if (text.includes('wf.vUserRole')) {
    return [{ Code: currentRole, BaseRole: currentRole, PermissionCode: null }];
  }
  if (text.includes('wf.ApprovalPolicy')) {
    if (text.includes('INSERT INTO wf.ApprovalPolicy')) return [{ Id: 99 }];
    if (text.includes('UPDATE wf.ApprovalPolicy SET')) return { rowsAffected: [1] };
    return policyRows;
  }
  if (text.includes('INSERT INTO wf.ChangeEvent')) {
    auditEvents.push(inputs);
    return [{ EventId: auditEvents.length }];
  }
  if (text.includes('FROM dbo.SOInvHD h WITH (NOLOCK)')) {
    return buildSampleSalesLines();
  }
  if (text.includes('FROM dbo.ICStockDetail s WITH (NOLOCK)') && text.includes('ICCostDetail')) {
    return [
      { SOInvID: 1001, DocuType: 107, ListNo: 1, PayCost: 7000, ReceCost: 0 },
      { SOInvID: 1001, DocuType: 107, ListNo: 2, PayCost: 4800, ReceCost: 0 },
      { SOInvID: 1002, DocuType: 109, ListNo: 1, PayCost: 0, ReceCost: 1400 },
    ];
  }
  if (text.includes('FROM wf.RebateShipmentAccrual')) {
    return [
      { SOInvID: 1001, ListNo: 1, PriceDiffAmt: 300 },
    ];
  }
  if (text.includes('FROM wf.ProfitReportExpense WITH')) {
    if (inputs.yr != null && inputs.mo != null) {
      return expensesRows.filter(r => r.PeriodYear === inputs.yr && r.PeriodMonth === inputs.mo);
    }
    return expensesRows;
  }
  if (text.includes('FROM dbo.GLDT d WITH (NOLOCK)')) {
    return [{
      PeriodYear: 2026,
      PeriodMonth: 12,
      GlSellingAll: 5000,
      GlSellingExclRebate: 4000,
      GlRebate536201: 1000,
      GlAdmin: 2000,
      GlOther55: 300,
      GlFinance56: 700,
    }];
  }
  if (text.includes('WHERE s.DocuType = 705 AND s.StockFlag = 1')) {
    return [{ PeriodYear: 2026, PeriodMonth: 12, BaggedTons: 100, AllTons: 120 }];
  }
  if (text.includes('INSERT INTO wf.ProfitReportExpense') || text.includes('UPDATE wf.ProfitReportExpense')) {
    const row = {
      Id: expensesRows.length + 1,
      PeriodYear: inputs.yr,
      PeriodMonth: inputs.mo,
      SellingExpenseAmt: inputs.selling,
      AdminExpenseAmt: inputs.admin,
      OtherExpenseAmt: inputs.other,
      ExpenseSource: inputs.expSrc,
      ExcludeRebateGl: Boolean(inputs.exclReb),
      IncludeFinanceCostGl: Boolean(inputs.inclFin),
      ProducedTonsSource: inputs.src,
      ProducedTonsManual: inputs.manualTons,
      Note: inputs.note,
    };
    const idx = expensesRows.findIndex(r => r.PeriodYear === inputs.yr && r.PeriodMonth === inputs.mo);
    if (idx >= 0) expensesRows[idx] = { ...expensesRows[idx], ...row, Id: expensesRows[idx].Id };
    else expensesRows.push(row);
    return { rowsAffected: [1] };
  }
  if (text.includes('SELECT * FROM wf.ProfitReportExpense')) {
    if (inputs.yr != null && inputs.mo != null) {
      return expensesRows.filter(r => r.PeriodYear === inputs.yr && r.PeriodMonth === inputs.mo);
    }
    return expensesRows;
  }
  if (text.includes('FROM dbo.EMInve')) return [{ code: 'FG', name: 'โกดังบางไทร' }];
  if (text.includes('FROM dbo.EMGoodGroup')) return [{ code: '7', name: 'ปุ๋ยสูตร บรรจุกระสอบ' }, { code: '9', name: 'แม่ปุ๋ย บรรจุกระสอบ' }];
  if (text.includes('FROM wf.ReportTemplateAssignment a')) {
    return [{ TemplateId: 9, TemplateCode: 'TPL_PROFIT_ANALYSIS', TemplateVersion: 1, Orientation: 'landscape', PaperSize: 'A4', HeaderId: 1, CompanyNameTh: 'บริษัท เวิลด์ เฟอท จำกัด' }];
  }
  return [];
}, { activeUserIds: [1, 2, 3, 4] });

// Ensure policy.js and request-context work smoothly under mock user
const productProfit = require('../services/product-profit-report');
const { buildProfitAnalysisWorkbook } = require('../services/product-profit-workbook');
const caps = require('../services/role-capabilities');

const app = express();
app.use(express.json());
app.use('/api/reports', require('../routes/reports'));
app.use('/api/policy', require('../routes/policy'));

let server;
let base;

test.before(async () => {
  server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => new Promise(resolve => server.close(resolve)));

test.beforeEach(() => {
  currentRole = 'ADMIN';
  capturedSql = [];
  auditEvents = [];
  expensesRows = [
    {
      PeriodYear: 2026,
      PeriodMonth: 12,
      SellingExpenseAmt: 1000,
      AdminExpenseAmt: 500,
      OtherExpenseAmt: 200,
      ProducedTonsSource: 'AUTO_705_BAGGED',
      ProducedTonsManual: null,
    },
  ];
});

test('Product Profit Service computes exact WinSpeed GP, App-So PriceDiff & 705-allocated expenses, and recomputes percentages on totals', async () => {
  const res = await productProfit.run(
    {
      from: '2026-12-01',
      to: '2026-12-31',
      reportOption: 'good_group',
      tradeDiscount: 'exclude',
      stockEffect: 'all',
      refOriginalInv: 'all',
    },
    { readGlobalDataWindow: mockWindow, queryFn: async (t) => ({ recordset: buildSampleQueryFn(t) }) }
  );

  // Let's also verify directly using db.stub.wfQuery through buildSampleQueryFn:
  function buildSampleQueryFn(text) {
    if (text.includes('FROM dbo.SOInvHD h WITH (NOLOCK)')) return buildSampleSalesLines();
    if (text.includes('ICCostDetail')) return [
      { SOInvID: 1001, DocuType: 107, ListNo: 1, PayCost: 7000, ReceCost: 0 },
      { SOInvID: 1001, DocuType: 107, ListNo: 2, PayCost: 4800, ReceCost: 0 },
      { SOInvID: 1002, DocuType: 109, ListNo: 1, PayCost: 0, ReceCost: 1400 },
    ];
    if (text.includes('wf.RebateShipmentAccrual')) return [{ SOInvID: 1001, ListNo: 1, PriceDiffAmt: 300 }];
    if (text.includes('wf.ProfitReportExpense')) return expensesRows;
    if (text.includes('DocuType = 705')) return [{ PeriodYear: 2026, PeriodMonth: 12, BaggedTons: 100, AllTons: 120 }];
    return [];
  }

  assert.equal(res.rows.length, 2);
  // Group 7 item: 7-16080800BBCAR
  // SaleQty=10, AddQty=0, ReturnQty=2 => NetQty=8
  // SaleAmt=10000, AddAmt=500, ReturnAmt=2000 => NetAmt=8500
  // TotalCost = 7000 - 1400 = 5600
  // GrossProfit = 8500 - 5600 = 2900 => 2900/8500*100 = 34.12%
  // PriceDiffAmt = 300
  // Produced tons = 100 (AUTO_705_BAGGED) -> Selling=10/t, Admin=5/t, Other=2/t => 8*10=80, 8*5=40, 8*2=16
  // NetProfit = 2900 - 300 - 80 - 40 - 16 = 2464 => 2464/8500*100 = 28.99%
  const r7 = res.rows.find(r => r.ItemCode === '7-16080800BBCAR');
  assert.equal(r7.NetQty, 8);
  assert.equal(r7.NetAmt, 8500);
  assert.equal(r7.TotalCost, 5600);
  assert.equal(r7.GrossProfit, 2900);
  assert.equal(r7.GrossProfitPct, 34.12);
  assert.equal(r7.PriceDiffAmt, 300);
  assert.equal(r7.SellingExpenseAmt, 80);
  assert.equal(r7.AdminExpenseAmt, 40);
  assert.equal(r7.OtherExpenseAmt, 16);
  assert.equal(r7.NetProfit, 2464);
  assert.equal(r7.NetProfitPct, 28.99);

  // Grand Total recomputes % across groups rather than summing percentages
  const gt = res.meta.grandTotal.totals;
  // Total NetQty = 8 + 5 = 13, NetAmt = 8500 + 6000 = 14500, TotalCost = 5600 + 4800 = 10400, GrossProfit = 4100
  assert.equal(gt.NetQty, 13);
  assert.equal(gt.NetAmt, 14500);
  assert.equal(gt.GrossProfit, 4100);
  assert.equal(gt.GrossProfitPct, 28.28);
  assert.equal(gt.SellingExpenseAmt, 130);
  assert.equal(gt.AdminExpenseAmt, 65);
  assert.equal(gt.OtherExpenseAmt, 26);
  assert.equal(gt.NetProfit, 3579);
  assert.equal(gt.NetProfitPct, 24.68);
});

test('Product Profit Service supports all 7 Report Options, trade discount allocation, and MANUAL/AUTO_705_ALL tons source', async () => {
  const qFn = async (text) => {
    if (text.includes('FROM dbo.SOInvHD h WITH (NOLOCK)')) return { recordset: buildSampleSalesLines() };
    if (text.includes('ICCostDetail')) return { recordset: [
      { SOInvID: 1001, DocuType: 107, ListNo: 1, PayCost: 7000, ReceCost: 0 },
      { SOInvID: 1001, DocuType: 107, ListNo: 2, PayCost: 4800, ReceCost: 0 },
      { SOInvID: 1002, DocuType: 109, ListNo: 1, PayCost: 0, ReceCost: 1400 },
    ] };
    if (text.includes('wf.RebateShipmentAccrual')) return { recordset: [] };
    if (text.includes('wf.ProfitReportExpense')) return { recordset: [{ PeriodYear: 2026, PeriodMonth: 12, SellingExpenseAmt: 1200, AdminExpenseAmt: 600, OtherExpenseAmt: 0, ProducedTonsSource: 'AUTO_705_ALL', ProducedTonsManual: null }] };
    if (text.includes('DocuType = 705')) return { recordset: [{ PeriodYear: 2026, PeriodMonth: 12, BaggedTons: 100, AllTons: 120 }] };
    return { recordset: [] };
  };

  for (const opt of ['good_code', 'cust_code', 'cust_group', 'emp_code', 'emp_cust', 'good_group', 'good_cate']) {
    const res = await productProfit.run(
      { from: '2026-12-01', to: '2026-12-31', reportOption: opt, tradeDiscount: 'include' },
      { readGlobalDataWindow: mockWindow, queryFn: qFn }
    );
    assert.ok(res.rows.length >= 2, `Expected grouped rows for ${opt}`);
    assert.ok(res.meta.groups.length >= 1, `Expected group summaries for ${opt}`);
    // Trade discount included: 10000 - 200 (GoodDisc) - 62.50 (proportional BillDisc) + 6000 - 37.50 - 2000 + 500 = 14200
    assert.equal(res.meta.grandTotal.totals.NetAmt, 14200);
    // AUTO_705_ALL = 120t => Selling rate = 1200/120 = 10/t, Admin rate = 600/120 = 5/t => NetQty 13 * 10 = 130
    assert.equal(res.meta.profitExpenseSummary.totalProducedTons, 120);
    assert.equal(res.meta.grandTotal.totals.SellingExpenseAmt, 130);
  }
});

test('Reports Routes enforce RBAC, expose product-profit-analysis, export XLSX with formulas, and log ChangeEvent on expense save', async () => {
  // SALES denied on report, options, and expenses
  currentRole = 'SALES';
  const salesToken = h.token({ sub: 2, role: 'SALES' });
  for (const p of ['/api/reports/product-profit-analysis', '/api/reports/product-profit-analysis/options', '/api/reports/product-profit-analysis/expenses']) {
    const r = await fetch(base + p, { headers: { authorization: `Bearer ${salesToken}` } });
    assert.equal(r.status, 403, `SALES must be denied on ${p}`);
  }

  // ACCOUNTING allowed to query report, options, export XLSX, and save expenses with audit
  currentRole = 'ACCOUNTING';
  const accToken = h.token({ sub: 3, role: 'ACCOUNTING' });

  const repRes = await fetch(base + '/api/reports/product-profit-analysis?from=2026-12-01&to=2026-12-31', {
    headers: { authorization: `Bearer ${accToken}` },
  });
  assert.equal(repRes.status, 200);
  const repJson = await repRes.json();
  assert.equal(repJson.type, 'product-profit-analysis');
  assert.ok(repJson.rows.length >= 1);

  const saveExp = await fetch(base + '/api/reports/product-profit-analysis/expenses', {
    method: 'PUT',
    headers: { authorization: `Bearer ${accToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      periodYear: 2026,
      periodMonth: 12,
      sellingExpenseAmt: 25000,
      adminExpenseAmt: 12000,
      otherExpenseAmt: 3000,
      producedTonsSource: 'MANUAL',
      producedTonsManual: 200,
      note: 'งบค่าใช้จ่าย ธ.ค. 69',
    }),
  });
  assert.equal(saveExp.status, 200);
  assert.equal(auditEvents.length, 1);
  assert.equal(auditEvents[0].entityType, 'PROFIT_REPORT_EXPENSE');
  assert.equal(auditEvents[0].entityId, '2026-12');

  const expRes = await fetch(base + '/api/reports/product-profit-analysis/export?from=2026-12-01&to=2026-12-31', {
    headers: { authorization: `Bearer ${accToken}` },
  });
  assert.equal(expRes.status, 200);
  const wb = XLSX.read(Buffer.from(await expRes.arrayBuffer()), { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  assert.ok(Array.isArray(ws['!merges']) && ws['!merges'].length >= 4, 'Excel must merge 2-tier column groups');
  const sheetRows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null });
  assert.ok(sheetRows.some(r => r[0] && String(r[0]).startsWith('รวม ')), 'Must contain group subtotal row');
  assert.ok(sheetRows.some(r => r[0] === 'รวมทั้งสิ้น'), 'Must contain grand total row');
  const formulas = Object.values(ws).filter(c => c && typeof c === 'object' && typeof c.f === 'string').map(c => c.f);
  assert.ok(formulas.some(f => f.startsWith('SUM(')), 'Subtotal/Total cells must have live SUM formulas');
  assert.ok(formulas.some(f => f.includes('ROUND((')), 'Percentage cells must have live ROUND formulas');

  // Direct workbook test with >50 groups uses SUMIF cleanly
  const manyGroups = Array.from({ length: 55 }, (_, i) => ({
    id: `G${i}`, key: `G${i}`, code: `G${i}`, name: `Group ${i}`, itemCount: 1,
    totals: { SaleQty: 1, AddQty: 0, ReturnQty: 0, NetQty: 1, SaleAmt: 100, AddAmt: 0, ReturnAmt: 0, NetAmt: 100, TotalCost: 80, GrossProfit: 20, GrossProfitPct: 20, PriceDiffAmt: 0, SellingExpenseAmt: 0, AdminExpenseAmt: 0, OtherExpenseAmt: 0, NetProfit: 20, NetProfitPct: 20 },
  }));
  const manyRows = manyGroups.map((g, i) => ({ ...g.totals, ItemCode: `P${i}`, GoodName: `Item ${i}`, UnitName: 'ตัน', _groupKey: g.key }));
  const largeWb = buildProfitAnalysisWorkbook({ title: 'รายงานทดสอบ', columns: productProfit.columns, rows: manyRows, meta: { groups: manyGroups, grandTotal: { groupCount: 55, itemCount: 55, totals: { SaleQty: 55, AddQty: 0, ReturnQty: 0, NetQty: 55, SaleAmt: 5500, AddAmt: 0, ReturnAmt: 0, NetAmt: 5500, TotalCost: 4400, GrossProfit: 1100, GrossProfitPct: 20, PriceDiffAmt: 0, SellingExpenseAmt: 0, AdminExpenseAmt: 0, OtherExpenseAmt: 0, NetProfit: 1100, NetProfitPct: 20 } } } });
  const largeFormulas = Object.values(largeWb.Sheets[largeWb.SheetNames[0]]).filter(c => c && typeof c === 'object' && typeof c.f === 'string').map(c => c.f);
  assert.ok(largeFormulas.some(f => f.startsWith('SUMIF(')), 'Large multi-group Grand Total uses SUMIF');

  // Verify globalStartDate enforced in query
  assert.ok(capturedSql.some(s => s.text.includes('@globalStartDate') && s.inputs.globalStartDate));
});

test('Approval Policy consolidation removes standalone policy menu and uses policy.manage capability', async () => {
  assert.equal('policy' in caps.MENUS, false, 'MENUS must no longer contain standalone policy menu');
  assert.deepEqual(caps.ACTIONS['policy.manage'], ['MANAGER', 'C_LEVEL', 'ADMIN']);

  currentRole = 'SALES';
  const denied = await fetch(base + '/api/policy', {
    method: 'POST',
    headers: { authorization: `Bearer ${h.token({ sub: 2, role: 'SALES' })}`, 'content-type': 'application/json' },
    body: JSON.stringify({ caseType: 'CREDIT_OVERRIDE', requiredRole: 'MANAGER' }),
  });
  assert.equal(denied.status, 403);

  currentRole = 'MANAGER';
  const allowed = await fetch(base + '/api/policy', {
    method: 'POST',
    headers: { authorization: `Bearer ${h.token({ sub: 4, role: 'MANAGER' })}`, 'content-type': 'application/json' },
    body: JSON.stringify({ caseType: 'CREDIT_OVERRIDE', requiredRole: 'MANAGER' }),
  });
  assert.equal(allowed.status, 200);
});

test('Migration 303 up and down scripts exist and contain zero SQL 2012+ / unsafe dbo mutations', () => {
  const upSql = fs.readFileSync(
    path.join(__dirname, '..', 'migrations', '303_product_profit_report_and_policy_consolidation.sql'),
    'utf8'
  );
  const downSql = fs.readFileSync(
    path.join(__dirname, '..', 'migrations', 'down', '303_product_profit_report_and_policy_consolidation.down.sql'),
    'utf8'
  );
  for (const sqlText of [upSql, downSql]) {
    assert.doesNotMatch(sqlText, /\b(TRY_CAST|TRY_CONVERT|STRING_AGG|FORMAT|IIF|CONCAT)\s*\(/i);
    assert.doesNotMatch(sqlText, /\bDROP\s+TABLE\s+IF\s+EXISTS\b/i);
    assert.doesNotMatch(sqlText, /\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE)\s+(?:INTO\s+)?dbo\./i);
  }
  assert.match(upSql, /wf\.ProfitReportExpense/);
  assert.match(upSql, /TPL_PROFIT_ANALYSIS/);
  assert.match(upSql, /policy\.manage/);
  assert.match(downSql, /wf\.RolePermissionGrant303/);
});

test('App-So MANUAL-only expense calculation ignores live GL auto-override while preserving read-only GL reference', async () => {
  const glSample = [{
    PeriodYear: 2026,
    PeriodMonth: 12,
    GlSellingAll: 5000,
    GlSellingExclRebate: 4000,
    GlRebate536201: 1000,
    GlAdmin: 2000,
    GlOther55: 300,
    GlFinance56: 700,
  }];

  const mkQuery = (expRows) => async (text) => {
    if (text.includes('FROM dbo.SOInvHD h WITH (NOLOCK)')) return { recordset: buildSampleSalesLines() };
    if (text.includes('ICCostDetail')) return { recordset: [
      { SOInvID: 1001, DocuType: 107, ListNo: 1, PayCost: 7000, ReceCost: 0 },
      { SOInvID: 1001, DocuType: 107, ListNo: 2, PayCost: 4800, ReceCost: 0 },
      { SOInvID: 1002, DocuType: 109, ListNo: 1, PayCost: 0, ReceCost: 1400 },
    ] };
    if (text.includes('wf.RebateShipmentAccrual')) return { recordset: [] };
    if (text.includes('FROM dbo.GLDT')) return { recordset: glSample };
    if (text.includes('wf.ProfitReportExpense')) return { recordset: expRows };
    if (text.includes('DocuType = 705')) return { recordset: [{ PeriodYear: 2026, PeriodMonth: 12, BaggedTons: 100, AllTons: 100 }] };
    return { recordset: [] };
  };

  // No saved row => App-So manual amounts default to 0 (no auto GL substitution), while GL reference fields remain populated
  const emptySaved = await productProfit.run(
    { from: '2026-12-01', to: '2026-12-31' },
    { readGlobalDataWindow: mockWindow, queryFn: mkQuery([]) }
  );
  assert.equal(emptySaved.meta.profitExpenseSummary.expenseSyncMode, 'MANUAL');
  assert.equal(emptySaved.meta.profitExpenseSummary.totalSellingExpense, 0);
  assert.equal(emptySaved.meta.profitExpenseSummary.totalAdminExpense, 0);
  assert.equal(emptySaved.meta.profitExpenseSummary.totalOtherExpense, 0);
  assert.equal(emptySaved.meta.profitExpenseSummary.months[0].isSaved, false);
  assert.equal(emptySaved.meta.profitExpenseSummary.months[0].glSellingEffective, 4000);
  assert.equal(emptySaved.meta.profitExpenseSummary.months[0].glAdminEffective, 2000);
  assert.equal(emptySaved.meta.profitExpenseSummary.months[0].glOtherEffective, 1000);

  // Legacy row with ExpenseSource = 'AUTO_GL' and 0 amounts => still treated as App-So MANUAL (uses saved amounts, not live GL)
  const legacyAutoRow = await productProfit.run(
    { from: '2026-12-01', to: '2026-12-31' },
    {
      readGlobalDataWindow: mockWindow,
      queryFn: mkQuery([{
        PeriodYear: 2026,
        PeriodMonth: 12,
        SellingExpenseAmt: 0,
        AdminExpenseAmt: 0,
        OtherExpenseAmt: 0,
        ExpenseSource: 'AUTO_GL',
        ExcludeRebateGl: false,
        IncludeFinanceCostGl: false,
        ProducedTonsSource: 'AUTO_705_BAGGED',
        ProducedTonsManual: null,
      }]),
    }
  );
  assert.equal(legacyAutoRow.meta.profitExpenseSummary.expenseSyncMode, 'MANUAL');
  assert.equal(legacyAutoRow.meta.profitExpenseSummary.months[0].expenseSource, 'MANUAL');
  assert.equal(legacyAutoRow.meta.profitExpenseSummary.months[0].isSaved, false);
  assert.equal(legacyAutoRow.meta.profitExpenseSummary.totalSellingExpense, 0);
  assert.equal(legacyAutoRow.meta.profitExpenseSummary.totalAdminExpense, 0);
  assert.equal(legacyAutoRow.meta.profitExpenseSummary.totalOtherExpense, 0);
  assert.equal(legacyAutoRow.meta.profitExpenseSummary.months[0].glSellingEffective, 5000);
  assert.equal(legacyAutoRow.meta.profitExpenseSummary.months[0].glOtherEffective, 300);

  // Saved manual values apply directly (including saved all-zero MANUAL row) while preserving read-only GL effective fields for variance UI
  const manualRes = await productProfit.run(
    { from: '2026-12-01', to: '2026-12-31' },
    {
      readGlobalDataWindow: mockWindow,
      queryFn: mkQuery([{
        PeriodYear: 2026,
        PeriodMonth: 12,
        SellingExpenseAmt: 9000,
        AdminExpenseAmt: 3500,
        OtherExpenseAmt: 500,
        ExpenseSource: 'MANUAL',
        ExcludeRebateGl: true,
        IncludeFinanceCostGl: true,
        ProducedTonsSource: 'AUTO_705_BAGGED',
        ProducedTonsManual: null,
      }]),
    }
  );
  assert.equal(manualRes.meta.profitExpenseSummary.expenseSyncMode, 'MANUAL');
  assert.equal(manualRes.meta.profitExpenseSummary.months[0].isSaved, true);
  assert.equal(manualRes.meta.profitExpenseSummary.totalSellingExpense, 9000);
  assert.equal(manualRes.meta.profitExpenseSummary.totalAdminExpense, 3500);
  assert.equal(manualRes.meta.profitExpenseSummary.totalOtherExpense, 500);
  assert.equal(manualRes.meta.profitExpenseSummary.months[0].glSellingEffective, 4000);
  assert.equal(manualRes.meta.profitExpenseSummary.months[0].glAdminEffective, 2000);
  assert.equal(manualRes.meta.profitExpenseSummary.months[0].glOtherEffective, 1000);

  const zeroManualRes = await productProfit.run(
    { from: '2026-12-01', to: '2026-12-31' },
    {
      readGlobalDataWindow: mockWindow,
      queryFn: mkQuery([{
        PeriodYear: 2026,
        PeriodMonth: 12,
        SellingExpenseAmt: 0,
        AdminExpenseAmt: 0,
        OtherExpenseAmt: 0,
        ExpenseSource: 'MANUAL',
        ExcludeRebateGl: true,
        IncludeFinanceCostGl: true,
        ProducedTonsSource: 'AUTO_705_BAGGED',
        ProducedTonsManual: null,
      }]),
    }
  );
  assert.equal(zeroManualRes.meta.profitExpenseSummary.months[0].isSaved, true);
});

test('GL read-only fetch, atomic batch save, coerced MANUAL persistence, and Migration 304 safety', async () => {
  // Verify Manual Get WinSpeed GL endpoints (read-only) + RBAC
  currentRole = 'SALES';
  const salesToken = h.token({ sub: 2, role: 'SALES' });
  const deniedGl = await fetch(base + '/api/reports/product-profit-analysis/expenses/gl?year=2026&month=12', {
    headers: { authorization: `Bearer ${salesToken}` },
  });
  assert.equal(deniedGl.status, 403);

  const deniedBatch = await fetch(base + '/api/reports/product-profit-analysis/expenses/batch', {
    method: 'PUT',
    headers: { authorization: `Bearer ${salesToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ periodYear: 2026, months: [{ periodMonth: 1, sellingExpenseAmt: 100 }] }),
  });
  assert.equal(deniedBatch.status, 403);

  currentRole = 'ACCOUNTING';
  const accToken = h.token({ sub: 3, role: 'ACCOUNTING' });

  // Single-month read-only GL fetch
  capturedSql.length = 0;
  const glSingle = await fetch(base + '/api/reports/product-profit-analysis/expenses/gl?year=2026&month=12', {
    headers: { authorization: `Bearer ${accToken}` },
  });
  assert.equal(glSingle.status, 200);
  const glSingleJson = await glSingle.json();
  assert.equal(glSingleJson.year, 2026);
  assert.equal(glSingleJson.month, 12);
  assert.equal(glSingleJson.months.length, 1);
  assert.equal(glSingleJson.months[0].glSellingAll, 5000);
  assert.equal(glSingleJson.months[0].glSellingExclRebate, 4000);
  assert.equal(glSingleJson.months[0].glAdmin, 2000);
  assert.equal(glSingleJson.months[0].glOther55, 300);
  assert.equal(glSingleJson.months[0].glFinance56, 700);

  // Full-year read-only GL fetch returns 12 months
  const glYear = await fetch(base + '/api/reports/product-profit-analysis/expenses/gl?year=2026', {
    headers: { authorization: `Bearer ${accToken}` },
  });
  assert.equal(glYear.status, 200);
  const glYearJson = await glYear.json();
  assert.equal(glYearJson.month, null);
  assert.equal(glYearJson.months.length, 12);
  assert.ok(!capturedSql.some(s => /\b(INSERT|UPDATE|DELETE)\s+(?:INTO\s+)?dbo\./i.test(s.text)), 'Must never write to WinSpeed dbo.*');

  // Legacy single-month PUT coerces AUTO_GL -> MANUAL cleanly
  capturedSql.length = 0;
  const saveLegacy = await fetch(base + '/api/reports/product-profit-analysis/expenses', {
    method: 'PUT',
    headers: { authorization: `Bearer ${accToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      periodYear: 2026,
      periodMonth: 11,
      sellingExpenseAmt: 4000,
      adminExpenseAmt: 2000,
      otherExpenseAmt: 1000,
      expenseSource: 'AUTO_GL',
      excludeRebateGl: false,
      includeFinanceCostGl: true,
      producedTonsSource: 'AUTO_705_BAGGED',
      note: 'ดึง GL มาตั้งต้นใน App-So',
    }),
  });
  assert.equal(saveLegacy.status, 200);
  const insertOrUpdate = capturedSql.find(s => s.text.includes('wf.ProfitReportExpense') && (s.text.includes('INSERT') || s.text.includes('UPDATE')));
  assert.ok(insertOrUpdate, 'Expected INSERT/UPDATE on wf.ProfitReportExpense');
  assert.equal(insertOrUpdate.inputs.expSrc, 'MANUAL');
  assert.equal(insertOrUpdate.inputs.exclReb, 0);
  assert.equal(insertOrUpdate.inputs.inclFin, 1);

  // Reject duplicate months in batch save
  const dupBatch = await fetch(base + '/api/reports/product-profit-analysis/expenses/batch', {
    method: 'PUT',
    headers: { authorization: `Bearer ${accToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      periodYear: 2026,
      months: [
        { periodMonth: 1, sellingExpenseAmt: 100, adminExpenseAmt: 200, otherExpenseAmt: 50, producedTonsSource: 'AUTO_705_BAGGED' },
        { periodMonth: 1, sellingExpenseAmt: 150, adminExpenseAmt: 200, otherExpenseAmt: 50, producedTonsSource: 'AUTO_705_BAGGED' },
      ],
    }),
  });
  assert.equal(dupBatch.status, 400);

  // Atomic batch save persists multiple months with ExpenseSource='MANUAL' + ChangeEvent audit
  auditEvents.length = 0;
  capturedSql.length = 0;
  const batchRes = await fetch(base + '/api/reports/product-profit-analysis/expenses/batch', {
    method: 'PUT',
    headers: { authorization: `Bearer ${accToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      periodYear: 2026,
      months: [
        { periodMonth: 1, sellingExpenseAmt: 1000, adminExpenseAmt: 500, otherExpenseAmt: 100, excludeRebateGl: true, includeFinanceCostGl: true, producedTonsSource: 'AUTO_705_BAGGED', note: 'ม.ค.' },
        { periodMonth: 2, sellingExpenseAmt: 2500, adminExpenseAmt: 800, otherExpenseAmt: 250, excludeRebateGl: false, includeFinanceCostGl: false, producedTonsSource: 'AUTO_705_ALL', note: 'ก.พ.' },
      ],
    }),
  });
  assert.equal(batchRes.status, 200);
  const batchJson = await batchRes.json();
  assert.equal(batchJson.ok, true);
  assert.equal(batchJson.savedCount, 2);
  assert.equal(auditEvents.length, 2);
  assert.equal(auditEvents[0].entityId, '2026-01');
  assert.equal(auditEvents[1].entityId, '2026-02');
  const batchWrites = capturedSql.filter(s => s.text.includes('wf.ProfitReportExpense') && (s.text.includes('INSERT') || s.text.includes('UPDATE')));
  assert.equal(batchWrites.length, 2);
  assert.ok(batchWrites.every(w => w.inputs.expSrc === 'MANUAL'));
  assert.ok(!capturedSql.some(s => /\b(INSERT|UPDATE|DELETE)\s+(?:INTO\s+)?dbo\./i.test(s.text)), 'Batch save must never write to WinSpeed dbo.*');

  const upSql304 = fs.readFileSync(
    path.join(__dirname, '..', 'migrations', '304_profit_report_gl_sync_columns.sql'),
    'utf8'
  );
  const downSql304 = fs.readFileSync(
    path.join(__dirname, '..', 'migrations', 'down', '304_profit_report_gl_sync_columns.down.sql'),
    'utf8'
  );
  for (const sqlText of [upSql304, downSql304]) {
    assert.doesNotMatch(sqlText, /\b(TRY_CAST|TRY_CONVERT|STRING_AGG|FORMAT|IIF|CONCAT)\s*\(/i);
    assert.doesNotMatch(sqlText, /\bDROP\s+TABLE\s+IF\s+EXISTS\b/i);
    assert.doesNotMatch(sqlText, /\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE)\s+(?:INTO\s+)?dbo\./i);
  }
  assert.match(upSql304, /ExpenseSource/);
  assert.match(upSql304, /ExcludeRebateGl/);
  assert.match(upSql304, /IncludeFinanceCostGl/);
  assert.match(downSql304, /DROP CONSTRAINT CK_ProfitReportExpense_ExpSrc/);
});

test('Product Profit Report does not deduct ReturnQty for price-only CN (ReturnType=G, StockEffc=N)', async () => {
  const lines = [
    ...buildSampleSalesLines(),
    {
      SOInvID: 1004, Docutype: 109, ReturnType: 'G', StockEffc: 'N',
      BillDiscAmnt: 0, SumGoodAmnt: 500, ListNo: 1,
      ItemCode: '7-16080800BBCAR', GoodName: '16-8-8 เชิงผสม ตรารถเกษตร', UnitName: 'ตัน',
      GoodGroupCode: '7', GoodGroupName: 'ปุ๋ยสูตร บรรจุกระสอบ',
      GoodCateCode: 'C1', GoodCateName: 'ปุ๋ยผสม',
      CustCode: 'C001', CustName: 'บจก. เกษตรดี',
      EmpCode: 'E01', SalesName: 'สมชาย ขายดี',
      GoodQty2: 5, LineGross: 500, GoodDiscAmnt: 0,
    },
  ];
  const res = await productProfit.run(
    { from: '2026-12-01', to: '2026-12-31', reportOption: 'good_group', tradeDiscount: 'exclude', stockEffect: 'all', refOriginalInv: 'all' },
    {
      readGlobalDataWindow: mockWindow,
      queryFn: async (text) => {
        if (text.includes('FROM dbo.SOInvHD h WITH (NOLOCK)')) return { recordset: lines };
        if (text.includes('ICCostDetail')) return { recordset: [
          { SOInvID: 1001, DocuType: 107, ListNo: 1, PayCost: 7000, ReceCost: 0 },
          { SOInvID: 1002, DocuType: 109, ListNo: 1, PayCost: 0, ReceCost: 1400 },
        ] };
        if (text.includes('wf.RebateShipmentAccrual')) return { recordset: [] };
        if (text.includes('wf.ProfitReportExpense')) return { recordset: expensesRows };
        if (text.includes('DocuType = 705')) return { recordset: [{ PeriodYear: 2026, PeriodMonth: 12, BaggedTons: 100, AllTons: 120 }] };
        return { recordset: [] };
      },
    }
  );
  const r7 = res.rows.find(r => r.ItemCode === '7-16080800BBCAR');
  // 10 (107) - 2 (109 StockEffc='Y') = 8 tons; price CN (SOInvID 1004, StockEffc='N', 5t, 500) reduces ReturnAmt by 500 ONLY
  assert.equal(r7.ReturnQty, 2);
  assert.equal(r7.NetQty, 8);
  assert.equal(r7.ReturnAmt, 2500);
  assert.equal(r7.NetAmt, 8000);
});
