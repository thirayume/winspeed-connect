import {budgetDetailPages} from '../../utils/budgetReportDetails';
import { Fragment, useMemo, useState } from 'react';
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
} from '../../services/api';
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
import {ReportContext} from './ReportContext';
import {ReportGroupHeading} from './ReportGroupHeading';
import {useReportPagination} from './useReportPagination';
import {
  formatReportCell,
  isColumnNumeric,
  calculateReportTotals,
  formatReportTotal
} from '../../utils/reportFormatter';

const SHEET_HIDDEN_KEYS = new Set(['SectionLabel', 'ItemNo', 'GoodCode']);
const SHEET_HIDDEN_LABELS = new Set(['หมวดสินค้า', 'ลำดับ', 'รหัสสินค้า']);
const GLOBAL_HIDDEN_CODE_KEYS = new Set([
  'ItemCode', 'CustCode', 'CustId', 'EmpCode', 'GoodCode', 'GoodId',
  'VendorId', 'BankCode', 'StatusCode', 'BranchPositionCode',
  'ReasonCode', 'GLID', 'AccountCode',
]);

function computeSheetPrintSpec(cols: ReportColumn[], isLandscape: boolean) {
  const totalCols = Math.max(1, cols.length);
  const valCols = cols.filter(c => c.type === 'money' || Boolean(c.periodKey));
  const valCount = valCols.length;
  const hasName = cols.some(c => c.key === 'GoodName');
  const hasStatus = cols.some(c => c.key === 'StatusMarker');
  const hasRemark = cols.some(c => c.key === 'Remark');

  const widths: number[] = new Array(totalCols).fill(0);

  if (!isLandscape && valCount <= 1 && hasRemark) {
    const base: Record<string, number> = {
      GoodName: 46,
      UnitPrice: 20,
      StatusMarker: 12,
      Remark: 22,
    };
    cols.forEach((c, i) => {
      widths[i] = base[c.key] ?? 18;
    });
  } else if (!isLandscape) {
    const statusW = hasStatus ? (valCount <= 4 ? 9 : 7) : 0;
    const remarkW = hasRemark ? 14 : 0;
    const nameW = hasName ? (valCount <= 2 ? 42 : valCount <= 4 ? 32 : valCount <= 6 ? 26 : 22) : 0;
    const remaining = Math.max(20, 100 - statusW - remarkW - nameW);
    const perValW = valCount > 0 ? remaining / valCount : 0;
    cols.forEach((c, i) => {
      if (c.key === 'GoodName') widths[i] = nameW;
      else if (c.key === 'StatusMarker') widths[i] = statusW;
      else if (c.key === 'Remark') widths[i] = remarkW;
      else if (c.type === 'money' || Boolean(c.periodKey)) widths[i] = perValW;
      else widths[i] = 10;
    });
  } else {
    const statusW = hasStatus ? (valCount <= 8 ? 7 : 5.5) : 0;
    const remarkW = hasRemark ? 12 : 0;
    const nameW = hasName ? (valCount <= 5 ? 34 : valCount <= 8 ? 26 : valCount <= 12 ? 21 : valCount <= 16 ? 17 : 15) : 0;
    const remaining = Math.max(20, 100 - statusW - remarkW - nameW);
    const perValW = valCount > 0 ? remaining / valCount : 0;
    cols.forEach((c, i) => {
      if (c.key === 'GoodName') widths[i] = nameW;
      else if (c.key === 'StatusMarker') widths[i] = statusW;
      else if (c.key === 'Remark') widths[i] = remarkW;
      else if (c.type === 'money' || Boolean(c.periodKey)) widths[i] = perValW;
      else widths[i] = 10;
    });
  }

  const totalW = widths.reduce((a, b) => a + b, 0) || 100;
  const pctWidths = widths.map(w => `${Number(((w / totalW) * 100).toFixed(2))}%`);

  let thFont = '9.5px';
  let tdFont = '9px';
  let cellPad = isLandscape ? '2px 3.5px' : '2.5px 4px';
  if (!isLandscape) {
    if (totalCols > 8) { thFont = '7.5px'; tdFont = '7px'; cellPad = '1.5px 2px'; }
    else if (totalCols > 6) { thFont = '8.5px'; tdFont = '8px'; cellPad = '2px 2.5px'; }
    else if (totalCols > 4) { thFont = '9px'; tdFont = '8.5px'; cellPad = '2px 3px'; }
  } else {
    if (totalCols > 18) { thFont = '6.5px'; tdFont = '6.5px'; cellPad = '1.5px 1.5px'; }
    else if (totalCols > 14) { thFont = '7.5px'; tdFont = '7px'; cellPad = '1.5px 2px'; }
    else if (totalCols > 10) { thFont = '8px'; tdFont = '7.5px'; cellPad = '2px 2.5px'; }
    else if (totalCols > 6) { thFont = '9px'; tdFont = '8.5px'; cellPad = '2px 3.5px'; }
  }

  return { pctWidths, thFont, tdFont, cellPad };
}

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

function weightForFitColumn(col: ReportColumn): number {
  const k = col.key;
  if (k === 'RefDocNo') return 22;
  if (k === 'ChequeRefs') return 16;
  if (k === 'ItemCode') return 10;
  if (['CustName', 'VendorName'].includes(k)) return 20;
  if (['GoodName', 'ItemName'].includes(k)) return 16;
  if (k === 'UnitName') return 5;
  if (['Detail', 'Remark', 'Note', 'HeaderGLDesc', 'DetailGLDesc'].includes(k)) return 16;
  if (['SalesName', 'SalesEmpName', 'DocType', 'IncidentType'].includes(k)) return 11;
  if (['ReceiptKind', 'Status'].includes(k)) return 9;
  if (k === 'PostedGL') return 5;
  if (['CreditDocNo', 'DebitDocNo'].includes(k)) return 11;
  if (['ReceiptNo', 'DocuNo', 'RefNo', 'TaxInvoiceNo', 'JournalNo', 'CouponNo', 'ControlTicketNo', 'ChequeNo'].includes(k)) return 9.5;
  if (['TripGroup', 'TruckPlate'].includes(k)) return 9;
  if (k === 'AppvDocuNo') return 8.5;
  if (['DocuDate', 'ReceiptDate'].includes(k)) return 8;
  if (col.type === 'date' || col.type === 'datetime') return 9;
  if (col.type === 'quantity' || col.type === 'integer' || col.type === 'percent') return 7.5;
  if (k === 'PricePerTon') return 8.5;
  if (['TransferAmount', 'ChequeAmount', 'CardAmount', 'WithholdingAmount', 'DiscountAmount', 'AdvanceAmount', 'OtherAmount'].includes(k)) return 7.5;
  if (col.type === 'money') return 9;
  return 10;
}

function computeFitTablePrintSpec(cols: ReportColumn[], isLandscape: boolean) {
  const totalCols = Math.max(1, cols.length + 1);
  const indexWeight = totalCols >= 14 ? 3 : 3.5;
  const colWeights = cols.map(weightForFitColumn);
  const totalWeight = indexWeight + colWeights.reduce((a, b) => a + b, 0) || 100;

  const indexWidthPct = `${Number(((indexWeight / totalWeight) * 100).toFixed(2))}%`;
  const colWidthsPct = colWeights.map(w => `${Number(((w / totalWeight) * 100).toFixed(2))}%`);

  let thFont = '9.5px';
  let tdFont = '9px';
  let cellPad = isLandscape ? '2px 3.5px' : '2.5px 4px';
  if (isLandscape) {
    if (totalCols >= 18) { thFont = '6.5px'; tdFont = '6.5px'; cellPad = '1.5px 2px'; }
    else if (totalCols >= 14) { thFont = '7.5px'; tdFont = '7px'; cellPad = '2px 2.5px'; }
    else if (totalCols >= 11) { thFont = '8px'; tdFont = '7.5px'; cellPad = '2px 3px'; }
    else if (totalCols >= 8) { thFont = '8.5px'; tdFont = '8px'; cellPad = '2px 3.5px'; }
  } else {
    if (totalCols >= 10) { thFont = '7.5px'; tdFont = '7px'; cellPad = '2px 2.5px'; }
    else if (totalCols >= 8) { thFont = '8px'; tdFont = '7.5px'; cellPad = '2px 3px'; }
    else if (totalCols >= 6) { thFont = '9px'; tdFont = '8.5px'; cellPad = '2.5px 3.5px'; }
  }

  return { indexWidthPct, colWidthsPct, thFont, tdFont, cellPad };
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
  const safeColumns = Array.isArray(data?.columns) ? data.columns : [];
  const safeRows = Array.isArray(data?.rows) ? data.rows : [];
  const effectiveSalespersonName = String(salespersonName || data.meta?.salespersonName || '').trim();
  const isUnifiedSalesReport = data.type === 'sales-performance';
  const [unifiedPrintScope, setUnifiedPrintScope] = useState<UnifiedSalesPrintScope>('all');
  const hideSalesColumn = Boolean(effectiveSalespersonName)
    && !isUnifiedSalesReport
    && safeColumns.length > 1
    && safeColumns[0]?.key !== 'SalesName';
  const isSheetReport = data.type === 'pricelist_sheet' || data.type === 'costlist_sheet';
  const isProfitReport = data.type === 'product-profit-analysis';
  const sheetLayout = data.meta?.sheetLayout;
  const sheetMode = sheetLayout?.mode || data.meta?.mode || 'current';
  // Transport references can be long. Keep every reference in a second row
  // instead of shrinking a 21-column invoice register until it is unreadable.
  const referencesByType: Record<string,string[]> = {
  'cq-cheque-register':['LastMoveNo','LastMoveDate'],
  'daily-invoice':['BookingRefs','SaleRefs','DebtRefs','TicketRefs','SlipRefs','TruckPlates','TraceState','DetailState','CostState'],
  };
  const referenceKeys=referencesByType[data.type]||[];
  const referenceColumns=safeColumns.filter(c=>referenceKeys.includes(c.key) && !GLOBAL_HIDDEN_CODE_KEYS.has(c.key) && !(hideSalesColumn && c.key==='SalesName'));
  const hideTripGroupCol = Boolean(data.meta?.groupBy?.includes('TripGroup'));
  const printColumns=safeColumns.filter(c=>
    !(data.type==='daily-invoice'&&c.key==='DocBook')
    && !referenceKeys.includes(c.key)
    && !GLOBAL_HIDDEN_CODE_KEYS.has(c.key)
    && !(hideSalesColumn && c.key==='SalesName')
    && !(hideTripGroupCol && c.key==='TripGroup')
    && !(isSheetReport && (SHEET_HIDDEN_KEYS.has(c.key) || SHEET_HIDDEN_LABELS.has(c.label)))
  );
  const isLandscape = isSheetReport
    ? sheetMode === 'compare'
    : (template?.orientation === 'landscape' || WIDE_LANDSCAPE_REPORTS.has(data.type) || printColumns.length >= 8);
  const paperSize = isSheetReport
    ? 'A4'
    : (['A3','A4','A5','Letter','Legal'].includes(template?.paperSize || '') ? template!.paperSize : 'A4');
  const [shortEdge,longEdge]=({A3:[297,420],A4:[210,297],A5:[148,210],Letter:[215.9,279.4],Legal:[215.9,355.6]} as Record<string,number[]>)[paperSize];
  const pageWidth=isLandscape?longEdge:shortEdge,pageHeight=isLandscape?shortEdge:longEdge;
  const printMarginMm = 6;
  const defaultLimit = isSheetReport
    ? (isLandscape ? 34 : 48)
    : (isLandscape ? 44 : 56);
  const { pages, areaRef } = useReportPagination(data, template, pageHeight, defaultLimit, printMarginMm);
  const monthGroups = isSheetReport ? (sheetLayout?.monthGroups || []) : [];
  const hasMonthGroupHeader = isSheetReport && monthGroups.length > 0;
  const mgColLookup = new Map<string, { mg: SheetMonthGroup; mc: SheetMonthGroupColumn; isFirst: boolean; mIdx: number }>();
  if (hasMonthGroupHeader) {
    monthGroups.forEach(mg => {
      const visibleCols = mg.columns.filter(mc => printColumns.some(pc => pc.key === mc.key));
      visibleCols.forEach((mc, mIdx) => {
        mgColLookup.set(mc.key, { mg: { ...mg, columns: visibleCols }, mc, isFirst: mIdx === 0, mIdx });
      });
    });
  }
  const sheetPrintSpec = isSheetReport ? computeSheetPrintSpec(printColumns, isLandscape) : null;
  const useFitTable = !isSheetReport && referenceKeys.length === 0;
  const fitPrintSpec = useFitTable ? computeFitTablePrintSpec(printColumns, isLandscape) : null;

  const profitHeaderSpans = (() => {
    if (!isProfitReport) return [];
    const spans: Array<{ key: string; label: string; colSpan: number; rowSpan: number; accent?: string }> = [];
    let idx = 0;
    while (idx < printColumns.length) {
      const gh = printColumns[idx].groupHeader;
      if (!gh) {
        spans.push({ key: printColumns[idx].key, label: printColumns[idx].label, colSpan: 1, rowSpan: 2, accent: printColumns[idx].accent });
        idx += 1;
        continue;
      }
      let endIdx = idx;
      while (endIdx + 1 < printColumns.length && printColumns[endIdx + 1].groupHeader === gh) endIdx += 1;
      spans.push({ key: `ph_${idx}_${gh}`, label: gh, colSpan: endIdx - idx + 1, rowSpan: 1, accent: printColumns[idx].accent });
      idx = endIdx + 1;
    }
    return spans;
  })();
  const profitGroupByKey = new Map(
    (data.meta?.groups || []).map(g => [String(g.key || g.id), g])
  );
  const isProfitFlat = isProfitReport && (data.meta?.filters?.reportOption === 'good_code' || ((data.meta?.groups?.length || 0) <= 1 && (data.meta?.groups?.[0]?.key === 'ALL')));

  const PRINT_CSS = `
.report-page-pad {
  padding: ${printMarginMm}mm;
  min-height: ${pageHeight}mm;
  box-sizing: border-box;
}
.report-invoice-table { table-layout: fixed; width: 100%; }
.report-invoice-table th, .report-invoice-table td { padding: ${isLandscape ? '2px 3.5px' : '2.5px 4px'}; font-size: 9px; line-height: 1.18; overflow-wrap: anywhere; letter-spacing: normal; }
.report-fit-table { table-layout: fixed; width: 100%; max-width: 100%; border-collapse: collapse; }
.report-fit-table th, .report-fit-table td {
  box-sizing: border-box;
  overflow-wrap: anywhere;
  word-break: break-word;
  letter-spacing: normal;
  padding: ${fitPrintSpec?.cellPad || (isLandscape ? '2px 3.5px' : '2.5px 4px')};
  line-height: 1.18;
}
.report-fit-table th { font-size: ${fitPrintSpec?.thFont || '8.5px'}; }
.report-fit-table td { font-size: ${fitPrintSpec?.tdFont || '8px'}; }
.report-fit-table tfoot td { font-size: ${fitPrintSpec?.thFont || '8.5px'}; }
.report-invoice-table td.whitespace-nowrap, .report-fit-table td.whitespace-nowrap {
  overflow-wrap: normal;
  word-break: normal;
}
.report-sheet-table { table-layout: fixed; width: 100%; max-width: 100%; border-collapse: collapse; }
.report-sheet-table th, .report-sheet-table td {
  box-sizing: border-box;
  overflow-wrap: anywhere;
  word-break: break-word;
  letter-spacing: normal;
  padding: ${sheetPrintSpec?.cellPad || (isLandscape ? '2px 3.5px' : '2.5px 4px')};
  line-height: 1.18;
}
.report-sheet-table th { font-size: ${sheetPrintSpec?.thFont || '9px'}; }
.report-sheet-table td { font-size: ${sheetPrintSpec?.tdFont || '8.5px'}; }
@media print {
  @page { 
    size: ${paperSize} ${isLandscape ? 'landscape' : 'portrait'};
    margin: ${printMarginMm}mm; 
  }
  body { 
    margin: 0; 
    padding: 0; 
    background: white; 
    -webkit-print-color-adjust: exact; 
    print-color-adjust: exact; 
  }
  body > :not(.report-modal-root) { 
    display: none !important; 
  }
  .report-modal-root { 
    display: block !important; 
    position: static !important; 
  }
  .report-print-area { 
    width: 100%; 
    margin: 0 !important; 
    display: block !important; 
  }
  .report-no-print { 
    display: none !important; 
  }
  .report-page-container {
    width: 100% !important;
    page-break-after: always !important;
    break-after: page !important;
    margin: 0 !important;
    padding: 0 !important;
    border: none !important;
    box-shadow: none !important;
  }
  .report-page-container:last-child {
    page-break-after: avoid !important;
    break-after: avoid !important;
  }
  .report-page, .report-page-pad { 
    width: ${pageWidth - printMarginMm * 2}mm;
    min-height: ${pageHeight - printMarginMm * 2}mm !important;
    box-sizing: border-box;
    margin: 0 auto !important;
    padding: 0 !important;
    border: none !important;
    box-shadow: none !important;
    border-radius: 0 !important;
  }
  thead { display: table-header-group !important; }
  tfoot { display: table-row-group !important; }
  tr { page-break-inside: avoid !important; break-inside: avoid !important; }
}
`;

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
      document.body
    );
  }

  const th = template.header;
  const resolvedHeader = {
    companyNameTh: th.companyNameTh || 'บริษัท เวิลด์ เฟอท จำกัด',
    companyNameEn: th.companyNameEn || 'WORLD FERT CO., LTD.',
    branchNameTh: th.branchNameTh || '',
    branchCode: th.branchCode || '',
    addressTh: th.addressTh || '',
    tel: th.tel || '',
    fax: th.fax || '',
    taxId: th.taxId || '',
    // Preserve deliberate empty strings or nulls: do NOT overwrite intentional empty logo with default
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
    sheetLayout?.title ||
    (isProfitReport && data.meta?.reportOptionLabel
      ? `${data.title} - ${data.meta.reportOptionLabel.replace(/รหัส/g, '').trim()}`
      : data.title);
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

  // Totals for numeric measure columns
  const totals = calculateReportTotals(safeColumns, safeRows);

  const handlePrint = () => {
    const prevTitle = document.title;
    document.title = `WINSpeed_Report_${data.title}_${new Date().toISOString().substring(0, 10)}`;
    window.print();
    document.title = prevTitle;
  };

  const unifiedScope = data.meta?.scope && typeof data.meta.scope === 'object' ? data.meta.scope : null;
  const isUnifiedSelfOnly = Boolean(unifiedScope?.isSelfOnly);
  const unifiedFallbackUnassigned = useMemo(
    () => (isUnifiedSalesReport ? safeRows.filter(isSalesRowUnassigned).length : 0),
    [isUnifiedSalesReport, safeRows],
  );
  const unifiedTotalSalespersonCount =
    data.meta?.salespersonCount != null
      ? Number(data.meta.salespersonCount)
      : Math.max(0, safeRows.length - unifiedFallbackUnassigned);
  const unifiedTotalHasUnassigned =
    data.meta?.unassignedRowCount != null
      ? Number(data.meta.unassignedRowCount) > 0
      : unifiedFallbackUnassigned > 0;

  const unifiedPrintPlan = useMemo(() => {
    if (!isUnifiedSalesReport) {
      return { pages: [], summaryPageCount: 0, detailPageCount: 0, totalPages: 0 };
    }
    return buildUnifiedSalesPrintPlan({
      rows: Array.isArray(data?.rows) ? data.rows : [],
      groups: (Array.isArray(data.meta?.groups) ? data.meta.groups : []) as UnifiedSalesGroup[],
      salespersonPages: Array.isArray(data.meta?.salespersonPages) ? data.meta.salespersonPages : [],
      scope: unifiedPrintScope,
      isSelfOnly: isUnifiedSelfOnly,
    });
  }, [isUnifiedSalesReport, data?.rows, data.meta?.groups, data.meta?.salespersonPages, unifiedPrintScope, isUnifiedSelfOnly]);

  const appendix=budgetDetailPages(data.meta?.projects||[],Boolean(isLandscape),pageHeight);
  const totalPages = isUnifiedSalesReport ? unifiedPrintPlan.totalPages : pages.length+appendix.length;

  // Logo rendering decision
  const hasLogo = typeof resolvedHeader.logoUrl === 'string' && resolvedHeader.logoUrl.trim().length > 0;

  // Signature-block derivations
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

  const getGridColsClass = (count: number) => {
    if (count === 3) return 'grid-cols-3';
    if (count === 2) return 'grid-cols-2';
    return 'grid-cols-1 max-w-xs mx-auto';
  };

  return createPortal(
    <div className="report-modal-root fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4 print:static print:p-0 print:bg-transparent print:block" onClick={onClose}>
      <style>{PRINT_CSS}</style>
      <div className={`bg-white rounded-2xl shadow-2xl w-full ${isLandscape ? 'max-w-[1220px]' : 'max-w-5xl'} max-h-[92vh] flex flex-col print:max-w-none print:max-h-none print:shadow-none print:rounded-none print:bg-transparent print:block`} onClick={e => e.stopPropagation()}>
        
        {/* Modal Toolbar (No Print) */}
        <div className="report-no-print px-6 py-4 border-b border-gray-200 flex items-center justify-between shrink-0 bg-white rounded-t-2xl">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 bg-red-50 rounded-xl flex items-center justify-center text-red-600">
              <FileText size={20} />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="font-bold text-gray-800 text-base">แม่แบบรายงาน {paperSize} — {data.title}</h2>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 text-blue-800">
                  {resolvedHeader.templateName} ({isLandscape ? 'แนวนอน' : 'แนวตั้ง'})
                </span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-gray-100 text-gray-700">
                  รวม {totalPages} หน้า ({safeRows.length.toLocaleString()} แถว)
                </span>
                {isUnifiedSalesReport && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-50 text-indigo-800 border border-indigo-200">
                    สรุป {unifiedPrintPlan.summaryPageCount} หน้า · รายบุคคล {unifiedPrintPlan.detailPageCount} หน้า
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
                          ? 'bg-[#0C447C] text-white border-[#0C447C]'
                          : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-gray-500">รูปแบบเอกสาร {paperSize} จากข้อมูล WinSpeed</p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={handlePrint}
              className="px-5 py-2 rounded-xl text-white text-sm font-semibold flex items-center gap-2 shadow-md hover:bg-red-700 transition-colors cursor-pointer"
              style={{ background: '#E53935' }}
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

        {/* Printable Multi-Page Area */}
        <div ref={areaRef} className="report-print-area flex-1 overflow-y-auto p-6 bg-gray-100 print:overflow-visible print:p-0 print:bg-transparent print:block space-y-8 print:space-y-0">
          {isUnifiedSalesReport ? (
            unifiedPrintPlan.pages.map((uPage, uIdx) => {
              const isFinalDocPage = uIdx === unifiedPrintPlan.pages.length - 1;
              const pageNumberStr = `หน้า ${uPage.globalPageNumber} / ${uPage.totalPages}`;
              const dateFrom = data.meta?.from || data.meta?.filters?.from || '';
              const dateTo = data.meta?.to || data.meta?.filters?.to || '';
              const targetNote = data.meta?.targetSummary?.label || '';
              const gt = data.meta?.grandTotal as Partial<UnifiedSalesMetrics> | undefined;
              const fmtPct = (v: number | null | undefined) =>
                v != null && Number.isFinite(Number(v))
                  ? `${Number(v).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`
                  : '—';

              return (
                <div
                  key={`unified_${uPage.kind}_${uIdx}`}
                  className="report-page-container mx-auto print:max-w-none"
                  style={{ maxWidth: `${pageWidth}mm` }}
                >
                  <div className="report-page report-page-pad bg-white border border-gray-200 rounded-xl shadow-sm print:border-none print:shadow-none print:p-0 flex flex-col justify-between">
                    <div>
                      {/* Compact Header: Page 1 (<=12%) vs Page 2+ (1-line running header) */}
                      {uIdx === 0 ? (
                        <div data-report-header="true" className="border-b border-black pb-1 mb-1.5">
                          <div className="flex justify-between items-start gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              {hasLogo && (
                                <img src={resolvedHeader.logoUrl!} alt="Logo" className="h-7 w-auto object-contain shrink-0" />
                              )}
                              <div className="min-w-0">
                                <div className="flex items-baseline gap-1.5 flex-wrap leading-tight">
                                  <h1 className="text-[13px] font-bold tracking-tight text-black">
                                    {resolvedHeader.companyNameTh}
                                  </h1>
                                  {resolvedHeader.branchNameTh && (
                                    <span className="text-[9.5px] font-bold text-gray-700">({resolvedHeader.branchNameTh})</span>
                                  )}
                                  <span className="text-[9.5px] font-semibold text-gray-700 tracking-wide">{resolvedHeader.companyNameEn}</span>
                                </div>
                                {companyMetaLine && (
                                  <p className="text-[8.5px] text-gray-700 leading-tight truncate">{companyMetaLine}</p>
                                )}
                              </div>
                            </div>
                            <div className="text-right shrink-0 flex items-center gap-2 text-[9px] text-gray-700 leading-tight">
                              <span>พิมพ์: {nowStr}</span>
                              {resolvedHeader.showPageNumber && (
                                <span className="font-mono font-bold text-black">{pageNumberStr}</span>
                              )}
                            </div>
                          </div>

                          <div className="border-t border-gray-300 mt-1 pt-0.5 flex items-baseline justify-between gap-2">
                            <div className="flex items-baseline gap-2 flex-wrap min-w-0">
                              <h2 className="text-[13px] font-bold text-black leading-tight">
                                {data.title}
                                {uPage.kind === 'summary' ? ' — สรุปภาพรวมตามผังองค์กร' : ' — รายละเอียดรายพนักงานขาย'}
                              </h2>
                              <span className="text-[9px] text-gray-700">
                                {dateFrom && dateTo ? `${formatThaiDate(dateFrom)} – ${formatThaiDate(dateTo)}` : ''}
                                {targetNote ? `${dateFrom && dateTo ? ' · ' : ''}โหมดเป้า: ${targetNote}` : ''}
                              </span>
                            </div>
                            {uPage.kind === 'salesperson' && (
                              <div className="text-[9.5px] font-bold text-blue-950 shrink-0">
                                {uPage.person.orgGroupName} · {uPage.person.salesName}
                                {!(uPage.person.isUnassigned || uPage.person.salesName === UNASSIGNED_SALES_LABEL) && uPage.person.positionName
                                  ? ` (${uPage.person.positionName})`
                                  : ''}
                                {uPage.personPageCount > 1 ? ` · ${uPage.personPageIndex}/${uPage.personPageCount}` : ''}
                              </div>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div data-report-header="true" className="border-b border-gray-400 pb-0.5 mb-1 flex items-center justify-between gap-2 text-[9px] leading-tight text-gray-800">
                          <div className="truncate">
                            <strong className="text-black">{resolvedHeader.companyNameTh}</strong>
                            {' · '}
                            <strong className="text-black">
                              {data.title}{uPage.kind === 'summary' ? ' (สรุป)' : ` · ${uPage.person.salesName}`}
                            </strong>
                            {uPage.kind === 'salesperson' && uPage.personPageCount > 1 && (
                              <span className="text-blue-900"> ({uPage.personPageIndex}/{uPage.personPageCount})</span>
                            )}
                          </div>
                          <div className="shrink-0 font-mono text-gray-700">
                            พิมพ์: {nowStr}{resolvedHeader.showPageNumber ? ` · ${pageNumberStr}` : ''}
                          </div>
                        </div>
                      )}

                      {uPage.kind === 'summary' ? (
                        /* Section 1: Summary Table Page */
                        <div className="overflow-x-auto print:overflow-visible mb-1.5">
                          <table className="w-full text-xs text-left border-collapse border border-gray-300 report-fit-table">
                            <colgroup>
                              {UNIFIED_SUMMARY_PRINT_COL_WIDTHS.map((w, idx) => (
                                <col key={idx} style={{ width: w }} />
                              ))}
                            </colgroup>
                            <thead>
                              <tr className="bg-[#1F3864] text-white font-semibold">
                                <th className="border border-gray-400 text-center">#</th>
                                <th className="border border-gray-400 text-left">พนักงานขาย</th>
                                <th className="border border-gray-400 text-left">ตำแหน่ง</th>
                                <th className="border border-gray-400 text-right">บิลขาย</th>
                                <th className="border border-gray-400 text-right">ขายจริง (ตัน)</th>
                                <th className="border border-gray-400 text-right">กระสอบ</th>
                                <th className="border border-gray-400 text-right">ยอดขายสุทธิ (฿)</th>
                                <th className="border border-gray-400 text-right">จำนวน SO</th>
                                <th className="border border-gray-400 text-right">ยอดจอง (ตัน)</th>
                                <th className="border border-gray-400 text-right">มูลค่า SO (฿)</th>
                                <th className="border border-gray-400 text-right">เป้ายอดขาย (฿)</th>
                                <th className="border border-gray-400 text-right">% บรรลุ</th>
                              </tr>
                            </thead>
                            <tbody>
                              {(uPage.items || []).length === 0 ? (
                                <tr>
                                  <td colSpan={12} className="py-10 text-center text-gray-400 border border-gray-300">
                                    ไม่มีข้อมูลยอดขายในช่วงวันที่ที่เลือก
                                  </td>
                                </tr>
                              ) : (
                                (uPage.items || []).map((item, idx) => {
                                  if (item.kind === 'group-header') {
                                    return (
                                      <tr key={`gh_${idx}`} className="bg-slate-200 font-bold text-gray-900">
                                        <td colSpan={12} className="border border-gray-300">
                                          สายงาน: {item.groupName}{item.continued ? ' (ต่อ)' : ` (${formatPrintHeadcount(item.salespersonCount, item.hasUnassigned, 'คน')})`}
                                        </td>
                                      </tr>
                                    );
                                  }
                                  if (item.kind === 'group-subtotal') {
                                    return (
                                      <tr key={`gs_${idx}`} className="bg-blue-50 font-bold text-gray-900 border-b-2 border-gray-400">
                                        <td colSpan={3} className="border border-gray-300 text-blue-950">
                                          รวมทีม {item.groupName} ({formatPrintHeadcount(item.salespersonCount, item.hasUnassigned, 'คน')})
                                        </td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(item.subtotal.InvoiceCount)}</td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatQty(item.subtotal.ActualTon, 3)}</td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(item.subtotal.ActualBag)}</td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap text-blue-950">{formatMoney(item.subtotal.ActualAmt)}</td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(item.subtotal.SoCount)}</td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatQty(item.subtotal.SoTon, 3)}</td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatMoney(item.subtotal.SoAmt)}</td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">
                                          {item.subtotal.TargetAmt != null ? formatMoney(item.subtotal.TargetAmt) : '—'}
                                        </td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{fmtPct(item.subtotal.AchievedPct)}</td>
                                      </tr>
                                    );
                                  }
                                  const r = item.row;
                                  const rowUnassigned = isSalesRowUnassigned(r);
                                  const targetAmt = r.TargetAmt != null && r.TargetAmt !== '' ? Number(r.TargetAmt) : null;
                                  const pct = r.AchievedPct != null && r.AchievedPct !== '' ? Number(r.AchievedPct) : null;
                                  return (
                                    <tr key={`sr_${item.rowNo}`} className={item.rowNo % 2 === 0 ? 'bg-gray-50/60' : 'bg-white'}>
                                      <td className="border border-gray-300 text-center text-gray-500">{item.rowNo}</td>
                                      <td className="border border-gray-300 font-semibold text-gray-900">
                                        <div>{String(r.SalesName || '-')}</div>
                                        {rowUnassigned && (
                                          <div className="text-[9px] font-normal text-amber-800">คีย์ตรงใน WinSpeed · ไม่ระบุเซลล์</div>
                                        )}
                                      </td>
                                      <td className="border border-gray-300 text-gray-700">{String(r.PositionName || '-')}</td>
                                      <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(Number(r.InvoiceCount || 0))}</td>
                                      <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatQty(Number(r.ActualTon || 0), 3)}</td>
                                      <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(Number(r.ActualBag || 0))}</td>
                                      <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap font-semibold text-blue-950">{formatMoney(Number(r.ActualAmt || 0))}</td>
                                      <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(Number(r.SoCount || 0))}</td>
                                      <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatQty(Number(r.SoTon || 0), 3)}</td>
                                      <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatMoney(Number(r.SoAmt || 0))}</td>
                                      <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{targetAmt != null ? formatMoney(targetAmt) : '—'}</td>
                                      <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{fmtPct(pct)}</td>
                                    </tr>
                                  );
                                })
                              )}
                            </tbody>
                            {uPage.isLastSummaryPage && safeRows.length > 0 && gt && !(isUnifiedSelfOnly && safeRows.length === 1) && (
                              <tfoot>
                                <tr className="bg-amber-100 font-bold border-t-2 border-gray-500 text-gray-950">
                                  <td colSpan={3} className="border border-gray-300">รวมทั้งสิ้น ({formatPrintHeadcount(unifiedTotalSalespersonCount, unifiedTotalHasUnassigned, 'พนักงานขาย')})</td>
                                  <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(gt.InvoiceCount ?? 0)}</td>
                                  <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatQty(gt.ActualTon ?? 0, 3)}</td>
                                  <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(gt.ActualBag ?? 0)}</td>
                                  <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap text-blue-950">{formatMoney(gt.ActualAmt ?? 0)}</td>
                                  <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(gt.SoCount ?? 0)}</td>
                                  <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatQty(gt.SoTon ?? 0, 3)}</td>
                                  <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatMoney(gt.SoAmt ?? 0)}</td>
                                  <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{gt.TargetAmt != null ? formatMoney(gt.TargetAmt) : '—'}</td>
                                  <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{fmtPct(gt.AchievedPct)}</td>
                                </tr>
                              </tfoot>
                            )}
                          </table>
                        </div>
                      ) : (
                        /* Section 2: Per-Salesperson Dedicated Page */
                        <>
                          {/* Compact 1-Line KPI Summary Strip */}
                          <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5 px-2 py-1 border border-gray-300 bg-gray-50 rounded text-[9px] leading-tight">
                            <span>
                              <b className="text-blue-950">ขายจริง ({formatNumber(uPage.person.summary.InvoiceCount)} บิล):</b>{' '}
                              <span className="font-mono tabular-nums font-bold text-blue-950">
                                ฿{formatMoney(uPage.person.summary.ActualAmt)} · {formatQty(uPage.person.summary.ActualTon, 3)} ตัน · {formatNumber(uPage.person.summary.ActualBag)} กระสอบ
                              </span>
                            </span>
                            <span>
                              <b className="text-indigo-950">SO 103 ({formatNumber(uPage.person.summary.SoCount)} ใบ):</b>{' '}
                              <span className="font-mono tabular-nums font-bold text-indigo-950">
                                ฿{formatMoney(uPage.person.summary.SoAmt)} · {formatQty(uPage.person.summary.SoTon, 3)} ตัน · {formatNumber(uPage.person.summary.SoBag)} กระสอบ
                              </span>
                            </span>
                            <span>
                              <b className="text-emerald-950">เป้า:</b>{' '}
                              <span className="font-mono tabular-nums font-bold text-emerald-950">
                                {uPage.person.summary.TargetAmt != null ? `฿${formatMoney(uPage.person.summary.TargetAmt)}` : 'ยังไม่กำหนด'} · {fmtPct(uPage.person.summary.AchievedPct)}
                              </span>
                            </span>
                          </div>

                          <div className="overflow-x-auto print:overflow-visible mb-1.5">
                            <table className="w-full text-xs text-left border-collapse border border-gray-300 report-fit-table">
                              <colgroup>
                                {UNIFIED_CUSTOMER_PRINT_COL_WIDTHS.map((w, idx) => (
                                  <col key={idx} style={{ width: w }} />
                                ))}
                              </colgroup>
                              <thead>
                                <tr className="bg-[#1F3864] text-white font-semibold">
                                  <th className="border border-gray-400 text-center">#</th>
                                  <th className="border border-gray-400 text-left">ลูกค้า</th>
                                  <th className="border border-gray-400 text-right">บิลขาย</th>
                                  <th className="border border-gray-400 text-right">ขายจริง (ตัน)</th>
                                  <th className="border border-gray-400 text-right">กระสอบ</th>
                                  <th className="border border-gray-400 text-right">ยอดขายสุทธิ (฿)</th>
                                  <th className="border border-gray-400 text-right">จำนวน SO</th>
                                  <th className="border border-gray-400 text-right">ยอดจอง (ตัน)</th>
                                  <th className="border border-gray-400 text-right">มูลค่า SO (฿)</th>
                                </tr>
                              </thead>
                              <tbody>
                                {(uPage.customers || []).length === 0 ? (
                                  <tr>
                                    <td colSpan={9} className="py-8 text-center text-gray-400 border border-gray-300">
                                      ไม่มีรายการแยกรายลูกค้าในช่วงเวลาที่เลือก
                                    </td>
                                  </tr>
                                ) : (
                                  (uPage.customers || []).map((c, cIdx) => {
                                    const rowNum = uPage.startCustomerIndex + cIdx + 1;
                                    return (
                                      <tr key={`cust_${rowNum}`} className={rowNum % 2 === 0 ? 'bg-gray-50/60' : 'bg-white'}>
                                        <td className="border border-gray-300 text-center text-gray-500">{rowNum}</td>
                                        <td className="border border-gray-300 font-medium text-gray-900">{c.CustName}</td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(c.InvoiceCount)}</td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatQty(c.ActualTon, 3)}</td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(c.ActualBag)}</td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap font-semibold text-blue-950">{formatMoney(c.ActualAmt)}</td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(c.SoCount)}</td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatQty(c.SoTon, 3)}</td>
                                        <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatMoney(c.SoAmt)}</td>
                                      </tr>
                                    );
                                  })
                                )}
                              </tbody>
                              {uPage.isLastPageOfPerson && (
                                <tfoot>
                                  <tr className="bg-blue-50 font-bold border-t-2 border-gray-400 text-gray-950">
                                    <td colSpan={2} className="border border-gray-300 text-blue-950">
                                      รวมยอดของ {uPage.person.salesName} ({(uPage.person.customers || []).length} ลูกค้า)
                                    </td>
                                    <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(uPage.person.summary.InvoiceCount)}</td>
                                    <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatQty(uPage.person.summary.ActualTon, 3)}</td>
                                    <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(uPage.person.summary.ActualBag)}</td>
                                    <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap text-blue-950">{formatMoney(uPage.person.summary.ActualAmt)}</td>
                                    <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatNumber(uPage.person.summary.SoCount)}</td>
                                    <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatQty(uPage.person.summary.SoTon, 3)}</td>
                                    <td className="border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap">{formatMoney(uPage.person.summary.SoAmt)}</td>
                                  </tr>
                                </tfoot>
                              )}
                            </table>
                          </div>
                        </>
                      )}
                    </div>

                    {/* Compact Page Footer */}
                    <div data-report-footer="true" className="mt-auto pt-1 space-y-1.5">
                      {isFinalDocPage && showSignaturesSection && (
                        <div className={`grid ${getGridColsClass(activeSigBoxesCount)} gap-4 text-center text-[10px] pb-0.5`}>
                          {showSalesBox && (
                            <div className="border border-black rounded p-1.5 flex flex-col justify-between min-h-[58px] bg-white">
                              <div className="border-b border-dotted border-gray-400 pb-0.5 min-h-[22px]" />
                              <div className="mt-1 text-[9.5px] font-semibold text-gray-700">{resolvedHeader.signatureSalesLabel}</div>
                            </div>
                          )}
                          {showApproverBox && (
                            <div className="border border-black rounded p-1.5 flex flex-col justify-between min-h-[58px] bg-white">
                              <div className="border-b border-dotted border-gray-400 pb-0.5 min-h-[22px]" />
                              <div className="mt-1 text-[9.5px] font-semibold text-gray-700">{resolvedHeader.signatureApprovedLabel}</div>
                            </div>
                          )}
                          {showWarehouseBox && (
                            <div className="border border-black rounded p-1.5 flex flex-col justify-between min-h-[58px] bg-white">
                              <div className="border-b border-dotted border-gray-400 pb-0.5 min-h-[22px]" />
                              <div className="mt-1 text-[9.5px] font-semibold text-gray-700">{resolvedHeader.signatureWarehouseLabel}</div>
                            </div>
                          )}
                        </div>
                      )}
                      <div className="border-t border-gray-300 pt-1 mt-1 flex items-center justify-between gap-2 text-[8.5px] leading-tight text-gray-600">
                        <span className="truncate">{isFinalDocPage ? (resolvedHeader.footerNote || `WINSpeed-Connect · ${resolvedHeader.companyNameTh}`) : (resolvedHeader.footerNote || '')}</span>
                        <div className="flex items-center gap-2.5 shrink-0">
                          {isoStampLabel && (
                            <span data-testid="report-iso-stamp" className="text-gray-800 font-medium font-mono">
                              {isoStampLabel}
                            </span>
                          )}
                          {resolvedHeader.showPageNumber && (
                            <span className="font-mono font-semibold text-gray-800">
                              {pageNumberStr}{!isFinalDocPage ? ' (ต่อหน้าถัดไป)' : ''}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })
          ) : (
          pages.map((pageRows, pageIdx) => {
            const isLastPage = pageIdx === pages.length - 1;
            const pageNumberStr = `หน้า ${pageIdx + 1} / ${totalPages}`;
            const startRowIndex = pages.slice(0,pageIdx).reduce((count,rows)=>count+rows.length,0);

            return (
              <div
                key={pageIdx}
                className="report-page-container mx-auto print:max-w-none"
                style={{maxWidth:`${pageWidth}mm`}}
              >
                <div className="report-page report-page-pad bg-white border border-gray-200 rounded-xl shadow-sm print:border-none print:shadow-none print:p-0 flex flex-col justify-between">
                  
                  {/* Page Content */}
                  <div>
                    {/* Compact Header: Page 1 (<=10-12%) vs Page 2+ (~3% 1-line running header) */}
                    {pageIdx === 0 ? (
                      <div data-report-header="true" className="border-b border-black pb-1 mb-1">
                        {/* Row 1: Logo + Company names | Page + Salesperson + Print time */}
                        <div className="flex justify-between items-start gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            {hasLogo && (
                              <img src={resolvedHeader.logoUrl!} alt="Logo" className="h-7 w-auto object-contain shrink-0" />
                            )}
                            <div className="min-w-0">
                              <div className="flex items-baseline gap-1.5 flex-wrap leading-tight">
                                <h1 className="text-[13px] font-bold tracking-tight text-black">
                                  {resolvedHeader.companyNameTh}
                                </h1>
                                {resolvedHeader.branchNameTh && (
                                  <span className="text-[9.5px] font-bold text-gray-700">({resolvedHeader.branchNameTh})</span>
                                )}
                                <span className="text-[9.5px] font-semibold text-gray-700 tracking-wide">{resolvedHeader.companyNameEn}</span>
                              </div>
                              {/* Row 2: Single-line Address · Tel · Fax · Tax ID */}
                              {companyMetaLine && (
                                <p className="text-[8.5px] text-gray-700 leading-tight truncate">{companyMetaLine}</p>
                              )}
                            </div>
                          </div>

                          <div className="text-right shrink-0 flex items-center gap-2 text-[9px] text-gray-700 leading-tight">
                            {effectiveSalespersonName && (
                              <span className="font-semibold text-black">พนักงานขาย: {effectiveSalespersonName}</span>
                            )}
                            <span>พิมพ์: {nowStr}</span>
                            {resolvedHeader.showPageNumber && (
                              <span className="font-mono font-bold text-black">{pageNumberStr}</span>
                            )}
                          </div>
                        </div>

                        {/* Row 3: Report Title + Period subtitle | Total row count */}
                        <div className="border-t border-gray-300 mt-1 pt-0.5 flex items-baseline justify-between gap-2">
                          <div className="flex items-baseline gap-2 flex-wrap min-w-0">
                            <h2 className="text-[13px] font-bold text-black leading-tight">{reportDisplayTitle}</h2>
                            {isSheetReport && sheetLayout?.periodSubtitle && (
                              <span className="text-[9.5px] font-semibold text-gray-700">{sheetLayout.periodSubtitle}</span>
                            )}
                            {isProfitReport && data.meta?.filters?.from && data.meta?.filters?.to && (
                              <span className="text-[9.5px] font-semibold text-gray-700">
                                {formatThaiDate(data.meta.filters.from)} – {formatThaiDate(data.meta.filters.to)}
                              </span>
                            )}
                          </div>
                          <span className="text-[9px] font-semibold text-gray-700 shrink-0 tabular-nums">
                            รวม {safeRows.length.toLocaleString()} รายการ
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div data-report-header="true" className="border-b border-gray-400 pb-0.5 mb-1 flex items-center justify-between gap-2 text-[9px] leading-tight text-gray-800">
                        <div className="truncate">
                          <strong className="text-black">{resolvedHeader.companyNameTh}</strong>
                          {' · '}
                          <strong className="text-black">{reportDisplayTitle}</strong>
                          {goodGroupNamesText && (
                            <span className="text-gray-700"> · กลุ่มสินค้า: {goodGroupNamesText}</span>
                          )}
                        </div>
                        <div className="shrink-0 font-mono text-gray-700">
                          พิมพ์: {nowStr}{resolvedHeader.showPageNumber ? ` · ${pageNumberStr}` : ''}
                        </div>
                      </div>
                    )}

                    {/* Row 4 (Page 1 only): Compact inline filters / notes / warnings */}
                    {pageIdx === 0 && (
                      <ReportContext
                        data={data}
                        hideSalesFilter={Boolean(effectiveSalespersonName)}
                        filterLabels={filterLabels}
                        compact
                      />
                    )}
                    <div className="overflow-x-auto print:overflow-visible mb-1">
                      <table data-report-rows className={`w-full text-xs text-left border-collapse border border-gray-300 ${isSheetReport ? 'report-sheet-table' : referenceKeys.length ? 'report-invoice-table' : 'report-fit-table'}`}>
                        {isSheetReport && sheetPrintSpec && (
                          <colgroup>
                            {sheetPrintSpec.pctWidths.map((w, wIdx) => (
                              <col key={wIdx} style={{ width: w }} />
                            ))}
                          </colgroup>
                        )}
                        {useFitTable && fitPrintSpec && (
                          <colgroup>
                            {!isProfitReport && <col style={{ width: fitPrintSpec.indexWidthPct }} />}
                            {fitPrintSpec.colWidthsPct.map((w, wIdx) => (
                              <col key={wIdx} style={{ width: w }} />
                            ))}
                          </colgroup>
                        )}
                        <thead>
                          {isProfitReport ? (
                            <>
                              <tr className="bg-[#1F3864] text-white font-semibold tracking-normal">
                                {profitHeaderSpans.map(s => (
                                  <th
                                    key={s.key}
                                    colSpan={s.colSpan}
                                    rowSpan={s.rowSpan}
                                    className={`border border-gray-400 text-center align-middle ${
                                      s.accent ? 'bg-[#FFF2A6] text-gray-950 font-bold' : ''
                                    }`}
                                  >
                                    {s.label}
                                  </th>
                                ))}
                              </tr>
                              <tr className="bg-[#2B4C7E] text-white font-semibold tracking-normal">
                                {printColumns.filter(c => Boolean(c.groupHeader)).map(c => (
                                  <th
                                    key={c.key}
                                    className={`border border-gray-400 text-right ${
                                      c.accent ? 'bg-[#FFE675] text-gray-950 font-bold' : ''
                                    }`}
                                  >
                                    {c.label}
                                  </th>
                                ))}
                              </tr>
                            </>
                          ) : hasMonthGroupHeader ? (
                            <>
                              <tr className="bg-[#1F3864] text-white text-[11px] font-semibold tracking-normal">
                                {printColumns.map(c => {
                                  const hit = mgColLookup.get(c.key);
                                  if (!hit) {
                                    return (
                                      <th
                                        key={c.key}
                                        rowSpan={2}
                                        className={`border border-gray-400 align-middle ${c.key === 'StatusMarker' ? 'text-center' : 'text-left'}`}
                                      >
                                        {c.label}
                                      </th>
                                    );
                                  }
                                  if (!hit.isFirst) return null;
                                  return (
                                    <th
                                      key={hit.mg.periodKey}
                                      colSpan={hit.mg.columns.length}
                                      className={`border border-gray-400 text-center ${
                                        hit.mg.isCurrent ? 'bg-[#2C4E8A]' : ''
                                      }`}
                                    >
                                      {sheetMode === 'compare' ? `${hit.mg.offsetLabel} · ${hit.mg.label}` : hit.mg.label}
                                    </th>
                                  );
                                })}
                              </tr>
                              <tr className="bg-[#2B4C7E] text-white text-[10px] font-semibold">
                                {printColumns.map(c => {
                                  const hit = mgColLookup.get(c.key);
                                  if (!hit) return null;
                                  return (
                                    <th
                                      key={c.key}
                                      className={`border border-gray-400 text-right ${
                                        hit.mc.isAverage ? 'bg-amber-700 text-white font-bold' : ''
                                      }`}
                                    >
                                      {hit.mc.label}
                                    </th>
                                  );
                                })}
                              </tr>
                            </>
                          ) : (
                            <tr className={`bg-[#1F3864] text-white font-semibold ${useFitTable ? 'tracking-normal' : 'text-[11px] uppercase tracking-wider'}`}>
                              {!isSheetReport && <th className={`border border-gray-400 text-center ${useFitTable ? '' : 'px-2.5 py-2 w-10'}`}>#</th>}
                              {printColumns.map(c => {
                                const isNum = isColumnNumeric(c);
                                return (
                                  <th
                                    key={c.key}
                                    className={`border border-gray-400 ${isSheetReport || useFitTable ? '' : 'px-3 py-2'} ${
                                      isSheetReport && c.key === 'StatusMarker' ? 'text-center' : isNum ? 'text-right' : 'text-left'
                                    }`}
                                  >
                                    {c.label}
                                  </th>
                                );
                              })}
                            </tr>
                          )}
                        </thead>
                        <tbody>
                          {pageRows.map((row, i) => {
                            const globalRowIdx = startRowIndex + i;
                            const isUnbilled103 = data.type === 'unbilled-103-by-trip';
                            const prevPageRow = pageRows[i - 1];
                            const isSameBookingContinuation =
                              isUnbilled103 &&
                              Boolean(prevPageRow) &&
                              prevPageRow.DocuNo === row.DocuNo &&
                              prevPageRow.TripGroup === row.TripGroup;
                            const headerOnlyKeys = new Set(['DocuNo', 'AppvDocuNo', 'DocuDate', 'CustName', 'SalesName', 'TruckPlate', 'Status']);
                            const nowrapKeys = new Set(['DocuNo', 'AppvDocuNo', 'DocuDate', 'TruckPlate', 'Status']);
                            const prevGlobalRow = globalRowIdx > 0 ? safeRows[globalRowIdx - 1] : undefined;
                            const nextGlobalRow = safeRows[globalRowIdx + 1];
                            const profitGroupKey = String(row._groupKey || '');
                            const showProfitGroupHeader =
                              isProfitReport &&
                              !isProfitFlat &&
                              profitGroupKey &&
                              profitGroupKey !== 'ALL' &&
                              (i === 0 || String(prevGlobalRow?._groupKey || '') !== profitGroupKey);
                            const showProfitSubtotal =
                              isProfitReport &&
                              !isProfitFlat &&
                              profitGroupKey &&
                              profitGroupKey !== 'ALL' &&
                              String(nextGlobalRow?._groupKey || '') !== profitGroupKey;
                            const profitGroupInfo = showProfitGroupHeader || showProfitSubtotal ? profitGroupByKey.get(profitGroupKey) : undefined;
                            return (
                              <Fragment key={globalRowIdx}>
                                {showProfitGroupHeader && profitGroupInfo && (
                                  <tr data-group-heading="true" className="bg-slate-200 font-bold text-gray-900">
                                    <td colSpan={printColumns.length} className="border border-gray-300">
                                      {profitGroupInfo.name}
                                    </td>
                                  </tr>
                                )}
                                {!isProfitReport && (
                                  <ReportGroupHeading data={data} row={row} previous={prevPageRow} colSpan={printColumns.length + (isSheetReport ? 0 : 1)} compact={useFitTable || isSheetReport}/>
                                )}
                                <tr data-row-index={i} className={globalRowIdx % 2 === 0 ? 'bg-white' : 'bg-gray-50/60'}>
                                {!isSheetReport && !isProfitReport && <td className={`border border-gray-300 text-center text-gray-400 ${useFitTable ? '' : 'px-2.5 py-1.5 text-[11px]'}`}>{globalRowIdx + 1}</td>}
                                {printColumns.map(c => {
                                  const isNum = isColumnNumeric(c);
                                  const isIdent = c.type === 'identifier';
                                  const isAvg = Boolean(c.isAverage);
                                  const isProfitAccent = isProfitReport && Boolean(c.accent);
                                  const isStatus = isSheetReport && c.key === 'StatusMarker';
                                  const isMultiDocCol = c.key === 'CreditDocNo' || c.key === 'DebitDocNo' || c.key === 'RefDocNo' || c.key === 'ChequeRefs';
                                  const blankContinuation = isSameBookingContinuation && headerOnlyKeys.has(c.key);
                                  const isNetAdjReport = data.type === 'net-sales-detail' || data.type === 'cn-returns';
                                  const adjDocText = isNetAdjReport
                                    ? c.key === 'CreditAmount' && Number(row.CreditAmount) > 0
                                      ? String(row.CreditDocNo || '').trim()
                                      : c.key === 'ReturnAmount' && Number(row.ReturnAmount) > 0
                                        ? String(row.ReturnDocNo || '').trim()
                                        : c.key === 'DebitAmount' && Number(row.DebitAmount) > 0
                                          ? String(row.DebitDocNo || '').trim()
                                          : ''
                                    : '';
                                  return (
                                    <td
                                      key={c.key}
                                      className={`border border-gray-300 ${isSheetReport || useFitTable ? '' : 'px-3 py-1.5'} ${
                                        isStatus
                                          ? 'text-center'
                                          : isNum
                                          ? 'text-right font-mono tabular-nums font-medium whitespace-nowrap'
                                          : 'text-left'
                                      } ${isIdent ? 'font-mono font-semibold' : ''} ${
                                        isUnbilled103 && nowrapKeys.has(c.key) ? 'whitespace-nowrap' : ''
                                      } ${
                                        isAvg ? 'bg-amber-50/60 font-bold text-gray-900' : isProfitAccent ? 'bg-[#FFF9CC] text-gray-950' : ''
                                      }`}
                                    >
                                      {isMultiDocCol ? (
                                        <div className="whitespace-pre-line leading-snug">
                                          {blankContinuation ? '' : formatReportCell(row[c.key], c)}
                                        </div>
                                      ) : (
                                        blankContinuation ? '' : formatReportCell(row[c.key], c)
                                      )}
                                      {adjDocText && (
                                        <div className="text-[8px] text-gray-500 font-normal mt-0.5 leading-tight break-words whitespace-pre-line">
                                          {adjDocText}
                                        </div>
                                      )}
                                    </td>
                                  );
                                })}
                              </tr>
                              {showProfitSubtotal && profitGroupInfo && (
                                <tr data-row-extra="true" className="bg-gray-200/80 font-bold text-gray-900 border-b-2 border-gray-400">
                                  {printColumns.map((c, idx) => {
                                    if (idx === 0) return <td key={c.key} className="border border-gray-300">รวม {profitGroupInfo.itemCount ?? ''} รายการ</td>;
                                    if (idx === 1) return <td key={c.key} className="border border-gray-300" />;
                                    return (
                                      <td key={c.key} className={`border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap ${c.accent ? 'bg-[#FFF2A6]' : ''}`}>
                                        {formatReportCell(profitGroupInfo.totals?.[c.key] ?? 0, c)}
                                      </td>
                                    );
                                  })}
                                </tr>
                              )}
                              {referenceColumns.length>0&&<tr data-row-extra="true"><td colSpan={printColumns.length + (isSheetReport ? 0 : 1)} className="border border-gray-300 px-2 py-1 text-[8.5px] leading-tight break-words"><div className="grid grid-cols-2 gap-x-3 gap-y-0.5">{referenceColumns.map(c=><div key={c.key}><strong>{c.label}: </strong>{formatReportCell(row[c.key],c)||'—'}</div>)}</div></td></tr>}</Fragment>
                            );
                          })}
                          {safeRows.length === 0 && (
                            <tr>
                              <td colSpan={printColumns.length + (isSheetReport ? 0 : 1)} className="py-10 text-center text-gray-400">
                                ไม่มีข้อมูลสำหรับรายงานนี้
                              </td>
                            </tr>
                          )}
                        </tbody>
                        {/* Table Totals Row on the Final Page */}
                        {!isSheetReport && isLastPage && safeRows.length > 0 && (
                          <tfoot>
                            {isProfitReport && data.meta?.grandTotal ? (
                              <tr className="bg-amber-100 font-bold border-t-2 border-gray-500 text-gray-950">
                                {printColumns.map((c, idx) => {
                                  if (idx === 0) {
                                    const gt = data.meta!.grandTotal!;
                                    const gtLabel = isProfitFlat ? `${gt.itemCount} รายการ` : `${gt.groupCount} กลุ่ม · ${gt.itemCount} รายการ`;
                                    return <td key={c.key} className="border border-gray-300">รวมทั้งสิ้น ({gtLabel})</td>;
                                  }
                                  if (idx === 1) return <td key={c.key} className="border border-gray-300" />;
                                  return (
                                    <td key={c.key} className={`border border-gray-300 text-right font-mono font-bold whitespace-nowrap ${c.accent ? 'bg-[#FFE675]' : 'text-blue-950'}`}>
                                      {formatReportCell(data.meta!.grandTotal!.totals?.[c.key] ?? 0, c)}
                                    </td>
                                  );
                                })}
                              </tr>
                            ) : (
                              <tr className={`bg-gray-100 font-bold border-t-2 border-gray-400 text-gray-900 ${useFitTable ? '' : 'text-[11px]'}`}>
                                <td className={`border border-gray-300 text-center ${useFitTable ? '' : 'px-2.5 py-2'}`} colSpan={2}>รวมทั้งสิ้น</td>
                                {printColumns.slice(1).map(c => {
                                  const isNum = isColumnNumeric(c);
                                  const isWeightedPerTon =
                                    (data.type === 'net-sales-detail' || data.type === 'cn-returns') &&
                                    c.key === 'AmountPerTon' &&
                                    Number(totals.QtyTon) > 0;
                                  const hasTotal = totals[c.key] !== undefined || isWeightedPerTon;
                                  const totalDisplay = isWeightedPerTon
                                    ? (Number(totals.Amount) / Number(totals.QtyTon)).toLocaleString('th-TH', {
                                        minimumFractionDigits: 2,
                                        maximumFractionDigits: 2,
                                      })
                                    : totals[c.key] !== undefined
                                      ? formatReportTotal(totals[c.key], c)
                                      : '';
                                  return (
                                    <td
                                      key={c.key}
                                      className={`border border-gray-300 ${useFitTable ? '' : 'px-3 py-2'} ${hasTotal && isNum ? 'text-right font-mono font-bold text-blue-900' : 'text-left'}`}
                                    >
                                      {totalDisplay}
                                    </td>
                                  );
                                })}
                              </tr>
                            )}
                          </tfoot>
                        )}
                      </table>
                    </div>
                  </div>

                  {/* Unified Compact Footer Block (measured via data-report-footer) */}
                  <div data-report-footer="true" className="mt-auto pt-1 space-y-1.5">
                    {isLastPage && (
                      <>
                        {isSheetReport && sheetLayout?.footnote && (
                          <div className="text-[9px] text-gray-700 bg-gray-50 border border-gray-200 rounded px-2 py-1 leading-tight">
                            {sheetLayout.footnote}
                          </div>
                        )}
                        {isProfitReport && data.meta?.profitExpenseSummary && (
                          <div className="text-[9px] text-gray-800 bg-amber-50 border border-amber-300 rounded px-2 py-1 leading-tight">
                            <b>ข้อมูลจาก App-So:</b> ส่วนต่างราคา Rebate · ค่าใช้จ่ายขาย {Number(data.meta.profitExpenseSummary.totalSellingExpense || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท,
                            บริหาร {Number(data.meta.profitExpenseSummary.totalAdminExpense || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท,
                            อื่นๆ {Number(data.meta.profitExpenseSummary.totalOtherExpense || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท
                            {' '}÷ ตันผลิต {Number(data.meta.profitExpenseSummary.totalProducedTons || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} ตัน
                          </div>
                        )}
                        {/* Hide Terms & Conditions on analytical reports without signatures */}
                        {showSignaturesSection && resolvedHeader.termsAndConditions && (
                          <div className="text-[9px] text-gray-600 bg-gray-50 border border-gray-200 rounded px-2 py-1 leading-tight">
                            <span className="font-bold text-gray-700">เงื่อนไขและข้อกำหนด: </span>
                            {resolvedHeader.termsAndConditions}
                          </div>
                        )}

                        {/* Signature Blocks */}
                        {showSignaturesSection && isPricelistSheet && (
                          <div className="grid grid-cols-2 gap-6 max-w-[85%] mx-auto text-center text-[10px] pb-0.5">
                            <div className="border border-black rounded p-1.5 flex flex-col justify-between min-h-[58px] bg-white">
                              <div className="border-b border-dotted border-gray-400 min-h-[22px]" />
                              <div className="mt-1 text-[10px] font-semibold text-gray-900">
                                ( {pricelistLeftName || '........................'} )
                              </div>
                              <div className="text-[9px] text-gray-600 mt-0.5">วันที่ ____/____/____</div>
                            </div>
                            <div className="border border-black rounded p-1.5 flex flex-col justify-between min-h-[58px] bg-white">
                              <div className="border-b border-dotted border-gray-400 min-h-[22px]" />
                              <div className="mt-1 text-[10px] font-semibold text-gray-900">
                                ( {pricelistRightName || '........................'} )
                              </div>
                              <div className="text-[9px] text-gray-600 mt-0.5">วันที่ ____/____/____</div>
                            </div>
                          </div>
                        )}

                        {showSignaturesSection && !isPricelistSheet && (
                          <div className={`grid ${getGridColsClass(activeSigBoxesCount)} gap-4 text-center text-[10px] pb-0.5`}>
                            {showSalesBox && (
                              <div className="border border-black rounded p-1.5 flex flex-col justify-between min-h-[64px] bg-white">
                                <div className="border-b border-dotted border-gray-400 pb-0.5 flex items-end justify-center min-h-[22px]"></div>
                                <div className="mt-1 flex items-center justify-between text-[10px] font-semibold px-0.5 w-full text-gray-900">
                                  <span className="font-bold shrink-0">(</span>
                                  <div className="flex-1 text-center truncate font-bold px-1 mx-0.5 border-b border-dotted border-gray-400 min-h-[14px]"></div>
                                  <span className="font-bold shrink-0">)</span>
                                </div>
                                <div className="mt-0.5 text-center">
                                  <div className="text-[9.5px] font-semibold text-gray-700">{resolvedHeader.signatureSalesLabel}</div>
                                  <div className="text-[8.5px] text-gray-500">วันที่ ____/____/____</div>
                                </div>
                              </div>
                            )}

                            {showApproverBox && (
                              <div className="border border-black rounded p-1.5 flex flex-col justify-between min-h-[64px] bg-white">
                                <div className="border-b border-dotted border-gray-400 pb-0.5 flex items-end justify-center min-h-[22px]"></div>
                                <div className="mt-1 flex items-center justify-between text-[10px] font-semibold px-0.5 w-full text-gray-900">
                                  <span className="font-bold shrink-0">(</span>
                                  <div className="flex-1 text-center truncate font-bold px-1 mx-0.5 border-b border-dotted border-gray-400 min-h-[14px]"></div>
                                  <span className="font-bold shrink-0">)</span>
                                </div>
                                <div className="mt-0.5 text-center">
                                  <div className="text-[9.5px] font-semibold text-gray-700">{resolvedHeader.signatureApprovedLabel}</div>
                                  <div className="text-[8.5px] text-gray-500">วันที่ ____/____/____</div>
                                </div>
                              </div>
                            )}

                            {showWarehouseBox && (
                              <div className="border border-black rounded p-1.5 flex flex-col justify-between min-h-[64px] bg-white">
                                <div className="border-b border-dotted border-gray-400 pb-0.5 flex items-end justify-center min-h-[22px]"></div>
                                <div className="mt-1 flex items-center justify-between text-[10px] font-semibold px-0.5 w-full text-gray-900">
                                  <span className="font-bold shrink-0">(</span>
                                  <div className="flex-1 text-center truncate font-bold px-1 mx-0.5 border-b border-dotted border-gray-400 min-h-[14px]"></div>
                                  <span className="font-bold shrink-0">)</span>
                                </div>
                                <div className="mt-0.5 text-center">
                                  <div className="text-[9.5px] font-semibold text-gray-700">{resolvedHeader.signatureWarehouseLabel}</div>
                                  <div className="text-[8.5px] text-gray-500">วันที่ ____/____/____</div>
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                      </>
                    )}

                    {/* Single thin footer line on every page */}
                    <div className="border-t border-gray-300 pt-1 mt-1 flex items-center justify-between gap-2 text-[8.5px] leading-tight text-gray-600">
                      <div className="truncate">
                        {isLastPage
                          ? (resolvedHeader.footerNote || `WINSpeed-Connect · ${resolvedHeader.companyNameTh}`)
                          : (resolvedHeader.footerNote || '')}
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        {isoStampLabel && (
                          <span data-testid="report-iso-stamp" className="text-gray-800 font-medium font-mono">
                            {isoStampLabel}
                          </span>
                        )}
                        {resolvedHeader.showPageNumber && (
                          <span className="font-mono font-semibold text-gray-800">
                            {pageNumberStr}{!isLastPage ? ' (ต่อหน้าถัดไป)' : ''}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                </div>
              </div>
            );
          })
          )}
          {!isUnifiedSalesReport && appendix.map((rows,index)=><div key={'budget-appendix-'+index} className="report-page-container mx-auto" style={{maxWidth:`${pageWidth}mm`}}><div className="report-page report-page-pad bg-white border rounded-xl shadow-sm flex flex-col" data-testid="budget-project-appendix">
            <header className="border-b border-black pb-1 mb-2"><h2 className="font-bold text-[13px]">{resolvedHeader.companyNameTh}</h2><p className="text-[11px]">{data.title}</p><p className="text-[9px] text-gray-600">รายละเอียดโครงการและผู้มีส่วนร่วม · เอกสารแนบคำขออนุมัติ</p></header>
            <table className="w-full text-[9.5px] leading-tight border-collapse table-fixed"><tbody>{rows.map((r,i)=><tr key={i}><th className="border px-1.5 py-1 text-left align-top w-1/4 font-semibold">{r.label}</th><td className="border px-1.5 py-1 align-top" style={{overflowWrap:'anywhere'}}>{r.value}</td></tr>)}</tbody></table>
            <footer className="mt-auto pt-1 border-t border-gray-300 text-[8.5px] text-gray-600 flex justify-between items-center gap-2"><span>{resolvedHeader.showPageNumber?`หน้า ${pages.length+index+1} / ${totalPages}`:''}</span>{isoStampLabel&&<span data-testid="report-iso-stamp" className="font-mono text-gray-800">{isoStampLabel}</span>}</footer>
          </div></div>)}
        </div>

      </div>
    </div>,
    document.body
  );
}
