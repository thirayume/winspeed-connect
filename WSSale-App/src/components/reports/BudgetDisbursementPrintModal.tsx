import { useMemo, useState } from 'react';
import { Printer, X } from 'lucide-react';
import { formatReportNumber, formatThaiMoney } from '../../utils/budgetPlan';
import type { DisbursementMatrixModel } from '../../utils/budgetDisbursement';
import { useDocumentIsoStamp } from '../../utils/isoStamp';
import {
  buildKanitFontFaceCss,
  ECO_BW_PALETTE,
  escapeHtml,
  insertThaiWbrHtml,
  KANIT_FONT_FAMILY,
} from '../../utils/printTypography';

type DisbursementColumn = DisbursementMatrixModel['columns'][number];

interface BudgetDisbursementPrintModalProps {
  model: DisbursementMatrixModel;
  onClose: () => void;
}

const MAX_DATA_COLS_PER_BAND = 8;

function cssString(value: string): string {
  return JSON.stringify(String(value ?? '').replace(/[\r\n]+/g, ' '));
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  if (arr.length === 0) return [[]];
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

function renderMatrixBandHtml(
  model: DisbursementMatrixModel,
  cols: DisbursementColumn[],
  bandIdx: number,
  bandCount: number,
  blankRowsCount: number,
  fontPt: number,
  isoStampLabel?: string,
): string {
  const colSetLabel = bandCount > 1 ? ` (ชุดคอลัมน์ ${bandIdx + 1}/${bandCount})` : '';

  const labelPct = cols.length >= 7 ? 17 : 20;
  const totalPct = cols.length >= 7 ? 8.5 : 10;
  const remarkPct = cols.length >= 7 ? 10 : 12;
  const eachColPct =
    cols.length > 0 ? ((100 - labelPct - totalPct - remarkPct) / cols.length).toFixed(2) : '0';

  const colgroupHtml = `
    <colgroup>
      <col style="width: ${labelPct}%;" />
      <col style="width: ${totalPct}%;" />
      ${cols.map(() => `<col style="width: ${eachColPct}%;" />`).join('')}
      <col style="width: ${remarkPct}%;" />
    </colgroup>`;

  const colHeaders = cols
    .map(
      c =>
        `<th class="col-num wrap ${c.isOther ? 'highlight-cell' : ''}">${insertThaiWbrHtml(c.label)}${
          c.subLabel ? `<div class="sub">${insertThaiWbrHtml(c.subLabel)}</div>` : ''
        }</th>`,
    )
    .join('');

  const bodyRowsParts: string[] = [];
  for (const m of model.months) {
    bodyRowsParts.push(`
      <tr class="month-row">
        <td class="col-label bold wrap">${insertThaiWbrHtml(m.monthLabel)}</td>
        <td class="col-num">-</td>
        ${cols.map(() => `<td class="col-num">-</td>`).join('')}
        <td class="col-remark"></td>
      </tr>`);
    for (const r of m.rows) {
      const cells = cols
        .map(c => {
          const val = r.amountsByCol[c.key] || 0;
          const qty = r.qtyByCol?.[c.key] || 0;
          return `<td class="col-num">${
            val > 0
              ? `${formatThaiMoney(val)}${qty > 0 ? `<div class="sub">(${formatReportNumber(qty)} ใบ)</div>` : ''}`
              : '-'
          }</td>`;
        })
        .join('');
      bodyRowsParts.push(`
        <tr class="tx-row">
          <td class="col-label wrap">${insertThaiWbrHtml(r.description)}</td>
          <td class="col-num">${r.totalAmount > 0 ? formatThaiMoney(r.totalAmount) : ''}</td>
          ${cells}
          <td class="col-remark wrap">${insertThaiWbrHtml(r.remark)}</td>
        </tr>`);
    }
  }

  const blankRowsHtml = Array.from(
    { length: Math.max(0, blankRowsCount) },
    () => `
      <tr class="blank-row">
        <td class="col-label">&nbsp;</td>
        <td class="col-num"></td>
        ${cols.map(() => `<td class="col-num"></td>`).join('')}
        <td class="col-remark"></td>
      </tr>`,
  ).join('');

  const summaryRowsHtml = `
    <tr class="summary-spent">
      <td class="col-label" style="text-align:center;">รวมค่าใช้จ่าย</td>
      <td class="col-num">${formatThaiMoney(model.totalSpent)}</td>
      ${cols.map(c => `<td class="col-num">${formatThaiMoney(model.spentByCol[c.key] || 0)}</td>`).join('')}
      <td class="col-remark"></td>
    </tr>
    <tr class="summary-remain">
      <td class="col-label" style="text-align:center;">สุทธิคงเหลืองบประมาณ</td>
      <td class="col-num ${model.totalRemaining < 0 ? 'neg' : ''}">${formatThaiMoney(model.totalRemaining)}</td>
      ${cols
        .map(c => {
          const rem = model.remainingByCol[c.key];
          if (rem == null) return `<td class="col-num">-</td>`;
          return `<td class="col-num ${rem < 0 ? 'neg' : ''}">${formatThaiMoney(rem)}</td>`;
        })
        .join('')}
      <td class="col-remark"></td>
    </tr>`;

  return `
    <section class="band${bandIdx > 0 ? ' band-break' : ''}">
      <div class="top-bar">
        <div class="page-left"></div>
        <div class="title-center">${insertThaiWbrHtml(model.title)}</div>
        <div class="badge-right">${insertThaiWbrHtml(model.badgeText)}</div>
      </div>
      <table style="font-size: ${fontPt}pt;">
        ${colgroupHtml}
        <thead>
          <tr>
            <th rowspan="2" class="col-label" style="text-align:center;">รายการ</th>
            <th colspan="${1 + cols.length}" class="highlight-cell wrap" style="text-align:center;">
              ${insertThaiWbrHtml(model.groupHeader)}${escapeHtml(colSetLabel)}
            </th>
            <th rowspan="2" class="col-remark">หมายเหตุ</th>
          </tr>
          <tr>
            <th class="col-total">รวม</th>
            ${colHeaders}
          </tr>
          <tr class="baseline-row">
            <td class="col-label highlight-cell wrap">${insertThaiWbrHtml(model.budgetRowLabel)}</td>
            <td class="col-num bold">${formatThaiMoney(model.totalBudget)}</td>
            ${cols
              .map(
                c =>
                  `<td class="col-num">${c.hasColumnBudget ? formatThaiMoney(c.budget) : '-'}</td>`,
              )
              .join('')}
            <td class="col-remark"></td>
          </tr>
        </thead>
        <tbody>
          ${bodyRowsParts.join('')}
          ${blankRowsHtml}
        </tbody>
        <tfoot>
          ${summaryRowsHtml}
        </tfoot>
      </table>
      <div class="footnote">${insertThaiWbrHtml(model.footnote)}</div>
      ${isoStampLabel ? `<div class="iso-stamp" data-testid="doc-iso-stamp">${escapeHtml(isoStampLabel)}</div>` : ''}
    </section>`;
}

function buildPrintableHtml(
  model: DisbursementMatrixModel,
  blankRowsCount: number,
  isoStampLabel: string | undefined,
  origin: string,
): string {
  // Uniform 10pt Kanit normal across standard and wide banded tables
  const fontPt = 10;
  const colChunks = chunkArray(model.columns, MAX_DATA_COLS_PER_BAND);
  const bandCount = colChunks.length;

  const bandsHtml = colChunks
    .map((cols, idx) =>
      renderMatrixBandHtml(model, cols, idx, bandCount, blankRowsCount, fontPt, isoStampLabel),
    )
    .join('');

  const bottomRightPrefix = isoStampLabel ? `${isoStampLabel}  ·  หน้า ` : 'หน้า ';

  return `<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(model.title)}</title>
<style>
  ${buildKanitFontFaceCss(origin)}
  @page {
    size: A4 landscape;
    margin: 6mm 6mm 11mm 6mm;
    @bottom-left {
      content: ${cssString(model.title)};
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
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    font-family: ${KANIT_FONT_FAMILY};
    font-weight: 400;
    color: ${ECO_BW_PALETTE.textPrimary};
    background: #ffffff;
    font-size: ${fontPt}pt;
    line-height: 1.28;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .band-break {
    break-before: page;
    page-break-before: always;
  }
  .top-bar {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    margin-bottom: 6px;
    padding-bottom: 3px;
    border-bottom: 2px solid ${ECO_BW_PALETTE.borderStrong};
  }
  .page-left {
    min-width: 70px;
  }
  .title-center {
    flex: 1;
    text-align: center;
    font-size: 13pt;
    font-weight: 700;
    color: ${ECO_BW_PALETTE.textPrimary};
  }
  .badge-right {
    font-size: 10.5pt;
    font-weight: 700;
    color: ${ECO_BW_PALETTE.textPrimary};
    white-space: nowrap;
    margin-left: 12px;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
    font-size: ${fontPt}pt;
  }
  thead {
    display: table-header-group;
  }
  tfoot {
    display: table-row-group;
  }
  tbody tr, tfoot tr {
    break-inside: avoid;
    page-break-inside: avoid;
  }
  tr.month-row {
    break-after: avoid;
    page-break-after: avoid;
  }
  th, td {
    border: 1px solid ${ECO_BW_PALETTE.border};
    padding: 3px 4px;
    vertical-align: top;
  }
  thead th {
    background: ${ECO_BW_PALETTE.primaryHeaderBg};
    color: ${ECO_BW_PALETTE.textPrimary};
    font-weight: 700;
    text-align: center;
    font-size: ${fontPt}pt;
  }
  .highlight-cell {
    background: ${ECO_BW_PALETTE.highlightBg} !important;
    color: ${ECO_BW_PALETTE.textPrimary};
    font-weight: 700;
  }
  .wrap {
    word-break: normal;
    overflow-wrap: break-word;
    line-break: strict;
    white-space: normal;
  }
  .col-label {
    text-align: left;
  }
  .col-num {
    text-align: right;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .col-total {
    text-align: right;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .col-remark {
    text-align: center;
    font-size: ${fontPt}pt;
  }
  .bold { font-weight: 700; }
  .sub {
    font-size: 9pt;
    color: ${ECO_BW_PALETTE.textSecondary};
    font-weight: 400;
  }
  .baseline-row td {
    background: ${ECO_BW_PALETTE.highlightBg};
    font-weight: 700;
    border-bottom: 1.5px solid ${ECO_BW_PALETTE.borderStrong};
  }
  .month-row td {
    background: ${ECO_BW_PALETTE.subHeaderBg};
    font-weight: 700;
  }
  .blank-row td {
    height: 22px;
  }
  .summary-spent td {
    font-weight: 700;
    background: ${ECO_BW_PALETTE.subtotalBg};
    border-top: 1px solid ${ECO_BW_PALETTE.border};
  }
  .summary-spent .col-num {
    text-decoration: underline;
  }
  .summary-remain td {
    font-weight: 700;
    background: ${ECO_BW_PALETTE.grandTotalBg};
    color: ${ECO_BW_PALETTE.textPrimary};
    border-top: 1.5px solid ${ECO_BW_PALETTE.borderStrong};
    border-bottom: 3px double ${ECO_BW_PALETTE.borderStrong};
  }
  .summary-remain .col-num {
    text-decoration-line: underline;
    text-decoration-style: double;
  }
  .neg {
    font-weight: 700;
    font-style: italic;
  }
  .footnote {
    margin-top: 6px;
    font-size: 9pt;
    font-weight: 600;
    color: ${ECO_BW_PALETTE.textSecondary};
    word-break: normal;
    overflow-wrap: break-word;
    line-break: strict;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .iso-stamp {
    margin-top: 6px;
    text-align: right;
    font-size: 8.5pt;
    color: ${ECO_BW_PALETTE.textSecondary};
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  @media print {
    .iso-stamp {
      display: none;
    }
  }
</style>
</head>
<body>
  ${bandsHtml}
</body>
</html>`;
}

export function BudgetDisbursementPrintModal({ model, onClose }: BudgetDisbursementPrintModalProps) {
  const isoStampLabel = useDocumentIsoStamp('budget-disbursement');
  const [blankRowsCount, setBlankRowsCount] = useState(3);

  const html = useMemo(
    () =>
      buildPrintableHtml(
        model,
        blankRowsCount,
        isoStampLabel,
        typeof window !== 'undefined' ? window.location.origin : '',
      ),
    [model, blankRowsCount, isoStampLabel],
  );

  const handlePrint = () => {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);
    const doc = iframe.contentDocument || iframe.contentWindow?.document;
    const win = iframe.contentWindow;
    if (!doc || !win) {
      iframe.remove();
      return;
    }
    doc.open();
    doc.write(html);
    doc.close();

    let printed = false;
    const triggerPrint = () => {
      if (printed) return;
      printed = true;
      win.focus();
      win.print();
      window.setTimeout(() => iframe.remove(), 1500);
    };

    const ready = win.document.fonts?.ready;
    if (ready && typeof ready.then === 'function') {
      Promise.resolve(ready).finally(() => window.setTimeout(triggerPrint, 60));
      window.setTimeout(triggerPrint, 1800);
    } else {
      window.setTimeout(triggerPrint, 300);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-3 sm:p-5">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-6xl h-[92vh] flex flex-col overflow-hidden">
        <div className="px-4 py-3 border-b bg-slate-50 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="font-bold text-sm text-slate-900">
              ตัวอย่างก่อนพิมพ์ · รายงานตัดคุมงบ/ตัดใช้ (A4 แนวนอน ขาว-ดำประหยัดหมึก)
            </h4>
            <p className="text-[11px] text-slate-600">
              ไหลต่อเนื่องเต็มหน้าอัตโนมัติ แสดงหัวตารางและแถวงบตั้งต้นซ้ำทุกหน้า และแบ่งชุดคอลัมน์เมื่อมีหลายหมวด
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs text-slate-700 flex items-center gap-1.5">
              แถวว่างเผื่อเขียนเพิ่ม:
              <select
                value={blankRowsCount}
                onChange={e => setBlankRowsCount(Number(e.target.value))}
                className="rounded border border-slate-300 px-2 py-1 text-xs bg-white"
              >
                {[0, 2, 3, 5, 8].map(n => (
                  <option key={n} value={n}>
                    {n} แถว
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={handlePrint}
              className="px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold inline-flex items-center gap-1.5"
            >
              <Printer size={14} /> พิมพ์ / บันทึก PDF
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-600 hover:bg-slate-200"
              aria-label="ปิดหน้าต่าง"
            >
              <X size={18} />
            </button>
          </div>
        </div>
        <div className="flex-1 bg-slate-200 p-3 overflow-auto">
          <iframe
            title="รายงานตัดคุมงบ"
            srcDoc={html}
            className="w-full h-full min-h-[580px] bg-white rounded-lg shadow border"
          />
        </div>
      </div>
    </div>
  );
}
