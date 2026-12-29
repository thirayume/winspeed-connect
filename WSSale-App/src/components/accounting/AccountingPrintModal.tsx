import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Printer } from 'lucide-react';
import { formatThaiDate } from '../../utils/date';
import { formatNumber, formatQty } from '../../utils/number';
import { useDocumentIsoStamp } from '../../utils/isoStamp';
import {
  ECO_BW_PALETTE,
  KANIT_FONT_FAMILY,
  type PrintSignatoryItem,
} from '../../utils/printTypography';
import { ReportSignatoryBoxes } from '../reports/ReportSignatoryBoxes';
import { ThaiWrapText } from '../reports/ThaiWrapText';
import { computePageRowCounts } from '../reports/useReportPagination';
import type { ShippedRow } from '../../types';

interface Props {
  startDate: string;
  endDate: string;
  rows: ShippedRow[];
  onClose: () => void;
}

const PRINTABLE_HEIGHT_MM = 191.5; // A4 landscape 210mm - 6mm top - 11mm bottom - 1.5mm safety
const DEFAULT_ROWS_PER_PAGE = 22;

const ACCOUNTING_SIGNATORIES: PrintSignatoryItem[] = [
  { name: '', title: 'ผู้จัดทำรายงาน', showDate: true },
  { name: '', title: 'ผู้ตรวจสอบฝ่ายบัญชี', showDate: true },
  { name: '', title: 'ผู้จัดการฝ่ายบัญชีและการเงิน', showDate: true },
];

function cssString(value: string): string {
  return JSON.stringify(String(value ?? '').replace(/[\r\n]+/g, ' '));
}

function buildInitialCounts(rowCount: number, defaultLimit = DEFAULT_ROWS_PER_PAGE): number[] {
  if (rowCount <= 0) return [0];
  const counts: number[] = [];
  for (let remaining = rowCount; remaining > 0; remaining -= defaultLimit) {
    counts.push(Math.min(defaultLimit, remaining));
  }
  return counts;
}

function sameCounts(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function outerHeightPx(el: HTMLElement | null): number {
  if (!el) return 0;
  const css = getComputedStyle(el);
  const px = (v: string) => parseFloat(v) || 0;
  return el.offsetHeight + px(css.marginTop) + px(css.marginBottom);
}

export function AccountingPrintModal({ startDate, endDate, rows, onClose }: Props) {
  const isoStampLabel = useDocumentIsoStamp('accounting-summary-print');
  const containerRef = useRef<HTMLDivElement>(null);
  const fontsReadyRef = useRef(false);
  const passStateRef = useRef<{ key: string; passes: number; seen: Set<string> }>({
    key: '',
    passes: 0,
    seen: new Set(),
  });

  const [layout, setLayout] = useState<{ rows: ShippedRow[]; counts: number[] }>(() => ({
    rows,
    counts: buildInitialCounts(rows.length),
  }));

  const rowCounts = useMemo(() => {
    if (layout.rows !== rows) return buildInitialCounts(rows.length);
    if (rows.length === 0) return [0];
    const sum = layout.counts.reduce((acc, c) => acc + c, 0);
    return sum === rows.length ? layout.counts : buildInitialCounts(rows.length);
  }, [layout, rows]);

  const pages = useMemo(() => {
    if (rows.length === 0) return [{ items: [] as ShippedRow[], startIndex: 0 }];
    const result: Array<{ items: ShippedRow[]; startIndex: number }> = [];
    let offset = 0;
    for (const count of rowCounts) {
      if (count <= 0) continue;
      result.push({ items: rows.slice(offset, offset + count), startIndex: offset });
      offset += count;
    }
    return result.length ? result : [{ items: [], startIndex: 0 }];
  }, [rows, rowCounts]);

  const measure = useCallback(() => {
    const area = containerRef.current;
    if (!area || rows.length === 0) return;

    const pageEls = Array.from(area.querySelectorAll<HTMLElement>('.accounting-page'));
    if (pageEls.length === 0) return;

    const cycleKey = `${rows.length}:${fontsReadyRef.current ? 'f1' : 'f0'}`;
    if (passStateRef.current.key !== cycleKey || layout.rows !== rows) {
      passStateRef.current = {
        key: cycleKey,
        passes: 0,
        seen: new Set([rowCounts.join(',')]),
      };
    }
    if (passStateRef.current.passes >= 6) return;

    const printablePx = Math.floor(PRINTABLE_HEIGHT_MM * (96 / 25.4)) - 4;
    const firstPage = pageEls[0];
    const lastPage = pageEls[pageEls.length - 1];
    const secondPage = pageEls.length > 1 ? pageEls[1] : null;

    const page1HeaderPx = outerHeightPx(firstPage.querySelector<HTMLElement>('[data-acct-header="true"]'));
    const page2HeaderEl = secondPage?.querySelector<HTMLElement>('[data-acct-header="true"]') ?? null;
    const page2HeaderPx = page2HeaderEl ? outerHeightPx(page2HeaderEl) : Math.min(page1HeaderPx, 28);

    const firstTable = firstPage.querySelector<HTMLTableElement>('table.accounting-print-table');
    const theadPx = firstTable?.tHead ? firstTable.tHead.offsetHeight : 0;

    const lastTable = lastPage.querySelector<HTMLTableElement>('table.accounting-print-table');
    const tfootPx = lastTable?.tFoot ? lastTable.tFoot.offsetHeight : 0;
    const footerPx = outerHeightPx(lastPage.querySelector<HTMLElement>('[data-acct-footer="true"]'));

    const page1BudgetPx = Math.max(60, printablePx - page1HeaderPx - theadPx);
    const nextPageBudgetPx = Math.max(60, printablePx - page2HeaderPx - theadPx);
    const lastPageFooterPx = Math.max(0, tfootPx + footerPx);

    const measuredRows: Array<{ heightPx: number }> = [];
    for (const pageEl of pageEls) {
      const trs = Array.from(pageEl.querySelectorAll<HTMLElement>('tr[data-acct-row-index]'));
      for (const tr of trs) {
        measuredRows.push({ heightPx: Math.max(1, tr.offsetHeight) });
      }
    }
    if (measuredRows.length !== rows.length) return;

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
    setLayout({ rows, counts: nextCounts });
  }, [rows, layout.rows, rowCounts]);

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
    window.addEventListener('beforeprint', remeasure);
    return () => {
      active = false;
      window.removeEventListener('beforeprint', remeasure);
    };
  }, [measure]);

  const handlePrint = () => {
    window.print();
  };

  const totalTons = rows.reduce((s, r) => s + (Number(r.TotalTon) || 0), 0);
  const totalScaleKg = rows.reduce((s, r) => s + (Number(r.WeightNet) || 0), 0);
  const uniqueTrips = new Set(rows.map(r => r.TripCode || r.TripId).filter(Boolean)).size;

  const bottomRightPrefix = isoStampLabel ? `${isoStampLabel}  ·  หน้า ` : 'หน้า ';
  const printedAtLabel = useMemo(() => formatThaiDate(new Date(), true), []);

  const printStyles = `
    @page {
      size: A4 landscape;
      margin: 6mm 6mm 11mm 6mm;
      @bottom-left {
        content: ${cssString('รายงานสรุปการจ่ายสินค้าและการออกเอกสารบัญชี')};
        font-family: ${KANIT_FONT_FAMILY};
        font-size: 8.5pt;
        color: ${ECO_BW_PALETTE.textSecondary};
      }
      @bottom-right {
        content: ${cssString(bottomRightPrefix)} counter(page) " / " counter(pages);
        font-family: ${KANIT_FONT_FAMILY};
        font-size: 8.5pt;
        color: ${ECO_BW_PALETTE.textSecondary};
      }
    }
    .accounting-print-body {
      font-family: ${KANIT_FONT_FAMILY};
      font-weight: 400;
      color: ${ECO_BW_PALETTE.textPrimary};
      font-size: 10pt;
      line-height: 1.28;
    }
    .accounting-page {
      width: 285mm;
      min-height: ${PRINTABLE_HEIGHT_MM}mm;
      margin: 0 auto 14px;
      padding: 0;
      background: #ffffff;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      box-sizing: border-box;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.08);
      break-after: page;
      page-break-after: always;
    }
    .accounting-page:last-child {
      margin-bottom: 0;
      break-after: auto;
      page-break-after: auto;
    }
    .accounting-page-body {
      flex: 1 0 auto;
    }
    .accounting-print-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 10pt;
      line-height: 1.25;
      color: ${ECO_BW_PALETTE.textPrimary};
    }
    .accounting-print-table thead {
      display: table-header-group;
    }
    .accounting-print-table tfoot {
      display: table-row-group;
    }
    .accounting-print-table tr {
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .accounting-print-table th,
    .accounting-print-table td {
      border: 1px solid ${ECO_BW_PALETTE.border};
      padding: 3px 4px;
      vertical-align: top;
    }
    .accounting-print-table thead th {
      background: ${ECO_BW_PALETTE.primaryHeaderBg};
      color: ${ECO_BW_PALETTE.textPrimary};
      font-weight: 700;
      border-color: ${ECO_BW_PALETTE.border};
    }
    .accounting-print-table tbody tr:nth-child(even) td {
      background: ${ECO_BW_PALETTE.zebraBg};
    }
    .accounting-print-table tfoot td {
      background: ${ECO_BW_PALETTE.grandTotalBg};
      color: ${ECO_BW_PALETTE.textPrimary};
      font-weight: 700;
      border-top: 1.5px solid ${ECO_BW_PALETTE.borderStrong};
      border-bottom: 3px double ${ECO_BW_PALETTE.borderStrong};
    }
    .accounting-text-cell {
      word-break: normal;
      overflow-wrap: break-word;
      line-break: strict;
    }
    .accounting-footer-pin {
      margin-top: auto;
      padding-top: 10px;
      background: #ffffff;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    @media print {
      body {
        background: #ffffff !important;
      }
      body > *:not(.accounting-print-portal) {
        display: none !important;
      }
      .accounting-print-portal {
        position: static !important;
        inset: auto !important;
        display: block !important;
        background: #ffffff !important;
        backdrop-filter: none !important;
        -webkit-backdrop-filter: none !important;
        padding: 0 !important;
      }
      .accounting-print-card {
        width: 100% !important;
        max-width: none !important;
        height: auto !important;
        max-height: none !important;
        box-shadow: none !important;
        border-radius: 0 !important;
        overflow: visible !important;
        border: none !important;
        background: #ffffff !important;
      }
      .accounting-print-body {
        padding: 0 !important;
        overflow: visible !important;
        background: #ffffff !important;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }
      .accounting-page {
        width: 100% !important;
        min-height: ${PRINTABLE_HEIGHT_MM}mm !important;
        margin: 0 !important;
        padding: 0 !important;
        box-shadow: none !important;
        background: #ffffff !important;
      }
      .accounting-footer-pin {
        background: #ffffff !important;
      }
    }
  `;

  const modalContent = (
    <div className="accounting-print-portal fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-2 sm:p-6 print:backdrop-blur-none print:bg-white">
      <style>{printStyles}</style>
      <div className="accounting-print-card bg-white rounded-2xl w-[98vw] max-w-6xl h-[94vh] shadow-2xl flex flex-col overflow-hidden">
        {/* Modal Controls (Hidden in Print) */}
        <div className="px-6 py-3 bg-gray-100 border-b border-gray-200 flex items-center justify-between shrink-0 print:hidden">
          <div className="text-xs font-semibold text-gray-800">
            พิมพ์รายงานสรุปบัญชีและการจ่ายสินค้า ({rows.length} รายการ · {pages.length} หน้า)
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={handlePrint}
              className="px-4 py-1.5 bg-slate-800 hover:bg-slate-900 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 shadow-xs transition"
            >
              <Printer size={15} /> สั่งพิมพ์ (Print)
            </button>
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg text-gray-600 hover:bg-gray-200 transition"
              aria-label="ปิดหน้าต่าง"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Printable Document Body */}
        <div
          ref={containerRef}
          className="accounting-print-body flex-1 overflow-auto p-4 bg-slate-200/70"
        >
          {pages.map((page, pageIdx) => {
            const isFirst = pageIdx === 0;
            const isLast = pageIdx === pages.length - 1;

            return (
              <section key={pageIdx} className="accounting-page">
                <div className="accounting-page-body">
                  {isFirst ? (
                    <div
                      data-acct-header="true"
                      className="pb-2 mb-2.5 space-y-1.5"
                      style={{ borderBottom: `2px solid ${ECO_BW_PALETTE.borderStrong}` }}
                    >
                      <div className="flex items-baseline justify-between gap-3 flex-wrap">
                        <div className="min-w-0 accounting-text-cell">
                          <h1
                            className="font-bold leading-tight inline"
                            style={{ fontSize: '14pt', color: ECO_BW_PALETTE.textPrimary }}
                          >
                            <ThaiWrapText text="บริษัท เวิลด์เฟอร์ติไลเซอร์ จำกัด" />
                          </h1>
                          <span className="mx-1.5" style={{ color: ECO_BW_PALETTE.border }}>
                            ·
                          </span>
                          <h2
                            className="font-semibold leading-tight inline"
                            style={{ fontSize: '12pt', color: ECO_BW_PALETTE.textPrimary }}
                          >
                            <ThaiWrapText text="รายงานสรุปการจ่ายสินค้าและการออกเอกสารบัญชี (Accounting & Dispatch Summary)" />
                          </h2>
                        </div>
                        <p
                          className="whitespace-nowrap shrink-0"
                          style={{ fontSize: '10pt', color: ECO_BW_PALETTE.textSecondary }}
                        >
                          ช่วงวันที่: <span className="font-semibold">{formatThaiDate(startDate)}</span>–
                          <span className="font-semibold">{formatThaiDate(endDate)}</span> · พิมพ์:{' '}
                          {printedAtLabel}
                        </p>
                      </div>
                      <div
                        className="grid grid-cols-4 gap-x-6 gap-y-1 px-3 py-1.5 leading-tight"
                        style={{
                          fontSize: '10pt',
                          backgroundColor: ECO_BW_PALETTE.subHeaderBg,
                          border: `1px solid ${ECO_BW_PALETTE.border}`,
                        }}
                      >
                        <div className="flex items-baseline justify-between gap-2">
                          <span style={{ color: ECO_BW_PALETTE.textSecondary }}>จำนวนบิล</span>
                          <span
                            className="font-bold tabular-nums"
                            style={{ fontSize: '10.5pt', color: ECO_BW_PALETTE.textPrimary }}
                          >
                            {rows.length} บิล
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between gap-2">
                          <span style={{ color: ECO_BW_PALETTE.textSecondary }}>Sale Trip</span>
                          <span
                            className="font-bold tabular-nums"
                            style={{ fontSize: '10.5pt', color: ECO_BW_PALETTE.textPrimary }}
                          >
                            {uniqueTrips} เที่ยว
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between gap-2">
                          <span style={{ color: ECO_BW_PALETTE.textSecondary }}>ยอดจอง (ตัน)</span>
                          <span
                            className="font-bold tabular-nums"
                            style={{ fontSize: '10.5pt', color: ECO_BW_PALETTE.textPrimary }}
                          >
                            {formatQty(totalTons, 2)} ตัน
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between gap-2">
                          <span style={{ color: ECO_BW_PALETTE.textSecondary }}>ชั่งสุทธิโรงงาน</span>
                          <span
                            className="font-bold tabular-nums"
                            style={{ fontSize: '10.5pt', color: ECO_BW_PALETTE.textPrimary }}
                          >
                            {formatQty(totalScaleKg / 1000, 2)} ตัน
                          </span>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div
                      data-acct-header="true"
                      className="flex items-baseline justify-between gap-3 pb-1 mb-2"
                      style={{
                        fontSize: '9.5pt',
                        color: ECO_BW_PALETTE.textSecondary,
                        borderBottom: `1px solid ${ECO_BW_PALETTE.borderStrong}`,
                      }}
                    >
                      <span className="font-semibold" style={{ color: ECO_BW_PALETTE.textPrimary }}>
                        บริษัท เวิลด์เฟอร์ติไลเซอร์ จำกัด · รายงานสรุปการจ่ายสินค้าและการออกเอกสารบัญชี (ต่อ)
                      </span>
                      <span className="whitespace-nowrap">
                        {formatThaiDate(startDate)}–{formatThaiDate(endDate)}
                      </span>
                    </div>
                  )}

                  <table className="accounting-print-table text-left">
                    <thead>
                      <tr>
                        <th className="text-center whitespace-nowrap" style={{ width: '3%' }}>#</th>
                        <th className="whitespace-nowrap">วันที่</th>
                        <th className="whitespace-nowrap">Sale Trip</th>
                        <th className="whitespace-nowrap">ทะเบียนรถ</th>
                        <th style={{ width: '17%' }}>ลูกค้า</th>
                        <th className="whitespace-nowrap">เลขที่บิล (103)</th>
                        <th className="text-right whitespace-nowrap">ตัน</th>
                        <th className="text-center whitespace-nowrap">ใบชั่ง (WGHD)</th>
                        <th className="text-right whitespace-nowrap">ชั่งสุทธิ (กก.)</th>
                        <th className="whitespace-nowrap">ใบสั่งขาย (104)</th>
                        <th className="whitespace-nowrap">ใบขน (116)</th>
                        <th className="whitespace-nowrap">ใบส่งของ (107)</th>
                        <th className="text-center whitespace-nowrap">สถานะ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {page.items.map((r, idx) => {
                        const rowNum = page.startIndex + idx;
                        return (
                          <tr key={r.Id || rowNum} data-acct-row-index={rowNum}>
                            <td
                              className="text-center tabular-nums whitespace-nowrap"
                              style={{ color: ECO_BW_PALETTE.textSecondary }}
                            >
                              {rowNum + 1}
                            </td>
                            <td className="whitespace-nowrap">{formatThaiDate(r.DocuDate)}</td>
                            <td className="font-mono font-semibold whitespace-nowrap">{r.TripCode || '-'}</td>
                            <td className="whitespace-nowrap">{r.TruckPlate || r.TripPlate || '-'}</td>
                            <td className="accounting-text-cell">
                              <ThaiWrapText text={r.CustName} />
                            </td>
                            <td className="font-mono font-semibold whitespace-nowrap">{r.WfRef}</td>
                            <td className="text-right tabular-nums font-semibold whitespace-nowrap">
                              {formatQty(r.TotalTon, 2)}
                            </td>
                            <td className="text-center font-mono whitespace-nowrap">{r.MoveBill || '-'}</td>
                            <td className="text-right tabular-nums whitespace-nowrap">
                              {r.WeightNet ? formatNumber(r.WeightNet, 0) : '-'}
                            </td>
                            <td className="font-mono whitespace-nowrap">{r.Delivery104No || '-'}</td>
                            <td className="font-mono whitespace-nowrap">{r.Slip116No || '-'}</td>
                            <td className="font-mono whitespace-nowrap">
                              {r.Invoice107No ? (
                                <span
                                  className={
                                    r.Invoice107No.startsWith('J') ? 'font-bold underline' : 'font-semibold'
                                  }
                                >
                                  {r.Invoice107No}
                                </span>
                              ) : (
                                '-'
                              )}
                            </td>
                            <td className="text-center whitespace-nowrap">
                              {r.DocuStatus === 'Y' ? 'ปิดงาน' : r.DocuStatus === 'C' ? 'ยกเลิก' : 'ส่งของ'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    {isLast && (
                      <tfoot>
                        <tr>
                          <td colSpan={6} className="text-right">ยอดรวมทั้งหมด</td>
                          <td className="text-right tabular-nums whitespace-nowrap">
                            {formatQty(totalTons, 2)}
                          </td>
                          <td></td>
                          <td className="text-right tabular-nums whitespace-nowrap">
                            {totalScaleKg ? formatNumber(totalScaleKg, 0) : '-'}
                          </td>
                          <td colSpan={4}></td>
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>

                {isLast && (
                  <div data-acct-footer="true" className="accounting-footer-pin">
                    <ReportSignatoryBoxes items={ACCOUNTING_SIGNATORIES} />
                    {isoStampLabel && (
                      <div
                        data-testid="doc-iso-stamp"
                        className="mt-2 text-right font-mono print:hidden"
                        style={{ fontSize: '8.5pt', color: ECO_BW_PALETTE.textSecondary }}
                      >
                        {isoStampLabel}
                      </div>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
