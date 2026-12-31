'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');

const {
  runUnifiedSalesReport,
  parseDateRange,
  computeTargetForRange,
  buildOrgHierarchyIndex,
  resolveViewerSalesScope,
  assembleUnifiedSalesReport,
  UNASSIGNED_SALES_NOTE,
} = require('../services/unified-sales-report');
const {
  applyReportFormulas,
  buildUnifiedSalesExcelWorkbook,
  UNIFIED_SUMMARY_SHEET_NAME,
  UNIFIED_DETAIL_SHEET_NAME,
} = require('../services/report-excel-formulas');

// Strictly synthetic org positions & users (never real staff names)
const SAMPLE_POSITIONS = [
  { PositionCode: 'EXEC', PositionName: 'กรรมการบริหาร', ReportsTo: null, OrgUnit: 'บริหาร', Tier: 1, DefaultRole: 'C_LEVEL', IsActive: 1 },
  { PositionCode: 'EXEC-SALE', PositionName: 'กรรมการบริหาร ฝ่ายขาย', ReportsTo: null, OrgUnit: 'บริหาร', Tier: 1, DefaultRole: 'C_LEVEL', IsActive: 1 },
  { PositionCode: 'AMD-MKT', PositionName: 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด', ReportsTo: 'EXEC-SALE', OrgUnit: 'ขาย-การตลาด', Tier: 2, DefaultRole: 'MANAGER', IsActive: 1 },
  { PositionCode: 'MGR-ACC', PositionName: 'ผู้จัดการฝ่ายบัญชี', ReportsTo: 'EXEC', OrgUnit: 'บัญชี-การเงิน', Tier: 3, DefaultRole: 'MANAGER', IsActive: 1 },
  { PositionCode: 'SMGR-NCES', PositionName: 'ผู้จัดการอาวุโส เหนือ-กลาง-ออก-ใต้', ReportsTo: 'AMD-MKT', OrgUnit: 'ขาย-การตลาด', Tier: 3, DefaultRole: 'APPROVER', IsActive: 1 },
  { PositionCode: 'SMGR-ISAN', PositionName: 'ผู้จัดการอาวุโส ภาคอีสาน', ReportsTo: 'AMD-MKT', OrgUnit: 'ขาย-การตลาด', Tier: 3, DefaultRole: 'APPROVER', IsActive: 1 },
  { PositionCode: 'DIR-SALE-GOV', PositionName: 'ผู้อำนวยการขาย ราชการและโรงงาน', ReportsTo: 'AMD-MKT', OrgUnit: 'ขาย-การตลาด', Tier: 3, DefaultRole: 'MANAGER', IsActive: 1 },
  { PositionCode: 'SMGR-EXPORT', PositionName: 'ผู้จัดการฝ่ายขายต่างประเทศ (Dynamic Tier 3)', ReportsTo: 'AMD-MKT', OrgUnit: 'ขาย-การตลาด', Tier: 3, DefaultRole: 'MANAGER', IsActive: 1 },
  { PositionCode: 'SALE-NORTH', PositionName: 'พนักงานขายภาคเหนือ', ReportsTo: 'SMGR-NCES', OrgUnit: 'ขาย-การตลาด', Tier: 5, DefaultRole: 'SALES', IsActive: 1 },
  { PositionCode: 'SALE-CENTRAL', PositionName: 'พนักงานขายภาคกลาง', ReportsTo: 'SMGR-NCES', OrgUnit: 'ขาย-การตลาด', Tier: 5, DefaultRole: 'SALES', IsActive: 1 },
  { PositionCode: 'SALE-ISAN-U', PositionName: 'พนักงานขายอีสานบน', ReportsTo: 'SMGR-ISAN', OrgUnit: 'ขาย-การตลาด', Tier: 5, DefaultRole: 'SALES', IsActive: 1 },
  { PositionCode: 'SALE-GOV', PositionName: 'พนักงานขายหน่วยงานราชการ', ReportsTo: 'DIR-SALE-GOV', OrgUnit: 'ขาย-การตลาด', Tier: 5, DefaultRole: 'SALES', IsActive: 1 },
  { PositionCode: 'SALE-EXPORT', PositionName: 'พนักงานขายต่างประเทศ', ReportsTo: 'SMGR-EXPORT', OrgUnit: 'ขาย-การตลาด', Tier: 5, DefaultRole: 'SALES', IsActive: 1 },
  { PositionCode: 'COUNTER-HEAD', PositionName: 'หัวหน้าเคาน์เตอร์เซลล์', ReportsTo: 'AMD-MKT', OrgUnit: 'ขาย-การตลาด', Tier: 4, DefaultRole: 'COUNTER_SALES', IsActive: 1 },
  { PositionCode: 'COUNTER-SALE', PositionName: 'พนักงานเคาน์เตอร์เซลล์', ReportsTo: 'COUNTER-HEAD', OrgUnit: 'ขาย-การตลาด', Tier: 5, DefaultRole: 'COUNTER_SALES', IsActive: 1 },
];

const SAMPLE_USERS = [
  { Id: 1, Username: 'qa_admin', DisplayName: 'QA Admin', EmpId: null, PositionCode: null, Role: 'ADMIN', IsActive: 1 },
  { Id: 2, Username: 'qa_amd', DisplayName: 'QA AMD Marketing', EmpId: '900', PositionCode: 'AMD-MKT', Role: 'MANAGER', IsActive: 1 },
  { Id: 3, Username: 'qa_mgr_acc', DisplayName: 'QA Accounting Mgr', EmpId: null, PositionCode: 'MGR-ACC', Role: 'MANAGER', IsActive: 1 },
  { Id: 10, Username: 'qa_nces_head', DisplayName: 'QA Head NCES', EmpId: '100', PositionCode: 'SMGR-NCES', Role: 'APPROVER', IsActive: 1 },
  { Id: 11, Username: 'qa_north_a', DisplayName: 'QA Rep North A', EmpId: '101', PositionCode: 'SALE-NORTH', Role: 'SALES', IsActive: 1 },
  { Id: 12, Username: 'qa_north_b', DisplayName: 'QA Rep North B', EmpId: '102', PositionCode: 'SALE-NORTH', Role: 'SALES', IsActive: 1 },
  { Id: 13, Username: 'qa_central', DisplayName: 'QA Rep Central', EmpId: '103', PositionCode: 'SALE-CENTRAL', Role: 'SALES', IsActive: 1 },
  { Id: 20, Username: 'qa_isan_head', DisplayName: 'QA Head Isan', EmpId: '200', PositionCode: 'SMGR-ISAN', Role: 'APPROVER', IsActive: 1 },
  { Id: 21, Username: 'qa_isan_u', DisplayName: 'QA Rep Isan Upper', EmpId: '201', PositionCode: 'SALE-ISAN-U', Role: 'SALES', IsActive: 1 },
  { Id: 30, Username: 'qa_gov_head', DisplayName: 'QA Dir Gov', EmpId: '300', PositionCode: 'DIR-SALE-GOV', Role: 'MANAGER', IsActive: 1 },
  { Id: 31, Username: 'qa_gov_rep', DisplayName: 'QA Rep Gov', EmpId: '301', PositionCode: 'SALE-GOV', Role: 'SALES', IsActive: 1 },
  { Id: 40, Username: 'qa_exp_head', DisplayName: 'QA Head Export', EmpId: '400', PositionCode: 'SMGR-EXPORT', Role: 'MANAGER', IsActive: 1 },
  { Id: 41, Username: 'qa_exp_rep', DisplayName: 'QA Rep Export', EmpId: '401', PositionCode: 'SALE-EXPORT', Role: 'SALES', IsActive: 1 },
  { Id: 50, Username: 'qa_cnt_head', DisplayName: 'QA Counter Head', EmpId: '500', PositionCode: 'COUNTER-HEAD', Role: 'COUNTER_SALES', IsActive: 1 },
  { Id: 51, Username: 'qa_cnt_sale', DisplayName: 'QA Counter Staff', EmpId: '501', PositionCode: 'COUNTER-SALE', Role: 'COUNTER_SALES', IsActive: 1 },
];

function roundtrip(wb) {
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  return XLSX.read(buf, { type: 'buffer', cellFormula: true });
}

function findRowByFirstCell(ws, substr) {
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
  for (let r = 0; r < rows.length; r++) {
    if (String(rows[r][0] || '').includes(substr)) return { r, row: rows[r], rows };
  }
  return null;
}

function findRowByCol(ws, colIdx, substr) {
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
  for (let r = 0; r < rows.length; r++) {
    if (String(rows[r][colIdx] || '').includes(substr)) return { r, row: rows[r], rows };
  }
  return null;
}

test('default date range is last 30 calendar days inclusive in Asia/Bangkok timezone', () => {
  // 2026-12-16T20:00:00Z is 2026-12-17 03:00 in Asia/Bangkok
  const now = new Date('2026-12-16T20:00:00Z');
  const range = parseDateRange({}, now);
  assert.equal(range.to, '2026-12-17');
  assert.equal(range.from, '2026-11-18'); // 13 days in Nov + 17 days in Dec = 30 days inclusive

  assert.throws(() => parseDateRange({ from: '2026-12-20', to: '2026-12-10' }, now), /วันเริ่มต้องไม่เกินวันสิ้นสุด/);
  assert.throws(() => parseDateRange({ from: '2026-02-30', to: '2026-03-01' }, now), /วันที่ไม่ถูกต้อง/);
});

test('computeTargetForRange handles exact full-period, pro-rata overlapping-day, partial coverage, and no-target cleanly', () => {
  const novPeriod = { PeriodID: 11, BeginDate: '2026-11-01', EndDate: '2026-11-30' };
  const decPeriod = { PeriodID: 12, BeginDate: '2026-12-01', EndDate: '2026-12-31' };
  const targets = [
    { PeriodID: 11, EmpID: 101, EmpCode: 'E101', EmpName: 'QA Rep North A', TargetAmt: 300000 },
    { PeriodID: 12, EmpID: 101, EmpCode: 'E101', EmpName: 'QA Rep North A', TargetAmt: 310000 },
    { PeriodID: 11, EmpID: 102, EmpCode: 'E102', EmpName: 'QA Rep North B', TargetAmt: 0 },
  ];

  // 1. Exact full single period
  const exactSingle = computeTargetForRange([novPeriod, decPeriod], targets, '2026-11-01', '2026-11-30');
  assert.equal(exactSingle.summary.mode, 'EXACT_PERIOD');
  assert.equal(exactSingle.summary.label, 'เป้างวดเต็ม');
  assert.equal(exactSingle.summary.coveredDays, 30);
  assert.equal(exactSingle.summary.totalDays, 30);
  assert.equal(exactSingle.summary.periodCount, 1);
  assert.equal(exactSingle.byEmp.get('101').proratedAmt, 300000);
  assert.equal(exactSingle.byEmp.get('102').proratedAmt, 0);

  // 2. Exact adjacent multi-period
  const exactMulti = computeTargetForRange([novPeriod, decPeriod], targets, '2026-11-01', '2026-12-31');
  assert.equal(exactMulti.summary.mode, 'EXACT_PERIOD');
  assert.equal(exactMulti.summary.label, 'เป้างวดเต็ม');
  assert.equal(exactMulti.summary.periodCount, 2);
  assert.equal(exactMulti.byEmp.get('101').proratedAmt, 610000);

  // 3. Pro-rata 30-day rolling range spanning Nov 18..30 (13/30) and Dec 1..17 (17/31)
  const proratedFull = computeTargetForRange([novPeriod, decPeriod], targets, '2026-11-18', '2026-12-17');
  assert.equal(proratedFull.summary.mode, 'PRORATED');
  assert.equal(proratedFull.summary.label, 'เป้าเฉลี่ยตามวัน (Pro-rata 30/30 วัน)');
  assert.equal(proratedFull.summary.coveredDays, 30);
  assert.equal(proratedFull.summary.totalDays, 30);
  assert.equal(proratedFull.summary.periodCount, 2);
  // 300000 * 13/30 = 130000, 310000 * 17/31 = 170000 => 300000 exact!
  assert.equal(proratedFull.byEmp.get('101').proratedAmt, 300000);

  // 4. Pro-rata partial coverage (only Nov period exists for 2026-11-18..2026-12-17)
  const proratedPartial = computeTargetForRange([novPeriod], targets, '2026-11-18', '2026-12-17');
  assert.equal(proratedPartial.summary.mode, 'PRORATED');
  assert.equal(proratedPartial.summary.label, 'เป้าเฉลี่ยตามวัน (Pro-rata 13/30 วัน)');
  assert.equal(proratedPartial.byEmp.get('101').proratedAmt, 130000);

  // 5. No overlapping periods
  const noPeriod = computeTargetForRange([], targets, '2026-11-18', '2026-12-17');
  assert.equal(noPeriod.summary.mode, 'NO_TARGET');
  assert.equal(noPeriod.summary.label, 'ยังไม่กำหนดงวดเป้า');
  assert.equal(noPeriod.byEmp.size, 0);

  // 6. Overlapping period exists, but zero target records configured
  const noTargets = computeTargetForRange([novPeriod], [], '2026-11-01', '2026-11-30');
  assert.equal(noTargets.summary.mode, 'NO_TARGET');
  assert.equal(noTargets.summary.label, 'ยังไม่กำหนดงวดเป้า');
});

test('dynamic org-chart grouping and visibility enforce AMD-MKT vs Team Heads vs Leaf Reps vs Dynamic Tier-3 vs X-Org-Branch', () => {
  const orgIndex = buildOrgHierarchyIndex(SAMPLE_POSITIONS, SAMPLE_USERS);

  // Grouping verification
  assert.equal(orgIndex.resolveOrgGroup('SALE-NORTH').groupKey, 'SMGR-NCES');
  assert.equal(orgIndex.resolveOrgGroup('SMGR-NCES').groupKey, 'SMGR-NCES');
  assert.equal(orgIndex.resolveOrgGroup('SALE-ISAN-U').groupKey, 'SMGR-ISAN');
  assert.equal(orgIndex.resolveOrgGroup('SALE-GOV').groupKey, 'DIR-SALE-GOV');
  assert.equal(orgIndex.resolveOrgGroup('SALE-EXPORT').groupKey, 'SMGR-EXPORT');
  assert.equal(orgIndex.resolveOrgGroup('COUNTER-HEAD').groupKey, 'COUNTER');
  assert.equal(orgIndex.resolveOrgGroup('COUNTER-SALE').groupKey, 'COUNTER');
  assert.equal(orgIndex.resolveOrgGroup('COUNTER-SALE').groupName, 'เคาน์เตอร์เซลล์ (Counter Sales)');
  assert.equal(orgIndex.resolveOrgGroup('AMD-MKT').groupKey, 'UNASSIGNED');
  assert.equal(orgIndex.resolveOrgGroup('EXEC-SALE').groupKey, 'UNASSIGNED');
  assert.equal(orgIndex.resolveOrgGroup(null).groupKey, 'UNASSIGNED');

  // AMD-MKT sees all
  const amdScope = resolveViewerSalesScope({ id: 2, role: 'MANAGER', positionCode: 'AMD-MKT' }, orgIndex);
  assert.equal(amdScope.seesAll, true);

  // ADMIN, C_LEVEL, ACCOUNTING, EXEC-SALE, and non-sales MGR-ACC see all
  assert.equal(resolveViewerSalesScope({ id: 1, role: 'ADMIN' }, orgIndex).seesAll, true);
  assert.equal(resolveViewerSalesScope({ role: 'C_LEVEL' }, orgIndex).seesAll, true);
  assert.equal(resolveViewerSalesScope({ role: 'ACCOUNTING' }, orgIndex).seesAll, true);
  assert.equal(resolveViewerSalesScope({ role: 'MANAGER', positionCode: 'EXEC-SALE' }, orgIndex).seesAll, true);
  assert.equal(resolveViewerSalesScope({ id: 3, role: 'MANAGER', positionCode: 'MGR-ACC' }, orgIndex).seesAll, true);

  // SMGR-NCES sees ONLY own subtree (100, 101, 102, 103)
  const ncesScope = resolveViewerSalesScope({ id: 10, role: 'APPROVER', positionCode: 'SMGR-NCES' }, orgIndex);
  assert.equal(ncesScope.seesAll, false);
  assert.deepEqual([...ncesScope.allowedEmpIds].sort(), ['100', '101', '102', '103']);
  assert.deepEqual(ncesScope.allowedGroupKeys, ['SMGR-NCES']);

  // SMGR-ISAN sees ONLY own subtree (200, 201)
  const isanScope = resolveViewerSalesScope({ id: 20, role: 'APPROVER', positionCode: 'SMGR-ISAN' }, orgIndex);
  assert.equal(isanScope.seesAll, false);
  assert.deepEqual([...isanScope.allowedEmpIds].sort(), ['200', '201']);

  // DIR-SALE-GOV sees ONLY own subtree (300, 301)
  const govScope = resolveViewerSalesScope({ id: 30, role: 'MANAGER', positionCode: 'DIR-SALE-GOV' }, orgIndex);
  assert.equal(govScope.seesAll, false);
  assert.deepEqual([...govScope.allowedEmpIds].sort(), ['300', '301']);

  // Dynamic new Tier-3 SMGR-EXPORT sees ONLY own subtree (400, 401)
  const expScope = resolveViewerSalesScope({ id: 40, role: 'MANAGER', positionCode: 'SMGR-EXPORT' }, orgIndex);
  assert.equal(expScope.seesAll, false);
  assert.deepEqual([...expScope.allowedEmpIds].sort(), ['400', '401']);

  // COUNTER-HEAD sees ONLY Counter team (500, 501)
  const cntScope = resolveViewerSalesScope({ id: 50, role: 'COUNTER_SALES', positionCode: 'COUNTER-HEAD' }, orgIndex);
  assert.equal(cntScope.seesAll, false);
  assert.deepEqual([...cntScope.allowedEmpIds].sort(), ['500', '501']);
  assert.deepEqual(cntScope.allowedGroupKeys, ['COUNTER']);

  // Leaf sales rep (Emp 101) sees ONLY own EmpId, NOT peer sharing SALE-NORTH (Emp 102)
  const leafScope = resolveViewerSalesScope({ id: 11, role: 'SALES', positionCode: 'SALE-NORTH', empId: '101' }, orgIndex);
  assert.equal(leafScope.seesAll, false);
  assert.deepEqual(leafScope.allowedEmpIds, ['101']);

  // Global X-Org-Branch narrowed scopes intersect with AMD-MKT (and with SMGR-NCES)
  const narrowedAdmin = resolveViewerSalesScope(
    { id: 2, role: 'MANAGER', positionCode: 'AMD-MKT' },
    orgIndex,
    { scopes: [{ all: false, basis: 'BRANCH', userIds: [21], empIds: ['201'] }] }
  );
  assert.equal(narrowedAdmin.seesAll, false);
  assert.deepEqual(narrowedAdmin.allowedEmpIds, ['201']);

  const narrowedConflict = resolveViewerSalesScope(
    { id: 10, role: 'APPROVER', positionCode: 'SMGR-NCES' },
    orgIndex,
    { scopes: [{ all: false, basis: 'BRANCH', userIds: [21], empIds: ['201'] }] }
  );
  assert.equal(narrowedConflict.seesAll, false);
  assert.deepEqual(narrowedConflict.allowedEmpIds, []);
});

test('assembleUnifiedSalesReport combines Net Sales + SO 103 + Targets, orders Org Groups, and supports filters', () => {
  const orgIndex = buildOrgHierarchyIndex(SAMPLE_POSITIONS, SAMPLE_USERS);
  const amdScope = resolveViewerSalesScope({ id: 2, role: 'MANAGER', positionCode: 'AMD-MKT' }, orgIndex);

  const invoiceRows = [
    { EmpID: 101, EmpCode: 'E101', EmpName: 'WS North A', CustID: 1, CustCode: '0010', CustName: 'ร้านเกษตรเหนือ', InvoiceCount: 3, ActualTon: 25.5, ActualAmt: 350000 },
    { EmpID: 101, EmpCode: 'E101', EmpName: 'WS North A', CustID: 2, CustCode: '0011', CustName: 'สหกรณ์ลำพูน', InvoiceCount: 1, ActualTon: 10, ActualAmt: 140000 },
    { EmpID: 103, EmpCode: 'E103', EmpName: 'WS Central', CustID: 3, CustCode: '0020', CustName: 'ร้านกลางรุ่งเรือง', InvoiceCount: 2, ActualTon: 40, ActualAmt: 520000 },
    { EmpID: 201, EmpCode: 'E201', EmpName: 'WS Isan', CustID: 4, CustCode: '0030', CustName: 'ร้านอีสานเจริญ', InvoiceCount: 4, ActualTon: 30, ActualAmt: 410000 },
    { EmpID: 301, EmpCode: 'E301', EmpName: 'WS Gov', CustID: 5, CustCode: '0040', CustName: 'องค์การเกษตร', InvoiceCount: 1, ActualTon: 15, ActualAmt: 210000 },
    { EmpID: 401, EmpCode: 'E401', EmpName: 'WS Export', CustID: 6, CustCode: '0050', CustName: 'Export Co', InvoiceCount: 2, ActualTon: 50, ActualAmt: 700000 },
    { EmpID: 501, EmpCode: 'E501', EmpName: 'WS Counter', CustID: 7, CustCode: '0060', CustName: 'ลูกค้าหน้าร้าน', InvoiceCount: 5, ActualTon: 5, ActualAmt: 75000 },
    { EmpID: 999, EmpCode: 'E999', EmpName: 'Legacy External Rep', CustID: 8, CustCode: '0099', CustName: 'ร้านทั่วไป', InvoiceCount: 1, ActualTon: 2, ActualAmt: 28000 },
    { EmpID: null, EmpCode: '', EmpName: '', CustID: 9, CustCode: '0100', CustName: 'ลูกค้าไม่ระบุเซลล์', InvoiceCount: 1, ActualTon: 1, ActualAmt: 15000 },
  ];

  const soRows = [
    { EmpID: 101, EmpCode: 'E101', EmpName: 'WS North A', CustID: 1, CustCode: '0010', CustName: 'ร้านเกษตรเหนือ', SoCount: 4, SoTon: 30, SoAmt: 420000 },
    { EmpID: 101, EmpCode: 'E101', EmpName: 'WS North A', CustID: 99, CustCode: '0012', CustName: 'ร้านจองใหม่', SoCount: 1, SoTon: 5, SoAmt: 70000 },
    { EmpID: 201, EmpCode: 'E201', EmpName: 'WS Isan', CustID: 4, CustCode: '0030', CustName: 'ร้านอีสานเจริญ', SoCount: 2, SoTon: 20, SoAmt: 280000 },
  ];

  const targetResult = computeTargetForRange(
    [{ PeriodID: 11, BeginDate: '2026-11-01', EndDate: '2026-11-30' }],
    [
      { PeriodID: 11, EmpID: 101, EmpCode: 'E101', EmpName: 'WS North A', TargetAmt: 500000 },
      { PeriodID: 11, EmpID: 103, EmpCode: 'E103', EmpName: 'WS Central', TargetAmt: 400000 },
      { PeriodID: 11, EmpID: 201, EmpCode: 'E201', EmpName: 'WS Isan', TargetAmt: 500000 },
      { PeriodID: 11, EmpID: 102, EmpCode: 'E102', EmpName: 'WS North B', TargetAmt: 0 }, // zero target
    ],
    '2026-11-01',
    '2026-11-30'
  );

  const report = assembleUnifiedSalesReport({
    from: '2026-11-01',
    to: '2026-11-30',
    orgIndex,
    viewerScope: amdScope,
    invoiceRows,
    soRows,
    targetResult,
  });

  // Contract checks
  assert.equal(report.type, 'sales-performance');
  assert.equal(report.meta.defaultDays, 30);
  assert.equal(report.meta.orientation, 'landscape');
  assert.deepEqual(
    report.columns.map((c) => c.key),
    ['SalesName', 'PositionName', 'InvoiceCount', 'ActualTon', 'ActualBag', 'ActualAmt', 'SoCount', 'SoTon', 'SoAmt', 'TargetAmt', 'AchievedPct', 'TargetState']
  );

  // Predictable Org-Chart Group Order: SMGR-NCES, SMGR-ISAN, DIR-SALE-GOV, SMGR-EXPORT (dynamic Tier-3 alpha), COUNTER, UNASSIGNED
  assert.deepEqual(
    report.meta.groups.map((g) => g.groupKey),
    ['SMGR-NCES', 'SMGR-ISAN', 'DIR-SALE-GOV', 'SMGR-EXPORT', 'COUNTER', 'UNASSIGNED']
  );

  // Within SMGR-NCES: sorted by ActualAmt DESC -> QA Rep Central (520k), QA Rep North A (490k), QA Rep North B (0)
  const ncesRows = report.rows.filter((r) => r._groupKey === 'SMGR-NCES');
  assert.deepEqual(ncesRows.map((r) => r.SalesName), ['QA Rep Central', 'QA Rep North A', 'QA Rep North B']);

  // Verify North A combined Net Sales + SO + Target + Customer breakdown
  const northA = ncesRows[1];
  assert.equal(northA.InvoiceCount, 4);
  assert.equal(northA.ActualTon, 35.5);
  assert.equal(northA.ActualBag, 710);
  assert.equal(northA.ActualAmt, 490000);
  assert.equal(northA.SoCount, 5);
  assert.equal(northA.SoTon, 35);
  assert.equal(northA.SoBag, 700);
  assert.equal(northA.SoAmt, 490000);
  assert.equal(northA.TargetAmt, 500000);
  assert.equal(northA.AchievedPct, 98);
  assert.equal(northA.TargetState, 'เป้างวดเต็ม');

  // Zero target (North B) must have TargetAmt = 0, AchievedPct = null (never NaN/Infinity)
  assert.equal(ncesRows[2].TargetAmt, 0);
  assert.equal(ncesRows[2].AchievedPct, null);

  // Missing individual target (Gov Rep) gets TargetAmt = null, AchievedPct = null
  const govRow = report.rows.find((r) => r._groupKey === 'DIR-SALE-GOV');
  assert.equal(govRow.TargetAmt, null);
  assert.equal(govRow.AchievedPct, null);
  assert.equal(govRow.TargetState, 'ยังไม่กำหนดเป้ารายเซลล์');

  // Verify salespersonPages customer breakdown for North A (3 distinct customers: 0010, 0011, 0012)
  const northAPage = report.meta.salespersonPages.find((p) => p.empId === 101);
  assert.equal(northAPage.customers.length, 3);
  assert.equal(northAPage.customers[0].CustCode, '0010');
  assert.equal(northAPage.customers[0].ActualAmt, 350000);
  assert.equal(northAPage.customers[0].SoAmt, 420000);
  assert.equal(northAPage.customers[2].CustCode, '0012');
  assert.equal(northAPage.customers[2].ActualAmt, 0);
  assert.equal(northAPage.customers[2].SoAmt, 70000);

  // Verify team subtotal for SMGR-NCES: ActualAmt 520k + 490k = 1,010,000, TargetAmt 400k + 500k + 0 = 900,000
  const ncesGroup = report.meta.groups.find((g) => g.groupKey === 'SMGR-NCES');
  assert.equal(ncesGroup.rowCount, 3);
  assert.equal(ncesGroup.subtotal.ActualAmt, 1010000);
  assert.equal(ncesGroup.subtotal.TargetAmt, 900000);
  assert.equal(ncesGroup.subtotal.AchievedPct, 112.22);

  // Filter: orgGroup = SMGR-ISAN
  const byTeam = assembleUnifiedSalesReport({
    from: '2026-11-01',
    to: '2026-11-30',
    orgIndex,
    viewerScope: amdScope,
    invoiceRows,
    soRows,
    targetResult,
    filters: { orgGroup: 'SMGR-ISAN' },
  });
  assert.deepEqual(byTeam.meta.groups.map((g) => g.groupKey), ['SMGR-ISAN']);
  assert.equal(byTeam.rows.length, 1);
  assert.equal(byTeam.rows[0].SalesName, 'QA Rep Isan Upper');

  // Filter: SMGR-NCES trying to request orgGroup=SMGR-ISAN returns 0 rows (scope never bypassed!)
  const ncesScope = resolveViewerSalesScope({ id: 10, role: 'APPROVER', positionCode: 'SMGR-NCES' }, orgIndex);
  const blockedTeam = assembleUnifiedSalesReport({
    from: '2026-11-01',
    to: '2026-11-30',
    orgIndex,
    viewerScope: ncesScope,
    invoiceRows,
    soRows,
    targetResult,
    filters: { orgGroup: 'SMGR-ISAN' },
  });
  assert.equal(blockedTeam.rows.length, 0);
  assert.deepEqual(blockedTeam.meta.filterOptions.orgGroups.map((g) => g.code), ['SMGR-NCES']);

  // Filter: empCode
  const byEmp = assembleUnifiedSalesReport({
    from: '2026-11-01',
    to: '2026-11-30',
    orgIndex,
    viewerScope: amdScope,
    invoiceRows,
    soRows,
    targetResult,
    filters: { empCode: 'E401' },
  });
  assert.equal(byEmp.rows.length, 1);
  assert.equal(byEmp.rows[0].SalesName, 'QA Rep Export');

  // Filter: customerSearch (case-insensitive substring match on CustCode or CustName)
  const byCust = assembleUnifiedSalesReport({
    from: '2026-11-01',
    to: '2026-11-30',
    orgIndex,
    viewerScope: amdScope,
    invoiceRows,
    soRows,
    targetResult,
    filters: { customerSearch: 'ลำพูน' },
  });
  assert.equal(byCust.meta.customerFilterActive, true);
  assert.equal(byCust.rows.length, 1);
  assert.equal(byCust.rows[0].SalesName, 'QA Rep North A');
  assert.equal(byCust.rows[0].ActualAmt, 140000);
  assert.equal(byCust.rows[0].ActualTon, 10);
  assert.equal(byCust.rows[0].ActualBag, 200);
  assert.equal(byCust.rows[0].SoAmt, 0);
  assert.equal(byCust.meta.grandTotal.ActualAmt, 140000);
  assert.equal(byCust.meta.salespersonPages[0].customers.length, 1);
});

test('runUnifiedSalesReport executes read-only compat-80 SQL sequentially and honors global data start date', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const executedSql = [];

  const mockQueryFn = async (sqlText, inputs = {}) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    executedSql.push({ sqlText, inputs });

    // Yield microtask to catch any accidental Promise.all concurrency
    await new Promise((resolve) => setTimeout(resolve, 2));
    inFlight -= 1;

    if (sqlText.includes('UNIFIED_SALES_ORG_POSITIONS')) return { recordset: SAMPLE_POSITIONS };
    if (sqlText.includes('UNIFIED_SALES_APP_USERS')) return { recordset: SAMPLE_USERS };
    if (sqlText.includes('UNIFIED_SALES_NET_INVOICES')) {
      return {
        recordset: [
          { EmpID: 101, EmpCode: 'E101', EmpName: 'WS North A', CustID: 1, CustCode: '0010', CustName: 'ร้านเกษตรเหนือ', InvoiceCount: 2, ActualTon: 12.5, ActualAmt: 180000 },
        ],
      };
    }
    if (sqlText.includes('UNIFIED_SALES_SO_BOOKINGS')) {
      return {
        recordset: [
          { EmpID: 101, EmpCode: 'E101', EmpName: 'WS North A', CustID: 1, CustCode: '0010', CustName: 'ร้านเกษตรเหนือ', SoCount: 3, SoTon: 15, SoAmt: 210000 },
        ],
      };
    }
    if (sqlText.includes('UNIFIED_SALES_TARGET_PERIODS')) {
      return { recordset: [{ PeriodID: 12, BeginDate: '2026-12-01', EndDate: '2026-12-31' }] };
    }
    if (sqlText.includes('UNIFIED_SALES_TARGET_ROWS')) {
      return { recordset: [{ PeriodID: 12, EmpID: 101, EmpCode: 'E101', EmpName: 'WS North A', TargetRows: 1, TargetAmt: 200000 }] };
    }
    throw new Error(`Unexpected SQL: ${sqlText}`);
  };

  const result = await runUnifiedSalesReport(mockQueryFn, {
    from: '2026-12-01',
    to: '2026-12-31',
    user: { id: 10, role: 'APPROVER', positionCode: 'SMGR-NCES' },
    readGlobalDataWindow: async () => ({ businessDate: '2026-01-01' }),
  });

  // Strictly sequential: NEVER Promise.all
  assert.equal(maxInFlight, 1);
  assert.equal(executedSql.length, 6);

  // Verify SQL 2008 R2 compat-80 compliance & read-only NOLOCK on every query
  for (const { sqlText } of executedSql) {
    assert.doesNotMatch(sqlText, /\b(CONCAT|TRY_CAST|IIF|THROW|STRING_AGG|OFFSET\s+\d|OUTER\s+APPLY|INSERT|UPDATE|DELETE|MERGE)\b/i);
    assert.match(sqlText, /WITH\s*\(NOLOCK\)/i);
  }
  const invSql = executedSql.find((q) => q.sqlText.includes('UNIFIED_SALES_NET_INVOICES')).sqlText;
  assert.match(invSql, /DocuType IN \(107, 108, 109, 110\)/);
  assert.match(invSql, /DocuStatus.*<> 'C'/);
  assert.match(invSql, /Revflag.*<> 'Y'/);
  assert.match(invSql, /DocuDate >= @globalStartDate/);

  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].ActualAmt, 180000);
  assert.equal(result.rows[0].ActualBag, 250);
  assert.equal(result.rows[0].TargetAmt, 200000);
  assert.equal(result.rows[0].AchievedPct, 90);

  // Range entirely before globalStartDate must skip sales/target queries cleanly
  let beforeCount = 0;
  const beforeRes = await runUnifiedSalesReport(
    async (sqlText) => {
      beforeCount += 1;
      if (sqlText.includes('UNIFIED_SALES_ORG_POSITIONS')) return { recordset: SAMPLE_POSITIONS };
      if (sqlText.includes('UNIFIED_SALES_APP_USERS')) return { recordset: SAMPLE_USERS };
      throw new Error('Must not query sales/targets before globalStartDate');
    },
    {
      from: '2025-11-01',
      to: '2025-11-30',
      user: { id: 1, role: 'ADMIN' },
      readGlobalDataWindow: async () => ({ businessDate: '2026-01-01' }),
    }
  );
  assert.equal(beforeCount, 2);
  assert.deepEqual(beforeRes.rows, []);
  assert.equal(beforeRes.meta.targetSummary.mode, 'NO_TARGET');
});

test('buildUnifiedSalesExcelWorkbook generates 2-sheet Landscape workbook with live SUM, ROUND, and IF achievement formulas', () => {
  const orgIndex = buildOrgHierarchyIndex(SAMPLE_POSITIONS, SAMPLE_USERS);
  const amdScope = resolveViewerSalesScope({ id: 2, role: 'MANAGER', positionCode: 'AMD-MKT' }, orgIndex);
  const report = assembleUnifiedSalesReport({
    from: '2026-11-01',
    to: '2026-11-30',
    orgIndex,
    viewerScope: amdScope,
    invoiceRows: [
      { EmpID: 101, EmpCode: 'E101', EmpName: 'WS North A', CustID: 1, CustCode: '00010', CustName: 'ร้านเกษตรเหนือ', InvoiceCount: 3, ActualTon: 20, ActualAmt: 300000 },
      { EmpID: 103, EmpCode: 'E103', EmpName: 'WS Central', CustID: 2, CustCode: '00020', CustName: 'ร้านกลาง', InvoiceCount: 2, ActualTon: 10, ActualAmt: 150000 },
      { EmpID: 201, EmpCode: 'E201', EmpName: 'WS Isan', CustID: 3, CustCode: '00030', CustName: 'ร้านอีสาน', InvoiceCount: 4, ActualTon: 25, ActualAmt: 375000 },
    ],
    soRows: [
      { EmpID: 101, EmpCode: 'E101', EmpName: 'WS North A', CustID: 1, CustCode: '00010', CustName: 'ร้านเกษตรเหนือ', SoCount: 4, SoTon: 22, SoAmt: 330000 },
    ],
    targetResult: computeTargetForRange(
      [{ PeriodID: 11, BeginDate: '2026-11-01', EndDate: '2026-11-30' }],
      [
        { PeriodID: 11, EmpID: 101, EmpCode: 'E101', EmpName: 'WS North A', TargetAmt: 400000 },
        { PeriodID: 11, EmpID: 103, EmpCode: 'E103', EmpName: 'WS Central', TargetAmt: 200000 },
        { PeriodID: 11, EmpID: 201, EmpCode: 'E201', EmpName: 'WS Isan', TargetAmt: 500000 },
      ],
      '2026-11-01',
      '2026-11-30'
    ),
  });

  const rawWb = buildUnifiedSalesExcelWorkbook(report, { companyNameTh: 'บริษัท เวิลด์ เฟอท จำกัด' });
  assert.deepEqual(rawWb.SheetNames, [UNIFIED_SUMMARY_SHEET_NAME, UNIFIED_DETAIL_SHEET_NAME]);
  assert.equal(rawWb.Sheets[UNIFIED_SUMMARY_SHEET_NAME]['!pageSetup']?.orientation, 'landscape');
  assert.equal(rawWb.Sheets[UNIFIED_DETAIL_SHEET_NAME]['!pageSetup']?.orientation, 'landscape');

  const wb = roundtrip(rawWb);
  const ws1 = wb.Sheets[UNIFIED_SUMMARY_SHEET_NAME];
  const ws2 = wb.Sheets[UNIFIED_DETAIL_SHEET_NAME];

  // Sheet 1: verify detail row formulas (ActualBag & AchievedPct)
  const northRow = findRowByFirstCell(ws1, 'QA Rep North A');
  assert.ok(northRow);
  const r1 = northRow.r;
  const bagCell = ws1[XLSX.utils.encode_cell({ r: r1, c: 4 })];
  assert.equal(bagCell.f, `ROUND(D${r1 + 1}*20,0)`);
  assert.equal(bagCell.v, 400);
  const pctCell = ws1[XLSX.utils.encode_cell({ r: r1, c: 10 })];
  assert.equal(pctCell.f, `IF(J${r1 + 1}>0,ROUND(F${r1 + 1}/J${r1 + 1}*100,2),0)`);
  assert.equal(pctCell.v, 75);

  // Sheet 1: verify Team Subtotal SUM & AchievedPct formulas
  const ncesSub = findRowByFirstCell(ws1, 'รวมทีม: ผู้จัดการอาวุโส เหนือ-กลาง-ออก-ใต้');
  assert.ok(ncesSub);
  const amtSubCell = ws1[XLSX.utils.encode_cell({ r: ncesSub.r, c: 5 })];
  assert.match(amtSubCell.f, /^SUM\(F\d+:F\d+\)$/);
  assert.equal(amtSubCell.v, 450000);
  const tgtSubCell = ws1[XLSX.utils.encode_cell({ r: ncesSub.r, c: 9 })];
  assert.match(tgtSubCell.f, /^SUM\(J\d+:J\d+\)$/);
  assert.equal(tgtSubCell.v, 600000);
  const pctSubCell = ws1[XLSX.utils.encode_cell({ r: ncesSub.r, c: 10 })];
  assert.equal(pctSubCell.f, `IF(J${ncesSub.r + 1}>0,ROUND(F${ncesSub.r + 1}/J${ncesSub.r + 1}*100,2),0)`);
  assert.equal(pctSubCell.v, 75);

  // Sheet 1: verify Grand Total SUM referencing team subtotals + AchievedPct
  const grandHit = findRowByFirstCell(ws1, 'รวมทั้งสิ้น (Grand Total)');
  assert.ok(grandHit);
  const grandAmt = ws1[XLSX.utils.encode_cell({ r: grandHit.r, c: 5 })];
  assert.match(grandAmt.f, /^SUM\(F\d+,F\d+\)$/);
  assert.equal(grandAmt.v, 825000);
  const grandTgt = ws1[XLSX.utils.encode_cell({ r: grandHit.r, c: 9 })];
  assert.match(grandTgt.f, /^SUM\(J\d+,J\d+\)$/);
  assert.equal(grandTgt.v, 1100000);
  const grandPct = ws1[XLSX.utils.encode_cell({ r: grandHit.r, c: 10 })];
  assert.equal(grandPct.f, `IF(J${grandHit.r + 1}>0,ROUND(F${grandHit.r + 1}/J${grandHit.r + 1}*100,2),0)`);
  assert.equal(grandPct.v, 75);

  // Sheet 2: verify CustCode string preservation + bag formula + per-salesperson SUM subtotal + grand total SUM
  const custRow = findRowByCol(ws2, 1, 'ร้านเกษตรเหนือ');
  assert.ok(custRow);
  const codeCell = ws2[XLSX.utils.encode_cell({ r: custRow.r, c: 0 })];
  assert.equal(codeCell.t, 's');
  assert.equal(codeCell.v, '00010');
  const custBagCell = ws2[XLSX.utils.encode_cell({ r: custRow.r, c: 4 })];
  assert.equal(custBagCell.f, `ROUND(D${custRow.r + 1}*20,0)`);
  assert.equal(custBagCell.v, 400);

  const spSub = findRowByCol(ws2, 1, 'รวม: QA Rep North A');
  assert.ok(spSub);
  const spAmtCell = ws2[XLSX.utils.encode_cell({ r: spSub.r, c: 5 })];
  assert.match(spAmtCell.f, /^SUM\(F\d+:F\d+\)$/);
  assert.equal(spAmtCell.v, 300000);

  const sheet2Grand = findRowByCol(ws2, 1, 'รวมทั้งสิ้น (ทุกพนักงาน)');
  assert.ok(sheet2Grand);
  const s2GrandAmt = ws2[XLSX.utils.encode_cell({ r: sheet2Grand.r, c: 5 })];
  assert.match(s2GrandAmt.f, /^SUM\(F\d+,F\d+,F\d+\)$/);
  assert.equal(s2GrandAmt.v, 825000);
});

test('applyReportFormulas supports updated sales-performance spec and removes sales-target-comparison', () => {
  const columns = [
    { key: 'SalesName', label: 'พนักงานขาย', type: 'text' },
    { key: 'ActualTon', label: 'ขายจริง (ตัน)', type: 'quantity', precision: 3, aggregation: 'sum' },
    { key: 'ActualBag', label: 'กระสอบ', type: 'integer', aggregation: 'sum' },
    { key: 'ActualAmt', label: 'ยอดขายสุทธิ (บาท)', type: 'money', precision: 2, aggregation: 'sum' },
    { key: 'TargetAmt', label: 'เป้ายอดขาย (บาท)', type: 'money', precision: 2 },
    { key: 'AchievedPct', label: 'บรรลุเป้า (%)', type: 'percent', precision: 2 },
  ];
  const rows = [
    { SalesName: 'QA A', ActualTon: 10, ActualBag: 200, ActualAmt: 150000, TargetAmt: 200000, AchievedPct: 75 },
    { SalesName: 'QA B', ActualTon: 5, ActualBag: 100, ActualAmt: 75000, TargetAmt: 100000, AchievedPct: 75 },
  ];
  const ws = XLSX.utils.aoa_to_sheet([
    columns.map((c) => c.label),
    ['QA A', 10, 200, 150000, 200000, 75],
    ['QA B', 5, 100, 75000, 100000, 75],
    ['รวมทั้งสิ้น', 15, 300, 225000, 300000, 75],
  ]);

  applyReportFormulas(ws, { type: 'sales-performance', columns, rows }, 1, 3);
  assert.equal(ws['C2'].f, 'ROUND(B2*20,0)');
  assert.equal(ws['F2'].f, 'IF(E2>0,ROUND(D2/E2*100,2),0)');
  assert.equal(ws['D4'].f, 'SUM(D2:D3)');
  assert.equal(ws['E4'].f, 'SUM(E2:E3)');
  assert.equal(ws['F4'].f, 'IF(E4>0,ROUND(D4/E4*100,2),0)');

  // Verify sales-target-comparison is removed from applyReportFormulas
  const wsOld = XLSX.utils.aoa_to_sheet([
    columns.map((c) => c.label),
    ['QA A', 10, 200, 150000, 200000, 75],
    ['รวมทั้งสิ้น', 10, 200, 150000, 200000, 75],
  ]);
  applyReportFormulas(wsOld, { type: 'sales-target-comparison', columns, rows: [rows[0]] }, 1, 2);
  assert.equal(wsOld['F2'].f, undefined);
  assert.equal(wsOld['F3'].f, undefined);
});

test('SALES self-only isolation includes 2 users sharing PROMO-STAFF and uses businessIds.effective', () => {
  const positions = [
    ...SAMPLE_POSITIONS,
    { PositionCode: 'PROMO-STAFF', PositionName: 'เจ้าหน้าที่ส่งเสริมการขาย', ReportsTo: 'AMD-MKT', OrgUnit: 'ขาย-การตลาด', Tier: 5, DefaultRole: 'SALES', IsActive: 1 },
  ];
  const users = [
    ...SAMPLE_USERS,
    { Id: 61, Username: 'qa_promo_a', DisplayName: 'QA Promo A', EmpId: '601', EmpCode: 'E601', PositionCode: 'PROMO-STAFF', Role: 'SALES', IsActive: 1 },
    { Id: 62, Username: 'qa_promo_b', DisplayName: 'QA Promo B', EmpId: '602', EmpCode: 'E602', PositionCode: 'PROMO-STAFF', Role: 'SALES', IsActive: 1 },
  ];
  const orgIndex = buildOrgHierarchyIndex(positions, users);

  const scopeA = resolveViewerSalesScope({ sub: 61, role: 'SALES' }, orgIndex);
  assert.equal(scopeA.seesAll, false);
  assert.equal(scopeA.isSelfOnly, true);
  assert.equal(scopeA.viewerEmpId, '601');
  assert.deepEqual(scopeA.allowedEmpIds, ['601']);

  // Access-As identity mapping resolves businessEffectiveUserId (62), never actor (1) or primary (61)
  const mappedScope = resolveViewerSalesScope(
    {
      sub: 61,
      actorSub: 1,
      role: 'SALES',
      actorRole: 'ADMIN',
      identityMapping: {
        primaryEffectiveUserId: 61,
        primaryActorUserId: 1,
        businessEffectiveUserId: 62,
        businessActorUserId: 99,
      },
    },
    orgIndex
  );
  assert.equal(mappedScope.seesAll, false);
  assert.equal(mappedScope.isSelfOnly, true);
  assert.equal(mappedScope.viewerEmpId, '602');
  assert.deepEqual(mappedScope.allowedEmpIds, ['602']);

  const report = assembleUnifiedSalesReport({
    from: '2026-11-01',
    to: '2026-11-30',
    orgIndex,
    viewerScope: scopeA,
    invoiceRows: [
      { EmpID: 601, EmpCode: 'E601', EmpName: 'Promo A', CustID: 1, CustCode: 'C1', CustName: 'Cust A', InvoiceCount: 1, ActualTon: 5, ActualAmt: 70000 },
      { EmpID: 602, EmpCode: 'E602', EmpName: 'Promo B', CustID: 2, CustCode: 'C2', CustName: 'Cust B', InvoiceCount: 2, ActualTon: 10, ActualAmt: 140000 },
      { EmpID: null, EmpCode: '', EmpName: '', CustID: 3, CustCode: 'C3', CustName: 'Direct WS', InvoiceCount: 1, ActualTon: 1, ActualAmt: 15000 },
    ],
  });
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].SalesName, 'QA Promo A');
  assert.equal(report.rows[0].EmpCode, 'E601');
  assert.equal(report.meta.scope.isSelfOnly, true);
  assert.equal(report.meta.unassignedRowCount, 0);
});

test('SALES zero-activity self-only row shows real EmpCode in rows and salespersonPages, omitted on customerSearch miss or before global start', async () => {
  const usersWithEmpCode = SAMPLE_USERS.map((u) => ({
    ...u,
    EmpCode: u.EmpId ? `EMP-${u.EmpId}` : '',
  }));
  const orgIndex = buildOrgHierarchyIndex(SAMPLE_POSITIONS, usersWithEmpCode);
  const leafScope = resolveViewerSalesScope({ id: 11, role: 'SALES', positionCode: 'SALE-NORTH', empId: '101' }, orgIndex);
  assert.equal(leafScope.isSelfOnly, true);

  const zeroReport = assembleUnifiedSalesReport({
    from: '2026-11-01',
    to: '2026-11-30',
    orgIndex,
    viewerScope: leafScope,
    invoiceRows: [],
    soRows: [],
  });
  assert.equal(zeroReport.rows.length, 1);
  assert.equal(zeroReport.rows[0].EmpCode, 'EMP-101');
  assert.equal(zeroReport.rows[0].ActualAmt, 0);
  assert.equal(zeroReport.rows[0].InvoiceCount, 0);
  assert.equal(zeroReport.rows[0].SoAmt, 0);
  assert.equal(zeroReport.meta.salespersonPages.length, 1);
  assert.equal(zeroReport.meta.salespersonPages[0].empCode, 'EMP-101');
  assert.deepEqual(zeroReport.meta.salespersonPages[0].customers, []);

  // Omitted when customerSearch yields no match
  const zeroFiltered = assembleUnifiedSalesReport({
    from: '2026-11-01',
    to: '2026-11-30',
    orgIndex,
    viewerScope: leafScope,
    invoiceRows: [],
    soRows: [],
    filters: { customerSearch: 'ไม่มีลูกค้ารายนี้' },
  });
  assert.equal(zeroFiltered.rows.length, 0);
  assert.equal(zeroFiltered.meta.salespersonPages.length, 0);

  // Skipped when range is entirely before globalStartDate; verify UNIFIED_SALES_APP_USERS joins dbo.EMEmp
  let usersSql = '';
  const beforeRes = await runUnifiedSalesReport(
    async (sqlText) => {
      if (sqlText.includes('UNIFIED_SALES_ORG_POSITIONS')) return { recordset: SAMPLE_POSITIONS };
      if (sqlText.includes('UNIFIED_SALES_APP_USERS')) {
        usersSql = sqlText;
        return { recordset: usersWithEmpCode };
      }
      throw new Error('Unexpected query before globalStartDate');
    },
    {
      from: '2025-01-01',
      to: '2025-01-31',
      user: { id: 11, role: 'SALES', positionCode: 'SALE-NORTH', empId: '101' },
      readGlobalDataWindow: async () => ({ businessDate: '2026-01-01' }),
    }
  );
  assert.match(usersSql, /LEFT JOIN dbo\.EMEmp e WITH \(NOLOCK\) ON e\.EmpID = u\.EmpId/);
  assert.match(usersSql, /RTRIM\(ISNULL\(e\.EmpCode, N''\)\) AS EmpCode/);
  assert.equal(beforeRes.rows.length, 0);
});

test('query param tampering (empCode, orgGroup, salesEmpId) cannot bypass SALES or SMGR scope', () => {
  const orgIndex = buildOrgHierarchyIndex(SAMPLE_POSITIONS, SAMPLE_USERS);
  const invoices = [
    { EmpID: 101, EmpCode: 'E101', EmpName: 'North A', CustID: 1, CustCode: 'C1', CustName: 'Cust 1', InvoiceCount: 1, ActualTon: 10, ActualAmt: 100000 },
    { EmpID: 201, EmpCode: 'E201', EmpName: 'Isan U', CustID: 2, CustCode: 'C2', CustName: 'Cust 2', InvoiceCount: 2, ActualTon: 20, ActualAmt: 200000 },
  ];

  const salesScope = resolveViewerSalesScope({ id: 11, role: 'SALES', positionCode: 'SALE-NORTH' }, orgIndex);
  for (const filters of [{ empCode: 'E201' }, { salesEmpId: '201' }, { orgGroup: 'SMGR-ISAN' }]) {
    const res = assembleUnifiedSalesReport({
      from: '2026-11-01',
      to: '2026-11-30',
      orgIndex,
      viewerScope: salesScope,
      invoiceRows: invoices,
      filters,
    });
    assert.equal(res.rows.length, 0);
  }

  const smgrScope = resolveViewerSalesScope({ id: 10, role: 'APPROVER', positionCode: 'SMGR-NCES' }, orgIndex);
  for (const filters of [{ empCode: 'E201' }, { salesEmpId: '201' }, { orgGroup: 'SMGR-ISAN' }]) {
    const res = assembleUnifiedSalesReport({
      from: '2026-11-01',
      to: '2026-11-30',
      orgIndex,
      viewerScope: smgrScope,
      invoiceRows: invoices,
      filters,
    });
    assert.equal(res.rows.length, 0);
  }
});

test('global roles retain seesAll with basis=ORG scopes, while BRANCH/ACTOR_INTERSECTION/ERROR narrow or fail closed', () => {
  const positions = [
    ...SAMPLE_POSITIONS,
    { PositionCode: 'EXEC-FIN-HR', PositionName: 'กรรมการบริหาร การเงิน/HR', ReportsTo: 'EXEC', OrgUnit: 'การเงิน', Tier: 2, DefaultRole: 'C_LEVEL', IsActive: 1 },
    { PositionCode: 'MGR-FIN', PositionName: 'ผู้จัดการฝ่ายการเงิน', ReportsTo: 'EXEC-FIN-HR', OrgUnit: 'การเงิน', Tier: 3, DefaultRole: 'ACCOUNTING', IsActive: 1 },
  ];
  const users = [
    ...SAMPLE_USERS,
    { Id: 70, Username: 'qa_fin_mgr', DisplayName: 'QA Fin Mgr', EmpId: null, PositionCode: 'MGR-FIN', Role: 'ACCOUNTING', IsActive: 1 },
  ];
  const orgIndex = buildOrgHierarchyIndex(positions, users);
  const orgScope = [{ all: false, basis: 'ORG', userIds: [11], empIds: ['101'] }];

  const globalViewers = [
    { id: 2, role: 'MANAGER', positionCode: 'AMD-MKT' },
    { role: 'C_LEVEL', positionCode: 'EXEC-SALE' },
    { role: 'C_LEVEL', positionCode: 'EXEC' },
    { role: 'C_LEVEL', positionCode: 'EXEC-FIN-HR' },
    { id: 70, role: 'ACCOUNTING', positionCode: 'MGR-FIN' },
  ];
  for (const viewer of globalViewers) {
    const sc = resolveViewerSalesScope(viewer, orgIndex, { scopes: orgScope });
    assert.equal(sc.seesAll, true, `Expected seesAll for ${viewer.positionCode || viewer.role}`);
    assert.equal(sc.isSelfOnly, false);
  }

  // BRANCH, ACTOR_INTERSECTION, and ERROR still narrow/block global viewers
  const branchNarrowed = resolveViewerSalesScope(
    { id: 2, role: 'MANAGER', positionCode: 'AMD-MKT' },
    orgIndex,
    { scopes: [{ all: false, basis: 'BRANCH', empIds: ['201'] }] }
  );
  assert.equal(branchNarrowed.seesAll, false);
  assert.deepEqual(branchNarrowed.allowedEmpIds, ['201']);

  const actorNarrowed = resolveViewerSalesScope(
    { id: 2, role: 'MANAGER', positionCode: 'AMD-MKT' },
    orgIndex,
    { scopes: [{ all: false, basis: 'ACTOR_INTERSECTION', empIds: ['101'] }] }
  );
  assert.equal(actorNarrowed.seesAll, false);
  assert.deepEqual(actorNarrowed.allowedEmpIds, ['101']);

  const errorBlocked = resolveViewerSalesScope(
    { id: 2, role: 'MANAGER', positionCode: 'AMD-MKT' },
    orgIndex,
    { scopes: [{ all: false, basis: 'ERROR', userIds: [], empIds: [] }] }
  );
  assert.equal(errorBlocked.seesAll, false);
  assert.deepEqual(errorBlocked.allowedEmpIds, []);

  // Unassigned row visible when seesAll with basis='ORG'
  const amdScope = resolveViewerSalesScope({ id: 2, role: 'MANAGER', positionCode: 'AMD-MKT' }, orgIndex, { scopes: orgScope });
  const rpt = assembleUnifiedSalesReport({
    from: '2026-11-01',
    to: '2026-11-30',
    orgIndex,
    viewerScope: amdScope,
    invoiceRows: [
      { EmpID: null, EmpCode: '', EmpName: '', CustID: 9, CustCode: 'C9', CustName: 'Port Fee Cust', InvoiceCount: 1, ActualTon: 0, ActualAmt: 5000 },
    ],
  });
  assert.equal(rpt.rows.length, 1);
  assert.equal(rpt.rows[0].isUnassigned, true);
  assert.equal(rpt.rows[0].unassignedNote, UNASSIGNED_SALES_NOTE);
});

test('unassigned row metadata excludes unassigned from salespersonCount and adds note only when seesAll', () => {
  const orgIndex = buildOrgHierarchyIndex(SAMPLE_POSITIONS, SAMPLE_USERS);
  const amdScope = resolveViewerSalesScope({ id: 2, role: 'MANAGER', positionCode: 'AMD-MKT' }, orgIndex);
  const report = assembleUnifiedSalesReport({
    from: '2026-11-01',
    to: '2026-11-30',
    orgIndex,
    viewerScope: amdScope,
    invoiceRows: [
      { EmpID: 999, EmpCode: 'E999', EmpName: 'External Rep', CustID: 8, CustCode: 'C8', CustName: 'Cust 8', InvoiceCount: 1, ActualTon: 2, ActualAmt: 20000 },
      { EmpID: null, EmpCode: '', EmpName: '', CustID: 9, CustCode: 'C9', CustName: 'Direct WS', InvoiceCount: 1, ActualTon: 1, ActualAmt: 10000 },
    ],
  });
  assert.equal(report.meta.salespersonCount, 1);
  assert.equal(report.meta.unassignedRowCount, 1);
  const unGrp = report.meta.groups.find((g) => g.groupKey === 'UNASSIGNED');
  assert.equal(unGrp.rowCount, 2);
  assert.equal(unGrp.salespersonCount, 1);
  assert.equal(unGrp.hasUnassigned, true);
  const unRow = report.rows.find((r) => r.isUnassigned);
  assert.equal(unRow.unassignedNote, UNASSIGNED_SALES_NOTE);
  const unPage = report.meta.salespersonPages.find((p) => p.isUnassigned);
  assert.ok(unPage);
  assert.equal(unPage.unassignedNote, UNASSIGNED_SALES_NOTE);
  assert.ok(report.meta.notes.some((n) => n.includes('หมายเหตุ: แถว "ไม่ระบุพนักงานขาย"')));

  // Never visible when !seesAll
  const ncesScope = resolveViewerSalesScope({ id: 10, role: 'APPROVER', positionCode: 'SMGR-NCES' }, orgIndex);
  const scopedReport = assembleUnifiedSalesReport({
    from: '2026-11-01',
    to: '2026-11-30',
    orgIndex,
    viewerScope: ncesScope,
    invoiceRows: [
      { EmpID: null, EmpCode: '', EmpName: '', CustID: 9, CustCode: 'C9', CustName: 'Direct WS', InvoiceCount: 1, ActualTon: 1, ActualAmt: 10000 },
    ],
  });
  assert.equal(scopedReport.rows.length, 0);
  assert.equal(scopedReport.meta.unassignedRowCount, 0);
  assert.equal(scopedReport.meta.salespersonCount, 0);
  assert.ok(!scopedReport.meta.notes.some((n) => n.includes('หมายเหตุ: แถว "ไม่ระบุพนักงานขาย"')));
});

test('buildUnifiedSalesExcelWorkbook handles isSelfOnly (no duplicate totals, live formulas) and unassigned labels/notes', () => {
  const orgIndex = buildOrgHierarchyIndex(SAMPLE_POSITIONS, SAMPLE_USERS);

  // 1. Self-only 1-row workbook: skip team subtotal & grand total, preserve live formulas
  const leafScope = resolveViewerSalesScope({ id: 11, role: 'SALES', positionCode: 'SALE-NORTH', empId: '101' }, orgIndex);
  const selfReport = assembleUnifiedSalesReport({
    from: '2026-11-01',
    to: '2026-11-30',
    orgIndex,
    viewerScope: leafScope,
    invoiceRows: [
      { EmpID: 101, EmpCode: 'E101', EmpName: 'North A', CustID: 1, CustCode: 'C1', CustName: 'Cust 1', InvoiceCount: 2, ActualTon: 10, ActualAmt: 150000 },
    ],
    targetResult: computeTargetForRange(
      [{ PeriodID: 11, BeginDate: '2026-11-01', EndDate: '2026-11-30' }],
      [{ PeriodID: 11, EmpID: 101, EmpCode: 'E101', EmpName: 'North A', TargetAmt: 200000 }],
      '2026-11-01',
      '2026-11-30'
    ),
  });
  const selfWb = roundtrip(buildUnifiedSalesExcelWorkbook(selfReport, { companyNameTh: 'QA Co' }));
  const selfWs1 = selfWb.Sheets[UNIFIED_SUMMARY_SHEET_NAME];
  assert.equal(findRowByFirstCell(selfWs1, 'รวมทีม:'), null);
  assert.equal(findRowByFirstCell(selfWs1, 'รวมทั้งสิ้น (Grand Total)'), null);
  const selfRow = findRowByFirstCell(selfWs1, 'QA Rep North A');
  assert.ok(selfRow);
  assert.equal(selfWs1[XLSX.utils.encode_cell({ r: selfRow.r, c: 4 })].f, `ROUND(D${selfRow.r + 1}*20,0)`);
  assert.equal(selfWs1[XLSX.utils.encode_cell({ r: selfRow.r, c: 10 })].f, `IF(J${selfRow.r + 1}>0,ROUND(F${selfRow.r + 1}/J${selfRow.r + 1}*100,2),0)`);

  // 2. seesAll workbook with unassigned row: banner excludes unassigned from headcount, Sheet 1 position & Sheet 2 banner show note
  const amdScope = resolveViewerSalesScope({ id: 2, role: 'MANAGER', positionCode: 'AMD-MKT' }, orgIndex);
  const unReport = assembleUnifiedSalesReport({
    from: '2026-11-01',
    to: '2026-11-30',
    orgIndex,
    viewerScope: amdScope,
    invoiceRows: [
      { EmpID: 999, EmpCode: 'E999', EmpName: 'Ext Rep', CustID: 8, CustCode: 'C8', CustName: 'Cust 8', InvoiceCount: 1, ActualTon: 2, ActualAmt: 20000 },
      { EmpID: null, EmpCode: '', EmpName: '', CustID: 9, CustCode: 'C9', CustName: 'Direct WS', InvoiceCount: 1, ActualTon: 1, ActualAmt: 10000 },
    ],
  });
  const unWb = roundtrip(buildUnifiedSalesExcelWorkbook(unReport, { companyNameTh: 'QA Co' }));
  const unWs1 = unWb.Sheets[UNIFIED_SUMMARY_SHEET_NAME];
  const unWs2 = unWb.Sheets[UNIFIED_DETAIL_SHEET_NAME];
  assert.ok(findRowByFirstCell(unWs1, '(1 คน + ไม่ระบุพนักงานขาย)'));
  const unSheet1Row = findRowByFirstCell(unWs1, 'ไม่ระบุพนักงานขาย');
  assert.ok(unSheet1Row);
  const unSheet1Data = unSheet1Row.rows.find((row) => String(row[0] || '') === 'ไม่ระบุพนักงานขาย');
  assert.ok(unSheet1Data);
  assert.equal(unSheet1Data[1], 'ไม่ระบุตำแหน่ง — คีย์ตรงใน WinSpeed (ไม่ระบุเซลล์)');
  const unSheet2Banner = findRowByFirstCell(unWs2, 'รายการคีย์ตรงใน WinSpeed โดยไม่ระบุพนักงานขาย');
  assert.ok(unSheet2Banner);
});

test('unified sales SQL only subtracts QtyTon for DocuType 109 physical returns (ReturnType=G AND StockEffc=Y)', async () => {
  const captured = [];
  await runUnifiedSalesReport(
    { from: '2026-11-01', to: '2026-11-30' },
    {
      viewerUser: { id: 1, role: 'ADMIN' },
      readGlobalDataWindow: async () => ({ businessDate: '2026-01-01' }),
      queryFn: async (sqlText) => {
        captured.push(sqlText);
        if (sqlText.includes('UNIFIED_SALES_ORG_POSITIONS')) return { recordset: SAMPLE_POSITIONS };
        if (sqlText.includes('UNIFIED_SALES_APP_USERS')) return { recordset: SAMPLE_USERS };
        return { recordset: [] };
      },
    }
  );
  const invSql = captured.find((t) => t.includes('UNIFIED_SALES_NET_INVOICES'));
  assert.ok(invSql);
  assert.match(invSql, /ISNULL\(h\.StockEffc,\s*'N'\)\s*AS\s*StockEffc/i);
  assert.match(invSql, /WHEN h\.DocuType = 109 AND NOT \(ISNULL\(h\.ReturnType, ''\) = 'G' AND ISNULL\(h\.StockEffc, 'N'\) = 'Y'\) THEN CAST\(0 AS DECIMAL\(18, 4\)\)/i);
});

function findSubqueriesInsideAggregates(sourceText) {
  const findings = [];
  const aggRe = /\b(SUM|COUNT|AVG|MIN|MAX)\s*\(/gi;
  let m;
  while ((m = aggRe.exec(sourceText)) !== null) {
    const start = m.index + m[0].length - 1;
    let depth = 0;
    let end = start;
    for (let i = start; i < sourceText.length; i++) {
      const ch = sourceText[i];
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (depth !== 0) continue;
    const body = sourceText.slice(start + 1, end);
    if (/\bEXISTS\s*\(/i.test(body) || /\(\s*SELECT\b/i.test(body)) {
      const line = sourceText.slice(0, m.index).split('\n').length;
      findings.push({ fn: m[1].toUpperCase(), line, snippet: body.trim().slice(0, 140) });
    }
  }
  return findings;
}

test('SQL Server 2008 R2 Error 130 guard: no EXISTS or (SELECT inside aggregate calls across sales reports, and inv_lines feeds FreeGiveawayTon', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  for (const rel of [
    '../services/unified-sales-report.js',
    '../services/invoice-register-report.js',
    '../services/product-profit-report.js',
  ]) {
    const full = path.join(__dirname, rel);
    const src = fs.readFileSync(full, 'utf8');
    const bad = findSubqueriesInsideAggregates(src);
    assert.deepEqual(bad, [], `Found subquery inside aggregate in ${rel}: ${JSON.stringify(bad)}`);
  }

  const captured = [];
  await runUnifiedSalesReport(
    { from: '2026-11-01', to: '2026-11-30' },
    {
      viewerUser: { id: 1, role: 'ADMIN' },
      readGlobalDataWindow: async () => ({ businessDate: '2026-01-01' }),
      queryFn: async (sqlText) => {
        captured.push(sqlText);
        if (sqlText.includes('UNIFIED_SALES_ORG_POSITIONS')) return { recordset: SAMPLE_POSITIONS };
        if (sqlText.includes('UNIFIED_SALES_APP_USERS')) return { recordset: SAMPLE_USERS };
        return { recordset: [] };
      },
    }
  );
  const invSql = captured.find((t) => t.includes('UNIFIED_SALES_NET_INVOICES'));
  assert.ok(invSql);
  assert.deepEqual(findSubqueriesInsideAggregates(invSql), []);
  assert.match(invSql, /\binv_lines\s+AS\s*\(/i);
  assert.match(invSql, /\bAS\s+IsFreeGiveaway\b/i);
  assert.match(invSql, /FROM\s+inv_lines\s+l\s+GROUP\s+BY\s+l\.SOInvID/i);
  assert.match(invSql, /SUM\(CASE\s+WHEN\s+l\.IsFreeGiveaway\s*=\s*1\s+THEN\s+l\.GoodQty2\s+ELSE\s+CAST\(0\s+AS\s+DECIMAL\(18,\s*4\)\)\s+END\)\s+AS\s+FreeGiveawayTon/i);
});
