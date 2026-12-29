export interface UnifiedSalesMetricsLike {
  InvoiceCount: number;
  ActualTon: number;
  ActualBag: number;
  ActualAmt: number;
  SoCount: number;
  SoTon: number;
  SoBag: number;
  SoAmt: number;
  TargetAmt?: number | null;
  AchievedPct?: number | null;
  TargetState?: string | null;
}

export interface UnifiedSalesGroupLike {
  groupKey?: string;
  groupName?: string;
  key?: string;
  id?: string;
  name?: string;
  headPositionCode?: string | null;
  tier?: number | null;
  rowCount?: number;
  salespersonCount?: number;
  hasUnassigned?: boolean;
  subtotal?: UnifiedSalesMetricsLike;
}

export interface UnifiedSalesCustomerLike {
  CustId?: string | number | null;
  CustCode?: string | null;
  CustName: string;
  InvoiceCount: number;
  ActualTon: number;
  ActualBag: number;
  ActualAmt: number;
  SoCount: number;
  SoTon: number;
  SoBag: number;
  SoAmt: number;
}

export interface UnifiedSalesPersonPageLike {
  empId?: string | number | null;
  empCode: string;
  salesName: string;
  orgGroupKey: string;
  orgGroupName: string;
  positionCode?: string | null;
  positionName?: string | null;
  isUnassigned?: boolean;
  unassignedNote?: string | null;
  summary: UnifiedSalesMetricsLike;
  customers: UnifiedSalesCustomerLike[];
}

export const UNASSIGNED_SALES_LABEL = 'ไม่ระบุพนักงานขาย';

export function isSalesRowUnassigned(row: Record<string, unknown>): boolean {
  return Boolean(row.isUnassigned) || String(row.SalesName || '') === UNASSIGNED_SALES_LABEL;
}

export function formatPrintHeadcount(
  realCount: number,
  hasUnassigned: boolean,
  unit = 'คน',
): string {
  if (hasUnassigned && realCount > 0) return `${realCount} ${unit} + ไม่ระบุ`;
  if (hasUnassigned && realCount === 0) return UNASSIGNED_SALES_LABEL;
  return `${realCount} ${unit}`;
}

export type UnifiedSummaryPrintItem =
  | {
      kind: 'group-header';
      groupKey: string;
      groupName: string;
      rowCount: number;
      salespersonCount: number;
      hasUnassigned: boolean;
      continued?: boolean;
    }
  | {
      kind: 'sales-row';
      groupKey: string;
      groupName: string;
      row: Record<string, unknown>;
      rowNo: number;
    }
  | {
      kind: 'group-subtotal';
      groupKey: string;
      groupName: string;
      rowCount: number;
      salespersonCount: number;
      hasUnassigned: boolean;
      subtotal: UnifiedSalesMetricsLike;
    };

export interface UnifiedSummaryPrintPage {
  kind: 'summary';
  globalPageNumber: number;
  totalPages: number;
  sectionPageIndex: number;
  sectionPageCount: number;
  items: UnifiedSummaryPrintItem[];
  isLastSummaryPage: boolean;
}

export interface UnifiedSalespersonDetailPrintPage {
  kind: 'salesperson';
  globalPageNumber: number;
  totalPages: number;
  personIndex: number;
  person: UnifiedSalesPersonPageLike;
  customers: UnifiedSalesCustomerLike[];
  startCustomerIndex: number;
  personPageIndex: number;
  personPageCount: number;
  isFirstPageOfPerson: boolean;
  isLastPageOfPerson: boolean;
}

export type UnifiedSalesPrintPage = UnifiedSummaryPrintPage | UnifiedSalespersonDetailPrintPage;

export type UnifiedSalesPrintScope = 'all' | 'summary' | 'detail';

export const SUMMARY_ROWS_PER_LANDSCAPE_PAGE = 26;
export const CUSTOMER_ROWS_PER_LANDSCAPE_PAGE = 24;

function toNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function sumRowsToMetrics(rows: Record<string, unknown>[]): UnifiedSalesMetricsLike {
  let InvoiceCount = 0;
  let ActualTon = 0;
  let ActualBag = 0;
  let ActualAmt = 0;
  let SoCount = 0;
  let SoTon = 0;
  let SoBag = 0;
  let SoAmt = 0;
  let targetSum = 0;
  let hasTarget = false;

  for (const r of rows) {
    InvoiceCount += toNum(r.InvoiceCount);
    ActualTon += toNum(r.ActualTon);
    ActualBag += toNum(r.ActualBag);
    ActualAmt += toNum(r.ActualAmt);
    SoCount += toNum(r.SoCount);
    SoTon += toNum(r.SoTon);
    SoBag += toNum(r.SoBag);
    SoAmt += toNum(r.SoAmt);
    if (r.TargetAmt !== null && r.TargetAmt !== undefined && r.TargetAmt !== '') {
      const t = Number(r.TargetAmt);
      if (Number.isFinite(t)) {
        targetSum += t;
        hasTarget = true;
      }
    }
  }

  const TargetAmt = hasTarget ? Math.round(targetSum * 100) / 100 : null;
  const AchievedPct =
    TargetAmt !== null && TargetAmt > 0
      ? Math.round((ActualAmt / TargetAmt) * 10000) / 100
      : null;

  return {
    InvoiceCount,
    ActualTon: Math.round(ActualTon * 1000) / 1000,
    ActualBag: Math.round(ActualBag * 100) / 100,
    ActualAmt: Math.round(ActualAmt * 100) / 100,
    SoCount,
    SoTon: Math.round(SoTon * 1000) / 1000,
    SoBag: Math.round(SoBag * 100) / 100,
    SoAmt: Math.round(SoAmt * 100) / 100,
    TargetAmt,
    AchievedPct,
  };
}

export function buildSummaryPrintItems(
  rows: Record<string, unknown>[],
  groups?: UnifiedSalesGroupLike[] | null,
  options?: { isSelfOnly?: boolean },
): UnifiedSummaryPrintItem[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const isSelfOnly = Boolean(options?.isSelfOnly);

  const groupMetaByKey = new Map<
    string,
    {
      groupName: string;
      subtotal?: UnifiedSalesMetricsLike;
      salespersonCount?: number;
      hasUnassigned?: boolean;
    }
  >();
  const orderedKeys: string[] = [];

  if (Array.isArray(groups)) {
    for (const g of groups) {
      const k = String(g.groupKey || g.key || g.id || '').trim();
      if (!k) continue;
      if (!groupMetaByKey.has(k)) {
        orderedKeys.push(k);
      }
      groupMetaByKey.set(k, {
        groupName: String(g.groupName || g.name || k),
        subtotal: g.subtotal,
        salespersonCount: g.salespersonCount,
        hasUnassigned: g.hasUnassigned,
      });
    }
  }

  const rowsByGroup = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const k = String(row._groupKey || 'UNASSIGNED').trim() || 'UNASSIGNED';
    if (!rowsByGroup.has(k)) rowsByGroup.set(k, []);
    rowsByGroup.get(k)!.push(row);
    if (!groupMetaByKey.has(k)) {
      orderedKeys.push(k);
      groupMetaByKey.set(k, {
        groupName: String(row.OrgGroupName || k),
      });
    }
  }

  const items: UnifiedSummaryPrintItem[] = [];
  let rowNo = 0;

  for (const groupKey of orderedKeys) {
    const groupRows = rowsByGroup.get(groupKey);
    if (!groupRows || groupRows.length === 0) continue;
    const meta = groupMetaByKey.get(groupKey)!;
    const unassignedInGroup = groupRows.filter(isSalesRowUnassigned).length;
    const salespersonCount =
      meta.salespersonCount != null
        ? meta.salespersonCount
        : Math.max(0, groupRows.length - unassignedInGroup);
    const hasUnassigned =
      meta.hasUnassigned != null ? meta.hasUnassigned : unassignedInGroup > 0;

    items.push({
      kind: 'group-header',
      groupKey,
      groupName: meta.groupName,
      rowCount: groupRows.length,
      salespersonCount,
      hasUnassigned,
    });
    for (const r of groupRows) {
      rowNo += 1;
      items.push({
        kind: 'sales-row',
        groupKey,
        groupName: meta.groupName,
        row: r,
        rowNo,
      });
    }
    if (!(isSelfOnly && rows.length === 1)) {
      items.push({
        kind: 'group-subtotal',
        groupKey,
        groupName: meta.groupName,
        rowCount: groupRows.length,
        salespersonCount,
        hasUnassigned,
        subtotal: meta.subtotal || sumRowsToMetrics(groupRows),
      });
    }
  }

  return items;
}

export function paginateSummaryItems(
  items: UnifiedSummaryPrintItem[],
  maxRowsPerPage: number = SUMMARY_ROWS_PER_LANDSCAPE_PAGE,
): UnifiedSummaryPrintItem[][] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const limit = Math.max(4, Math.floor(maxRowsPerPage));
  const pages: UnifiedSummaryPrintItem[][] = [];
  let current: UnifiedSummaryPrintItem[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const remainingSlots = limit - current.length;

    // Never leave an orphan group-header alone at the bottom of a page
    if (item.kind === 'group-header' && remainingSlots <= 1 && current.length > 0) {
      pages.push(current);
      current = [];
    } else if (remainingSlots <= 0 && current.length > 0) {
      pages.push(current);
      current = [];
      // If continuing a group onto a new page, repeat its group header with (ต่อ)
      if (item.kind === 'sales-row' || item.kind === 'group-subtotal') {
        current.push({
          kind: 'group-header',
          groupKey: item.groupKey,
          groupName: item.groupName,
          rowCount: 0,
          salespersonCount: 0,
          hasUnassigned: false,
          continued: true,
        });
      }
    }

    current.push(item);
  }

  if (current.length > 0) {
    pages.push(current);
  }

  return pages;
}

export function paginateSalespersonPages(
  salespersonPages: UnifiedSalesPersonPageLike[] | null | undefined,
  maxCustomerRowsPerPage: number = CUSTOMER_ROWS_PER_LANDSCAPE_PAGE,
): Array<Omit<UnifiedSalespersonDetailPrintPage, 'globalPageNumber' | 'totalPages'>> {
  if (!Array.isArray(salespersonPages) || salespersonPages.length === 0) return [];
  const limit = Math.max(5, Math.floor(maxCustomerRowsPerPage));
  const result: Array<Omit<UnifiedSalespersonDetailPrintPage, 'globalPageNumber' | 'totalPages'>> = [];

  salespersonPages.forEach((person, personIndex) => {
    const customers = Array.isArray(person.customers) ? person.customers : [];
    if (customers.length === 0) {
      result.push({
        kind: 'salesperson',
        personIndex,
        person,
        customers: [],
        startCustomerIndex: 0,
        personPageIndex: 1,
        personPageCount: 1,
        isFirstPageOfPerson: true,
        isLastPageOfPerson: true,
      });
      return;
    }

    const totalForPerson = Math.ceil(customers.length / limit);
    for (let chunkIdx = 0; chunkIdx < totalForPerson; chunkIdx += 1) {
      const start = chunkIdx * limit;
      const slice = customers.slice(start, start + limit);
      result.push({
        kind: 'salesperson',
        personIndex,
        person,
        customers: slice,
        startCustomerIndex: start,
        personPageIndex: chunkIdx + 1,
        personPageCount: totalForPerson,
        isFirstPageOfPerson: chunkIdx === 0,
        isLastPageOfPerson: chunkIdx === totalForPerson - 1,
      });
    }
  });

  return result;
}

export function buildUnifiedSalesPrintPlan(options: {
  rows: Record<string, unknown>[];
  groups?: UnifiedSalesGroupLike[] | null;
  salespersonPages?: UnifiedSalesPersonPageLike[] | null;
  scope?: UnifiedSalesPrintScope;
  isSelfOnly?: boolean;
  summaryRowsPerPage?: number;
  customerRowsPerPage?: number;
}): {
  pages: UnifiedSalesPrintPage[];
  summaryPageCount: number;
  detailPageCount: number;
  totalPages: number;
} {
  const scope = options.scope || 'all';
  const rawSummaryPages =
    scope === 'detail'
      ? []
      : paginateSummaryItems(
          buildSummaryPrintItems(options.rows, options.groups, {
            isSelfOnly: Boolean(options.isSelfOnly),
          }),
          options.summaryRowsPerPage ?? SUMMARY_ROWS_PER_LANDSCAPE_PAGE,
        );

  // If summary scope is selected and there are 0 rows, keep 1 clean empty summary page
  const summarySlices =
    scope !== 'detail' && rawSummaryPages.length === 0 ? [[]] : rawSummaryPages;

  const rawDetailPages =
    scope === 'summary'
      ? []
      : paginateSalespersonPages(
          options.salespersonPages,
          options.customerRowsPerPage ?? CUSTOMER_ROWS_PER_LANDSCAPE_PAGE,
        );

  const summaryPageCount = summarySlices.length;
  const detailPageCount = rawDetailPages.length;
  const totalPages = summaryPageCount + detailPageCount;

  const pages: UnifiedSalesPrintPage[] = [];

  summarySlices.forEach((items, idx) => {
    pages.push({
      kind: 'summary',
      globalPageNumber: pages.length + 1,
      totalPages,
      sectionPageIndex: idx + 1,
      sectionPageCount: summaryPageCount,
      items,
      isLastSummaryPage: idx === summaryPageCount - 1,
    });
  });

  rawDetailPages.forEach((detail) => {
    pages.push({
      ...detail,
      globalPageNumber: pages.length + 1,
      totalPages,
    });
  });

  return { pages, summaryPageCount, detailPageCount, totalPages };
}

export function computeWeightedWidthsPct(weights: number[]): string[] {
  const safe = weights.map(w => (Number.isFinite(w) && w > 0 ? w : 1));
  const total = safe.reduce((acc, w) => acc + w, 0) || 1;
  const raw = safe.map(w => Number(((w / total) * 100).toFixed(2)));
  const sumExceptLast = raw.slice(0, -1).reduce((a, b) => a + b, 0);
  if (raw.length > 0) {
    raw[raw.length - 1] = Number(Math.max(0.01, 100 - sumExceptLast).toFixed(2));
  }
  return raw.map(v => `${v}%`);
}

export const UNIFIED_SUMMARY_PRINT_COL_WIDTHS = computeWeightedWidthsPct([
  3.5, // #
  14.5, // พนักงานขาย
  11.0, // ตำแหน่ง
  5.5, // บิลขาย
  7.5, // ขายจริง (ตัน)
  7.0, // กระสอบ
  11.0, // ยอดขายสุทธิ (฿)
  5.5, // จำนวน SO
  7.5, // ยอดจอง (ตัน)
  10.5, // มูลค่า SO (฿)
  10.5, // เป้ายอดขาย (฿)
  6.0, // % บรรลุ
]);

export const UNIFIED_CUSTOMER_PRINT_COL_WIDTHS = computeWeightedWidthsPct([
  4.0, // #
  30.0, // ลูกค้า
  7.0, // บิลขาย
  9.0, // ขายจริง (ตัน)
  8.0, // กระสอบ
  13.5, // ยอดขายสุทธิ (฿)
  7.0, // จำนวน SO
  9.0, // ยอดจอง (ตัน)
  12.5, // มูลค่า SO (฿)
]);
