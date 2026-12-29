import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Printer, X, FileText, AlertCircle } from 'lucide-react';
import type {
  ReportColumn,
  ReportData,
  ResolvedReportTemplateDto,
  SheetMonthGroup,
  SheetMonthGroupColumn,
  UnifiedSalesGroup,
  UnifiedSalesMetrics,
  UnifiedSalesPersonPage,
} from '../../services/api';
import { budgetDetailPages } from '../../utils/budgetReportDetails';
import { formatThaiDate } from '../../utils/date';
import { formatIsoStampLabel } from '../../utils/isoStamp';
import { formatMoney, formatNumber, formatQty } from '../../utils/number';
import { DEFAULT_WF_LOGO_DATA_URL } from '../../utils/docHeaderSettings';
import {
  buildUnifiedSalesPrintPlan,
  formatPrintHeadcount,
  isSalesRowUnassigned,
  UNASSIGNED_SALES_LABEL,
  UNIFIED_CUSTOMER_PRINT_COL_WIDTHS,
  UNIFIED_SUMMARY_PRINT_COL_WIDTHS,
  type UnifiedSalesPrintScope,
} from '../../utils/unifiedSalesPrint';
import {
  ECO_BW_PALETTE,
  KANIT_FONT_FAMILY,
  type PrintSignatoryItem,
} from '../../utils/printTypography';
import {
  computeReportColumnBands,
  filterSheetColumnsAverageOnly,
  type ReportColumnBand,
  type ReportColumnFitMode,
} from '../../utils/reportPrintLayout';
import { ReportContext } from './ReportContext';
import { ReportGroupHeading } from './ReportGroupHeading';
import { ReportSignatoryBoxes } from './ReportSignatoryBoxes';
import { ThaiWrapText } from './ThaiWrapText';
import { useReportPagination } from './useReportPagination';
import {
  formatReportCell,
  isColumnNumeric,
  calculateReportTotals,
  formatReportTotal,
} from '../../utils/reportFormatter';

const TOP_MARGIN_MM = 6;
const SIDE_MARGIN_MM = 6;
const BOTTOM_MARGIN_MM = 11;
const MM_TO_PX = 96 / 25.4;

const SHEET_HIDDEN_KEYS = new Set(['SectionLabel', 'ItemNo', 'GoodCode']);
const SHEET_HIDDEN_LABELS = new Set(['หมวดสินค้า', 'ลำดับ', 'รหัสสินค้า']);
const GLOBAL_HIDDEN_CODE_KEYS = new Set([
  'ItemCode', 'CustCode', 'CustId', 'EmpCode', 'GoodCode', 'GoodId',
  'VendorId', 'BankCode', 'StatusCode', 'BranchPositionCode',
  'ReasonCode', 'GLID', 'AccountCode',
]);

const WIDE_LANDSCAPE_REPORTS = new Set([
  'net-sales-detail',
  'cn-returns',
  'ar-aging-summary',
  'unbilled-103-by-trip',
  'daily-invoice',
  'ar-receipt-history',
  'cq-cheque-register',
  'native-documents',
  'customer-dispatch',
  'rebate-claim-detail',
  'product-profit-analysis',
  'remain-delivery-as-of',
  'sales-performance',
]);

const UNBILLED_HEADER_ONLY_KEYS = new Set([
  'DocuNo', 'AppvDocuNo', 'DocuDate', 'CustName', 'SalesName', 'TruckPlate', 'Status',
]);
const UNBILLED_NOWRAP_KEYS = new Set([
  'DocuNo', 'AppvDocuNo', 'DocuDate', 'TruckPlate', 'Status',
]);
const SHORT_CODE_KEYS = new Set([
  'ReceiptNo', 'DocuNo', 'RefNo', 'TaxInvoiceNo', 'JournalNo',
  'CouponNo', 'ControlTicketNo', 'ChequeNo', 'AppvDocuNo', 'TruckPlate',
  'PostedGL', 'StatusMarker',
]);

function escapeCssString(value: string): string {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ');
}

function formatPct(v: number | null | undefined): string {
  return v != null && Number.isFinite(Number(v))
    ? `${Number(v).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`
    : '—';
}

function isPureNowrapColumn(col: ReportColumn, isUnbilled103: boolean): boolean {
  if (isColumnNumeric(col)) return true;
  if (col.type === 'date' || col.type === 'datetime') return true;
  if (SHORT_CODE_KEYS.has(col.key)) return true;
  if (isUnbilled103 && UNBILLED_NOWRAP_KEYS.has(col.key)) return true;
  return false;
}

/**
 * Renders a printable page at exact physical 1:1 width (e.g. 297mm / 210mm) and
 * scales it down visually when the preview viewport is narrower than the page,
 * reserving the scaled height so pagination and scrolling never drift or clip.
 */
function ScaledPreviewPage({
  pageWidthMm,
  pageHeightMm,
  isLastDocPage = false,
  children,
}: {
  pageWidthMm: number;
  pageHeightMm: number;
  isLastDocPage?: boolean;
  children: React.ReactNode;
}) {
  const outerRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [innerHeightPx, setInnerHeightPx] = useState<number | null>(null);

  const pageWidthPx = pageWidthMm * MM_TO_PX;

  useLayoutEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;

    const update = () => {
      const avail = outer.clientWidth;
      const nextScale = avail > 0 ? Math.min(1, avail / pageWidthPx) : 1;
      setScale(prev => (Math.abs(prev - nextScale) < 0.002 ? prev : nextScale));
      const h = inner.offsetHeight;
      if (h > 0) {
        setInnerHeightPx(prev => (prev === h ? prev : h));
      }
    };

    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(outer);
    ro.observe(inner);
    return () => ro.disconnect();
  }, [pageWidthPx, pageHeightMm]);

  return (
    <div
      ref={outerRef}
      data-last-doc-page={isLastDocPage ? 'true' : undefined}
      className="report-page-container w-full flex justify-center"
      style={{
        height: innerHeightPx != null ? `${Math.ceil(innerHeightPx * scale)}px` : undefined,
      }}
    >
      <div
        ref={innerRef}
        className="report-page-scaler shrink-0"
        style={{
          width: `${pageWidthMm}mm`,
          minHeight: `${pageHeightMm}mm`,
          transform: scale < 0.999 ? `scale(${scale})` : undefined,
          transformOrigin: 'top center',
        }}
      >
        {children}
      </div>
    </div>
  );
}

interface ResolvedHeaderInfo {
  companyNameTh: string;
  companyNameEn: string;
  branchNameTh: string;
  branchCode: string;
  addressTh: string;
  tel: string;
  fax: string;
  taxId: string;
  logoUrl: string | null;
  footerNote: string;
  termsAndConditions: string;
  showSignatures: boolean;
  showPageNumber: boolean;
  signatureSalesLabel: string;
  signatureApprovedLabel: string;
  signatureWarehouseLabel: string;
  templateName: string;
  templateCode: string;
  version: number;
}

interface BandTableRenderProps {
  data: ReportData;
  band: ReportColumnBand<ReportColumn, SheetMonthGroup>;
  fontPt: number;
  isSheetReport: boolean;
  isProfitReport: boolean;
  isProfitFlat: boolean;
  sheetMode: string;
  hasMonthGroupHeader: boolean;
  referenceColumns: ReportColumn[];
  totals: Record<string, number>;
  safeRows: Record<string, unknown>[];
  profitGroupByKey: Map<string, NonNullable<NonNullable<ReportData['meta']>['groups']>[number]>;
  cellPad: string;
}

function buildProfitHeaderSpans(cols: ReportColumn[]) {
  const spans: Array<{ key: string; label: string; colSpan: number; rowSpan: number; accent?: string }> = [];
  let idx = 0;
  while (idx < cols.length) {
    const gh = cols[idx].groupHeader;
    if (!gh) {
      spans.push({ key: cols[idx].key, label: cols[idx].label, colSpan: 1, rowSpan: 2, accent: cols[idx].accent });
      idx += 1;
      continue;
    }
    let endIdx = idx;
    while (endIdx + 1 < cols.length && cols[endIdx + 1].groupHeader === gh) endIdx += 1;
    spans.push({ key: `ph_${idx}_${gh}`, label: gh, colSpan: endIdx - idx + 1, rowSpan: 1, accent: cols[idx].accent });
    idx = endIdx + 1;
  }
  return spans;
}

function buildMonthGroupLookup(band: ReportColumnBand<ReportColumn, SheetMonthGroup>) {
  const lookup = new Map<string, { mg: SheetMonthGroup; mc: SheetMonthGroupColumn; isFirst: boolean; mIdx: number }>();
  band.monthGroups.forEach(mg => {
    const visibleCols = mg.columns.filter(mc => band.columns.some(pc => pc.key === mc.key));
    visibleCols.forEach((mc, mIdx) => {
      lookup.set(mc.key, { mg: { ...mg, columns: visibleCols }, mc, isFirst: mIdx === 0, mIdx });
    });
  });
  return lookup;
}

function getTotalDisplayForColumn(
  col: ReportColumn,
  totals: Record<string, number>,
  isNetOrCn: boolean,
): { hasTotal: boolean; display: string } {
  if (totals[col.key] !== undefined) {
    return { hasTotal: true, display: formatReportTotal(totals[col.key], col) };
  }
  const isPerTonCol =
    (col.key === 'AmountPerTon' || col.key === 'PricePerTon' || (isNetOrCn && col.key === 'AmountPerTon')) &&
    col.aggregation !== 'sum';
  if (isPerTonCol) {
    const totalAmt = totals.Amount ?? totals.TotalAmt ?? totals.NetAmt;
    const totalTons = totals.QtyTon ?? totals.OrderQty ?? totals.Qty;
    if (
      totalAmt !== undefined &&
      totalTons !== undefined &&
      Number.isFinite(Number(totalAmt)) &&
      Number.isFinite(Number(totalTons)) &&
      Number(totalTons) > 0
    ) {
      return {
        hasTotal: true,
        display: (Number(totalAmt) / Number(totalTons)).toLocaleString('th-TH', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }),
      };
    }
  }
  return { hasTotal: false, display: '' };
}

function ReportBandTable({
  props,
  rows,
  startRowIndex,
  showTotals,
  dataReportRowsAttr,
}: {
  props: BandTableRenderProps;
  rows: Record<string, unknown>[];
  startRowIndex: number;
  showTotals: boolean;
  dataReportRowsAttr?: boolean;
}) {
  const {
    data,
    band,
    fontPt,
    isSheetReport,
    isProfitReport,
    isProfitFlat,
    sheetMode,
    hasMonthGroupHeader,
    referenceColumns,
    totals,
    safeRows,
    profitGroupByKey,
    cellPad,
  } = props;

  const bandCols = band.columns;
  const bandHasMonthGroups = hasMonthGroupHeader && band.monthGroups.length > 0;
  const showIndexCol = !isSheetReport && !isProfitReport && parseFloat(band.indexWidthPct) > 0;
  const totalColSpan = bandCols.length + (showIndexCol ? 1 : 0);
  const mgColLookup = bandHasMonthGroups ? buildMonthGroupLookup(band) : new Map();
  const profitHeaderSpans = isProfitReport ? buildProfitHeaderSpans(bandCols) : [];
  const isUnbilled103 = data.type === 'unbilled-103-by-trip';
  const isNetAdjReport = data.type === 'net-sales-detail' || data.type === 'cn-returns';
  const effectiveCellPad = fontPt <= 8.5 ? '2px 2.5px' : bandCols.length >= 10 ? '2.5px 3px' : cellPad;
  const cellFontStyle = { fontSize: `${fontPt}pt`, lineHeight: 1.25, padding: effectiveCellPad };
  const subFontPt = Math.max(7.5, Number((fontPt - 0.5).toFixed(1)));
  const borderStyle = `1px solid ${ECO_BW_PALETTE.border}`;
  const isLastBand = band.bandIndex === band.bandCount - 1;
  const remainingTotalCells = bandCols
    .slice(1)
    .map(c => ({ col: c, ...getTotalDisplayForColumn(c, totals, isNetAdjReport) }));
  const hasBandTotals = remainingTotalCells.some(cell => cell.hasTotal);
  const shouldRenderTfoot =
    !isSheetReport &&
    showTotals &&
    safeRows.length > 0 &&
    ((isProfitReport && Boolean(data.meta?.grandTotal)) || hasBandTotals);

  return (
    <table
      {...(dataReportRowsAttr ? { 'data-report-rows': true } : {})}
      data-font-pt={fontPt}
      className="w-full text-left border-collapse report-eco-table"
      style={{
        tableLayout: 'fixed',
        width: '100%',
        maxWidth: '100%',
        fontFamily: KANIT_FONT_FAMILY,
        fontWeight: 400,
        color: ECO_BW_PALETTE.textPrimary,
        border: borderStyle,
      }}
    >
      <colgroup>
        {showIndexCol && <col style={{ width: band.indexWidthPct }} />}
        {band.pctWidths.map((w, wIdx) => (
          <col key={wIdx} style={{ width: w }} />
        ))}
      </colgroup>
      <thead>
        {isProfitReport ? (
          <>
            <tr
              style={{
                backgroundColor: ECO_BW_PALETTE.primaryHeaderBg,
                color: ECO_BW_PALETTE.textPrimary,
              }}
            >
              {profitHeaderSpans.map(s => (
                <th
                  key={s.key}
                  colSpan={s.colSpan}
                  rowSpan={s.rowSpan}
                  className="text-center align-middle font-semibold report-thai-wrap"
                  style={{
                    ...cellFontStyle,
                    border: borderStyle,
                    backgroundColor: s.accent ? ECO_BW_PALETTE.highlightBg : ECO_BW_PALETTE.primaryHeaderBg,
                    fontWeight: s.accent ? 700 : 600,
                    borderBottom: s.accent ? `2px solid ${ECO_BW_PALETTE.borderStrong}` : borderStyle,
                  }}
                >
                  <ThaiWrapText text={s.label} />
                </th>
              ))}
            </tr>
            <tr
              style={{
                backgroundColor: ECO_BW_PALETTE.subHeaderBg,
                color: ECO_BW_PALETTE.textPrimary,
              }}
            >
              {bandCols.filter(c => Boolean(c.groupHeader)).map(c => (
                <th
                  key={c.key}
                  className="text-right font-semibold report-thai-wrap"
                  style={{
                    ...cellFontStyle,
                    border: borderStyle,
                    backgroundColor: c.accent ? ECO_BW_PALETTE.highlightBg : ECO_BW_PALETTE.subHeaderBg,
                    fontWeight: c.accent ? 700 : 600,
                    borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                  }}
                >
                  <ThaiWrapText text={c.label} />
                </th>
              ))}
            </tr>
          </>
        ) : bandHasMonthGroups ? (
          <>
            <tr
              style={{
                backgroundColor: ECO_BW_PALETTE.primaryHeaderBg,
                color: ECO_BW_PALETTE.textPrimary,
              }}
            >
              {bandCols.map(c => {
                const hit = mgColLookup.get(c.key);
                if (!hit) {
                  return (
                    <th
                      key={c.key}
                      rowSpan={2}
                      className={`align-middle font-semibold report-thai-wrap ${c.key === 'StatusMarker' ? 'text-center' : 'text-left'}`}
                      style={{
                        ...cellFontStyle,
                        border: borderStyle,
                        borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                      }}
                    >
                      <ThaiWrapText text={c.label} />
                    </th>
                  );
                }
                if (!hit.isFirst) return null;
                return (
                  <th
                    key={hit.mg.periodKey}
                    colSpan={hit.mg.columns.length}
                    className="text-center font-semibold report-thai-wrap"
                    style={{
                      ...cellFontStyle,
                      border: borderStyle,
                      backgroundColor: hit.mg.isCurrent ? ECO_BW_PALETTE.highlightBg : ECO_BW_PALETTE.primaryHeaderBg,
                      fontWeight: hit.mg.isCurrent ? 700 : 600,
                    }}
                  >
                    <ThaiWrapText
                      text={sheetMode === 'compare' ? `${hit.mg.offsetLabel} · ${hit.mg.label}` : hit.mg.label}
                    />
                  </th>
                );
              })}
            </tr>
            <tr
              style={{
                backgroundColor: ECO_BW_PALETTE.subHeaderBg,
                color: ECO_BW_PALETTE.textPrimary,
              }}
            >
              {bandCols.map(c => {
                const hit = mgColLookup.get(c.key);
                if (!hit) return null;
                return (
                  <th
                    key={c.key}
                    className="text-right report-thai-wrap"
                    style={{
                      ...cellFontStyle,
                      border: borderStyle,
                      backgroundColor: hit.mc.isAverage ? ECO_BW_PALETTE.highlightBg : ECO_BW_PALETTE.subHeaderBg,
                      fontWeight: hit.mc.isAverage ? 700 : 600,
                      borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                    }}
                  >
                    <ThaiWrapText text={hit.mc.label} />
                  </th>
                );
              })}
            </tr>
          </>
        ) : (
          <tr
            style={{
              backgroundColor: ECO_BW_PALETTE.primaryHeaderBg,
              color: ECO_BW_PALETTE.textPrimary,
            }}
          >
            {showIndexCol && (
              <th
                className="text-center font-semibold whitespace-nowrap"
                style={{
                  ...cellFontStyle,
                  border: borderStyle,
                  borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                }}
              >
                #
              </th>
            )}
            {bandCols.map(c => {
              const isNum = isColumnNumeric(c);
              return (
                <th
                  key={c.key}
                  className={`font-semibold report-thai-wrap ${
                    isSheetReport && c.key === 'StatusMarker' ? 'text-center' : isNum ? 'text-right' : 'text-left'
                  }`}
                  style={{
                    ...cellFontStyle,
                    border: borderStyle,
                    borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                  }}
                >
                  <ThaiWrapText text={c.label} />
                </th>
              );
            })}
          </tr>
        )}
      </thead>
      <tbody>
        {rows.map((row, i) => {
          const globalRowIdx = startRowIndex + i;
          const prevPageRow = rows[i - 1];
          const isSameBookingContinuation =
            isUnbilled103 &&
            Boolean(prevPageRow) &&
            prevPageRow.DocuNo === row.DocuNo &&
            prevPageRow.TripGroup === row.TripGroup;
          const prevGlobalRow = globalRowIdx > 0 ? safeRows[globalRowIdx - 1] : undefined;
          const nextGlobalRow = safeRows[globalRowIdx + 1];
          const profitGroupKey = String(row._groupKey || '');
          const showProfitGroupHeader =
            isProfitReport &&
            !isProfitFlat &&
            Boolean(profitGroupKey) &&
            profitGroupKey !== 'ALL' &&
            (i === 0 || String(prevGlobalRow?._groupKey || '') !== profitGroupKey);
          const showProfitSubtotal =
            isProfitReport &&
            !isProfitFlat &&
            Boolean(profitGroupKey) &&
            profitGroupKey !== 'ALL' &&
            String(nextGlobalRow?._groupKey || '') !== profitGroupKey;
          const profitGroupInfo =
            showProfitGroupHeader || showProfitSubtotal
              ? profitGroupByKey.get(profitGroupKey)
              : undefined;

          return (
            <Fragment key={globalRowIdx}>
              {showProfitGroupHeader && profitGroupInfo && (
                <tr
                  data-group-heading="true"
                  style={{
                    backgroundColor: ECO_BW_PALETTE.highlightBg,
                    color: ECO_BW_PALETTE.textPrimary,
                  }}
                >
                  <td
                    colSpan={bandCols.length}
                    className="font-semibold report-thai-wrap"
                    style={{ ...cellFontStyle, border: borderStyle }}
                  >
                    <ThaiWrapText text={profitGroupInfo.name} />
                  </td>
                </tr>
              )}
              {!isProfitReport && (
                <ReportGroupHeading
                  data={data}
                  row={row}
                  previous={prevPageRow}
                  colSpan={totalColSpan}
                  ecoBw
                  fontPt={fontPt}
                />
              )}
              <tr
                data-row-index={i}
                style={{
                  backgroundColor: globalRowIdx % 2 === 0 ? '#FFFFFF' : ECO_BW_PALETTE.zebraBg,
                }}
              >
                {showIndexCol && (
                  <td
                    className="text-center tabular-nums whitespace-nowrap"
                    style={{ ...cellFontStyle, border: borderStyle, color: ECO_BW_PALETTE.textSecondary }}
                  >
                    {globalRowIdx + 1}
                  </td>
                )}
                {bandCols.map(c => {
                  const isNum = isColumnNumeric(c);
                  const isAvg = Boolean(c.isAverage);
                  const isProfitAccent = isProfitReport && Boolean(c.accent);
                  const isStatus = isSheetReport && c.key === 'StatusMarker';
                  const isMultiDocCol =
                    c.key === 'CreditDocNo' ||
                    c.key === 'DebitDocNo' ||
                    c.key === 'RefDocNo' ||
                    c.key === 'ChequeRefs';
                  const blankContinuation = isSameBookingContinuation && UNBILLED_HEADER_ONLY_KEYS.has(c.key);
                  const cellValue = blankContinuation ? '' : formatReportCell(row[c.key], c);
                  const adjDocText = isNetAdjReport
                    ? c.key === 'CreditAmount' && Number(row.CreditAmount) > 0
                      ? String(row.CreditDocNo || '').trim()
                      : c.key === 'ReturnAmount' && Number(row.ReturnAmount) > 0
                        ? String(row.ReturnDocNo || '').trim()
                        : c.key === 'DebitAmount' && Number(row.DebitAmount) > 0
                          ? String(row.DebitDocNo || '').trim()
                          : ''
                    : '';
                  const nowrapCell = isPureNowrapColumn(c, isUnbilled103);

                  return (
                    <td
                      key={c.key}
                      className={`${
                        isStatus
                          ? 'text-center'
                          : isNum
                            ? 'text-right tabular-nums'
                            : 'text-left report-thai-wrap'
                      } ${nowrapCell ? 'whitespace-nowrap' : ''}`}
                      style={{
                        ...cellFontStyle,
                        border: borderStyle,
                        color: ECO_BW_PALETTE.textPrimary,
                        backgroundColor: isAvg || isProfitAccent ? ECO_BW_PALETTE.highlightBg : undefined,
                        fontWeight: isAvg ? 700 : 400,
                      }}
                    >
                      {isMultiDocCol ? (
                        <div className="whitespace-pre-line leading-snug">
                          {cellValue}
                        </div>
                      ) : nowrapCell ? (
                        cellValue
                      ) : (
                        <ThaiWrapText text={cellValue} />
                      )}
                      {adjDocText && (
                        <div
                          className="font-normal mt-0.5 leading-tight whitespace-pre-line"
                          style={{ fontSize: `${subFontPt}pt`, color: ECO_BW_PALETTE.textSecondary }}
                        >
                          {adjDocText}
                        </div>
                      )}
                    </td>
                  );
                })}
              </tr>
              {showProfitSubtotal && profitGroupInfo && (
                <tr
                  data-row-extra="true"
                  style={{
                    backgroundColor: ECO_BW_PALETTE.subtotalBg,
                    color: ECO_BW_PALETTE.textPrimary,
                    fontWeight: 600,
                  }}
                >
                  {bandCols.map((c, idx) => {
                    if (idx === 0) {
                      return (
                        <td
                          key={c.key}
                          className="report-thai-wrap"
                          style={{
                            ...cellFontStyle,
                            border: borderStyle,
                            borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                          }}
                        >
                          <ThaiWrapText text={`รวม ${profitGroupInfo.itemCount ?? ''} รายการ`} />
                        </td>
                      );
                    }
                    if (idx === 1 && !bandCols[1]?.groupHeader && !isColumnNumeric(bandCols[1])) {
                      return (
                        <td
                          key={c.key}
                          style={{
                            ...cellFontStyle,
                            border: borderStyle,
                            borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                          }}
                        />
                      );
                    }
                    return (
                      <td
                        key={c.key}
                        className="text-right tabular-nums whitespace-nowrap"
                        style={{
                          ...cellFontStyle,
                          border: borderStyle,
                          borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                          backgroundColor: c.accent ? ECO_BW_PALETTE.highlightBg : ECO_BW_PALETTE.subtotalBg,
                        }}
                      >
                        {formatReportCell(profitGroupInfo.totals?.[c.key] ?? 0, c)}
                      </td>
                    );
                  })}
                </tr>
              )}
              {referenceColumns.length > 0 && isLastBand && (
                <tr data-row-extra="true">
                  <td
                    colSpan={totalColSpan}
                    className="report-thai-wrap"
                    style={{
                      padding: '3px 6px',
                      fontSize: `${subFontPt}pt`,
                      lineHeight: 1.28,
                      border: borderStyle,
                      backgroundColor: ECO_BW_PALETTE.zebraBg,
                      color: ECO_BW_PALETTE.textSecondary,
                    }}
                  >
                    <div className="grid grid-cols-2 gap-x-3 gap-y-0.5">
                      {referenceColumns.map(c => (
                        <div key={c.key} className="report-thai-wrap">
                          <strong style={{ color: ECO_BW_PALETTE.textPrimary }}>{c.label}: </strong>
                          <ThaiWrapText text={formatReportCell(row[c.key], c) || '—'} />
                        </div>
                      ))}
                    </div>
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
        {safeRows.length === 0 && (
          <tr>
            <td
              colSpan={totalColSpan}
              className="py-10 text-center"
              style={{
                fontSize: `${fontPt}pt`,
                color: ECO_BW_PALETTE.textSecondary,
                border: borderStyle,
              }}
            >
              ไม่มีข้อมูลสำหรับรายงานนี้
            </td>
          </tr>
        )}
      </tbody>
      {shouldRenderTfoot && (
        <tfoot>
          {isProfitReport && data.meta?.grandTotal ? (
            <tr
              style={{
                backgroundColor: ECO_BW_PALETTE.grandTotalBg,
                color: ECO_BW_PALETTE.textPrimary,
                fontWeight: 700,
              }}
            >
              {bandCols.map((c, idx) => {
                const gtStyle = {
                  ...cellFontStyle,
                  border: borderStyle,
                  borderTop: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                  borderBottom: `3px double ${ECO_BW_PALETTE.borderStrong}`,
                  backgroundColor: c.accent ? ECO_BW_PALETTE.highlightBg : ECO_BW_PALETTE.grandTotalBg,
                };
                if (idx === 0) {
                  const gt = data.meta!.grandTotal!;
                  const gtLabel = isProfitFlat
                    ? `${gt.itemCount} รายการ`
                    : `${gt.groupCount} กลุ่ม · ${gt.itemCount} รายการ`;
                  return (
                    <td key={c.key} className="report-thai-wrap" style={gtStyle}>
                      <ThaiWrapText text={`รวมทั้งสิ้น (${gtLabel})`} />
                    </td>
                  );
                }
                if (idx === 1 && !bandCols[1]?.groupHeader && !isColumnNumeric(bandCols[1])) {
                  return <td key={c.key} style={gtStyle} />;
                }
                return (
                  <td key={c.key} className="text-right tabular-nums whitespace-nowrap" style={gtStyle}>
                    {formatReportCell(data.meta!.grandTotal!.totals?.[c.key] ?? 0, c)}
                  </td>
                );
              })}
            </tr>
          ) : (
            <tr
              style={{
                backgroundColor: ECO_BW_PALETTE.grandTotalBg,
                color: ECO_BW_PALETTE.textPrimary,
                fontWeight: 700,
              }}
            >
              {(() => {
                const gtBaseStyle = {
                  ...cellFontStyle,
                  border: borderStyle,
                  borderTop: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                  borderBottom: `3px double ${ECO_BW_PALETTE.borderStrong}`,
                  backgroundColor: ECO_BW_PALETTE.grandTotalBg,
                };
                const labelColSpan = showIndexCol ? 2 : 1;
                return (
                  <>
                    <td className="text-center" colSpan={labelColSpan} style={gtBaseStyle}>
                      รวมทั้งสิ้น
                    </td>
                    {remainingTotalCells.map(({ col: c, hasTotal, display }) => {
                      const isNum = isColumnNumeric(c);
                      return (
                        <td
                          key={c.key}
                          className={`${hasTotal && isNum ? 'text-right tabular-nums whitespace-nowrap' : 'text-left'}`}
                          style={gtBaseStyle}
                        >
                          {display}
                        </td>
                      );
                    })}
                  </>
                );
              })()}
            </tr>
          )}
        </tfoot>
      )}
    </table>
  );
}

function ReportHeaderBlock({
  resolvedHeader,
  hasLogo,
  companyMetaLine,
  reportDisplayTitle,
  subtitleText,
  bandLabel,
  effectiveSalespersonName,
  nowStr,
  pageNumberStr,
  totalRowsCount,
  fontPt,
  children,
}: {
  resolvedHeader: ResolvedHeaderInfo;
  hasLogo: boolean;
  companyMetaLine: string;
  reportDisplayTitle: string;
  subtitleText?: string;
  bandLabel?: string;
  effectiveSalespersonName?: string;
  nowStr: string;
  pageNumberStr?: string;
  totalRowsCount?: number;
  fontPt: number;
  children?: React.ReactNode;
}) {
  return (
    <div
      data-report-header="true"
      className="mb-1.5"
      style={{
        fontFamily: KANIT_FONT_FAMILY,
        color: ECO_BW_PALETTE.textPrimary,
        borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
        paddingBottom: '4px',
      }}
    >
      <div className="flex justify-between items-start gap-2">
        <div className="flex items-start gap-2 min-w-0">
          {hasLogo && (
            <img
              src={resolvedHeader.logoUrl!}
              alt="Logo"
              className="h-9 w-auto object-contain shrink-0"
              style={{ filter: 'grayscale(100%)' }}
            />
          )}
          <div className="min-w-0">
            <div className="flex items-baseline gap-1.5 flex-wrap leading-tight">
              <h1
                className="font-bold tracking-tight report-thai-wrap"
                style={{ fontSize: '13pt', color: ECO_BW_PALETTE.textPrimary }}
              >
                <ThaiWrapText text={resolvedHeader.companyNameTh} />
              </h1>
              {resolvedHeader.branchNameTh && (
                <span className="font-semibold report-thai-wrap" style={{ fontSize: '9.5pt', color: ECO_BW_PALETTE.textSecondary }}>
                  (<ThaiWrapText text={resolvedHeader.branchNameTh} />)
                </span>
              )}
              {resolvedHeader.companyNameEn && (
                <span className="font-normal tracking-wide" style={{ fontSize: '9.5pt', color: ECO_BW_PALETTE.textSecondary }}>
                  {resolvedHeader.companyNameEn}
                </span>
              )}
            </div>
            {companyMetaLine && (
              <p
                className="leading-snug report-thai-wrap mt-0.5"
                style={{ fontSize: '9.5pt', color: ECO_BW_PALETTE.textSecondary }}
              >
                <ThaiWrapText text={companyMetaLine} />
              </p>
            )}
          </div>
        </div>

        <div
          className="text-right shrink-0 flex flex-col items-end gap-0.5 leading-tight whitespace-nowrap"
          style={{ fontSize: '9.5pt', color: ECO_BW_PALETTE.textSecondary }}
        >
          {effectiveSalespersonName && (
            <span className="font-semibold" style={{ color: ECO_BW_PALETTE.textPrimary }}>
              พนักงานขาย: <ThaiWrapText text={effectiveSalespersonName} />
            </span>
          )}
          <span>พิมพ์: {nowStr}</span>
          {resolvedHeader.showPageNumber && pageNumberStr && (
            <span className="font-semibold tabular-nums" style={{ color: ECO_BW_PALETTE.textPrimary }}>
              {pageNumberStr}
            </span>
          )}
        </div>
      </div>

      <div
        className="mt-1 pt-1 flex items-baseline justify-between gap-2 flex-wrap"
        style={{ borderTop: `1px solid ${ECO_BW_PALETTE.borderLight}` }}
      >
        <div className="flex items-baseline gap-2 flex-wrap min-w-0">
          <h2 className="font-bold leading-tight report-thai-wrap" style={{ fontSize: '12pt', color: ECO_BW_PALETTE.textPrimary }}>
            <ThaiWrapText text={reportDisplayTitle} />
          </h2>
          {subtitleText && (
            <span className="font-medium report-thai-wrap" style={{ fontSize: '9.5pt', color: ECO_BW_PALETTE.textSecondary }}>
              <ThaiWrapText text={subtitleText} />
            </span>
          )}
          {bandLabel && (
            <span
              className="inline-block px-1.5 py-0.5 font-semibold whitespace-nowrap align-baseline"
              style={{
                fontSize: '9.5pt',
                lineHeight: 1.15,
                border: `1px solid ${ECO_BW_PALETTE.borderStrong}`,
                backgroundColor: ECO_BW_PALETTE.highlightBg,
                color: ECO_BW_PALETTE.textPrimary,
              }}
            >
              {bandLabel}
            </span>
          )}
        </div>
        {totalRowsCount != null && (
          <span
            className="font-medium shrink-0 tabular-nums whitespace-nowrap"
            style={{ fontSize: '9.5pt', color: ECO_BW_PALETTE.textSecondary }}
          >
            รวม {totalRowsCount.toLocaleString('th-TH')} รายการ
          </span>
        )}
      </div>
      {children}
    </div>
  );
}

function ReportRunningHeader({
  companyNameTh,
  title,
  extraText,
  bandLabel,
  nowStr,
  showPageNumber,
  pageNumberStr,
}: {
  companyNameTh: string;
  title: string;
  extraText?: string;
  bandLabel?: string;
  nowStr: string;
  showPageNumber: boolean;
  pageNumberStr?: string;
}) {
  return (
    <div
      data-report-header="true"
      className="mb-1.5 flex items-baseline justify-between gap-2 flex-wrap"
      style={{
        fontFamily: KANIT_FONT_FAMILY,
        fontSize: '9.5pt',
        lineHeight: 1.25,
        color: ECO_BW_PALETTE.textSecondary,
        borderBottom: `1px solid ${ECO_BW_PALETTE.border}`,
        paddingTop: '2px',
        paddingBottom: '3px',
      }}
    >
      <div className="report-thai-wrap min-w-0">
        <strong style={{ color: ECO_BW_PALETTE.textPrimary }}>
          <ThaiWrapText text={companyNameTh} />
        </strong>
        {' · '}
        <strong style={{ color: ECO_BW_PALETTE.textPrimary }}>
          <ThaiWrapText text={title} />
        </strong>
        {extraText && (
          <span>
            {' · '}
            <ThaiWrapText text={extraText} />
          </span>
        )}
        {bandLabel && (
          <span
            className="inline-block ml-1.5 px-1.5 font-semibold whitespace-nowrap align-baseline"
            style={{
              lineHeight: 1.15,
              paddingTop: '0px',
              paddingBottom: '0px',
              border: `1px solid ${ECO_BW_PALETTE.borderStrong}`,
              backgroundColor: ECO_BW_PALETTE.highlightBg,
              color: ECO_BW_PALETTE.textPrimary,
            }}
          >
            {bandLabel}
          </span>
        )}
      </div>
      <div className="shrink-0 whitespace-nowrap tabular-nums">
        พิมพ์: {nowStr}{showPageNumber && pageNumberStr ? ` · ${pageNumberStr}` : ''}
      </div>
    </div>
  );
}

function ReportFooterExtras({
  data,
  resolvedHeader,
  fontPt,
  isSheetReport,
  isProfitReport,
  isPricelistSheet,
  showSignaturesSection,
  showSalesBox,
  showApproverBox,
  showWarehouseBox,
  pricelistLeftName,
  pricelistRightName,
  pricelistLeftPositionName,
  pricelistRightPositionName,
}: {
  data: ReportData;
  resolvedHeader: ResolvedHeaderInfo;
  fontPt: number;
  isSheetReport: boolean;
  isProfitReport: boolean;
  isPricelistSheet: boolean;
  showSignaturesSection: boolean;
  showSalesBox: boolean;
  showApproverBox: boolean;
  showWarehouseBox: boolean;
  pricelistLeftName: string;
  pricelistRightName: string;
  pricelistLeftPositionName: string;
  pricelistRightPositionName: string;
}) {
  const sheetLayout = data.meta?.sheetLayout;
  const noteFontPt = Math.max(9, Math.min(10, fontPt));
  const signatoryItems: PrintSignatoryItem[] = isPricelistSheet
    ? [
        { name: pricelistLeftName, title: pricelistLeftPositionName, showDate: true },
        { name: pricelistRightName, title: pricelistRightPositionName, showDate: true },
      ]
    : [
        ...(showSalesBox ? [{ title: resolvedHeader.signatureSalesLabel, showDate: true }] : []),
        ...(showApproverBox ? [{ title: resolvedHeader.signatureApprovedLabel, showDate: true }] : []),
        ...(showWarehouseBox ? [{ title: resolvedHeader.signatureWarehouseLabel, showDate: true }] : []),
      ];

  return (
    <div className="space-y-1.5 report-avoid-break" style={{ fontFamily: KANIT_FONT_FAMILY }}>
      {isSheetReport && sheetLayout?.footnote && (
        <div
          className="px-2 py-1 leading-snug report-thai-wrap"
          style={{
            fontSize: `${noteFontPt}pt`,
            color: ECO_BW_PALETTE.textPrimary,
            backgroundColor: ECO_BW_PALETTE.zebraBg,
            border: `1px solid ${ECO_BW_PALETTE.border}`,
          }}
        >
          <ThaiWrapText text={sheetLayout.footnote} />
        </div>
      )}
      {isProfitReport && data.meta?.profitExpenseSummary && (
        <div
          className="px-2 py-1 leading-snug report-thai-wrap"
          style={{
            fontSize: `${noteFontPt}pt`,
            color: ECO_BW_PALETTE.textPrimary,
            backgroundColor: ECO_BW_PALETTE.highlightBg,
            border: `1px solid ${ECO_BW_PALETTE.borderStrong}`,
          }}
        >
          <b>ข้อมูลจาก App-So:</b>{' '}
          <ThaiWrapText
            text={`ส่วนต่างราคา Rebate · ค่าใช้จ่ายขาย ${Number(data.meta.profitExpenseSummary.totalSellingExpense || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท, บริหาร ${Number(data.meta.profitExpenseSummary.totalAdminExpense || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท, อื่นๆ ${Number(data.meta.profitExpenseSummary.totalOtherExpense || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท ÷ ตันผลิต ${Number(data.meta.profitExpenseSummary.totalProducedTons || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} ตัน`}
          />
        </div>
      )}
      {showSignaturesSection && resolvedHeader.termsAndConditions && (
        <div
          className="px-2 py-1 leading-snug report-thai-wrap"
          style={{
            fontSize: `${noteFontPt}pt`,
            color: ECO_BW_PALETTE.textSecondary,
            backgroundColor: ECO_BW_PALETTE.zebraBg,
            border: `1px solid ${ECO_BW_PALETTE.border}`,
          }}
        >
          <span className="font-semibold" style={{ color: ECO_BW_PALETTE.textPrimary }}>เงื่อนไขและข้อกำหนด: </span>
          <ThaiWrapText text={resolvedHeader.termsAndConditions} />
        </div>
      )}
      {showSignaturesSection && signatoryItems.length > 0 && (
        <div className="wf-sig-pin-bottom pb-0.5">
          <ReportSignatoryBoxes
            items={signatoryItems}
            fontPt={9.5}
            maxWidthCss={isPricelistSheet ? '90%' : undefined}
          />
        </div>
      )}
    </div>
  );
}

function PreviewFooterLine({
  text,
  isoStampLabel,
  showPageNumber,
  pageNumberStr,
  isLastDocPage,
}: {
  text: string;
  isoStampLabel: string;
  showPageNumber: boolean;
  pageNumberStr: string;
  isLastDocPage: boolean;
}) {
  return (
    <div
      className="report-preview-page-footer pt-1 mt-1 flex items-start justify-between gap-2 leading-tight"
      style={{
        fontFamily: KANIT_FONT_FAMILY,
        fontSize: '8.5pt',
        color: ECO_BW_PALETTE.textSecondary,
        borderTop: `1px solid ${ECO_BW_PALETTE.borderLight}`,
      }}
    >
      <div className="report-thai-wrap min-w-0">
        <ThaiWrapText text={text} />
      </div>
      <div className="flex items-center gap-2.5 shrink-0 whitespace-nowrap tabular-nums">
        {isoStampLabel && (
          <span data-testid="report-iso-stamp" className="font-medium" style={{ color: ECO_BW_PALETTE.textPrimary }}>
            {isoStampLabel}
          </span>
        )}
        {showPageNumber && (
          <span className="font-semibold" style={{ color: ECO_BW_PALETTE.textPrimary }}>
            {pageNumberStr}{!isLastDocPage ? ' (ต่อหน้าถัดไป)' : ''}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Paginates and renders one horizontal column band in Preview mode using
 * unscaled DOM heights (`offsetHeight`) so scaling never breaks pagination.
 */
function ReportBandPreview({
  data,
  template,
  filterLabels,
  tableProps,
  pageWidthMm,
  pageHeightMm,
  defaultLimit,
  layoutKey,
  pageOffset,
  totalDocPages,
  isFinalBand,
  onPageCountChange,
  resolvedHeader,
  hasLogo,
  companyMetaLine,
  reportDisplayTitle,
  subtitleText,
  goodGroupNamesText,
  effectiveSalespersonName,
  nowStr,
  isoStampLabel,
  footerExtrasNode,
}: {
  data: ReportData;
  template: ResolvedReportTemplateDto;
  filterLabels?: Record<string, string>;
  tableProps: BandTableRenderProps;
  pageWidthMm: number;
  pageHeightMm: number;
  defaultLimit: number;
  layoutKey: string;
  pageOffset: number;
  totalDocPages: number;
  isFinalBand: boolean;
  onPageCountChange: (bandIndex: number, count: number) => void;
  resolvedHeader: ResolvedHeaderInfo;
  hasLogo: boolean;
  companyMetaLine: string;
  reportDisplayTitle: string;
  subtitleText?: string;
  goodGroupNamesText: string;
  effectiveSalespersonName: string;
  nowStr: string;
  isoStampLabel: string;
  footerExtrasNode: React.ReactNode;
}) {
  const { pages, areaRef } = useReportPagination(
    data,
    template,
    pageHeightMm,
    defaultLimit,
    TOP_MARGIN_MM,
    layoutKey,
    BOTTOM_MARGIN_MM,
  );

  const bandIndex = tableProps.band.bandIndex;
  useEffect(() => {
    onPageCountChange(bandIndex, pages.length);
  }, [bandIndex, pages.length, onPageCountChange]);

  return (
    <div ref={areaRef} className="report-band-preview space-y-8" data-report-band={bandIndex}>
      {pages.map((pageRows, pageIdx) => {
        const isLastBandPage = pageIdx === pages.length - 1;
        const isLastDocPage = isFinalBand && isLastBandPage;
        const globalPageNo = pageOffset + pageIdx + 1;
        const pageNumberStr = `หน้า ${globalPageNo} / ${totalDocPages}`;
        const startRowIndex = pages.slice(0, pageIdx).reduce((count, rows) => count + rows.length, 0);

        return (
          <ScaledPreviewPage
            key={`${bandIndex}_${pageIdx}`}
            pageWidthMm={pageWidthMm}
            pageHeightMm={pageHeightMm}
            isLastDocPage={isLastDocPage}
          >
            <div
              className="report-page bg-white rounded-sm shadow-sm flex flex-col justify-between box-border"
              style={{
                width: `${pageWidthMm}mm`,
                minHeight: `${pageHeightMm}mm`,
                padding: `${TOP_MARGIN_MM}mm ${SIDE_MARGIN_MM}mm ${BOTTOM_MARGIN_MM}mm ${SIDE_MARGIN_MM}mm`,
                fontFamily: KANIT_FONT_FAMILY,
                fontWeight: 400,
                color: ECO_BW_PALETTE.textPrimary,
                border: `1px solid ${ECO_BW_PALETTE.borderLight}`,
              }}
            >
              <div>
                {pageIdx === 0 ? (
                  <ReportHeaderBlock
                    resolvedHeader={resolvedHeader}
                    hasLogo={hasLogo}
                    companyMetaLine={companyMetaLine}
                    reportDisplayTitle={reportDisplayTitle}
                    subtitleText={subtitleText}
                    bandLabel={tableProps.band.label}
                    effectiveSalespersonName={effectiveSalespersonName}
                    nowStr={nowStr}
                    pageNumberStr={pageNumberStr}
                    totalRowsCount={tableProps.safeRows.length}
                    fontPt={tableProps.fontPt}
                  >
                    <div className="mt-1">
                      <ReportContext
                        data={data}
                        hideSalesFilter={Boolean(effectiveSalespersonName)}
                        filterLabels={filterLabels}
                        fontPt={tableProps.fontPt}
                        compact
                      />
                    </div>
                  </ReportHeaderBlock>
                ) : (
                  <ReportRunningHeader
                    companyNameTh={resolvedHeader.companyNameTh}
                    title={reportDisplayTitle}
                    extraText={goodGroupNamesText ? `กลุ่มสินค้า: ${goodGroupNamesText}` : undefined}
                    bandLabel={tableProps.band.label}
                    nowStr={nowStr}
                    showPageNumber={resolvedHeader.showPageNumber}
                    pageNumberStr={pageNumberStr}
                  />
                )}

                <div className="mb-1">
                  <ReportBandTable
                    props={tableProps}
                    rows={pageRows}
                    startRowIndex={startRowIndex}
                    showTotals={isLastBandPage}
                    dataReportRowsAttr
                  />
                </div>
              </div>

              <div data-report-footer="true" className="mt-auto pt-2 space-y-1.5">
                {isLastDocPage && footerExtrasNode}
                <PreviewFooterLine
                  text={
                    isLastDocPage
                      ? (resolvedHeader.footerNote || `WINSpeed-Connect · ${resolvedHeader.companyNameTh}`)
                      : (resolvedHeader.footerNote || '')
                  }
                  isoStampLabel={isoStampLabel}
                  showPageNumber={resolvedHeader.showPageNumber}
                  pageNumberStr={pageNumberStr}
                  isLastDocPage={isLastDocPage}
                />
              </div>
            </div>
          </ScaledPreviewPage>
        );
      })}
    </div>
  );
}

export function LegacyReportPdfModal({
  data,
  template,
  salespersonName,
  filterLabels,
  onClose,
}: {
  data: ReportData;
  template: ResolvedReportTemplateDto | null;
  salespersonName?: string;
  filterLabels?: Record<string, string>;
  onClose: () => void;
}) {
  const safeColumns = useMemo(() => (Array.isArray(data?.columns) ? data.columns : []), [data?.columns]);
  const safeRows = useMemo(() => (Array.isArray(data?.rows) ? data.rows : []), [data?.rows]);
  const effectiveSalespersonName = String(salespersonName || data?.meta?.salespersonName || '').trim();
  const isUnifiedSalesReport = data?.type === 'sales-performance';
  const [unifiedPrintScope, setUnifiedPrintScope] = useState<UnifiedSalesPrintScope>('all');
  const [sheetViewMode, setSheetViewMode] = useState<'all' | 'average'>('all');
  const [columnFitMode, setColumnFitMode] = useState<ReportColumnFitMode>('auto');
  const [bandPageCounts, setBandPageCounts] = useState<Record<number, number>>({});

  const hideSalesColumn = Boolean(effectiveSalespersonName)
    && !isUnifiedSalesReport
    && safeColumns.length > 1
    && safeColumns[0]?.key !== 'SalesName';
  const isSheetReport = data?.type === 'pricelist_sheet' || data?.type === 'costlist_sheet';
  const isProfitReport = data?.type === 'product-profit-analysis';
  const sheetLayout = data?.meta?.sheetLayout;
  const sheetMode = sheetLayout?.mode || data?.meta?.mode || 'current';

  const referencesByType: Record<string, string[]> = {
    'cq-cheque-register': ['LastMoveNo', 'LastMoveDate'],
    'daily-invoice': [
      'BookingRefs', 'SaleRefs', 'DebtRefs', 'TicketRefs', 'SlipRefs',
      'TruckPlates', 'TraceState', 'DetailState', 'CostState',
    ],
  };
  const referenceKeys = referencesByType[data?.type || ''] || [];
  const referenceColumns = safeColumns.filter(
    c =>
      referenceKeys.includes(c.key)
      && !GLOBAL_HIDDEN_CODE_KEYS.has(c.key)
      && !(hideSalesColumn && c.key === 'SalesName'),
  );
  const hideTripGroupCol = Boolean(data?.meta?.groupBy?.includes('TripGroup'));

  const basePrintColumns = useMemo(
    () =>
      safeColumns.filter(
        c =>
          !(data?.type === 'daily-invoice' && c.key === 'DocBook')
          && !referenceKeys.includes(c.key)
          && !GLOBAL_HIDDEN_CODE_KEYS.has(c.key)
          && !(hideSalesColumn && c.key === 'SalesName')
          && !(hideTripGroupCol && c.key === 'TripGroup')
          && !(isSheetReport && (SHEET_HIDDEN_KEYS.has(c.key) || SHEET_HIDDEN_LABELS.has(c.label))),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [safeColumns, data?.type, hideSalesColumn, hideTripGroupCol, isSheetReport],
  );

  const rawMonthGroups = useMemo(
    () => (isSheetReport ? (sheetLayout?.monthGroups || []) : []),
    [isSheetReport, sheetLayout?.monthGroups],
  );
  const hasMonthGroupHeader = isSheetReport && rawMonthGroups.length > 0;
  const canToggleAverageOnly = isSheetReport && hasMonthGroupHeader && sheetMode === 'compare';
  const effectiveSheetViewMode = canToggleAverageOnly ? sheetViewMode : 'all';

  const { activeColumns, activeMonthGroups } = useMemo(() => {
    if (canToggleAverageOnly && effectiveSheetViewMode === 'average') {
      const filtered = filterSheetColumnsAverageOnly<ReportColumn, SheetMonthGroup>(
        basePrintColumns,
        rawMonthGroups,
      );
      return { activeColumns: filtered.columns, activeMonthGroups: filtered.monthGroups };
    }
    return { activeColumns: basePrintColumns, activeMonthGroups: rawMonthGroups };
  }, [canToggleAverageOnly, effectiveSheetViewMode, basePrintColumns, rawMonthGroups]);

  const isLandscape = isSheetReport
    ? sheetMode === 'compare'
    : (
        template?.orientation === 'landscape'
        || WIDE_LANDSCAPE_REPORTS.has(data?.type || '')
        || activeColumns.length >= 8
      );
  const paperSize = isSheetReport
    ? 'A4'
    : (['A3', 'A4', 'A5', 'Letter', 'Legal'].includes(template?.paperSize || '') ? template!.paperSize : 'A4');

  const totals = useMemo(() => calculateReportTotals(safeColumns, safeRows), [safeColumns, safeRows]);

  const bandResult = useMemo(
    () =>
      computeReportColumnBands<ReportColumn, SheetMonthGroup>({
        columns: activeColumns,
        rows: safeRows,
        totals,
        isSheetReport,
        monthGroups: activeMonthGroups,
        paperSize,
        isLandscape,
        printMarginMm: SIDE_MARGIN_MM,
        includeIndex: !isSheetReport && !isProfitReport,
        fitMode: columnFitMode,
      }),
    [activeColumns, safeRows, totals, isSheetReport, activeMonthGroups, paperSize, isLandscape, isProfitReport, columnFitMode],
  );

  const pageWidth = bandResult.pageWidthMm;
  const pageHeight = bandResult.pageHeightMm;
  const reportFontPt = bandResult.fontPt;
  const tableCellPad = '3px 4px';
  const defaultLimit = isLandscape ? 24 : 34;

  const profitGroupByKey = useMemo(
    () => new Map((data?.meta?.groups || []).map(g => [String(g.key || g.id), g])),
    [data?.meta?.groups],
  );
  const isProfitFlat =
    isProfitReport
    && (data?.meta?.filters?.reportOption === 'good_code'
      || ((data?.meta?.groups?.length || 0) <= 1 && data?.meta?.groups?.[0]?.key === 'ALL'));

  const handleBandPageCountChange = useCallback((bandIdx: number, count: number) => {
    setBandPageCounts(prev => (prev[bandIdx] === count ? prev : { ...prev, [bandIdx]: count }));
  }, []);

  const bandSignature = `${effectiveSheetViewMode}:${columnFitMode}:${bandResult.bandCount}:${reportFontPt}:${paperSize}:${isLandscape ? 'L' : 'P'}`;
  useEffect(() => {
    setBandPageCounts({});
  }, [bandSignature, data]);

  const appendix = useMemo(
    () => budgetDetailPages(data?.meta?.projects || [], Boolean(isLandscape), pageHeight),
    [data?.meta?.projects, isLandscape, pageHeight],
  );

  const bandOffsets = useMemo(() => {
    const offsets: number[] = [];
    let running = 0;
    for (let i = 0; i < bandResult.bandCount; i += 1) {
      offsets.push(running);
      const fallback = Math.max(1, Math.ceil(safeRows.length / defaultLimit));
      running += bandPageCounts[i] ?? fallback;
    }
    return { offsets, bandTotalPages: running };
  }, [bandResult.bandCount, bandPageCounts, safeRows.length, defaultLimit]);

  const unifiedScope = data?.meta?.scope && typeof data.meta.scope === 'object' ? data.meta.scope : null;
  const isUnifiedSelfOnly = Boolean(unifiedScope?.isSelfOnly);
  const unifiedFallbackUnassigned = useMemo(
    () => (isUnifiedSalesReport ? safeRows.filter(isSalesRowUnassigned).length : 0),
    [isUnifiedSalesReport, safeRows],
  );
  const unifiedTotalSalespersonCount =
    data?.meta?.salespersonCount != null
      ? Number(data.meta.salespersonCount)
      : Math.max(0, safeRows.length - unifiedFallbackUnassigned);
  const unifiedTotalHasUnassigned =
    data?.meta?.unassignedRowCount != null
      ? Number(data.meta.unassignedRowCount) > 0
      : unifiedFallbackUnassigned > 0;

  const unifiedPrintPlan = useMemo(() => {
    if (!isUnifiedSalesReport) {
      return { pages: [], summaryPageCount: 0, detailPageCount: 0, totalPages: 0 };
    }
    return buildUnifiedSalesPrintPlan({
      rows: safeRows,
      groups: (Array.isArray(data?.meta?.groups) ? data.meta.groups : []) as UnifiedSalesGroup[],
      salespersonPages: Array.isArray(data?.meta?.salespersonPages) ? data.meta.salespersonPages : [],
      scope: unifiedPrintScope,
      isSelfOnly: isUnifiedSelfOnly,
    });
  }, [isUnifiedSalesReport, safeRows, data?.meta?.groups, data?.meta?.salespersonPages, unifiedPrintScope, isUnifiedSelfOnly]);

  if (!data) return null;

  // Authoritative guard: Report MUST have an active server-resolved template
  if (!template || !template.header) {
    return createPortal(
      <div className="report-modal-root fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onClose}>
        <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-6 text-center space-y-4" onClick={e => e.stopPropagation()}>
          <div className="w-12 h-12 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto">
            <AlertCircle size={24} />
          </div>
          <h3 className="text-base font-bold text-gray-800">ไม่สามารถพิมพ์รายงานได้</h3>
          <p className="text-xs text-gray-600 leading-relaxed">
            รายงานฉบับนี้ยังไม่มีการกำหนดแม่แบบหรือหัวกระดาษทางการจากระบบผู้ดูแลระบบ (Admin Master)
            หรือเกิดข้อผิดพลาดในการเชื่อมต่อเซิร์ฟเวอร์ กรุณาติดต่อผู้ดูแลระบบเพื่อกำหนดแม่แบบในเมนูจัดการแม่แบบ
          </p>
          <div className="pt-2">
            <button
              onClick={onClose}
              className="px-5 py-2 bg-gray-800 text-white text-xs font-semibold rounded-xl hover:bg-black transition-colors"
            >
              ปิดหน้าต่าง
            </button>
          </div>
        </div>
      </div>,
      document.body,
    );
  }

  const th = template.header;
  const resolvedHeader: ResolvedHeaderInfo = {
    companyNameTh: th.companyNameTh || 'บริษัท เวิลด์ เฟอท จำกัด',
    companyNameEn: th.companyNameEn || 'WORLD FERT CO., LTD.',
    branchNameTh: th.branchNameTh || '',
    branchCode: th.branchCode || '',
    addressTh: th.addressTh || '',
    tel: th.tel || '',
    fax: th.fax || '',
    taxId: th.taxId || '',
    logoUrl: th.logoUrl !== undefined ? th.logoUrl : DEFAULT_WF_LOGO_DATA_URL,
    footerNote: th.footerNote || '',
    termsAndConditions: th.termsAndConditions || '',
    showSignatures: template.showSignatures !== false,
    showPageNumber: template.showPageNumber !== false,
    signatureSalesLabel: template.signatureSalesLabel || '',
    signatureApprovedLabel: template.signatureApprovedLabel || '',
    signatureWarehouseLabel: template.signatureWarehouseLabel || '',
    templateName: template.templateName || 'แม่แบบมาตรฐานระบบ',
    templateCode: template.templateCode || 'TPL_STANDARD',
    version: template.version || 1,
  };

  const nowStr = formatThaiDate(new Date(), true);
  const isoStampLabel = formatIsoStampLabel(data.isoStamp);
  const reportDisplayTitle =
    sheetLayout?.title
    || (isProfitReport && data.meta?.reportOptionLabel
      ? `${data.title} - ${data.meta.reportOptionLabel.replace(/รหัส/g, '').trim()}`
      : data.title);
  const reportSubtitleText =
    isSheetReport && sheetLayout?.periodSubtitle
      ? sheetLayout.periodSubtitle
      : isProfitReport && data.meta?.filters?.from && data.meta?.filters?.to
        ? `${formatThaiDate(data.meta.filters.from)} – ${formatThaiDate(data.meta.filters.to)}`
        : undefined;
  const goodGroupNamesText = (() => {
    const fromLabel = filterLabels?.goodGroupIds?.trim();
    if (fromLabel) return fromLabel;
    const names = (data.meta as { selectedGoodGroupNames?: unknown } | undefined)?.selectedGoodGroupNames;
    if (Array.isArray(names) && names.length > 0) return names.join(', ');
    return String(data.meta?.filters?.goodGroupIds || '').trim();
  })();
  const companyMetaLine = [
    resolvedHeader.addressTh,
    resolvedHeader.tel ? `โทร. ${resolvedHeader.tel}` : '',
    resolvedHeader.fax ? `โทรสาร ${resolvedHeader.fax}` : '',
    resolvedHeader.taxId ? `เลขประจำตัวผู้เสียภาษี ${resolvedHeader.taxId}` : '',
  ].filter(Boolean).join(' · ');

  const totalPages = isUnifiedSalesReport
    ? unifiedPrintPlan.totalPages
    : bandOffsets.bandTotalPages + appendix.length;

  const hasLogo = typeof resolvedHeader.logoUrl === 'string' && resolvedHeader.logoUrl.trim().length > 0;
  const isPricelistSheet = data.type === 'pricelist_sheet';
  const showSalesBox = Boolean(resolvedHeader.signatureSalesLabel && resolvedHeader.signatureSalesLabel.trim() !== '');
  const showApproverBox = Boolean(resolvedHeader.signatureApprovedLabel && resolvedHeader.signatureApprovedLabel.trim() !== '');
  const showWarehouseBox = Boolean(resolvedHeader.signatureWarehouseLabel && resolvedHeader.signatureWarehouseLabel.trim() !== '');
  const activeSigBoxesCount = (showSalesBox ? 1 : 0) + (showApproverBox ? 1 : 0) + (showWarehouseBox ? 1 : 0);
  const showSignaturesSection = Boolean(
    resolvedHeader.showSignatures
    && (isPricelistSheet || activeSigBoxesCount > 0)
    && !data.meta?.signatures
    && data.type !== 'budget-plan-approval',
  );
  const pricelistLeftName = String(
    template.pricelistSignatories?.left?.resolvedName
    ?? sheetLayout?.signatures?.leftName
    ?? '',
  ).trim();
  const pricelistRightName = String(
    template.pricelistSignatories?.right?.resolvedName
    ?? sheetLayout?.signatures?.rightName
    ?? '',
  ).trim();
  const pricelistLeftPositionName = String(
    template.pricelistSignatories?.left?.positionName
    ?? sheetLayout?.signatures?.leftPositionName
    ?? '',
  ).trim();
  const pricelistRightPositionName = String(
    template.pricelistSignatories?.right?.positionName
    ?? sheetLayout?.signatures?.rightPositionName
    ?? '',
  ).trim();

  const footerNoteForMarginBox = resolvedHeader.footerNote || `WINSpeed-Connect · ${resolvedHeader.companyNameTh}`;
  const bottomRightParts: string[] = [];
  if (isoStampLabel) bottomRightParts.push(`"${escapeCssString(isoStampLabel)}"`);
  if (resolvedHeader.showPageNumber) {
    bottomRightParts.push(`"หน้า " counter(page) " / " counter(pages)`);
  }
  const bottomRightContent = bottomRightParts.length > 0
    ? bottomRightParts.join(' " · " ')
    : '""';

  const PRINT_CSS = `
.report-eco-table th, .report-eco-table td {
  box-sizing: border-box;
  letter-spacing: normal;
  font-family: ${KANIT_FONT_FAMILY};
}
.report-thai-wrap {
  word-break: normal;
  overflow-wrap: break-word;
  line-break: strict;
}
@media print {
  @page {
    size: ${paperSize} ${isLandscape ? 'landscape' : 'portrait'};
    margin: ${TOP_MARGIN_MM}mm ${SIDE_MARGIN_MM}mm ${BOTTOM_MARGIN_MM}mm ${SIDE_MARGIN_MM}mm;
    @bottom-left {
      content: "${escapeCssString(footerNoteForMarginBox)}";
      font-family: ${KANIT_FONT_FAMILY};
      font-size: 8.5pt;
      font-weight: 400;
      color: ${ECO_BW_PALETTE.textSecondary};
      vertical-align: top;
      padding-top: 2mm;
    }
    @bottom-right {
      content: ${bottomRightContent};
      font-family: ${KANIT_FONT_FAMILY};
      font-size: 8.5pt;
      font-weight: 500;
      color: ${ECO_BW_PALETTE.textSecondary};
      vertical-align: top;
      padding-top: 2mm;
      white-space: nowrap;
    }
  }
  html, body {
    margin: 0 !important;
    padding: 0 !important;
    background: #FFFFFF !important;
    font-family: ${KANIT_FONT_FAMILY};
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  body > :not(.report-modal-root) {
    display: none !important;
  }
  .report-modal-root {
    display: block !important;
    position: static !important;
    background: #FFFFFF !important;
  }
  .report-no-print {
    display: none !important;
  }
  ${
    showSignaturesSection
      ? `.report-print-native {
    display: none !important;
  }
  .report-preview-pages {
    display: block !important;
    overflow: visible !important;
    padding: 0 !important;
    margin: 0 !important;
    background: #FFFFFF !important;
  }
  .report-preview-pages > *,
  .report-band-preview > * {
    margin-top: 0 !important;
    margin-bottom: 0 !important;
  }
  .report-page-container {
    display: block !important;
    width: auto !important;
    height: auto !important;
    margin: 0 !important;
    padding: 0 !important;
    border: none !important;
    overflow: visible !important;
    break-after: page !important;
    page-break-after: always !important;
  }
  .report-page-container[data-last-doc-page="true"] {
    break-after: auto !important;
    page-break-after: auto !important;
  }
  .report-page-scaler {
    width: 100% !important;
    height: auto !important;
    min-height: 0 !important;
    transform: none !important;
  }
  .report-page {
    width: 100% !important;
    min-height: ${pageHeight - TOP_MARGIN_MM - BOTTOM_MARGIN_MM - 1.5}mm !important;
    height: auto !important;
    padding: 0 !important;
    margin: 0 !important;
    border: none !important;
    box-shadow: none !important;
    border-radius: 0 !important;
    display: flex !important;
    flex-direction: column !important;
    justify-content: space-between !important;
  }
  .report-page thead {
    display: table-header-group !important;
  }
  .report-page tbody tr {
    break-inside: avoid !important;
    page-break-inside: avoid !important;
  }
  .report-preview-page-footer {
    display: none !important;
  }`
      : `.report-preview-pages {
    display: none !important;
  }
  .report-print-native {
    display: block !important;
    width: 100% !important;
    background: #FFFFFF !important;
    font-family: ${KANIT_FONT_FAMILY};
    font-weight: 400;
    color: ${ECO_BW_PALETTE.textPrimary};
  }`
  }
  .report-print-band + .report-print-band,
  .report-print-break {
    break-before: page !important;
    page-break-before: always !important;
  }
  .report-print-native thead {
    display: table-header-group !important;
  }
  .report-print-native tfoot {
    display: table-row-group !important;
  }
  .report-print-native tbody tr {
    break-inside: avoid !important;
    page-break-inside: avoid !important;
  }
  .report-avoid-break {
    break-inside: avoid !important;
    page-break-inside: avoid !important;
  }
}
`;

  const handlePrint = () => {
    const prevTitle = document.title;
    document.title = `WINSpeed_Report_${data.title}_${new Date().toISOString().substring(0, 10)}`;
    window.print();
    document.title = prevTitle;
  };

  const footerExtrasNode = (
    <ReportFooterExtras
      data={data}
      resolvedHeader={resolvedHeader}
      fontPt={isUnifiedSalesReport ? 10 : reportFontPt}
      isSheetReport={isSheetReport}
      isProfitReport={isProfitReport}
      isPricelistSheet={isPricelistSheet}
      showSignaturesSection={showSignaturesSection}
      showSalesBox={showSalesBox}
      showApproverBox={showApproverBox}
      showWarehouseBox={showWarehouseBox}
      pricelistLeftName={pricelistLeftName}
      pricelistRightName={pricelistRightName}
      pricelistLeftPositionName={pricelistLeftPositionName}
      pricelistRightPositionName={pricelistRightPositionName}
    />
  );

  // Unified Sales Print helpers (summary 12 cols @ 10pt, per-salesperson detail 9 cols @ 10pt)
  const unifiedDateFrom = data.meta?.from || data.meta?.filters?.from || '';
  const unifiedDateTo = data.meta?.to || data.meta?.filters?.to || '';
  const unifiedTargetNote = data.meta?.targetSummary?.label || '';
  const unifiedGt = data.meta?.grandTotal as Partial<UnifiedSalesMetrics> | undefined;
  const unifiedBorder = `1px solid ${ECO_BW_PALETTE.border}`;
  const unifiedSummaryCellStyle = { fontSize: '10pt', lineHeight: 1.25, padding: '3px 4px', border: unifiedBorder };
  const unifiedDetailCellStyle = { fontSize: '10pt', lineHeight: 1.25, padding: '3px 4px', border: unifiedBorder };
  const unifiedSalespersonList = (Array.isArray(data.meta?.salespersonPages) ? data.meta.salespersonPages : []) as UnifiedSalesPersonPage[];
  const unifiedAllSummaryPlan = isUnifiedSalesReport
    ? buildUnifiedSalesPrintPlan({
        rows: safeRows,
        groups: (Array.isArray(data.meta?.groups) ? data.meta.groups : []) as UnifiedSalesGroup[],
        salespersonPages: [],
        scope: 'summary',
        isSelfOnly: isUnifiedSelfOnly,
        summaryRowsPerPage: Math.max(1000, safeRows.length * 4),
      })
    : null;
  const unifiedAllSummaryItems =
    unifiedAllSummaryPlan?.pages[0]?.kind === 'summary'
      ? unifiedAllSummaryPlan.pages[0].items
      : [];

  const renderUnifiedSummaryTable = (
    items: import('../../utils/unifiedSalesPrint').UnifiedSummaryPrintItem[],
    showGrandTotal: boolean,
  ) => (
    <table
      className="w-full text-left border-collapse report-eco-table"
      style={{
        tableLayout: 'fixed',
        width: '100%',
        fontFamily: KANIT_FONT_FAMILY,
        fontWeight: 400,
        color: ECO_BW_PALETTE.textPrimary,
        border: unifiedBorder,
      }}
    >
      <colgroup>
        {UNIFIED_SUMMARY_PRINT_COL_WIDTHS.map((w, idx) => (
          <col key={idx} style={{ width: w }} />
        ))}
      </colgroup>
      <thead>
        <tr style={{ backgroundColor: ECO_BW_PALETTE.primaryHeaderBg, color: ECO_BW_PALETTE.textPrimary }}>
          <th className="text-center font-semibold" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>#</th>
          <th className="text-left font-semibold report-thai-wrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>พนักงานขาย</th>
          <th className="text-left font-semibold report-thai-wrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>ตำแหน่ง</th>
          <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>บิลขาย</th>
          <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>ขายจริง (ตัน)</th>
          <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>กระสอบ</th>
          <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>ยอดขายสุทธิ (฿)</th>
          <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>จำนวน SO</th>
          <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>ยอดจอง (ตัน)</th>
          <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>มูลค่า SO (฿)</th>
          <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>เป้ายอดขาย (฿)</th>
          <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>% บรรลุ</th>
        </tr>
      </thead>
      <tbody>
        {items.length === 0 ? (
          <tr>
            <td colSpan={12} className="py-10 text-center" style={{ ...unifiedSummaryCellStyle, color: ECO_BW_PALETTE.textSecondary }}>
              ไม่มีข้อมูลยอดขายในช่วงวันที่ที่เลือก
            </td>
          </tr>
        ) : (
          items.map((item, idx) => {
            if (item.kind === 'group-header') {
              return (
                <tr key={`gh_${idx}`} style={{ backgroundColor: ECO_BW_PALETTE.highlightBg, color: ECO_BW_PALETTE.textPrimary }}>
                  <td colSpan={12} className="font-semibold report-thai-wrap" style={unifiedSummaryCellStyle}>
                    <ThaiWrapText
                      text={`สายงาน: ${item.groupName}${item.continued ? ' (ต่อ)' : ` (${formatPrintHeadcount(item.salespersonCount, item.hasUnassigned, 'คน')})`}`}
                    />
                  </td>
                </tr>
              );
            }
            if (item.kind === 'group-subtotal') {
              return (
                <tr
                  key={`gs_${idx}`}
                  style={{
                    backgroundColor: ECO_BW_PALETTE.subtotalBg,
                    color: ECO_BW_PALETTE.textPrimary,
                    fontWeight: 700,
                  }}
                >
                  <td colSpan={3} className="report-thai-wrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>
                    <ThaiWrapText text={`รวมทีม ${item.groupName} (${formatPrintHeadcount(item.salespersonCount, item.hasUnassigned, 'คน')})`} />
                  </td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>{formatNumber(item.subtotal.InvoiceCount)}</td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>{formatQty(item.subtotal.ActualTon, 3)}</td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>{formatNumber(item.subtotal.ActualBag)}</td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>{formatMoney(item.subtotal.ActualAmt)}</td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>{formatNumber(item.subtotal.SoCount)}</td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>{formatQty(item.subtotal.SoTon, 3)}</td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>{formatMoney(item.subtotal.SoAmt)}</td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>
                    {item.subtotal.TargetAmt != null ? formatMoney(item.subtotal.TargetAmt) : '—'}
                  </td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={{ ...unifiedSummaryCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>{formatPct(item.subtotal.AchievedPct)}</td>
                </tr>
              );
            }
            const r = item.row;
            const rowUnassigned = isSalesRowUnassigned(r);
            const targetAmt = r.TargetAmt != null && r.TargetAmt !== '' ? Number(r.TargetAmt) : null;
            const pct = r.AchievedPct != null && r.AchievedPct !== '' ? Number(r.AchievedPct) : null;
            return (
              <tr key={`sr_${item.rowNo}`} style={{ backgroundColor: item.rowNo % 2 === 0 ? ECO_BW_PALETTE.zebraBg : '#FFFFFF' }}>
                <td className="text-center tabular-nums whitespace-nowrap" style={{ ...unifiedSummaryCellStyle, color: ECO_BW_PALETTE.textSecondary }}>{item.rowNo}</td>
                <td className="font-medium report-thai-wrap" style={unifiedSummaryCellStyle}>
                  <div><ThaiWrapText text={String(r.SalesName || '-')} /></div>
                  {rowUnassigned && (
                    <div className="font-normal" style={{ fontSize: '10pt', color: ECO_BW_PALETTE.textSecondary }}>
                      <ThaiWrapText text="คีย์ตรงใน WinSpeed · ไม่ระบุเซลล์" />
                    </div>
                  )}
                </td>
                <td className="report-thai-wrap" style={{ ...unifiedSummaryCellStyle, color: ECO_BW_PALETTE.textSecondary }}>
                  <ThaiWrapText text={String(r.PositionName || '-')} />
                </td>
                <td className="text-right tabular-nums whitespace-nowrap" style={unifiedSummaryCellStyle}>{formatNumber(Number(r.InvoiceCount || 0))}</td>
                <td className="text-right tabular-nums whitespace-nowrap" style={unifiedSummaryCellStyle}>{formatQty(Number(r.ActualTon || 0), 3)}</td>
                <td className="text-right tabular-nums whitespace-nowrap" style={unifiedSummaryCellStyle}>{formatNumber(Number(r.ActualBag || 0))}</td>
                <td className="text-right tabular-nums whitespace-nowrap font-semibold" style={unifiedSummaryCellStyle}>{formatMoney(Number(r.ActualAmt || 0))}</td>
                <td className="text-right tabular-nums whitespace-nowrap" style={unifiedSummaryCellStyle}>{formatNumber(Number(r.SoCount || 0))}</td>
                <td className="text-right tabular-nums whitespace-nowrap" style={unifiedSummaryCellStyle}>{formatQty(Number(r.SoTon || 0), 3)}</td>
                <td className="text-right tabular-nums whitespace-nowrap" style={unifiedSummaryCellStyle}>{formatMoney(Number(r.SoAmt || 0))}</td>
                <td className="text-right tabular-nums whitespace-nowrap" style={unifiedSummaryCellStyle}>{targetAmt != null ? formatMoney(targetAmt) : '—'}</td>
                <td className="text-right tabular-nums whitespace-nowrap" style={unifiedSummaryCellStyle}>{formatPct(pct)}</td>
              </tr>
            );
          })
        )}
      </tbody>
      {showGrandTotal && safeRows.length > 0 && unifiedGt && !(isUnifiedSelfOnly && safeRows.length === 1) && (
        <tfoot>
          <tr style={{ backgroundColor: ECO_BW_PALETTE.grandTotalBg, color: ECO_BW_PALETTE.textPrimary, fontWeight: 700 }}>
            <td
              colSpan={3}
              className="report-thai-wrap"
              style={{
                ...unifiedSummaryCellStyle,
                borderTop: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                borderBottom: `3px double ${ECO_BW_PALETTE.borderStrong}`,
              }}
            >
              <ThaiWrapText text={`รวมทั้งสิ้น (${formatPrintHeadcount(unifiedTotalSalespersonCount, unifiedTotalHasUnassigned, 'พนักงานขาย')})`} />
            </td>
            {[
              formatNumber(unifiedGt.InvoiceCount ?? 0),
              formatQty(unifiedGt.ActualTon ?? 0, 3),
              formatNumber(unifiedGt.ActualBag ?? 0),
              formatMoney(unifiedGt.ActualAmt ?? 0),
              formatNumber(unifiedGt.SoCount ?? 0),
              formatQty(unifiedGt.SoTon ?? 0, 3),
              formatMoney(unifiedGt.SoAmt ?? 0),
              unifiedGt.TargetAmt != null ? formatMoney(unifiedGt.TargetAmt) : '—',
              formatPct(unifiedGt.AchievedPct),
            ].map((val, idx) => (
              <td
                key={idx}
                className="text-right tabular-nums whitespace-nowrap"
                style={{
                  ...unifiedSummaryCellStyle,
                  borderTop: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                  borderBottom: `3px double ${ECO_BW_PALETTE.borderStrong}`,
                }}
              >
                {val}
              </td>
            ))}
          </tr>
        </tfoot>
      )}
    </table>
  );

  const renderUnifiedPersonDetail = (
    person: import('../../utils/unifiedSalesPrint').UnifiedSalesPersonPageLike,
    customers: import('../../utils/unifiedSalesPrint').UnifiedSalesCustomerLike[],
    startCustomerIndex: number,
    showPersonTotal: boolean,
  ) => (
    <>
      <div
        className="flex flex-wrap items-center justify-between gap-2 mb-1.5 px-2 py-1 leading-snug"
        style={{
          fontSize: '10.5pt',
          border: `1px solid ${ECO_BW_PALETTE.border}`,
          backgroundColor: ECO_BW_PALETTE.highlightBg,
          color: ECO_BW_PALETTE.textPrimary,
        }}
      >
        <span className="report-thai-wrap">
          <b>ขายจริง ({formatNumber(person.summary.InvoiceCount)} บิล):</b>{' '}
          <span className="tabular-nums font-semibold">
            ฿{formatMoney(person.summary.ActualAmt)} · {formatQty(person.summary.ActualTon, 3)} ตัน · {formatNumber(person.summary.ActualBag)} กระสอบ
          </span>
        </span>
        <span className="report-thai-wrap">
          <b>SO 103 ({formatNumber(person.summary.SoCount)} ใบ):</b>{' '}
          <span className="tabular-nums font-semibold">
            ฿{formatMoney(person.summary.SoAmt)} · {formatQty(person.summary.SoTon, 3)} ตัน · {formatNumber(person.summary.SoBag)} กระสอบ
          </span>
        </span>
        <span className="report-thai-wrap">
          <b>เป้า:</b>{' '}
          <span className="tabular-nums font-semibold">
            {person.summary.TargetAmt != null ? `฿${formatMoney(person.summary.TargetAmt)}` : 'ยังไม่กำหนด'} · {formatPct(person.summary.AchievedPct)}
          </span>
        </span>
      </div>

      <table
        className="w-full text-left border-collapse report-eco-table"
        style={{
          tableLayout: 'fixed',
          width: '100%',
          fontFamily: KANIT_FONT_FAMILY,
          fontWeight: 400,
          color: ECO_BW_PALETTE.textPrimary,
          border: unifiedBorder,
        }}
      >
        <colgroup>
          {UNIFIED_CUSTOMER_PRINT_COL_WIDTHS.map((w, idx) => (
            <col key={idx} style={{ width: w }} />
          ))}
        </colgroup>
        <thead>
          <tr style={{ backgroundColor: ECO_BW_PALETTE.primaryHeaderBg, color: ECO_BW_PALETTE.textPrimary }}>
            <th className="text-center font-semibold" style={{ ...unifiedDetailCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>#</th>
            <th className="text-left font-semibold report-thai-wrap" style={{ ...unifiedDetailCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>ลูกค้า</th>
            <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedDetailCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>บิลขาย</th>
            <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedDetailCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>ขายจริง (ตัน)</th>
            <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedDetailCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>กระสอบ</th>
            <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedDetailCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>ยอดขายสุทธิ (฿)</th>
            <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedDetailCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>จำนวน SO</th>
            <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedDetailCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>ยอดจอง (ตัน)</th>
            <th className="text-right font-semibold report-thai-wrap" style={{ ...unifiedDetailCellStyle, borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}>มูลค่า SO (฿)</th>
          </tr>
        </thead>
        <tbody>
          {customers.length === 0 ? (
            <tr>
              <td colSpan={9} className="py-8 text-center" style={{ ...unifiedDetailCellStyle, color: ECO_BW_PALETTE.textSecondary }}>
                ไม่มีรายการแยกรายลูกค้าในช่วงเวลาที่เลือก
              </td>
            </tr>
          ) : (
            customers.map((c, cIdx) => {
              const rowNum = startCustomerIndex + cIdx + 1;
              return (
                <tr key={`cust_${rowNum}`} style={{ backgroundColor: rowNum % 2 === 0 ? ECO_BW_PALETTE.zebraBg : '#FFFFFF' }}>
                  <td className="text-center tabular-nums whitespace-nowrap" style={{ ...unifiedDetailCellStyle, color: ECO_BW_PALETTE.textSecondary }}>{rowNum}</td>
                  <td className="report-thai-wrap font-medium" style={unifiedDetailCellStyle}><ThaiWrapText text={c.CustName} /></td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={unifiedDetailCellStyle}>{formatNumber(c.InvoiceCount)}</td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={unifiedDetailCellStyle}>{formatQty(c.ActualTon, 3)}</td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={unifiedDetailCellStyle}>{formatNumber(c.ActualBag)}</td>
                  <td className="text-right tabular-nums whitespace-nowrap font-semibold" style={unifiedDetailCellStyle}>{formatMoney(c.ActualAmt)}</td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={unifiedDetailCellStyle}>{formatNumber(c.SoCount)}</td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={unifiedDetailCellStyle}>{formatQty(c.SoTon, 3)}</td>
                  <td className="text-right tabular-nums whitespace-nowrap" style={unifiedDetailCellStyle}>{formatMoney(c.SoAmt)}</td>
                </tr>
              );
            })
          )}
        </tbody>
        {showPersonTotal && (
          <tfoot>
            <tr style={{ backgroundColor: ECO_BW_PALETTE.grandTotalBg, color: ECO_BW_PALETTE.textPrimary, fontWeight: 700 }}>
              <td
                colSpan={2}
                className="report-thai-wrap"
                style={{
                  ...unifiedDetailCellStyle,
                  borderTop: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                  borderBottom: `3px double ${ECO_BW_PALETTE.borderStrong}`,
                }}
              >
                <ThaiWrapText text={`รวมยอดของ ${person.salesName} (${(person.customers || []).length} ลูกค้า)`} />
              </td>
              {[
                formatNumber(person.summary.InvoiceCount),
                formatQty(person.summary.ActualTon, 3),
                formatNumber(person.summary.ActualBag),
                formatMoney(person.summary.ActualAmt),
                formatNumber(person.summary.SoCount),
                formatQty(person.summary.SoTon, 3),
                formatMoney(person.summary.SoAmt),
              ].map((val, idx) => (
                <td
                  key={idx}
                  className="text-right tabular-nums whitespace-nowrap"
                  style={{
                    ...unifiedDetailCellStyle,
                    borderTop: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                    borderBottom: `3px double ${ECO_BW_PALETTE.borderStrong}`,
                  }}
                >
                  {val}
                </td>
              ))}
            </tr>
          </tfoot>
        )}
      </table>
    </>
  );

  const appendixTable = (rows: Array<{ label: string; value: string }>) => (
    <table
      className="w-full border-collapse table-fixed report-eco-table"
      style={{
        fontFamily: KANIT_FONT_FAMILY,
        fontSize: '10pt',
        lineHeight: 1.3,
        color: ECO_BW_PALETTE.textPrimary,
        border: `1px solid ${ECO_BW_PALETTE.border}`,
      }}
    >
      <tbody>
        {rows.map((r, i) => (
          <tr key={i} style={{ backgroundColor: i % 2 === 0 ? '#FFFFFF' : ECO_BW_PALETTE.zebraBg }}>
            <th
              className="px-2 py-1 text-left align-top w-1/4 font-semibold report-thai-wrap"
              style={{
                border: `1px solid ${ECO_BW_PALETTE.border}`,
                backgroundColor: ECO_BW_PALETTE.primaryHeaderBg,
                color: ECO_BW_PALETTE.textPrimary,
              }}
            >
              <ThaiWrapText text={r.label} />
            </th>
            <td
              className="px-2 py-1 align-top report-thai-wrap"
              style={{ border: `1px solid ${ECO_BW_PALETTE.border}` }}
            >
              <ThaiWrapText text={r.value} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  const allAppendixRows = appendix.flat();

  return createPortal(
    <div
      className="report-modal-root fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4 print:static print:p-0 print:bg-transparent print:block"
      onClick={onClose}
    >
      <style>{PRINT_CSS}</style>
      <div
        className={`bg-white rounded-2xl shadow-2xl w-full ${isLandscape ? 'max-w-[1260px]' : 'max-w-5xl'} max-h-[92vh] flex flex-col print:max-w-none print:max-h-none print:shadow-none print:rounded-none print:bg-transparent print:block`}
        onClick={e => e.stopPropagation()}
      >
        {/* Modal Toolbar (No Print) */}
        <div className="report-no-print px-6 py-4 border-b border-gray-200 flex items-center justify-between gap-4 shrink-0 bg-white rounded-t-2xl">
          <div className="flex items-center gap-3 min-w-0">
            <div className="h-10 w-10 bg-gray-100 rounded-xl flex items-center justify-center text-gray-700 shrink-0">
              <FileText size={20} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="font-bold text-gray-800 text-base">แม่แบบรายงาน {paperSize} — {data.title}</h2>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-gray-200 text-gray-900">
                  {resolvedHeader.templateName} ({isLandscape ? 'แนวนอน' : 'แนวตั้ง'})
                </span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-gray-100 text-gray-700">
                  รวม {totalPages} หน้า ({safeRows.length.toLocaleString('th-TH')} แถว)
                </span>
                {!isUnifiedSalesReport && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-gray-100 text-gray-800 border border-gray-300">
                    Kanit {reportFontPt}pt{bandResult.wasAutoScaled ? ' (ย่ออัตโนมัติ)' : ''} · ขาวดำประหยัดหมึก
                    {bandResult.bandCount > 1 ? ` · แบ่ง ${bandResult.bandCount} ชุดคอลัมน์` : ''}
                  </span>
                )}
                {isUnifiedSalesReport && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-gray-100 text-gray-800 border border-gray-300">
                    สรุป {unifiedPrintPlan.summaryPageCount} หน้า (10pt) · รายบุคคล {unifiedPrintPlan.detailPageCount} หน้า (10pt)
                  </span>
                )}
              </div>

              {isUnifiedSalesReport ? (
                <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                  <span className="text-[11px] font-semibold text-gray-500 mr-1">ขอบเขตการพิมพ์:</span>
                  {([
                    { key: 'all', label: 'ทั้งหมด (หน้าสรุป + แบ่งหน้ารายพนักงาน)' },
                    { key: 'summary', label: 'เฉพาะหน้าสรุปภาพรวม' },
                    { key: 'detail', label: 'เฉพาะรายละเอียดรายพนักงาน' },
                  ] as const).map(opt => (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => setUnifiedPrintScope(opt.key)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer ${
                        unifiedPrintScope === opt.key
                          ? 'bg-gray-900 text-white border-gray-900'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 mt-1.5">
                  {canToggleAverageOnly && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] font-semibold text-gray-500 mr-0.5">มุมมองตารางเปรียบเทียบ:</span>
                      <button
                        type="button"
                        onClick={() => setSheetViewMode('all')}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer ${
                          sheetViewMode === 'all'
                            ? 'bg-gray-900 text-white border-gray-900'
                            : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                        }`}
                      >
                        ทุกลิสต์ย่อย (แบ่งชุดคอลัมน์)
                      </button>
                      <button
                        type="button"
                        onClick={() => setSheetViewMode('average')}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer ${
                          sheetViewMode === 'average'
                            ? 'bg-gray-900 text-white border-gray-900'
                            : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                        }`}
                      >
                        เฉพาะเฉลี่ยรายเดือน (10pt แผ่นเดียว)
                      </button>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-semibold text-gray-500 mr-0.5">โหมดจัดคอลัมน์:</span>
                    {([
                      { key: 'auto', label: 'อัตโนมัติ (10–9pt)' },
                      { key: 'lock10', label: 'ล็อก 10pt (แบ่งชุด)' },
                      { key: 'fit-all', label: 'พอดี 1 หน้า (Fit All)' },
                    ] as const).map(opt => (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => setColumnFitMode(opt.key)}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer ${
                          columnFitMode === opt.key
                            ? 'bg-gray-900 text-white border-gray-900'
                            : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                    {columnFitMode === 'fit-all' && bandResult.bandCount > 1 && (
                      <span className="text-[11px] text-gray-500">
                        (คอลัมน์เกินขีดจำกัด 8pt จึงแบ่งชุดที่ 10pt)
                      </span>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              onClick={handlePrint}
              className="px-5 py-2 rounded-xl text-white text-sm font-semibold flex items-center gap-2 shadow-md bg-gray-900 hover:bg-black transition-colors cursor-pointer"
            >
              <Printer size={16} /> พิมพ์ / บันทึกเป็น PDF ({paperSize})
            </button>
            <button
              onClick={onClose}
              className="h-10 w-10 flex items-center justify-center rounded-xl border border-gray-200 hover:bg-gray-100 text-gray-500 transition-colors cursor-pointer"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Screen Preview Area (Printed directly when showSignaturesSection is true so boxes stay flush-bottom) */}
        <div
          className={`report-preview-pages flex-1 overflow-y-auto p-6 bg-gray-200 block space-y-8 ${
            showSignaturesSection ? 'print:block' : 'print:hidden'
          }`}
        >
          {isUnifiedSalesReport ? (
            unifiedPrintPlan.pages.map((uPage, uIdx) => {
              const isFinalDocPage = uIdx === unifiedPrintPlan.pages.length - 1;
              const pageNumberStr = `หน้า ${uPage.globalPageNumber} / ${uPage.totalPages}`;
              const unifiedSubtitle = [
                unifiedDateFrom && unifiedDateTo
                  ? `${formatThaiDate(unifiedDateFrom)} – ${formatThaiDate(unifiedDateTo)}`
                  : '',
                unifiedTargetNote ? `โหมดเป้า: ${unifiedTargetNote}` : '',
              ].filter(Boolean).join(' · ');
              const personTitleSuffix =
                uPage.kind === 'salesperson'
                  ? `${uPage.person.orgGroupName} · ${uPage.person.salesName}${
                      !(uPage.person.isUnassigned || uPage.person.salesName === UNASSIGNED_SALES_LABEL) && uPage.person.positionName
                        ? ` (${uPage.person.positionName})`
                        : ''
                    }${uPage.personPageCount > 1 ? ` · ${uPage.personPageIndex}/${uPage.personPageCount}` : ''}`
                  : '';

              return (
                <ScaledPreviewPage
                  key={`unified_${uPage.kind}_${uIdx}`}
                  pageWidthMm={pageWidth}
                  pageHeightMm={pageHeight}
                  isLastDocPage={isFinalDocPage}
                >
                  <div
                    className="report-page bg-white rounded-sm shadow-sm flex flex-col justify-between box-border"
                    style={{
                      width: `${pageWidth}mm`,
                      minHeight: `${pageHeight}mm`,
                      padding: `${TOP_MARGIN_MM}mm ${SIDE_MARGIN_MM}mm ${BOTTOM_MARGIN_MM}mm ${SIDE_MARGIN_MM}mm`,
                      fontFamily: KANIT_FONT_FAMILY,
                      fontWeight: 400,
                      color: ECO_BW_PALETTE.textPrimary,
                      border: `1px solid ${ECO_BW_PALETTE.borderLight}`,
                    }}
                  >
                    <div>
                      {uIdx === 0 ? (
                        <ReportHeaderBlock
                          resolvedHeader={resolvedHeader}
                          hasLogo={hasLogo}
                          companyMetaLine={companyMetaLine}
                          reportDisplayTitle={`${data.title}${uPage.kind === 'summary' ? ' — สรุปภาพรวมตามผังองค์กร' : ' — รายละเอียดรายพนักงานขาย'}`}
                          subtitleText={unifiedSubtitle || personTitleSuffix || undefined}
                          nowStr={nowStr}
                          pageNumberStr={pageNumberStr}
                          fontPt={10}
                        />
                      ) : (
                        <ReportRunningHeader
                          companyNameTh={resolvedHeader.companyNameTh}
                          title={`${data.title}${uPage.kind === 'summary' ? ' (สรุป)' : ` · ${uPage.person.salesName}`}`}
                          extraText={
                            uPage.kind === 'salesperson'
                              ? `${uPage.person.orgGroupName}${
                                  uPage.personPageCount > 1 ? ` (${uPage.personPageIndex}/${uPage.personPageCount})` : ''
                                }`
                              : undefined
                          }
                          nowStr={nowStr}
                          showPageNumber={resolvedHeader.showPageNumber}
                          pageNumberStr={pageNumberStr}
                        />
                      )}

                      {uPage.kind === 'summary'
                        ? renderUnifiedSummaryTable(uPage.items || [], uPage.isLastSummaryPage)
                        : renderUnifiedPersonDetail(
                            uPage.person,
                            uPage.customers || [],
                            uPage.startCustomerIndex,
                            uPage.isLastPageOfPerson,
                          )}
                    </div>

                    <div data-report-footer="true" className="mt-auto pt-2 space-y-1.5">
                      {isFinalDocPage && footerExtrasNode}
                      <PreviewFooterLine
                        text={
                          isFinalDocPage
                            ? (resolvedHeader.footerNote || `WINSpeed-Connect · ${resolvedHeader.companyNameTh}`)
                            : (resolvedHeader.footerNote || '')
                        }
                        isoStampLabel={isoStampLabel}
                        showPageNumber={resolvedHeader.showPageNumber}
                        pageNumberStr={pageNumberStr}
                        isLastDocPage={isFinalDocPage}
                      />
                    </div>
                  </div>
                </ScaledPreviewPage>
              );
            })
          ) : (
            <>
              {bandResult.bands.map(band => (
                <ReportBandPreview
                  key={`${bandSignature}_b${band.bandIndex}`}
                  data={data}
                  template={template}
                  filterLabels={filterLabels}
                  tableProps={{
                    data,
                    band,
                    fontPt: reportFontPt,
                    isSheetReport,
                    isProfitReport,
                    isProfitFlat,
                    sheetMode,
                    hasMonthGroupHeader,
                    referenceColumns,
                    totals,
                    safeRows,
                    profitGroupByKey,
                    cellPad: tableCellPad,
                  }}
                  pageWidthMm={pageWidth}
                  pageHeightMm={pageHeight}
                  defaultLimit={defaultLimit}
                  layoutKey={`${bandSignature}:${band.bandIndex}`}
                  pageOffset={bandOffsets.offsets[band.bandIndex] ?? 0}
                  totalDocPages={totalPages}
                  isFinalBand={band.bandIndex === bandResult.bandCount - 1 && appendix.length === 0}
                  onPageCountChange={handleBandPageCountChange}
                  resolvedHeader={resolvedHeader}
                  hasLogo={hasLogo}
                  companyMetaLine={companyMetaLine}
                  reportDisplayTitle={reportDisplayTitle}
                  subtitleText={reportSubtitleText}
                  goodGroupNamesText={goodGroupNamesText}
                  effectiveSalespersonName={effectiveSalespersonName}
                  nowStr={nowStr}
                  isoStampLabel={isoStampLabel}
                  footerExtrasNode={footerExtrasNode}
                />
              ))}
              {appendix.map((rows, index) => (
                <ScaledPreviewPage
                  key={`budget-appendix-${index}`}
                  pageWidthMm={pageWidth}
                  pageHeightMm={pageHeight}
                  isLastDocPage={index === appendix.length - 1}
                >
                  <div
                    data-testid="budget-project-appendix"
                    className="report-page bg-white rounded-sm shadow-sm flex flex-col justify-between box-border"
                    style={{
                      width: `${pageWidth}mm`,
                      minHeight: `${pageHeight}mm`,
                      padding: `${TOP_MARGIN_MM}mm ${SIDE_MARGIN_MM}mm ${BOTTOM_MARGIN_MM}mm ${SIDE_MARGIN_MM}mm`,
                      fontFamily: KANIT_FONT_FAMILY,
                      fontWeight: 400,
                      color: ECO_BW_PALETTE.textPrimary,
                      border: `1px solid ${ECO_BW_PALETTE.borderLight}`,
                    }}
                  >
                    <div>
                      <header
                        className="pb-1.5 mb-2"
                        style={{ borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}
                      >
                        <h2 className="font-bold report-thai-wrap" style={{ fontSize: '13pt' }}>
                          <ThaiWrapText text={resolvedHeader.companyNameTh} />
                        </h2>
                        <p className="font-semibold report-thai-wrap" style={{ fontSize: '12pt' }}>
                          <ThaiWrapText text={data.title} />
                        </p>
                        <p style={{ fontSize: '9.5pt', color: ECO_BW_PALETTE.textSecondary }}>
                          รายละเอียดโครงการและผู้มีส่วนร่วม · เอกสารแนบคำขออนุมัติ
                        </p>
                      </header>
                      {appendixTable(rows)}
                    </div>
                    <PreviewFooterLine
                      text={resolvedHeader.footerNote || `WINSpeed-Connect · ${resolvedHeader.companyNameTh}`}
                      isoStampLabel={isoStampLabel}
                      showPageNumber={resolvedHeader.showPageNumber}
                      pageNumberStr={`หน้า ${bandOffsets.bandTotalPages + index + 1} / ${totalPages}`}
                      isLastDocPage={index === appendix.length - 1}
                    />
                  </div>
                </ScaledPreviewPage>
              ))}
            </>
          )}
        </div>

        {/* Native Print Flow (Used for unsigned reports; hidden when signed preview pages print flush-bottom) */}
        <div
          className={`report-print-native hidden ${showSignaturesSection ? 'print:hidden' : 'print:block'}`}
          style={{ fontFamily: KANIT_FONT_FAMILY, fontWeight: 400, color: ECO_BW_PALETTE.textPrimary }}
        >
          {isUnifiedSalesReport ? (
            <>
              {unifiedPrintScope !== 'detail' && (
                <section className="report-print-band">
                  <ReportHeaderBlock
                    resolvedHeader={resolvedHeader}
                    hasLogo={hasLogo}
                    companyMetaLine={companyMetaLine}
                    reportDisplayTitle={`${data.title} — สรุปภาพรวมตามผังองค์กร`}
                    subtitleText={[
                      unifiedDateFrom && unifiedDateTo
                        ? `${formatThaiDate(unifiedDateFrom)} – ${formatThaiDate(unifiedDateTo)}`
                        : '',
                      unifiedTargetNote ? `โหมดเป้า: ${unifiedTargetNote}` : '',
                    ].filter(Boolean).join(' · ') || undefined}
                    nowStr={nowStr}
                    fontPt={10}
                  />
                  {renderUnifiedSummaryTable(unifiedAllSummaryItems, true)}
                  {(unifiedPrintScope === 'summary' || unifiedSalespersonList.length === 0) && (
                    <div className="mt-2">{footerExtrasNode}</div>
                  )}
                </section>
              )}

              {unifiedPrintScope !== 'summary' && unifiedSalespersonList.map((person, pIdx) => {
                const isLastPerson = pIdx === unifiedSalespersonList.length - 1;
                const personLabel = `${person.orgGroupName} · ${person.salesName}${
                  !(person.isUnassigned || person.salesName === UNASSIGNED_SALES_LABEL) && person.positionName
                    ? ` (${person.positionName})`
                    : ''
                }`;
                return (
                  <section
                    key={`print_person_${person.empCode}_${pIdx}`}
                    className={unifiedPrintScope !== 'detail' || pIdx > 0 ? 'report-print-band report-print-break' : 'report-print-band'}
                  >
                    <ReportHeaderBlock
                      resolvedHeader={resolvedHeader}
                      hasLogo={hasLogo}
                      companyMetaLine={companyMetaLine}
                      reportDisplayTitle={`${data.title} — รายละเอียดรายพนักงานขาย`}
                      subtitleText={personLabel}
                      nowStr={nowStr}
                      fontPt={10}
                    />
                    {renderUnifiedPersonDetail(person, person.customers || [], 0, true)}
                    {isLastPerson && <div className="mt-2">{footerExtrasNode}</div>}
                  </section>
                );
              })}
            </>
          ) : (
            <>
              {bandResult.bands.map(band => {
                const isFinalBand = band.bandIndex === bandResult.bandCount - 1 && allAppendixRows.length === 0;
                return (
                  <section key={`print_band_${band.bandIndex}`} className="report-print-band">
                    <ReportHeaderBlock
                      resolvedHeader={resolvedHeader}
                      hasLogo={hasLogo}
                      companyMetaLine={companyMetaLine}
                      reportDisplayTitle={reportDisplayTitle}
                      subtitleText={reportSubtitleText}
                      bandLabel={band.label}
                      effectiveSalespersonName={effectiveSalespersonName}
                      nowStr={nowStr}
                      totalRowsCount={safeRows.length}
                      fontPt={reportFontPt}
                    >
                      <div className="mt-1">
                        <ReportContext
                          data={data}
                          hideSalesFilter={Boolean(effectiveSalespersonName)}
                          filterLabels={filterLabels}
                          fontPt={reportFontPt}
                          compact
                        />
                      </div>
                    </ReportHeaderBlock>
                    <ReportBandTable
                      props={{
                        data,
                        band,
                        fontPt: reportFontPt,
                        isSheetReport,
                        isProfitReport,
                        isProfitFlat,
                        sheetMode,
                        hasMonthGroupHeader,
                        referenceColumns,
                        totals,
                        safeRows,
                        profitGroupByKey,
                        cellPad: tableCellPad,
                      }}
                      rows={safeRows}
                      startRowIndex={0}
                      showTotals
                    />
                    {isFinalBand && <div className="mt-2">{footerExtrasNode}</div>}
                  </section>
                );
              })}
              {allAppendixRows.length > 0 && (
                <section className="report-print-band report-print-break">
                  <header
                    className="pb-1.5 mb-2"
                    style={{ borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}` }}
                  >
                    <h2 className="font-bold report-thai-wrap" style={{ fontSize: '13pt' }}>
                      <ThaiWrapText text={resolvedHeader.companyNameTh} />
                    </h2>
                    <p className="font-semibold report-thai-wrap" style={{ fontSize: '12pt' }}>
                      <ThaiWrapText text={data.title} />
                    </p>
                    <p style={{ fontSize: '9.5pt', color: ECO_BW_PALETTE.textSecondary }}>
                      รายละเอียดโครงการและผู้มีส่วนร่วม · เอกสารแนบคำขออนุมัติ
                    </p>
                  </header>
                  {appendixTable(allAppendixRows)}
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
