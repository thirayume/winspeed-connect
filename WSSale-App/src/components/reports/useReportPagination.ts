import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReportData, ResolvedReportTemplateDto } from '../../services/api';

export interface PaginationRowMetric {
  heightPx: number;
  headingHeightPx?: number;
  isGroupStart?: boolean;
}

export interface ComputePageRowCountsParams {
  page1BudgetPx: number;
  nextPageBudgetPx: number;
  lastPageFooterPx: number;
  rows: PaginationRowMetric[];
}

function safePositive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function safeNonNegative(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function rowChargePx(row: PaginationRowMetric, isFirstOnPage: boolean): number {
  const bodyH = safePositive(row.heightPx, 1);
  const headH = safeNonNegative(row.headingHeightPx);
  const includeHeading = headH > 0 && (isFirstOnPage || Boolean(row.isGroupStart));
  return bodyH + (includeHeading ? headH : 0);
}

function measureSlicePx(rows: PaginationRowMetric[], start: number, end: number): number {
  let total = 0;
  for (let i = start; i < end; i += 1) {
    total += rowChargePx(rows[i], i === start);
  }
  return total;
}

/**
 * Pure pagination packer:
 * - Packs as many rows as physically fit inside `page1BudgetPx` (page 0) and `nextPageBudgetPx` (page 1+).
 * - Never orphans a group heading (`headingHeightPx` is charged together with its first data row
 *   when starting a group OR repeating at the top of a new page).
 * - Reserves `lastPageFooterPx` on the final page (pushes trailing row(s) onto a new page when the
 *   final page overflows once the footer is added, keeping >= 1 row on the final page when possible).
 * - Always returns a non-empty array of positive integers summing to `rows.length` (or `[0]` when empty).
 */
export function computePageRowCounts(params: ComputePageRowCountsParams): number[] {
  const { rows } = params;
  if (!Array.isArray(rows) || rows.length === 0) return [0];

  const page1Budget = safePositive(params.page1BudgetPx, 1);
  const nextPageBudget = safePositive(params.nextPageBudgetPx, page1Budget);
  const footerPx = safeNonNegative(params.lastPageFooterPx);

  const pages: Array<{ start: number; count: number; usedPx: number }> = [];
  let cursor = 0;

  while (cursor < rows.length) {
    const budget = pages.length === 0 ? page1Budget : nextPageBudget;
    let count = 0;
    let usedPx = 0;

    while (cursor + count < rows.length) {
      const charge = rowChargePx(rows[cursor + count], count === 0);
      if (count > 0 && usedPx + charge > budget) {
        break;
      }
      usedPx += charge;
      count += 1;
    }

    pages.push({ start: cursor, count, usedPx });
    cursor += count;
  }

  // Reserve `lastPageFooterPx` on the final page without starving earlier pages.
  if (footerPx > 0 && pages.length > 0) {
    const last = pages[pages.length - 1];
    const lastBudget = pages.length === 1 ? page1Budget : nextPageBudget;
    if (last.usedPx + footerPx > lastBudget && last.count > 1) {
      const end = last.start + last.count;
      // Push the minimum number of trailing rows needed so the current last page fits
      // or a single trailing row starts the new final page alongside the footer.
      let newCount = last.count - 1;
      while (newCount > 1) {
        const trailingPx = measureSlicePx(rows, last.start + newCount, end);
        const remainingPx = measureSlicePx(rows, last.start, last.start + newCount);
        if (trailingPx + footerPx <= nextPageBudget && remainingPx <= lastBudget) {
          break;
        }
        // Only pull more rows onto the final page if the trailing chunk + footer still fits.
        const nextTrailingPx = measureSlicePx(rows, last.start + newCount - 1, end);
        if (nextTrailingPx + footerPx <= nextPageBudget) {
          newCount -= 1;
        } else {
          break;
        }
      }
      const splitStart = last.start + newCount;
      const tailCount = end - splitStart;
      last.count = newCount;
      last.usedPx = measureSlicePx(rows, last.start, splitStart);
      pages.push({
        start: splitStart,
        count: tailCount,
        usedPx: measureSlicePx(rows, splitStart, end),
      });
    }
  }

  return pages.map(p => p.count);
}

function sameCounts(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function buildInitialCounts(rowCount: number, defaultLimit: number): number[] {
  if (rowCount <= 0) return [0];
  const limit = Math.max(1, Math.floor(defaultLimit) || 1);
  const counts: number[] = [];
  for (let remaining = rowCount; remaining > 0; remaining -= limit) {
    counts.push(Math.min(limit, remaining));
  }
  return counts;
}

function outerHeightPx(el: HTMLElement | null): number {
  if (!el) return 0;
  const css = getComputedStyle(el);
  const px = (v: string) => parseFloat(v) || 0;
  // Use unscaled offsetHeight so CSS transform: scale(...) on the preview wrapper never skews pagination.
  return el.offsetHeight + px(css.marginTop) + px(css.marginBottom);
}

/**
 * Bidirectional DOM-measured report paginator.
 * Reserves exact space for Page 1 header (including ReportContext) vs Page 2+ running header, thead,
 * group headings paired with their first data row, tfoot, and final footer/signatures.
 * Uses unscaled offsetHeight so responsive preview scaling never breaks measurements.
 * Capped at 6 convergence passes so layout never oscillates.
 */
export function useReportPagination(
  data: ReportData,
  template: ResolvedReportTemplateDto | null,
  pageHeightMm: number,
  defaultLimit: number,
  printMarginMm = 6,
  layoutKey = '',
  bottomMarginMm = 11,
) {
  const areaRef = useRef<HTMLDivElement>(null);
  const fontsReadyRef = useRef(false);
  const passStateRef = useRef<{ key: string; passes: number; seen: Set<string> }>({
    key: '',
    passes: 0,
    seen: new Set(),
  });

  const [layout, setLayout] = useState<{
    data: ReportData;
    template: ResolvedReportTemplateDto | null;
    pageHeightMm: number;
    printMarginMm: number;
    bottomMarginMm: number;
    layoutKey: string;
    counts: number[];
  }>(() => ({
    data,
    template,
    pageHeightMm,
    printMarginMm,
    bottomMarginMm,
    layoutKey,
    counts: buildInitialCounts(data.rows.length, defaultLimit),
  }));

  const rowCounts = useMemo(() => {
    const matches =
      layout.data === data &&
      layout.template === template &&
      layout.pageHeightMm === pageHeightMm &&
      layout.printMarginMm === printMarginMm &&
      layout.bottomMarginMm === bottomMarginMm &&
      layout.layoutKey === layoutKey;
    if (!matches) {
      return buildInitialCounts(data.rows.length, defaultLimit);
    }
    const sum = layout.counts.reduce((acc, c) => acc + c, 0);
    if (data.rows.length === 0) return [0];
    if (sum !== data.rows.length) {
      return buildInitialCounts(data.rows.length, defaultLimit);
    }
    return layout.counts;
  }, [layout, data, template, pageHeightMm, printMarginMm, bottomMarginMm, layoutKey, defaultLimit]);

  const pages = useMemo(() => {
    if (data.rows.length === 0) return [[]] as ReportData['rows'][];
    const result: ReportData['rows'][] = [];
    let offset = 0;
    for (const count of rowCounts) {
      if (count <= 0) continue;
      result.push(data.rows.slice(offset, offset + count));
      offset += count;
    }
    return result.length ? result : [[]];
  }, [data, rowCounts]);

  const measure = useCallback(() => {
    if (typeof window !== 'undefined' && window.matchMedia?.('print').matches) return;
    const area = areaRef.current;
    if (!area || data.rows.length === 0) return;

    const elements = Array.from(area.querySelectorAll<HTMLElement>('.report-page'))
      .filter(el => !el.hasAttribute('data-testid') || el.getAttribute('data-testid') !== 'budget-project-appendix');
    if (elements.length === 0) return;

    const cycleKey = `${pageHeightMm}:${printMarginMm}:${bottomMarginMm}:${defaultLimit}:${layoutKey}:${data.rows.length}:${fontsReadyRef.current ? 'f1' : 'f0'}`;
    if (
      passStateRef.current.key !== cycleKey ||
      layout.data !== data ||
      layout.template !== template ||
      layout.layoutKey !== layoutKey
    ) {
      passStateRef.current = {
        key: cycleKey,
        passes: 0,
        seen: new Set([rowCounts.join(',')]),
      };
    }

    if (passStateRef.current.passes >= 6) return;

    // Exact printable content area height (top margin + bottom margin reserved for @page margin box + 1.5mm guard).
    const printablePx = Math.floor((pageHeightMm - printMarginMm - bottomMarginMm - 1.5) * (96 / 25.4));

    const firstPage = elements[0];
    const lastPage = elements[elements.length - 1];
    const secondPage = elements.length > 1 ? elements[1] : null;

    const page1HeaderEl = firstPage.querySelector<HTMLElement>('[data-report-header="true"]');
    const page2HeaderEl = secondPage?.querySelector<HTMLElement>('[data-report-header="true"]') ?? null;
    const page1HeaderPx = outerHeightPx(page1HeaderEl);
    // When only 1 page is rendered initially, estimate compact 1-line running header for Page 2+.
    const page2HeaderPx = page2HeaderEl ? outerHeightPx(page2HeaderEl) : Math.min(page1HeaderPx, 30);

    const firstTable = firstPage.querySelector<HTMLTableElement>('table[data-report-rows]');
    const theadPx = firstTable?.tHead ? firstTable.tHead.offsetHeight : 0;

    // Measure table wrapper bottom/top margins once so they aren't lost in the budget.
    const tableWrap = firstTable?.parentElement ?? null;
    const wrapCss = tableWrap ? getComputedStyle(tableWrap) : null;
    const tableWrapMarginsPx = wrapCss
      ? (parseFloat(wrapCss.marginTop) || 0) + (parseFloat(wrapCss.marginBottom) || 0)
      : 0;

    const lastTable = lastPage.querySelector<HTMLTableElement>('table[data-report-rows]');
    const tfootPx = lastTable?.tFoot ? lastTable.tFoot.offsetHeight : 0;

    // Regular (non-last) thin page footer vs full final-page footer (with optional signatures/terms).
    // Measure offsetHeight ONLY (never computed marginTop, since mt-auto flex-fills all remaining page height!).
    const regularFooterEl = elements.length > 1
      ? firstPage.querySelector<HTMLElement>('[data-report-footer="true"]')
      : null;
    const lastFooterEl = lastPage.querySelector<HTMLElement>('[data-report-footer="true"]');
    const lastFooterPx = lastFooterEl ? lastFooterEl.offsetHeight : 0;
    const thinFooterPx = regularFooterEl ? regularFooterEl.offsetHeight : Math.min(lastFooterPx, 28);

    const page1BudgetPx = Math.max(40, printablePx - page1HeaderPx - theadPx - tableWrapMarginsPx - thinFooterPx);
    const nextPageBudgetPx = Math.max(40, printablePx - page2HeaderPx - theadPx - tableWrapMarginsPx - thinFooterPx);
    const lastPageFooterPx = Math.max(0, tfootPx + Math.max(0, lastFooterPx - thinFooterPx));

    // Measure every rendered data row with unscaled offsetHeight, pairing group headings and trailing extras.
    const measuredRows: PaginationRowMetric[] = [];
    for (const pageEl of elements) {
      const table = pageEl.querySelector<HTMLTableElement>('table[data-report-rows]');
      const tbody = table?.tBodies?.[0];
      if (!tbody) continue;

      let pendingHeadingPx = 0;
      let pendingIsGroupStart = false;
      let lastRowIndexInPage = -1;

      for (const child of Array.from(tbody.children)) {
        const tr = child as HTMLElement;
        if (tr.hasAttribute('data-row-index')) {
          const h = Math.max(1, tr.offsetHeight);
          measuredRows.push({
            heightPx: h,
            headingHeightPx: pendingHeadingPx,
            isGroupStart: pendingIsGroupStart,
          });
          lastRowIndexInPage = measuredRows.length - 1;
          pendingHeadingPx = 0;
          pendingIsGroupStart = false;
        } else if (tr.hasAttribute('data-group-heading')) {
          pendingHeadingPx += tr.offsetHeight;
          pendingIsGroupStart = true;
        } else {
          const extraH = tr.offsetHeight;
          if (lastRowIndexInPage >= 0 && tr.hasAttribute('data-row-extra')) {
            measuredRows[lastRowIndexInPage].heightPx += extraH;
          } else if (extraH > 0) {
            pendingHeadingPx += extraH;
            pendingIsGroupStart = true;
          }
        }
      }
    }

    if (measuredRows.length !== data.rows.length) return;

    const nextCounts = computePageRowCounts({
      page1BudgetPx,
      nextPageBudgetPx,
      lastPageFooterPx,
      rows: measuredRows,
    });

    if (sameCounts(nextCounts, rowCounts)) return;

    const sig = nextCounts.join(',');
    if (passStateRef.current.seen.has(sig)) return;

    passStateRef.current.seen.add(sig);
    passStateRef.current.passes += 1;

    setLayout({
      data,
      template,
      pageHeightMm,
      printMarginMm,
      bottomMarginMm,
      layoutKey,
      counts: nextCounts,
    });
  }, [data, template, pageHeightMm, printMarginMm, bottomMarginMm, layoutKey, defaultLimit, layout.data, layout.template, layout.layoutKey, rowCounts]);

  useLayoutEffect(() => {
    measure();
  }, [measure]);

  useEffect(() => {
    let active = true;
    const remeasure = () => {
      if (!active) return;
      passStateRef.current.passes = 0;
      passStateRef.current.seen.clear();
      measure();
    };
    if (document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (!active) return;
        fontsReadyRef.current = true;
        remeasure();
      });
    } else {
      fontsReadyRef.current = true;
    }
    window.addEventListener('resize', remeasure);
    return () => {
      active = false;
      window.removeEventListener('resize', remeasure);
    };
  }, [measure]);

  return { pages, areaRef };
}
