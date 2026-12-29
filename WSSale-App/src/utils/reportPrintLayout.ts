/**
 * Pure TypeScript report print layout & horizontal column banding engine.
 * Zero React/DOM imports so Node test runners can import this directly.
 */

export const REPORT_FONT_STANDARD_PT = 10;
export const REPORT_FONT_WIDE_FLOOR_PT = 10;
export const REPORT_FONT_AUTO_MIN_PT = 9;
export const REPORT_FONT_FIT_ALL_MIN_PT = 8;

export type ReportColumnFitMode = 'auto' | 'lock10' | 'fit-all';

const FONT_FLOOR_REFERENCE_PT = 12;

export type PrintPaperSize = 'A3' | 'A4' | 'A5' | 'Letter' | 'Legal';

/** Structural interface compatible with ReportColumn in src/services/api.ts */
export interface PrintReportColumn {
  key: string;
  label: string;
  type?: string;
  precision?: number;
  aggregation?: string;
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
  rows?: Array<Record<string, unknown>>;
  totals?: Record<string, number>;
  isSheetReport?: boolean;
  monthGroups?: TMonthGroup[];
  paperSize?: PrintPaperSize | string;
  isLandscape?: boolean;
  printMarginMm?: number;
  includeIndex?: boolean;
  fitMode?: ReportColumnFitMode;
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
  fitMode: ReportColumnFitMode;
  wasAutoScaled: boolean;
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

const INDEX_MIN_WIDTH_MM = 8;
const MAX_ESTIMATE_SCAN_ROWS = 2000;
const THAI_COMBINING_RE = /[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/;

const NOWRAP_STATUS_KEYS = new Set(['HoldStatus', 'Status']);

function isNowrapStandardColumn(col: PrintReportColumn): boolean {
  const k = col.key;
  return (
    col.type === 'money' ||
    col.type === 'quantity' ||
    col.type === 'integer' ||
    col.type === 'percent' ||
    col.type === 'date' ||
    col.type === 'datetime' ||
    NOWRAP_DOC_CODE_KEYS.has(k) ||
    NOWRAP_STATUS_KEYS.has(k) ||
    k === 'DocuDate' ||
    k === 'ReceiptDate' ||
    k === 'PricePerTon' ||
    k === 'AmountPerTon'
  );
}

function minWidthMmForFlexibleColumn(
  col: PrintReportColumn,
  fontPt: number = REPORT_FONT_STANDARD_PT,
): number {
  const scale = fontPt / REPORT_FONT_STANDARD_PT;
  const k = col.key;
  if (k === 'CustName' || k === 'VendorName') return 32 * scale;
  if (k === 'GoodName' || k === 'ItemName') return 28 * scale;
  if (k === 'SalesName' || k === 'SalesEmpName') return 18 * scale;
  return 16 * scale;
}

function indexMinMmForFont(includeIndex: boolean, fontPt: number): number {
  return includeIndex ? Math.max(6.5, INDEX_MIN_WIDTH_MM * (fontPt / REPORT_FONT_STANDARD_PT)) : 0;
}

function formatFixedWithCommas(value: number, precision: number): string {
  const fixed = Math.abs(value).toFixed(precision);
  const dotIdx = fixed.indexOf('.');
  const intPart = dotIdx >= 0 ? fixed.slice(0, dotIdx) : fixed;
  const fracPart = dotIdx >= 0 ? fixed.slice(dotIdx) : '';
  const withCommas = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${value < 0 ? '-' : ''}${withCommas}${fracPart}`;
}

function estimateKanitTextWidthMm(text: string, fontPt: number): number {
  const scale = fontPt / 10;
  let glyphMm = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (THAI_COMBINING_RE.test(ch)) continue;
    if (ch >= '0' && ch <= '9') glyphMm += 2.2;
    else if (ch === ',' || ch === '.' || ch === '/' || ch === ':' || ch === '-' || ch === ' ') glyphMm += 1.05;
    else if (ch >= 'A' && ch <= 'Z') glyphMm += 2.35;
    else if (ch >= 'a' && ch <= 'z') glyphMm += 1.9;
    else glyphMm += 2.15;
  }
  // 2.2mm covers 3px*2 horizontal cell padding (~1.59mm) + 1px border (~0.26mm) + rounding;
  // 0.8mm extra safety margin keeps real Chromium Kanit tabular-nums strictly 0px overflow.
  return (glyphMm + 2.2 + 0.8) * scale;
}

function formatValueForWidthEstimate(col: PrintReportColumn, raw: unknown): string {
  if (raw === null || raw === undefined || raw === '') return '';

  const t = col.type;
  if (t === 'date' || col.key === 'DocuDate' || col.key === 'ReceiptDate') {
    const s = String(raw).trim();
    if (!s) return '';
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return '00/00/0000';
    return s.length > 10 ? s : '00/00/0000';
  }
  if (t === 'datetime') {
    const s = String(raw).trim();
    if (!s) return '';
    return '00/00/0000 00:00';
  }
  if (t === 'money' || t === 'quantity' || t === 'integer' || t === 'percent') {
    const num = typeof raw === 'number' ? raw : Number(String(raw).replaceAll(',', '').trim());
    if (Number.isFinite(num)) {
      const precision =
        typeof col.precision === 'number'
          ? Math.max(0, col.precision)
          : t === 'money'
            ? 2
            : t === 'quantity'
              ? 3
              : t === 'integer'
                ? 0
                : 2;
      const formatted = formatFixedWithCommas(num, precision);
      return t === 'percent' ? `${formatted}%` : formatted;
    }
  }
  return String(raw).trim();
}

function staticMinWidthMmForNowrapColumn(col: PrintReportColumn, fontPt: number): number {
  const scale = fontPt / FONT_FLOOR_REFERENCE_PT;
  const k = col.key;
  if (col.type === 'datetime') return 34 * scale;
  if (col.type === 'date' || k === 'DocuDate' || k === 'ReceiptDate') return 27 * scale;
  if (NOWRAP_DOC_CODE_KEYS.has(k)) return 28.5 * scale;
  if (PRIMARY_TOTAL_MONEY_KEYS.has(k)) return 29.5 * scale;
  if (col.type === 'money') return 26.5 * scale;
  if (col.type === 'quantity' || k === 'PricePerTon' || k === 'AmountPerTon') return 25 * scale;
  if (NOWRAP_STATUS_KEYS.has(k)) return 19.2 * scale;
  return 20 * scale;
}

/**
 * Estimates the physical width (mm) required to render a `nowrap` standard column
 * in Kanit without clipping or overlapping adjacent cells.
 * Falls back to static floors when `rows` is omitted.
 */
export function estimateNowrapColumnWidthMm(
  col: PrintReportColumn,
  rows?: Array<Record<string, unknown>>,
  totals?: Record<string, number>,
  fontPt: number = REPORT_FONT_STANDARD_PT,
): number {
  if (!Array.isArray(rows)) {
    return staticMinWidthMmForNowrapColumn(col, fontPt);
  }

  const ptScale = fontPt / 10;
  let compactMinMm = 16 * ptScale;
  if (col.type === 'datetime') compactMinMm = 29 * ptScale;
  else if (col.type === 'date' || col.key === 'DocuDate' || col.key === 'ReceiptDate') compactMinMm = 22.5 * ptScale;
  else if (NOWRAP_DOC_CODE_KEYS.has(col.key)) compactMinMm = 23.75 * ptScale;
  else if (NOWRAP_STATUS_KEYS.has(col.key)) compactMinMm = 16 * ptScale;

  let maxEstimatedMm = compactMinMm;
  const scanCount = Math.min(rows.length, MAX_ESTIMATE_SCAN_ROWS);
  for (let i = 0; i < scanCount; i += 1) {
    const formatted = formatValueForWidthEstimate(col, rows[i]?.[col.key]);
    if (!formatted) continue;
    const w = estimateKanitTextWidthMm(formatted, fontPt);
    if (w > maxEstimatedMm) maxEstimatedMm = w;
  }

  if (totals && typeof totals === 'object') {
    if (Object.prototype.hasOwnProperty.call(totals, col.key)) {
      const formattedTotal = formatValueForWidthEstimate(col, totals[col.key]);
      if (formattedTotal) {
        const w = estimateKanitTextWidthMm(formattedTotal, fontPt);
        if (w > maxEstimatedMm) maxEstimatedMm = w;
      }
    }

    if ((col.key === 'AmountPerTon' || col.key === 'PricePerTon') && col.aggregation !== 'sum') {
      const totalAmt = Number(totals.Amount ?? totals.TotalAmt ?? totals.NetAmt ?? NaN);
      const totalTons = Number(totals.QtyTon ?? totals.OrderQty ?? totals.Qty ?? NaN);
      if (Number.isFinite(totalAmt) && Number.isFinite(totalTons) && totalTons > 0) {
        const avgStr = formatFixedWithCommas(totalAmt / totalTons, 2);
        const w = estimateKanitTextWidthMm(avgStr, fontPt);
        if (w > maxEstimatedMm) maxEstimatedMm = w;
      }
    }
  }

  return Number(maxEstimatedMm.toFixed(2));
}

function requiredWidthMmForStandardColumn(
  col: PrintReportColumn,
  fontPt: number,
  rows?: Array<Record<string, unknown>>,
  totals?: Record<string, number>,
): number {
  if (isNowrapStandardColumn(col)) {
    return estimateNowrapColumnWidthMm(col, rows, totals, fontPt);
  }
  return minWidthMmForFlexibleColumn(col, fontPt);
}

function computeNormalizedWidths(
  cols: PrintReportColumn[],
  isSheetReport: boolean,
  includeIndex: boolean,
  usableWidthMm: number,
  fontPt: number,
  rows?: Array<Record<string, unknown>>,
  totals?: Record<string, number>,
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
    const isValCol = (c: PrintReportColumn) =>
      c.key !== 'GoodName' && c.key !== 'StatusMarker' && c.key !== 'Remark';
    const valCount = cols.filter(isValCol).length;
    const statusW = hasStatus ? (valCount <= 8 ? 7 : 5.5) : 0;
    const remarkW = hasRemark ? 12 : 0;
    const nameW = hasName
      ? (valCount <= 5 ? 32 : valCount <= 8 ? 25 : valCount <= 12 ? 20 : 17)
      : 0;
    const remaining = Math.max(20, 100 - statusW - remarkW - nameW);
    const valWeights = cols.map(c => {
      if (!isValCol(c)) return 0;
      if (Array.isArray(rows) && (c.type === 'money' || Boolean(c.periodKey))) {
        return Math.max(12, estimateNowrapColumnWidthMm(c, rows, totals, fontPt));
      }
      return c.isAverage ? 1.2 : 1;
    });
    const valWeightSum = valWeights.reduce((acc, w) => acc + w, 0) || valCount || 1;
    weights = cols.map((c, idx) => {
      if (c.key === 'GoodName') return nameW;
      if (c.key === 'StatusMarker') return statusW;
      if (c.key === 'Remark') return remarkW;
      if (c.type === 'money' || Boolean(c.periodKey)) {
        return (valWeights[idx] / valWeightSum) * remaining;
      }
      return 10;
    });
  } else {
    indexWeight = includeIndex ? (cols.length >= 12 ? 3 : 3.5) : 0;
    weights = cols.map(weightForStandardColumn);
  }

  const safeWeights = weights.map(w => (w > 0 ? w : 1));
  const totalWeight = indexWeight + safeWeights.reduce((acc, w) => acc + w, 0) || 100;
  const minIndexPct = includeIndex && !isSheetReport && usableWidthMm > 0
    ? (indexMinMmForFont(includeIndex, fontPt) / usableWidthMm) * 100
    : 0;
  const indexPctNum = includeIndex
    ? Number(Math.max(minIndexPct, Math.min(4.0, (indexWeight / totalWeight) * 100)).toFixed(2))
    : 0;
  const targetTotal = Math.max(1, 100 - indexPctNum);

  let rawPcts: number[];
  let adjustIdx = safeWeights.length - 1;

  if (!isSheetReport && usableWidthMm > 0) {
    const nowrapFlags = cols.map(isNowrapStandardColumn);
    const minPcts = cols.map(c => (requiredWidthMmForStandardColumn(c, fontPt, rows, totals) / usableWidthMm) * 100);
    const sumMinPcts = minPcts.reduce((acc, v) => acc + v, 0);

    if (sumMinPcts >= targetTotal) {
      // Extreme narrow paper fallback: never shrink nowrap below measured ratio when unavoidable,
      // scaling strictly proportionally to fill targetTotal.
      const blendedSum = sumMinPcts || 1;
      rawPcts = minPcts.map(v => Number(((v / blendedSum) * targetTotal).toFixed(2)));
    } else {
      const surplus = targetTotal - sumMinPcts;
      const flexIndices: number[] = [];
      for (let i = 0; i < cols.length; i += 1) {
        if (!nowrapFlags[i]) flexIndices.push(i);
      }

      const recipientIndices =
        flexIndices.length > 0 ? flexIndices : cols.map((_, i) => i);
      const recipientWeightSum =
        recipientIndices.reduce((acc, i) => acc + safeWeights[i], 0) || recipientIndices.length;

      const current = [...minPcts];
      for (const i of recipientIndices) {
        current[i] += (safeWeights[i] / recipientWeightSum) * surplus;
      }

      rawPcts = current.map(v => Number(v.toFixed(2)));

      // Reconcile rounding drift on the widest recipient (flexible text first) so nowrap floors stay intact.
      let bestIdx = recipientIndices[recipientIndices.length - 1];
      let bestVal = -1;
      for (const i of recipientIndices) {
        if (rawPcts[i] > bestVal) {
          bestVal = rawPcts[i];
          bestIdx = i;
        }
      }
      adjustIdx = bestIdx;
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
    rows,
    totals,
    isSheetReport = false,
    monthGroups = [],
    paperSize: rawPaperSize,
    isLandscape = false,
    printMarginMm = 6,
    includeIndex = !isSheetReport,
    fitMode = 'auto',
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
  const candidateFonts: number[] =
    fitMode === 'lock10'
      ? [REPORT_FONT_STANDARD_PT]
      : fitMode === 'fit-all'
        ? [10, 9.5, 9, 8.5, REPORT_FONT_FIT_ALL_MIN_PT]
        : [10, 9.5, REPORT_FONT_AUTO_MIN_PT];

  const wideMaxColsForFont = (candidateFontPt: number): number => {
    const scale = candidateFontPt / REPORT_FONT_STANDARD_PT;
    const frozenAllowance = FROZEN_ALLOWANCE_MM * scale;
    const dataColMm = WIDE_DATA_COL_MM * scale;
    return Math.max(
      wideMaxCols,
      1 + Math.floor(Math.max(dataColMm, usableWidthMm - frozenAllowance) / dataColMm + 0.001),
    );
  };

  const fitsSingleBandAtFont = (candidateFontPt: number): boolean => {
    if (totalCols > wideMaxColsForFont(candidateFontPt)) return false;

    if (!isSheetReport) {
      const reqMm =
        indexMinMmForFont(includeIndex, candidateFontPt) +
        columns.reduce((acc, c) => acc + requiredWidthMmForStandardColumn(c, candidateFontPt, rows, totals), 0);
      return reqMm <= usableWidthMm;
    }

    const { pctWidths } = computeNormalizedWidths(
      columns,
      true,
      includeIndex,
      usableWidthMm,
      candidateFontPt,
      rows,
      totals,
    );
    const scale = candidateFontPt / REPORT_FONT_STANDARD_PT;
    for (let i = 0; i < columns.length; i += 1) {
      const col = columns[i];
      const isValueCol = col.key !== 'GoodName' && col.key !== 'StatusMarker' && col.key !== 'Remark';
      if (!isValueCol) continue;
      const allocMm = (parseFloat(pctWidths[i]) / 100) * usableWidthMm;
      const isPriceOrMoney = col.type === 'money' || Boolean(col.periodKey);
      const minMm = Array.isArray(rows) && isPriceOrMoney
        ? estimateNowrapColumnWidthMm(col, rows, totals, candidateFontPt)
        : 16 * scale;
      if (allocMm + 0.01 < minMm) {
        return false;
      }
    }
    return true;
  };

  const buildSingleBandResult = (selectedFontPt: number): ReportColumnBandResult<TColumn, TMonthGroup> => {
    const { pctWidths, indexWidthPct } = computeNormalizedWidths(
      columns,
      isSheetReport,
      includeIndex,
      usableWidthMm,
      selectedFontPt,
      rows,
      totals,
    );
    const bandMonthGroups = filterMonthGroupsForColumns(monthGroups, columns);
    return {
      paperSize,
      isLandscape,
      pageWidthMm,
      pageHeightMm,
      usableWidthMm,
      fontPt: selectedFontPt,
      fitMode,
      wasAutoScaled: selectedFontPt < REPORT_FONT_STANDARD_PT,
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

  for (const candidateFontPt of candidateFonts) {
    if (fitsSingleBandAtFont(candidateFontPt)) {
      return buildSingleBandResult(candidateFontPt);
    }
  }

  const indexMinMm = indexMinMmForFont(includeIndex, REPORT_FONT_WIDE_FLOOR_PT);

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
    const frozenMinMm = frozenCols.reduce(
      (acc, c) => acc + requiredWidthMmForStandardColumn(c, REPORT_FONT_WIDE_FLOOR_PT, rows, totals),
      0,
    );
    const dataBudgetMm = Math.max(20, usableWidthMm - indexMinMm - frozenMinMm);

    let currentSlice: TColumn[] = [];
    let currentMm = 0;

    for (const col of remainingCols) {
      const colMm = requiredWidthMmForStandardColumn(col, REPORT_FONT_WIDE_FLOOR_PT, rows, totals);
      const exceedsCount = currentSlice.length >= maxDataCols;
      const exceedsMm = currentMm + colMm > dataBudgetMm + 0.001;

      if (currentSlice.length > 0 && (exceedsCount || exceedsMm)) {
        drafts.push({
          dataCols: currentSlice,
          monthGroups: filterMonthGroupsForColumns(monthGroups, [...frozenCols, ...currentSlice]),
        });
        currentSlice = [];
        currentMm = 0;
      }

      currentSlice.push(col);
      currentMm += colMm;
    }

    if (currentSlice.length > 0) {
      drafts.push({
        dataCols: currentSlice,
        monthGroups: filterMonthGroupsForColumns(monthGroups, [...frozenCols, ...currentSlice]),
      });
    }
  }

  if (drafts.length === 0) {
    return buildSingleBandResult(REPORT_FONT_WIDE_FLOOR_PT);
  }

  const bandCount = drafts.length;
  const bands: ReportColumnBand<TColumn, TMonthGroup>[] = drafts.map((draft, bandIndex) => {
    const bandColumns = [...frozenCols, ...draft.dataCols];
    const { pctWidths, indexWidthPct } = computeNormalizedWidths(
      bandColumns,
      isSheetReport,
      includeIndex,
      usableWidthMm,
      REPORT_FONT_WIDE_FLOOR_PT,
      rows,
      totals,
    );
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
    fitMode,
    wasAutoScaled: false,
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
