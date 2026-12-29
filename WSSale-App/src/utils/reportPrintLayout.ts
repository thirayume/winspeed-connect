/**
 * Pure TypeScript report print layout & horizontal column banding engine.
 * Zero React/DOM imports so Node test runners can import this directly.
 */

export const REPORT_FONT_STANDARD_PT = 10;
export const REPORT_FONT_WIDE_FLOOR_PT = 10;

const FONT_FLOOR_REFERENCE_PT = 12;

export type PrintPaperSize = 'A3' | 'A4' | 'A5' | 'Letter' | 'Legal';

/** Structural interface compatible with ReportColumn in src/services/api.ts */
export interface PrintReportColumn {
  key: string;
  label: string;
  type?: string;
  periodKey?: string;
  groupKey?: string;
  groupLabel?: string;
  groupHeader?: string;
  isAverage?: boolean;
  isCurrent?: boolean;
}

/** Structural interface compatible with SheetMonthGroupColumn in src/services/api.ts */
export interface PrintSheetMonthGroupColumn {
  key: string;
  bookId?: number;
  periodKey: string;
  label: string;
  fullLabel: string;
  isAverage: boolean;
  isCurrent: boolean;
}

/** Structural interface compatible with SheetMonthGroup in src/services/api.ts */
export interface PrintSheetMonthGroup {
  periodKey: string;
  label: string;
  shortLabel: string;
  offset: number;
  offsetLabel: string;
  isCurrent: boolean;
  bookCount: number;
  columns: PrintSheetMonthGroupColumn[];
}

export interface ComputeReportColumnBandsParams<
  TColumn extends PrintReportColumn = PrintReportColumn,
  TMonthGroup extends PrintSheetMonthGroup = PrintSheetMonthGroup,
> {
  columns: TColumn[];
  isSheetReport?: boolean;
  monthGroups?: TMonthGroup[];
  paperSize?: PrintPaperSize | string;
  isLandscape?: boolean;
  printMarginMm?: number;
  includeIndex?: boolean;
}

export interface ReportColumnBand<
  TColumn extends PrintReportColumn = PrintReportColumn,
  TMonthGroup extends PrintSheetMonthGroup = PrintSheetMonthGroup,
> {
  bandIndex: number;
  bandCount: number;
  label: string;
  columns: TColumn[];
  monthGroups: TMonthGroup[];
  pctWidths: string[];
  indexWidthPct: string;
}

export interface ReportColumnBandResult<
  TColumn extends PrintReportColumn = PrintReportColumn,
  TMonthGroup extends PrintSheetMonthGroup = PrintSheetMonthGroup,
> {
  paperSize: PrintPaperSize;
  isLandscape: boolean;
  pageWidthMm: number;
  pageHeightMm: number;
  usableWidthMm: number;
  fontPt: number;
  standardMaxCols: number;
  wideMaxCols: number;
  bandCount: number;
  frozenKeys: string[];
  bands: ReportColumnBand<TColumn, TMonthGroup>[];
}

const PAPER_DIMS_MM: Record<PrintPaperSize, readonly [number, number]> = {
  A3: [297, 420],
  A4: [210, 297],
  A5: [148, 210],
  Letter: [215.9, 279.4],
  Legal: [215.9, 355.6],
};

/**
 * Physical column-width model calibrated so:
 * - A4 Landscape (285mm usable @ 6mm margin): standard <=10 cols (10pt), wide <=13 cols (10pt)
 * - A4 Portrait  (198mm usable @ 6mm margin): standard <=6 cols  (10pt), wide <=8 cols  (10pt)
 */
const FROZEN_ALLOWANCE_MM = 58;
const STANDARD_DATA_COL_MM = 24;
const WIDE_DATA_COL_MM = 18.5;

function normalizePaperSize(paperSize?: string): PrintPaperSize {
  if (paperSize && Object.prototype.hasOwnProperty.call(PAPER_DIMS_MM, paperSize)) {
    return paperSize as PrintPaperSize;
  }
  return 'A4';
}

function weightForStandardColumn(col: PrintReportColumn): number {
  const k = col.key;
  if (k === 'RefDocNo') return 22;
  if (k === 'ChequeRefs') return 16;
  if (k === 'ItemCode') return 10;
  if (k === 'CustName' || k === 'VendorName') return 20;
  if (k === 'GoodName' || k === 'ItemName') return 16;
  if (k === 'UnitName') return 5;
  if (k === 'Detail' || k === 'Remark' || k === 'Note' || k === 'HeaderGLDesc' || k === 'DetailGLDesc') return 16;
  if (k === 'SalesName' || k === 'SalesEmpName' || k === 'DocType' || k === 'IncidentType') return 11;
  if (k === 'ReceiptKind' || k === 'Status') return 9;
  if (k === 'PostedGL') return 5;
  if (k === 'CreditDocNo' || k === 'DebitDocNo') return 11;
  if (
    k === 'ReceiptNo' ||
    k === 'DocuNo' ||
    k === 'RefNo' ||
    k === 'TaxInvoiceNo' ||
    k === 'JournalNo' ||
    k === 'CouponNo' ||
    k === 'ControlTicketNo' ||
    k === 'ChequeNo'
  ) {
    return 9.5;
  }
  if (k === 'TripGroup' || k === 'TruckPlate') return 9;
  if (k === 'AppvDocuNo') return 8.5;
  if (k === 'DocuDate' || k === 'ReceiptDate') return 8;
  if (col.type === 'date' || col.type === 'datetime') return 9;
  if (col.type === 'quantity' || col.type === 'integer' || col.type === 'percent') return 7.5;
  if (k === 'PricePerTon') return 8.5;
  if (
    k === 'TransferAmount' ||
    k === 'ChequeAmount' ||
    k === 'CardAmount' ||
    k === 'WithholdingAmount' ||
    k === 'DiscountAmount' ||
    k === 'AdvanceAmount' ||
    k === 'OtherAmount'
  ) {
    return 7.5;
  }
  if (col.type === 'money') return 9;
  return 10;
}

const NOWRAP_DOC_CODE_KEYS = new Set([
  'DocuNo',
  'ReceiptNo',
  'RefNo',
  'TaxInvoiceNo',
  'JournalNo',
  'CouponNo',
  'ControlTicketNo',
  'ChequeNo',
  'CreditDocNo',
  'DebitDocNo',
  'AppvDocuNo',
  'TruckPlate',
]);

const PRIMARY_TOTAL_MONEY_KEYS = new Set([
  'SaleAmount',
  'Amount',
  'TotalAmt',
  'NetAmt',
  'NetAmount',
  'GrandTotal',
]);

function minWidthMmForStandardColumn(col: PrintReportColumn, fontPt: number): number {
  const scale = fontPt / FONT_FLOOR_REFERENCE_PT;
  const k = col.key;
  if (col.type === 'datetime') return 34 * scale;
  if (col.type === 'date' || k === 'DocuDate' || k === 'ReceiptDate') return 27 * scale;
  if (NOWRAP_DOC_CODE_KEYS.has(k)) return 28.5 * scale;
  if (PRIMARY_TOTAL_MONEY_KEYS.has(k)) return 29.5 * scale;
  if (col.type === 'money') return 26.5 * scale;
  if (col.type === 'quantity' || k === 'PricePerTon' || k === 'AmountPerTon') return 25 * scale;
  return 0;
}

function computeNormalizedWidths(
  cols: PrintReportColumn[],
  isSheetReport: boolean,
  includeIndex: boolean,
  usableWidthMm: number,
  fontPt: number,
): { pctWidths: string[]; indexWidthPct: string } {
  if (cols.length === 0) {
    return { pctWidths: [], indexWidthPct: includeIndex ? '100%' : '0%' };
  }

  let indexWeight = 0;
  let weights: number[];

  if (isSheetReport) {
    const hasName = cols.some(c => c.key === 'GoodName');
    const hasStatus = cols.some(c => c.key === 'StatusMarker');
    const hasRemark = cols.some(c => c.key === 'Remark');
    const valCount = cols.filter(c => c.key !== 'GoodName' && c.key !== 'StatusMarker' && c.key !== 'Remark').length;
    const statusW = hasStatus ? (valCount <= 8 ? 7 : 5.5) : 0;
    const remarkW = hasRemark ? 12 : 0;
    const nameW = hasName
      ? (valCount <= 5 ? 32 : valCount <= 8 ? 25 : valCount <= 12 ? 20 : 17)
      : 0;
    const remaining = Math.max(20, 100 - statusW - remarkW - nameW);
    const perValW = valCount > 0 ? remaining / valCount : 0;
    weights = cols.map(c => {
      if (c.key === 'GoodName') return nameW;
      if (c.key === 'StatusMarker') return statusW;
      if (c.key === 'Remark') return remarkW;
      if (c.type === 'money' || Boolean(c.periodKey)) return perValW;
      return 10;
    });
  } else {
    indexWeight = includeIndex ? (cols.length >= 12 ? 3 : 3.5) : 0;
    weights = cols.map(weightForStandardColumn);
  }

  const safeWeights = weights.map(w => (w > 0 ? w : 1));
  const totalWeight = indexWeight + safeWeights.reduce((acc, w) => acc + w, 0) || 100;
  const indexPctNum = includeIndex ? Number(((indexWeight / totalWeight) * 100).toFixed(2)) : 0;
  const targetTotal = Math.max(1, 100 - indexPctNum);

  let rawPcts: number[];
  let adjustIdx = safeWeights.length - 1;

  if (!isSheetReport && usableWidthMm > 0) {
    const minPcts = cols.map(c => (minWidthMmForStandardColumn(c, fontPt) / usableWidthMm) * 100);
    const sumMinPcts = minPcts.reduce((acc, v) => acc + v, 0);

    if (sumMinPcts >= targetTotal) {
      // Extreme narrow paper fallback: blend floors proportionally to fit targetTotal.
      const blended = minPcts.map((m, i) => (m > 0 ? m : (safeWeights[i] / totalWeight) * 100));
      const blendedSum = blended.reduce((acc, v) => acc + v, 0) || 1;
      rawPcts = blended.map(v => Number(((v / blendedSum) * targetTotal).toFixed(2)));
    } else {
      const locked = cols.map(() => false);
      let current = safeWeights.map(w => (w / (totalWeight - indexWeight || 1)) * targetTotal);

      for (let iter = 0; iter < cols.length; iter += 1) {
        let newlyLocked = false;
        for (let i = 0; i < cols.length; i += 1) {
          if (!locked[i] && minPcts[i] > 0 && current[i] < minPcts[i] - 0.0001) {
            locked[i] = true;
            current[i] = minPcts[i];
            newlyLocked = true;
          }
        }
        if (!newlyLocked) break;

        const lockedTotal = current.reduce((acc, v, i) => (locked[i] ? acc + v : acc), 0);
        const remainingBudget = Math.max(0, targetTotal - lockedTotal);
        const unlockedWeight = safeWeights.reduce((acc, w, i) => (locked[i] ? acc : acc + w), 0);
        if (unlockedWeight <= 0) break;

        for (let i = 0; i < cols.length; i += 1) {
          if (!locked[i]) {
            current[i] = (safeWeights[i] / unlockedWeight) * remainingBudget;
          }
        }
      }

      rawPcts = current.map(v => Number(v.toFixed(2)));
      // Reconcile rounding drift on the widest unlocked column so floor columns never shrink below minPct.
      let bestIdx = -1;
      let bestVal = -1;
      for (let i = 0; i < rawPcts.length; i += 1) {
        if (!locked[i] && rawPcts[i] > bestVal) {
          bestVal = rawPcts[i];
          bestIdx = i;
        }
      }
      if (bestIdx >= 0) adjustIdx = bestIdx;
    }
  } else {
    rawPcts = safeWeights.map(w => Number(((w / totalWeight) * 100).toFixed(2)));
  }

  // Reconcile rounding drift so indexWidthPct + sum(pctWidths) sums strictly to 100%.
  const sumOthers =
    indexPctNum + rawPcts.reduce((acc, v, i) => (i === adjustIdx ? acc : acc + v), 0);
  rawPcts[adjustIdx] = Number(Math.max(0.5, 100 - sumOthers).toFixed(2));

  return {
    indexWidthPct: `${indexPctNum}%`,
    pctWidths: rawPcts.map(v => `${v}%`),
  };
}

function selectFrozenColumns<TColumn extends PrintReportColumn>(
  columns: TColumn[],
  isSheetReport: boolean,
): TColumn[] {
  if (columns.length === 0) return [];
  if (isSheetReport) {
    const goodName = columns.find(c => c.key === 'GoodName');
    return [goodName ?? columns[0]];
  }

  const preferredExact = new Set([
    'GoodName',
    'CustName',
    'VendorName',
    'ItemName',
    'SalesName',
    'SalesEmpName',
    'ProductName',
    'AccountName',
    'Name',
  ]);
  const exact = columns.find(c => preferredExact.has(c.key));
  if (exact) return [exact];

  const bySuffix = columns.find(c => /(?:Name|Title)$/i.test(c.key));
  if (bySuffix) return [bySuffix];

  return [columns[0]];
}

function filterMonthGroupsForColumns<TMonthGroup extends PrintSheetMonthGroup>(
  monthGroups: TMonthGroup[],
  columns: PrintReportColumn[],
): TMonthGroup[] {
  if (monthGroups.length === 0) return [];
  const colKeySet = new Set(columns.map(c => c.key));
  const out: TMonthGroup[] = [];
  for (const mg of monthGroups) {
    const visibleCols = mg.columns.filter(mc => colKeySet.has(mc.key));
    if (visibleCols.length > 0) {
      out.push({ ...mg, columns: visibleCols });
    }
  }
  return out;
}

export function computeReportColumnBands<
  TColumn extends PrintReportColumn = PrintReportColumn,
  TMonthGroup extends PrintSheetMonthGroup = PrintSheetMonthGroup,
>(params: ComputeReportColumnBandsParams<TColumn, TMonthGroup>): ReportColumnBandResult<TColumn, TMonthGroup> {
  const {
    columns,
    isSheetReport = false,
    monthGroups = [],
    paperSize: rawPaperSize,
    isLandscape = false,
    printMarginMm = 6,
    includeIndex = !isSheetReport,
  } = params;

  const paperSize = normalizePaperSize(rawPaperSize);
  const [shortEdge, longEdge] = PAPER_DIMS_MM[paperSize];
  const pageWidthMm = isLandscape ? longEdge : shortEdge;
  const pageHeightMm = isLandscape ? shortEdge : longEdge;
  const usableWidthMm = Math.max(50, pageWidthMm - printMarginMm * 2);

  const usableAfterFrozen = Math.max(STANDARD_DATA_COL_MM, usableWidthMm - FROZEN_ALLOWANCE_MM);
  const standardMaxCols = Math.max(4, 1 + Math.floor(usableAfterFrozen / STANDARD_DATA_COL_MM + 0.001));
  const wideMaxCols = Math.max(standardMaxCols + 1, 1 + Math.floor(usableAfterFrozen / WIDE_DATA_COL_MM + 0.001));

  const totalCols = columns.length;
  const fontPt = totalCols <= standardMaxCols ? REPORT_FONT_STANDARD_PT : REPORT_FONT_WIDE_FLOOR_PT;

  const buildSingleBandResult = (): ReportColumnBandResult<TColumn, TMonthGroup> => {
    const { pctWidths, indexWidthPct } = computeNormalizedWidths(columns, isSheetReport, includeIndex, usableWidthMm, fontPt);
    const bandMonthGroups = filterMonthGroupsForColumns(monthGroups, columns);
    return {
      paperSize,
      isLandscape,
      pageWidthMm,
      pageHeightMm,
      usableWidthMm,
      fontPt,
      standardMaxCols,
      wideMaxCols,
      bandCount: 1,
      frozenKeys: [],
      bands: [
        {
          bandIndex: 0,
          bandCount: 1,
          label: '',
          columns: [...columns],
          monthGroups: bandMonthGroups,
          pctWidths,
          indexWidthPct,
        },
      ],
    };
  };

  if (totalCols <= wideMaxCols) {
    return buildSingleBandResult();
  }

  const frozenCols = selectFrozenColumns(columns, isSheetReport);
  const frozenKeySet = new Set(frozenCols.map(c => c.key));
  const maxDataCols = Math.max(1, wideMaxCols - frozenCols.length);

  type BandDraft = {
    dataCols: TColumn[];
    monthGroups: TMonthGroup[];
  };

  const drafts: BandDraft[] = [];

  if (isSheetReport && monthGroups.length > 0) {
    const colByKey = new Map(columns.map(c => [c.key, c]));
    const monthColKeySet = new Set<string>();
    const activeGroups: Array<{ group: TMonthGroup; cols: TColumn[] }> = [];

    for (const mg of monthGroups) {
      const visibleCols: TColumn[] = [];
      for (const mc of mg.columns) {
        monthColKeySet.add(mc.key);
        const found = colByKey.get(mc.key);
        if (found && !frozenKeySet.has(found.key)) {
          visibleCols.push(found);
        }
      }
      if (visibleCols.length > 0) {
        activeGroups.push({ group: mg, cols: visibleCols });
      }
    }

    const firstMonthIdx = columns.findIndex(c => monthColKeySet.has(c.key));
    const leadingCols: TColumn[] = [];
    const trailingCols: TColumn[] = [];

    columns.forEach((col, idx) => {
      if (frozenKeySet.has(col.key) || monthColKeySet.has(col.key)) return;
      if (firstMonthIdx >= 0 && idx > firstMonthIdx) {
        trailingCols.push(col);
      } else {
        leadingCols.push(col);
      }
    });

    let current: BandDraft = { dataCols: [...leadingCols], monthGroups: [] };

    const pushCurrent = () => {
      if (current.dataCols.length > 0) {
        drafts.push(current);
      }
      current = { dataCols: [], monthGroups: [] };
    };

    for (const { group, cols } of activeGroups) {
      if (cols.length > maxDataCols) {
        // Rare edge case: a single month group alone exceeds one band's width.
        if (current.dataCols.length > 0) pushCurrent();
        for (let i = 0; i < cols.length; i += maxDataCols) {
          const slice = cols.slice(i, i + maxDataCols);
          const sliceKeys = new Set(slice.map(c => c.key));
          drafts.push({
            dataCols: slice,
            monthGroups: [{ ...group, columns: group.columns.filter(mc => sliceKeys.has(mc.key)) }],
          });
        }
        continue;
      }

      if (current.dataCols.length > 0 && current.dataCols.length + cols.length > maxDataCols) {
        pushCurrent();
      }
      const sliceKeys = new Set(cols.map(c => c.key));
      current.dataCols.push(...cols);
      current.monthGroups.push({ ...group, columns: group.columns.filter(mc => sliceKeys.has(mc.key)) });
    }

    if (current.dataCols.length > 0) {
      pushCurrent();
    }

    if (trailingCols.length > 0) {
      if (drafts.length === 0) {
        drafts.push({ dataCols: [...trailingCols], monthGroups: [] });
      } else {
        const last = drafts[drafts.length - 1];
        if (last.dataCols.length + trailingCols.length <= maxDataCols) {
          last.dataCols.push(...trailingCols);
        } else {
          drafts.push({ dataCols: [...trailingCols], monthGroups: [] });
        }
      }
    }
  } else {
    const remainingCols = columns.filter(c => !frozenKeySet.has(c.key));
    for (let i = 0; i < remainingCols.length; i += maxDataCols) {
      const slice = remainingCols.slice(i, i + maxDataCols);
      drafts.push({
        dataCols: slice,
        monthGroups: filterMonthGroupsForColumns(monthGroups, [...frozenCols, ...slice]),
      });
    }
  }

  if (drafts.length === 0) {
    return buildSingleBandResult();
  }

  const bandCount = drafts.length;
  const bands: ReportColumnBand<TColumn, TMonthGroup>[] = drafts.map((draft, bandIndex) => {
    const bandColumns = [...frozenCols, ...draft.dataCols];
    const { pctWidths, indexWidthPct } = computeNormalizedWidths(bandColumns, isSheetReport, includeIndex, usableWidthMm, REPORT_FONT_WIDE_FLOOR_PT);
    return {
      bandIndex,
      bandCount,
      label: bandCount > 1 ? `ชุดคอลัมน์ ${bandIndex + 1}/${bandCount}` : '',
      columns: bandColumns,
      monthGroups: draft.monthGroups,
      pctWidths,
      indexWidthPct,
    };
  });

  return {
    paperSize,
    isLandscape,
    pageWidthMm,
    pageHeightMm,
    usableWidthMm,
    fontPt: REPORT_FONT_WIDE_FLOOR_PT,
    standardMaxCols,
    wideMaxCols,
    bandCount,
    frozenKeys: frozenCols.map(c => c.key),
    bands,
  };
}

/**
 * Filters a compare sheet report (`pricelist_sheet` / `costlist_sheet`) down to
 * non-month columns + each month group's average column (or its sole column if a
 * month contains only one list).
 */
export function filterSheetColumnsAverageOnly<
  TColumn extends PrintReportColumn = PrintReportColumn,
  TMonthGroup extends PrintSheetMonthGroup = PrintSheetMonthGroup,
>(
  columns: TColumn[],
  monthGroups: TMonthGroup[],
): { columns: TColumn[]; monthGroups: TMonthGroup[] } {
  if (!Array.isArray(monthGroups) || monthGroups.length === 0) {
    return { columns: [...columns], monthGroups: [] };
  }

  const allMonthKeys = new Set<string>();
  const keptMonthKeys = new Set<string>();
  const filteredGroups: TMonthGroup[] = [];

  for (const mg of monthGroups) {
    for (const mc of mg.columns) {
      allMonthKeys.add(mc.key);
    }
    if (mg.columns.length === 0) continue;

    const picked =
      mg.columns.find(mc => mc.isAverage) ??
      (mg.columns.length === 1 ? mg.columns[0] : mg.columns[mg.columns.length - 1]);

    keptMonthKeys.add(picked.key);
    filteredGroups.push({
      ...mg,
      columns: [picked],
    });
  }

  const filteredColumns = columns.filter(col => !allMonthKeys.has(col.key) || keptMonthKeys.has(col.key));

  return {
    columns: filteredColumns,
    monthGroups: filteredGroups,
  };
}
