import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSummaryPrintItems,
  formatPrintHeadcount,
  isSalesRowUnassigned,
  paginateSummaryItems,
  paginateSalespersonPages,
  buildUnifiedSalesPrintPlan,
  computeWeightedWidthsPct,
  SUMMARY_ROWS_PER_LANDSCAPE_PAGE,
  CUSTOMER_ROWS_PER_LANDSCAPE_PAGE,
  UNIFIED_SUMMARY_PRINT_COL_WIDTHS,
  UNIFIED_CUSTOMER_PRINT_COL_WIDTHS,
} from '../src/utils/unifiedSalesPrint.ts';

function makeCustomers(count, prefix = 'C') {
  return Array.from({ length: count }, (_, idx) => ({
    CustId: `${prefix}${idx + 1}`,
    CustCode: `${prefix}${String(idx + 1).padStart(3, '0')}`,
    CustName: `Customer ${prefix}-${idx + 1}`,
    InvoiceCount: 1,
    ActualTon: 10,
    ActualBag: 200,
    ActualAmt: 120000,
    SoCount: 1,
    SoTon: 5,
    SoBag: 100,
    SoAmt: 60000,
  }));
}

function makePerson(code, groupKey, groupName, customerCount) {
  return {
    empId: code,
    empCode: code,
    salesName: `Sales ${code}`,
    orgGroupKey: groupKey,
    orgGroupName: groupName,
    positionCode: 'SALE-REP',
    positionName: 'Sales Rep',
    summary: {
      InvoiceCount: customerCount,
      ActualTon: customerCount * 10,
      ActualBag: customerCount * 200,
      ActualAmt: customerCount * 120000,
      SoCount: customerCount,
      SoTon: customerCount * 5,
      SoBag: customerCount * 100,
      SoAmt: customerCount * 60000,
      TargetAmt: 500000,
      AchievedPct: 80,
    },
    customers: makeCustomers(customerCount, code),
  };
}

test('buildSummaryPrintItems preserves org-chart group order, headers, rows, and subtotals', () => {
  const rows = [
    { _groupKey: 'SMGR-ISAN', OrgGroupName: 'Team Isan', EmpCode: 'E2', SalesName: 'Rep B', InvoiceCount: 2, ActualTon: 12, ActualBag: 240, ActualAmt: 150000, SoCount: 1, SoTon: 5, SoBag: 100, SoAmt: 60000, TargetAmt: 200000, AchievedPct: 75 },
    { _groupKey: 'SMGR-NCES', OrgGroupName: 'Team North', EmpCode: 'E1', SalesName: 'Rep A', InvoiceCount: 3, ActualTon: 20, ActualBag: 400, ActualAmt: 250000, SoCount: 2, SoTon: 8, SoBag: 160, SoAmt: 100000, TargetAmt: 200000, AchievedPct: 125 },
  ];
  const groups = [
    { groupKey: 'SMGR-NCES', groupName: 'Team North', rowCount: 1 },
    { groupKey: 'SMGR-ISAN', groupName: 'Team Isan', rowCount: 1 },
  ];

  const items = buildSummaryPrintItems(rows, groups);
  assert.deepEqual(
    items.map(i => `${i.kind}:${i.groupKey}`),
    [
      'group-header:SMGR-NCES',
      'sales-row:SMGR-NCES',
      'group-subtotal:SMGR-NCES',
      'group-header:SMGR-ISAN',
      'sales-row:SMGR-ISAN',
      'group-subtotal:SMGR-ISAN',
    ],
  );
  assert.equal(items[1].kind === 'sales-row' && items[1].rowNo, 1);
  assert.equal(items[4].kind === 'sales-row' && items[4].rowNo, 2);
});

test('paginateSummaryItems avoids orphan group headers and repeats (ต่อ) header on continuation pages', () => {
  const rows = Array.from({ length: 8 }, (_, idx) => ({
    _groupKey: idx < 5 ? 'TEAM_A' : 'TEAM_B',
    OrgGroupName: idx < 5 ? 'Team A' : 'Team B',
    EmpCode: `E${idx + 1}`,
    SalesName: `Rep ${idx + 1}`,
    InvoiceCount: 1,
    ActualTon: 1,
    ActualBag: 20,
    ActualAmt: 10000,
    SoCount: 0,
    SoTon: 0,
    SoBag: 0,
    SoAmt: 0,
  }));
  const items = buildSummaryPrintItems(rows, [
    { groupKey: 'TEAM_A', groupName: 'Team A' },
    { groupKey: 'TEAM_B', groupName: 'Team B' },
  ]);

  // Page limit = 5 -> TEAM_A has 1 header + 5 rows + 1 subtotal (7 items), must continue onto page 2 with continued header
  const pages = paginateSummaryItems(items, 5);
  assert.ok(pages.length >= 2);
  for (const p of pages) {
    assert.ok(p.length > 0, 'no empty summary pages');
    const last = p[p.length - 1];
    assert.notEqual(last.kind, 'group-header', 'must never leave an orphan group header at page bottom');
  }

  // Second page starts with a continued group header for TEAM_A
  assert.equal(pages[1][0].kind, 'group-header');
  assert.equal(pages[1][0].groupKey, 'TEAM_A');
  assert.equal(pages[1][0].continued, true);
});

test('paginateSalespersonPages gives every salesperson fresh page(s) and splits large customer lists cleanly', () => {
  const p1 = makePerson('S1', 'SMGR-NCES', 'Team North', 3);
  const p2 = makePerson('S2', 'SMGR-NCES', 'Team North', 45);
  const p3 = makePerson('S3', 'COUNTER', 'Counter Sales', 0);

  const pages = paginateSalespersonPages([p1, p2, p3], 20);

  // p1 -> 1 page, p2 (45 customers @ 20/page) -> 3 pages (20, 20, 5), p3 (0 customers) -> 1 page = 5 total
  assert.equal(pages.length, 5);

  // Page 0: S1 alone
  assert.equal(pages[0].person.empCode, 'S1');
  assert.equal(pages[0].customers.length, 3);
  assert.equal(pages[0].personPageIndex, 1);
  assert.equal(pages[0].personPageCount, 1);
  assert.equal(pages[0].isFirstPageOfPerson, true);
  assert.equal(pages[0].isLastPageOfPerson, true);

  // Pages 1..3: S2 across 3 continuation pages, subtotal only on last page
  assert.equal(pages[1].person.empCode, 'S2');
  assert.equal(pages[1].customers.length, 20);
  assert.equal(pages[1].startCustomerIndex, 0);
  assert.equal(pages[1].personPageIndex, 1);
  assert.equal(pages[1].personPageCount, 3);
  assert.equal(pages[1].isFirstPageOfPerson, true);
  assert.equal(pages[1].isLastPageOfPerson, false);

  assert.equal(pages[2].person.empCode, 'S2');
  assert.equal(pages[2].customers.length, 20);
  assert.equal(pages[2].startCustomerIndex, 20);
  assert.equal(pages[2].personPageIndex, 2);
  assert.equal(pages[2].isLastPageOfPerson, false);

  assert.equal(pages[3].person.empCode, 'S2');
  assert.equal(pages[3].customers.length, 5);
  assert.equal(pages[3].startCustomerIndex, 40);
  assert.equal(pages[3].personPageIndex, 3);
  assert.equal(pages[3].isLastPageOfPerson, true);

  // Page 4: S3 with 0 customers still gets 1 clean page
  assert.equal(pages[4].person.empCode, 'S3');
  assert.equal(pages[4].customers.length, 0);
  assert.equal(pages[4].isFirstPageOfPerson, true);
  assert.equal(pages[4].isLastPageOfPerson, true);
});

test('buildUnifiedSalesPrintPlan supports all / summary / detail scopes with sequential global page numbers', () => {
  const rows = [
    { _groupKey: 'G1', OrgGroupName: 'Group 1', EmpCode: 'S1', SalesName: 'Sales S1', InvoiceCount: 3, ActualTon: 30, ActualBag: 600, ActualAmt: 360000, SoCount: 3, SoTon: 15, SoBag: 300, SoAmt: 180000 },
    { _groupKey: 'G1', OrgGroupName: 'Group 1', EmpCode: 'S2', SalesName: 'Sales S2', InvoiceCount: 2, ActualTon: 20, ActualBag: 400, ActualAmt: 240000, SoCount: 2, SoTon: 10, SoBag: 200, SoAmt: 120000 },
  ];
  const salespersonPages = [
    makePerson('S1', 'G1', 'Group 1', 25),
    makePerson('S2', 'G1', 'Group 1', 4),
  ];

  const allPlan = buildUnifiedSalesPrintPlan({ rows, salespersonPages, scope: 'all', customerRowsPerPage: 20 });
  assert.equal(allPlan.summaryPageCount, 1);
  assert.equal(allPlan.detailPageCount, 3); // 2 pages for S1 + 1 page for S2
  assert.equal(allPlan.totalPages, 4);
  assert.deepEqual(
    allPlan.pages.map(p => [p.globalPageNumber, p.totalPages, p.kind]),
    [
      [1, 4, 'summary'],
      [2, 4, 'salesperson'],
      [3, 4, 'salesperson'],
      [4, 4, 'salesperson'],
    ],
  );

  const summaryOnly = buildUnifiedSalesPrintPlan({ rows, salespersonPages, scope: 'summary' });
  assert.equal(summaryOnly.summaryPageCount, 1);
  assert.equal(summaryOnly.detailPageCount, 0);
  assert.equal(summaryOnly.totalPages, 1);

  const detailOnly = buildUnifiedSalesPrintPlan({ rows, salespersonPages, scope: 'detail', customerRowsPerPage: 20 });
  assert.equal(detailOnly.summaryPageCount, 0);
  assert.equal(detailOnly.detailPageCount, 3);
  assert.equal(detailOnly.totalPages, 3);
});

test('column width specs sum to 100.00% for A4 landscape horizontal fit', () => {
  const sumPct = (arr) => Number(arr.reduce((acc, s) => acc + parseFloat(s), 0).toFixed(2));
  assert.equal(UNIFIED_SUMMARY_PRINT_COL_WIDTHS.length, 12);
  assert.equal(sumPct(UNIFIED_SUMMARY_PRINT_COL_WIDTHS), 100);
  assert.equal(UNIFIED_CUSTOMER_PRINT_COL_WIDTHS.length, 9);
  assert.equal(sumPct(UNIFIED_CUSTOMER_PRINT_COL_WIDTHS), 100);
  assert.equal(sumPct(computeWeightedWidthsPct([1, 2, 3, 4])), 100);
});

test('isSelfOnly with single row omits redundant group-subtotal item', () => {
  const rows = [
    {
      _groupKey: 'SMGR-NCES',
      OrgGroupName: 'Team North',
      EmpCode: 'E1',
      SalesName: 'Rep A',
      InvoiceCount: 3,
      ActualTon: 20,
      ActualBag: 400,
      ActualAmt: 250000,
      SoCount: 2,
      SoTon: 8,
      SoBag: 160,
      SoAmt: 100000,
      TargetAmt: 200000,
      AchievedPct: 125,
    },
  ];
  const groups = [{ groupKey: 'SMGR-NCES', groupName: 'Team North', rowCount: 1, salespersonCount: 1, hasUnassigned: false }];

  const selfItems = buildSummaryPrintItems(rows, groups, { isSelfOnly: true });
  assert.deepEqual(
    selfItems.map(i => i.kind),
    ['group-header', 'sales-row'],
  );

  const plan = buildUnifiedSalesPrintPlan({ rows, groups, scope: 'summary', isSelfOnly: true });
  assert.equal(plan.summaryPageCount, 1);
  assert.equal(plan.pages[0].kind, 'summary');
  if (plan.pages[0].kind === 'summary') {
    assert.ok(plan.pages[0].items.every(i => i.kind !== 'group-subtotal'));
  }

  // Non-self single row keeps group-subtotal
  const regularItems = buildSummaryPrintItems(rows, groups, { isSelfOnly: false });
  assert.deepEqual(
    regularItems.map(i => i.kind),
    ['group-header', 'sales-row', 'group-subtotal'],
  );
});

test('unassigned rows are excluded from salespersonCount headcount on group headers and subtotals', () => {
  const rows = [
    { _groupKey: 'TEAM_A', OrgGroupName: 'Team A', EmpCode: 'E1', SalesName: 'Rep A', InvoiceCount: 2, ActualTon: 10, ActualBag: 200, ActualAmt: 100000, SoCount: 0, SoTon: 0, SoBag: 0, SoAmt: 0 },
    { _groupKey: 'TEAM_A', OrgGroupName: 'Team A', EmpCode: 'E2', SalesName: 'Rep B', InvoiceCount: 1, ActualTon: 5, ActualBag: 100, ActualAmt: 50000, SoCount: 0, SoTon: 0, SoBag: 0, SoAmt: 0 },
    { _groupKey: 'TEAM_A', OrgGroupName: 'Team A', EmpCode: 'UNASSIGNED', SalesName: 'ไม่ระบุพนักงานขาย', isUnassigned: true, InvoiceCount: 1, ActualTon: 3, ActualBag: 60, ActualAmt: 30000, SoCount: 0, SoTon: 0, SoBag: 0, SoAmt: 0 },
    { _groupKey: 'UNASSIGNED', OrgGroupName: 'ไม่ระบุทีม', EmpCode: '', SalesName: 'ไม่ระบุพนักงานขาย', InvoiceCount: 2, ActualTon: 4, ActualBag: 80, ActualAmt: 40000, SoCount: 0, SoTon: 0, SoBag: 0, SoAmt: 0 },
  ];

  assert.equal(isSalesRowUnassigned(rows[0]), false);
  assert.equal(isSalesRowUnassigned(rows[2]), true);
  assert.equal(isSalesRowUnassigned(rows[3]), true);

  const items = buildSummaryPrintItems(rows);
  const teamAHeader = items.find(i => i.kind === 'group-header' && i.groupKey === 'TEAM_A');
  const teamASubtotal = items.find(i => i.kind === 'group-subtotal' && i.groupKey === 'TEAM_A');
  assert.ok(teamAHeader && teamAHeader.kind === 'group-header');
  assert.equal(teamAHeader.rowCount, 3);
  assert.equal(teamAHeader.salespersonCount, 2);
  assert.equal(teamAHeader.hasUnassigned, true);
  assert.equal(formatPrintHeadcount(teamAHeader.salespersonCount, teamAHeader.hasUnassigned, 'คน'), '2 คน + ไม่ระบุ');

  assert.ok(teamASubtotal && teamASubtotal.kind === 'group-subtotal');
  assert.equal(teamASubtotal.salespersonCount, 2);
  assert.equal(teamASubtotal.hasUnassigned, true);

  const unassignedHeader = items.find(i => i.kind === 'group-header' && i.groupKey === 'UNASSIGNED');
  assert.ok(unassignedHeader && unassignedHeader.kind === 'group-header');
  assert.equal(unassignedHeader.salespersonCount, 0);
  assert.equal(unassignedHeader.hasUnassigned, true);
  assert.equal(formatPrintHeadcount(unassignedHeader.salespersonCount, unassignedHeader.hasUnassigned, 'คน'), 'ไม่ระบุพนักงานขาย');
});

test('Kanit 10pt landscape default row capacities are 26 summary / 24 customer rows per page', () => {
  assert.equal(SUMMARY_ROWS_PER_LANDSCAPE_PAGE, 26);
  assert.equal(CUSTOMER_ROWS_PER_LANDSCAPE_PAGE, 24);
});
