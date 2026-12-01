import {budgetDetailPages} from '../../utils/budgetReportDetails';
import { Fragment } from 'react';
import { createPortal } from 'react-dom';
import { Printer, X, FileText, AlertCircle } from 'lucide-react';
import type {
  ReportColumn,
  ReportData,
  ResolvedReportTemplateDto,
  SheetMonthGroup,
  SheetMonthGroupColumn,
} from '../../services/api';
import { formatThaiDate } from '../../utils/date';
import { DEFAULT_WF_LOGO_DATA_URL } from '../../utils/docHeaderSettings';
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
  'CustCode', 'CustId', 'EmpCode', 'GoodCode', 'GoodId',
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

  let thFont = '10.5px';
  let tdFont = '10px';
  let cellPad = '4px 6px';
  if (!isLandscape) {
    if (totalCols > 8) { thFont = '7.5px'; tdFont = '7px'; cellPad = '2px 2px'; }
    else if (totalCols > 6) { thFont = '8.5px'; tdFont = '8px'; cellPad = '2.5px 3px'; }
    else if (totalCols > 4) { thFont = '9.5px'; tdFont = '9px'; cellPad = '3px 4px'; }
  } else {
    if (totalCols > 18) { thFont = '6.5px'; tdFont = '6.5px'; cellPad = '1.5px 1.5px'; }
    else if (totalCols > 14) { thFont = '7.5px'; tdFont = '7px'; cellPad = '2px 2px'; }
    else if (totalCols > 10) { thFont = '8.5px'; tdFont = '8px'; cellPad = '2.5px 3px'; }
    else if (totalCols > 6) { thFont = '9.5px'; tdFont = '9px'; cellPad = '3px 4px'; }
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

  let thFont = '10px';
  let tdFont = '9.5px';
  let cellPad = '4px 5px';
  if (isLandscape) {
    if (totalCols >= 18) { thFont = '6.5px'; tdFont = '6.5px'; cellPad = '2px 2px'; }
    else if (totalCols >= 14) { thFont = '8px'; tdFont = '7.5px'; cellPad = '2.5px 3px'; }
    else if (totalCols >= 11) { thFont = '8.5px'; tdFont = '8px'; cellPad = '3px 3.5px'; }
    else if (totalCols >= 8) { thFont = '9px'; tdFont = '8.5px'; cellPad = '3.5px 4px'; }
  } else {
    if (totalCols >= 10) { thFont = '8px'; tdFont = '7.5px'; cellPad = '2.5px 3px'; }
    else if (totalCols >= 8) { thFont = '8.5px'; tdFont = '8px'; cellPad = '3px 3.5px'; }
    else if (totalCols >= 6) { thFont = '9.5px'; tdFont = '9px'; cellPad = '3.5px 4px'; }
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
  const effectiveSalespersonName = String(salespersonName || data.meta?.salespersonName || '').trim();
  const hideSalesColumn = Boolean(effectiveSalespersonName)
    && data.type !== 'sales-target-comparison'
    && data.columns.length > 1
    && data.columns[0]?.key !== 'SalesName';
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
  const referenceColumns=data.columns.filter(c=>referenceKeys.includes(c.key) && !GLOBAL_HIDDEN_CODE_KEYS.has(c.key) && !(hideSalesColumn && c.key==='SalesName'));
  const hideTripGroupCol = Boolean(data.meta?.groupBy?.includes('TripGroup'));
  const printColumns=data.columns.filter(c=>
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
  const defaultLimit=isSheetReport
    ? (isLandscape ? 26 : 38)
    : (isLandscape ? 28 : 34);
  const {pages,areaRef}=useReportPagination(data,template,pageHeight,defaultLimit);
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
  const printMarginMm = (isSheetReport || isLandscape) ? 6 : 8;

  const PRINT_CSS = `
.report-invoice-table { table-layout: fixed; width: 100%; }
.report-invoice-table th, .report-invoice-table td { padding: 6px; font-size: 10px; overflow-wrap: anywhere; letter-spacing: normal; }
.report-fit-table { table-layout: fixed; width: 100%; max-width: 100%; border-collapse: collapse; }
.report-fit-table th, .report-fit-table td {
  box-sizing: border-box;
  overflow-wrap: anywhere;
  word-break: break-word;
  letter-spacing: normal;
  padding: ${fitPrintSpec?.cellPad || '3px 4px'};
  line-height: 1.25;
}
.report-fit-table th { font-size: ${fitPrintSpec?.thFont || '9px'}; }
.report-fit-table td { font-size: ${fitPrintSpec?.tdFont || '8.5px'}; }
.report-fit-table tfoot td { font-size: ${fitPrintSpec?.thFont || '9px'}; }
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
  padding: ${sheetPrintSpec?.cellPad || '3px 4px'};
  line-height: 1.25;
}
.report-sheet-table th { font-size: ${sheetPrintSpec?.thFont || '9.5px'}; }
.report-sheet-table td { font-size: ${sheetPrintSpec?.tdFont || '9px'}; }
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
  .report-page { 
    width: ${pageWidth - printMarginMm * 2}mm;
    min-height: ${pageHeight - printMarginMm * 2}mm;
    box-sizing: border-box;
    margin: 0 auto !important;
    padding: ${isSheetReport ? '2mm' : '4mm'} !important;
    border: none !important;
    box-shadow: none !important;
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

  // Totals for numeric measure columns
  const totals = calculateReportTotals(data.columns, data.rows);

  const handlePrint = () => {
    const prevTitle = document.title;
    document.title = `WINSpeed_Report_${data.title}_${new Date().toISOString().substring(0, 10)}`;
    window.print();
    document.title = prevTitle;
  };

  const appendix=budgetDetailPages(data.meta?.projects||[],Boolean(isLandscape),pageHeight);
  const totalPages = pages.length+appendix.length;

  // Logo rendering decision
  const hasLogo = typeof resolvedHeader.logoUrl === 'string' && resolvedHeader.logoUrl.trim().length > 0;

  // Signature-block derivations
  const showSalesBox = Boolean(resolvedHeader.signatureSalesLabel && resolvedHeader.signatureSalesLabel.trim() !== '');
  const showApproverBox = Boolean(resolvedHeader.signatureApprovedLabel && resolvedHeader.signatureApprovedLabel.trim() !== '');
  const showWarehouseBox = Boolean(resolvedHeader.signatureWarehouseLabel && resolvedHeader.signatureWarehouseLabel.trim() !== '');
  const activeSigBoxesCount = (showSalesBox ? 1 : 0) + (showApproverBox ? 1 : 0) + (showWarehouseBox ? 1 : 0);
  const showSignaturesSection = Boolean(resolvedHeader.showSignatures && activeSigBoxesCount > 0
    && !data.meta?.signatures && data.type!=='budget-plan-approval');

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
              <div className="flex items-center gap-2">
                <h2 className="font-bold text-gray-800 text-base">แม่แบบรายงาน {paperSize} — {data.title}</h2>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 text-blue-800">
                  {resolvedHeader.templateName} ({isLandscape ? 'แนวนอน' : 'แนวตั้ง'})
                </span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-gray-100 text-gray-700">
                  รวม {totalPages} หน้า ({data.rows.length.toLocaleString()} แถว)
                </span>
              </div>
              <p className="text-xs text-gray-500">รูปแบบเอกสาร {paperSize} จากข้อมูล WinSpeed</p>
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
          {pages.map((pageRows, pageIdx) => {
            const isLastPage = pageIdx === pages.length - 1;
            const pageNumberStr = `หน้า ${pageIdx + 1} / ${totalPages}`;
            const startRowIndex = pages.slice(0,pageIdx).reduce((count,rows)=>count+rows.length,0);

            return (
              <div
                key={pageIdx}
                className="report-page-container mx-auto print:max-w-none"
                style={{maxWidth:`${pageWidth}mm`}}
              >
                <div className={`report-page bg-white border border-gray-200 rounded-xl ${isLandscape && printColumns.length >= 10 ? 'p-5' : 'p-8'} shadow-sm print:border-none print:shadow-none print:p-0 min-h-[700px] flex flex-col justify-between`}>
                  
                  {/* Page Content */}
                  <div>
                    {/* Repeated Header Section across Every Page */}
                    <div className="border-b border-black pb-3 mb-4">
                      <div className="flex justify-between items-start">
                        <div className="flex items-start gap-4">
                          {hasLogo && (
                            <img src={resolvedHeader.logoUrl!} alt="Logo" className="h-12 w-auto object-contain shrink-0 mt-0.5" />
                          )}
                          <div>
                            <h1 className="text-xl font-bold tracking-tight text-black leading-none">
                              {resolvedHeader.companyNameTh}
                              {resolvedHeader.branchNameTh && (
                                <span className="ml-2 text-sm font-bold text-gray-700">({resolvedHeader.branchNameTh})</span>
                              )}
                            </h1>
                            <p className="text-xs font-bold text-gray-800 mt-0.5 tracking-wide">{resolvedHeader.companyNameEn}</p>
                            <p className="text-[11px] text-gray-800 leading-tight mt-1 max-w-lg">{resolvedHeader.addressTh}</p>
                            <p className="text-[11px] text-gray-800 mt-0.5">
                              {resolvedHeader.tel ? `โทร. ${resolvedHeader.tel} ` : ''}
                              {resolvedHeader.fax ? `โทรสาร ${resolvedHeader.fax} ` : ''}
                              {resolvedHeader.taxId ? `เลขประจำตัวผู้เสียภาษี ${resolvedHeader.taxId}` : ''}
                            </p>
                          </div>
                        </div>

                        {/* A report has no signed verification endpoint. Only show page count and active salesperson. */}
                        <div className="text-right shrink-0 flex flex-col items-end gap-1">
                          {resolvedHeader.showPageNumber && (
                            <div className="text-[11px] font-mono text-gray-800 font-bold mb-0.5">{pageNumberStr}</div>
                          )}
                          {effectiveSalespersonName && (
                            <div className="text-xs font-bold text-black border border-gray-400 rounded px-2.5 py-1 bg-gray-50">
                              พนักงานขาย: {effectiveSalespersonName}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Report Title */}
                      <div className="mt-3 pt-2 text-center">
                        <h2 className="text-xl font-bold text-black tracking-wide">
                          {sheetLayout?.title || (isProfitReport && data.meta?.reportOptionLabel ? `${data.title} - ${data.meta.reportOptionLabel}` : data.title)}
                        </h2>
                        {isSheetReport && sheetLayout?.periodSubtitle && (
                          <p className="text-xs font-semibold text-gray-800 mt-1">{sheetLayout.periodSubtitle}</p>
                        )}
                        {isProfitReport && data.meta?.filters?.from && data.meta?.filters?.to && (
                          <p className="text-xs font-semibold text-gray-800 mt-1">
                            จากวันที่ {formatThaiDate(data.meta.filters.from)} ถึง {formatThaiDate(data.meta.filters.to)}
                          </p>
                        )}
                        <p className="text-xs text-gray-600 mt-0.5">ข้อมูลระบบสะสมและกระทบยอดรายการ WINSpeed ERP · วันที่พิมพ์: {nowStr}</p>
                      </div>
                    </div>

                    {/* Summary Metadata Bar (First Page Only) */}
                    {pageIdx === 0 && (
                      <div className="flex items-center justify-between text-xs bg-gray-50 border border-gray-200 rounded-lg p-2.5 mb-4">
                        <div><span className="text-gray-500">จำนวนรายการทั้งหมด:</span> <b className="font-semibold text-gray-800">{data.rows.length.toLocaleString()} รายการ</b></div>
                        <div><span className="text-gray-500">สถานะข้อมูล:</span> <b className="font-semibold text-gray-700">อ่านจากต้นทางตามเงื่อนไขรายงาน</b></div>
                        <div><span className="text-gray-500">ระบบอ้างอิง:</span> <b className="font-mono text-gray-800">WINSpeed-Connect · แม่แบบ v{resolvedHeader.version}</b></div>
                      </div>
                    )}

                    {/* Data Table */}
                    {pageIdx===0&&<ReportContext data={data} hideSalesFilter={Boolean(effectiveSalespersonName)} filterLabels={filterLabels}/>}
                    <div className="overflow-x-auto print:overflow-visible mb-4">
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
                            const prevGlobalRow = globalRowIdx > 0 ? data.rows[globalRowIdx - 1] : undefined;
                            const nextGlobalRow = data.rows[globalRowIdx + 1];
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
                                  <tr className="bg-slate-200 font-bold text-gray-900">
                                    <td className="border border-gray-300 font-mono">{profitGroupInfo.code || '—'}</td>
                                    <td colSpan={printColumns.length - 1} className="border border-gray-300">
                                      {profitGroupInfo.name}
                                    </td>
                                  </tr>
                                )}
                                {!isProfitReport && (
                                  <ReportGroupHeading data={data} row={row} previous={prevPageRow} colSpan={printColumns.length + (isSheetReport ? 0 : 1)} compact={useFitTable}/>
                                )}
                                <tr className={globalRowIdx % 2 === 0 ? 'bg-white' : 'bg-gray-50/60'}>
                                {!isSheetReport && !isProfitReport && <td className={`border border-gray-300 text-center text-gray-400 ${useFitTable ? '' : 'px-2.5 py-1.5 text-[11px]'}`}>{globalRowIdx + 1}</td>}
                                {printColumns.map(c => {
                                  const isNum = isColumnNumeric(c);
                                  const isIdent = c.type === 'identifier';
                                  const isAvg = Boolean(c.isAverage);
                                  const isProfitAccent = isProfitReport && Boolean(c.accent);
                                  const isStatus = isSheetReport && c.key === 'StatusMarker';
                                  const isMultiDocCol = c.key === 'CreditDocNo' || c.key === 'DebitDocNo' || c.key === 'RefDocNo' || c.key === 'ChequeRefs';
                                  const blankContinuation = isSameBookingContinuation && headerOnlyKeys.has(c.key);
                                  const isNetAdj = (data.type === 'net-sales-detail' || data.type === 'cn-returns') &&
                                    c.key === 'ReturnAmount' && Number(row.ReturnAmount) > 0;
                                  const adjRef = String(row.CreditRefNo || row.RefNo || '').trim();
                                  const rawPerTon = row.CreditPerTon;
                                  const adjPerTon = rawPerTon != null && rawPerTon !== '' && Number.isFinite(Number(rawPerTon))
                                    ? Number(rawPerTon)
                                    : null;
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
                                      {isNetAdj && (adjRef || adjPerTon !== null) && (
                                        <div className="text-[9px] text-gray-600 font-normal mt-0.5 whitespace-nowrap">
                                          {adjRef ? `อ้างอิง: ${adjRef}` : ''}
                                          {adjRef && adjPerTon !== null ? ' · ' : ''}
                                          {adjPerTon !== null ? `${adjPerTon.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}/ตัน` : ''}
                                        </div>
                                      )}
                                    </td>
                                  );
                                })}
                              </tr>
                              {showProfitSubtotal && profitGroupInfo && (
                                <tr className="bg-gray-200/80 font-bold text-gray-900 border-b-2 border-gray-400">
                                  {printColumns.map((c, idx) => {
                                    if (idx === 0) return <td key={c.key} className="border border-gray-300">รวม {profitGroupInfo.itemCount ?? ''} รายการ</td>;
                                    if (idx === 1 || idx === 2) return <td key={c.key} className="border border-gray-300" />;
                                    return (
                                      <td key={c.key} className={`border border-gray-300 text-right font-mono tabular-nums whitespace-nowrap ${c.accent ? 'bg-[#FFF2A6]' : ''}`}>
                                        {formatReportCell(profitGroupInfo.totals?.[c.key] ?? 0, c)}
                                      </td>
                                    );
                                  })}
                                </tr>
                              )}
                              {referenceColumns.length>0&&<tr><td colSpan={printColumns.length + (isSheetReport ? 0 : 1)} className="border border-gray-300 px-3 py-2 text-[10px] leading-relaxed break-words"><div className="grid grid-cols-2 gap-x-4 gap-y-1">{referenceColumns.map(c=><div key={c.key}><strong>{c.label}: </strong>{formatReportCell(row[c.key],c)||'—'}</div>)}</div></td></tr>}</Fragment>
                            );
                          })}
                          {data.rows.length === 0 && (
                            <tr>
                              <td colSpan={printColumns.length + (isSheetReport ? 0 : 1)} className="py-10 text-center text-gray-400">
                                ไม่มีข้อมูลสำหรับรายงานนี้
                              </td>
                            </tr>
                          )}
                        </tbody>
                        {/* Table Totals Row on the Final Page */}
                        {!isSheetReport && isLastPage && data.rows.length > 0 && (
                          <tfoot>
                            {isProfitReport && data.meta?.grandTotal ? (
                              <tr className="bg-amber-100 font-bold border-t-2 border-gray-500 text-gray-950">
                                {printColumns.map((c, idx) => {
                                  if (idx === 0) return <td key={c.key} className="border border-gray-300">รวมทั้งสิ้น</td>;
                                  if (idx === 1) {
                                    const gt = data.meta!.grandTotal!;
                                    return <td key={c.key} className="border border-gray-300">{isProfitFlat ? `${gt.itemCount} รายการ` : `${gt.groupCount} กลุ่ม (${gt.itemCount} รายการ)`}</td>;
                                  }
                                  if (idx === 2) return <td key={c.key} className="border border-gray-300" />;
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
                                  const hasTotal = totals[c.key] !== undefined;
                                  return (
                                    <td
                                      key={c.key}
                                      className={`border border-gray-300 ${useFitTable ? '' : 'px-3 py-2'} ${hasTotal && isNum ? 'text-right font-mono font-bold text-blue-900' : 'text-left'}`}
                                    >
                                      {hasTotal ? formatReportTotal(totals[c.key], c) : ''}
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

                  {/* Document Footer (Rendered on Last Page) */}
                  {isLastPage && (
                    <div className="mt-4 pt-3 border-t-2 border-gray-800 space-y-3">
                      {isSheetReport && sheetLayout?.footnote && (
                        <div className="text-[10px] text-gray-700 bg-gray-50 border border-gray-200 rounded-lg px-2.5 py-1.5">
                          {sheetLayout.footnote}
                        </div>
                      )}
                      {isProfitReport && data.meta?.profitExpenseSummary && (
                        <div className="text-[10px] text-gray-800 bg-amber-50 border border-amber-300 rounded-lg px-2.5 py-1.5">
                          <b>ข้อมูลจาก App-So:</b> ส่วนต่างราคา Rebate · ค่าใช้จ่ายขาย {Number(data.meta.profitExpenseSummary.totalSellingExpense || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท,
                          บริหาร {Number(data.meta.profitExpenseSummary.totalAdminExpense || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท,
                          อื่นๆ {Number(data.meta.profitExpenseSummary.totalOtherExpense || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท
                          {' '}÷ ตันผลิต {Number(data.meta.profitExpenseSummary.totalProducedTons || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} ตัน
                        </div>
                      )}
                      {/* Terms and Conditions Note */}
                      {resolvedHeader.termsAndConditions && (
                        <div className="text-[10px] text-gray-600 bg-gray-50 border border-gray-200 rounded-lg p-2 leading-relaxed">
                          <span className="font-bold text-gray-700">เงื่อนไขและข้อกำหนด: </span>
                          {resolvedHeader.termsAndConditions}
                        </div>
                      )}

                      {/* Signature Blocks */}
                      {showSignaturesSection && (
                        <div className={`grid ${getGridColsClass(activeSigBoxesCount)} gap-4 text-center text-xs pb-1`}>
                          {showSalesBox && (
                            <div className="border border-black rounded-lg p-2.5 flex flex-col justify-between min-h-[90px] bg-white">
                              <div className="border-b border-dotted border-gray-400 pb-1 flex items-end justify-center min-h-[30px]"></div>
                              <div className="mt-2 flex items-center justify-between text-xs font-semibold px-0.5 w-full text-gray-900">
                                <span className="font-bold shrink-0">(</span>
                                <div className="flex-1 text-center truncate font-bold px-1 mx-0.5 border-b border-dotted border-gray-400 min-h-[16px]"></div>
                                <span className="font-bold shrink-0">)</span>
                              </div>
                              <div className="mt-1 text-center">
                                <div className="text-[11px] font-semibold text-gray-700">{resolvedHeader.signatureSalesLabel}</div>
                                <div className="text-[10px] text-gray-500 mt-0.5">วันที่ ____/____/____</div>
                              </div>
                            </div>
                          )}

                          {showApproverBox && (
                            <div className="border border-black rounded-lg p-2.5 flex flex-col justify-between min-h-[90px] bg-white">
                              <div className="border-b border-dotted border-gray-400 pb-1 flex items-end justify-center min-h-[30px]"></div>
                              <div className="mt-2 flex items-center justify-between text-xs font-semibold px-0.5 w-full text-gray-900">
                                <span className="font-bold shrink-0">(</span>
                                <div className="flex-1 text-center truncate font-bold px-1 mx-0.5 border-b border-dotted border-gray-400 min-h-[16px]"></div>
                                <span className="font-bold shrink-0">)</span>
                              </div>
                              <div className="mt-1 text-center">
                                <div className="text-[11px] font-semibold text-gray-700">{resolvedHeader.signatureApprovedLabel}</div>
                                <div className="text-[10px] text-gray-500 mt-0.5">วันที่ ____/____/____</div>
                              </div>
                            </div>
                          )}

                          {showWarehouseBox && (
                            <div className="border border-black rounded-lg p-2.5 flex flex-col justify-between min-h-[90px] bg-white">
                              <div className="border-b border-dotted border-gray-400 pb-1 flex items-end justify-center min-h-[30px]"></div>
                              <div className="mt-2 flex items-center justify-between text-xs font-semibold px-0.5 w-full text-gray-900">
                                <span className="font-bold shrink-0">(</span>
                                <div className="flex-1 text-center truncate font-bold px-1 mx-0.5 border-b border-dotted border-gray-400 min-h-[16px]"></div>
                                <span className="font-bold shrink-0">)</span>
                              </div>
                              <div className="mt-1 text-center">
                                <div className="text-[11px] font-semibold text-gray-700">{resolvedHeader.signatureWarehouseLabel}</div>
                                <div className="text-[10px] text-gray-500 mt-0.5">วันที่ ____/____/____</div>
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Footer Notice & Page Count Bar */}
                      <div className="flex items-center justify-between text-xs text-gray-700 bg-gray-50 border border-gray-300 rounded-lg px-4 py-2 font-medium">
                        <div>
                          {resolvedHeader.footerNote || `เอกสารนี้ออกโดยระบบอัตโนมัติ WINSpeed-Connect · ${resolvedHeader.companyNameTh}`}
                        </div>
                        <div>
                          {resolvedHeader.showPageNumber ? pageNumberStr : ''}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Non-last page bottom bar */}
                  {data.isoStamp && <div className="mt-auto pt-3 flex justify-end text-[10px] text-black" data-testid="report-iso-stamp">
                    {data.isoStamp.code} Rev.{data.isoStamp.revision}{data.isoStamp.effectiveDate ? ` (${formatThaiDate(data.isoStamp.effectiveDate)})` : ''}
                  </div>}
                  {!isLastPage && resolvedHeader.showPageNumber && (
                    <div className="mt-4 pt-2 border-t border-gray-200 flex justify-end text-xs text-gray-500 font-mono">
                      {pageNumberStr} (ต่อหน้าถัดไป)
                    </div>
                  )}

                </div>
              </div>
            );
          })}
          {appendix.map((rows,index)=><div key={'budget-appendix-'+index} className="report-page-container mx-auto" style={{maxWidth:`${pageWidth}mm`}}><div className="report-page bg-white border rounded-xl p-8 shadow-sm min-h-[700px] flex flex-col" data-testid="budget-project-appendix">
            <header className="border-b border-black pb-3 mb-4"><h2 className="font-bold">{resolvedHeader.companyNameTh}</h2><p>{data.title}</p><p className="text-xs">รายละเอียดโครงการและผู้มีส่วนร่วม · เอกสารแนบคำขออนุมัติ</p></header>
            <table className="w-full text-xs border-collapse table-fixed"><tbody>{rows.map((r,i)=><tr key={i}><th className="border p-2 text-left align-top w-1/4 font-semibold">{r.label}</th><td className="border p-2 align-top" style={{overflowWrap:'anywhere'}}>{r.value}</td></tr>)}</tbody></table>
            <footer className="mt-auto pt-4 text-[10px] flex justify-between"><span>{resolvedHeader.showPageNumber?`หน้า ${pages.length+index+1} / ${totalPages}`:''}</span>{data.isoStamp&&<span data-testid="report-iso-stamp">{data.isoStamp.code} Rev.{data.isoStamp.revision}{data.isoStamp.effectiveDate?` (${formatThaiDate(data.isoStamp.effectiveDate)})`:''}</span>}</footer>
          </div></div>)}
        </div>

      </div>
    </div>,
    document.body
  );
}
