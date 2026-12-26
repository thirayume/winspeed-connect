import test from 'node:test';
import assert from 'node:assert/strict';
import { computePageRowCounts } from '../src/components/reports/useReportPagination.ts';

function sum(nums) {
  return nums.reduce((a, b) => a + b, 0);
}

test('empty rows returns [0]', () => {
  assert.deepEqual(
    computePageRowCounts({
      page1BudgetPx: 500,
      nextPageBudgetPx: 600,
      lastPageFooterPx: 80,
      rows: [],
    }),
    [0],
  );
});

test('Page 1 packs maximum rows and Page 2+ smaller header packs MORE rows than Page 1', () => {
  const rows = Array.from({ length: 100 }, () => ({ heightPx: 20 }));
  const counts = computePageRowCounts({
    page1BudgetPx: 400, // fits 20 rows exactly
    nextPageBudgetPx: 500, // fits 25 rows exactly (smaller running header)
    lastPageFooterPx: 60, // pushes footer onto last page cleanly
    rows,
  });

  assert.equal(sum(counts), rows.length);
  assert.ok(counts.every(c => c > 0));
  assert.equal(counts[0], 20);
  assert.equal(counts[1], 25);
  assert.ok(counts[1] > counts[0], 'Page 2+ should pack more rows than Page 1');
  assert.deepEqual(counts, [20, 25, 25, 25, 5]);
});

test('group headings are never orphaned at the bottom of a page and repeated headings are charged', () => {
  const rows = [
    { heightPx: 20 },
    { heightPx: 20 },
    { heightPx: 20 },
    { heightPx: 20 },
    // Row 4 starts a new group: heading (25px) + body (20px) = 45px.
    // Remaining budget on Page 1 is 100 - 80 = 20px -> must move to Page 2!
    { heightPx: 20, headingHeightPx: 25, isGroupStart: true },
    { heightPx: 20 },
    // Row 6 starts on Page 3 if it has a repeating heading (25px) + body (20px) = 45px.
    { heightPx: 20, headingHeightPx: 25, isGroupStart: false },
  ];

  const counts = computePageRowCounts({
    page1BudgetPx: 100,
    nextPageBudgetPx: 100,
    lastPageFooterPx: 0,
    rows,
  });

  assert.equal(sum(counts), rows.length);
  // Page 1 takes rows 0..3 (80px), cannot fit row 4 (45px) -> 4 rows.
  // Page 2 starts with row 4 (25+20=45px), then row 5 (20px -> 65px), then row 6 (20px -> 85px, no heading since same group).
  assert.deepEqual(counts, [4, 3]);

  // Now verify repeated heading on a new page IS charged when starting that page:
  const repeatRows = [
    { heightPx: 30 },
    { heightPx: 30 },
    // Page 2 starts here with repeating heading (30px) + body (30px) = 60px.
    { heightPx: 30, headingHeightPx: 30, isGroupStart: false },
    { heightPx: 30 },
  ];
  const repeatCounts = computePageRowCounts({
    page1BudgetPx: 60,
    nextPageBudgetPx: 70, // fits repeated heading (30) + row 2 (30) = 60, NOT row 3 (90)
    lastPageFooterPx: 0,
    rows: repeatRows,
  });
  assert.equal(sum(repeatCounts), repeatRows.length);
  assert.deepEqual(repeatCounts, [2, 1, 1]);
});

test('footer height is reserved on the final page without starving Page 1', () => {
  // Single page fits 5 rows (100px) without footer, overflows with 35px footer -> pushes 1 trailing row.
  const fiveRows = Array.from({ length: 5 }, () => ({ heightPx: 20 }));
  const splitCounts = computePageRowCounts({
    page1BudgetPx: 100,
    nextPageBudgetPx: 120,
    lastPageFooterPx: 35,
    rows: fiveRows,
  });
  assert.equal(sum(splitCounts), 5);
  assert.ok(splitCounts.every(c => c > 0));
  assert.deepEqual(splitCounts, [4, 1]);

  // Multi-page: Page 1 stays fully packed at 5 rows even though final page needs footer space.
  const elevenRows = Array.from({ length: 11 }, () => ({ heightPx: 20 }));
  const multiCounts = computePageRowCounts({
    page1BudgetPx: 100,
    nextPageBudgetPx: 120, // fits 6 rows without footer
    lastPageFooterPx: 40, // Page 2 (6 rows = 120px) + 40px footer overflows -> pushes 1 row to Page 3
    rows: elevenRows,
  });
  assert.equal(sum(multiCounts), 11);
  assert.equal(multiCounts[0], 5, 'Page 1 must stay maximally packed');
  assert.deepEqual(multiCounts, [5, 5, 1]);

  // Single oversized row still produces [1] instead of empty pages.
  const oneRow = [{ heightPx: 200 }];
  assert.deepEqual(
    computePageRowCounts({
      page1BudgetPx: 100,
      nextPageBudgetPx: 100,
      lastPageFooterPx: 80,
      rows: oneRow,
    }),
    [1],
  );
});

test('always returns positive integers summing to rows.length even with tight budgets', () => {
  const rows = [
    { heightPx: 15, headingHeightPx: 20, isGroupStart: true },
    { heightPx: 30 },
    { heightPx: 45, headingHeightPx: 10, isGroupStart: true },
    { heightPx: 12 },
    { heightPx: 12 },
    { heightPx: 12 },
  ];
  const counts = computePageRowCounts({
    page1BudgetPx: 25,
    nextPageBudgetPx: 25,
    lastPageFooterPx: 50,
    rows,
  });
  assert.ok(counts.length > 0);
  assert.ok(counts.every(c => Number.isInteger(c) && c >= 1));
  assert.equal(sum(counts), rows.length);
});
