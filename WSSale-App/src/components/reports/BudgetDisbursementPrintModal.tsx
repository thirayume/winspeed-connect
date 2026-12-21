import { useMemo, useState } from 'react';
import { Printer, X } from 'lucide-react';
import { formatReportNumber, formatThaiMoney } from '../../utils/budgetPlan';
import type { DisbursementMatrixModel } from '../../utils/budgetDisbursement';
import { useDocumentIsoStamp } from '../../utils/isoStamp';

type DisbursementColumn = DisbursementMatrixModel['columns'][number];

interface BudgetDisbursementPrintModalProps {
  model: DisbursementMatrixModel;
  onClose: () => void;
}

function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const MAX_COLS_PER_PAGE = 9;
const MAX_ROWS_PER_PAGE = 17;

type BodyRowItem =
  | { kind: 'month'; monthLabel: string }
  | {
      kind: 'tx';
      description: string;
      totalAmount: number;
      amountsByCol: Record<string, number>;
      qtyByCol?: Record<string, number>;
      remark: string;
    };

function chunkArray<T>(arr: T[], size: number): T[][] {
  if (arr.length === 0) return [[]];
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

function paginateBodyRows(rows: BodyRowItem[], blankRowsCount: number): { rows: BodyRowItem[]; includeSummary: boolean }[] {
  if (rows.length === 0) {
    return [{ rows: [], includeSummary: true }];
  }
  const rowPages: { rows: BodyRowItem[]; includeSummary: boolean }[] = [];
  let cursor = 0;
  while (cursor < rows.length) {
    let take = Math.min(MAX_ROWS_PER_PAGE, rows.length - cursor);
    // Avoid leaving an orphaned month header as the very last row on a page when more tx rows follow
    if (cursor + take < rows.length && rows[cursor + take - 1]?.kind === 'month' && take > 1) {
      take -= 1;
    }
    const slice = rows.slice(cursor, cursor + take);
    cursor += take;
    const isLast = cursor >= rows.length;
    if (isLast) {
      const needTail = Math.max(0, blankRowsCount) + 2; // blanks + spent + remaining
      if (slice.length + needTail <= MAX_ROWS_PER_PAGE + 2) {
        rowPages.push({ rows: slice, includeSummary: true });
      } else {
        rowPages.push({ rows: slice, includeSummary: false });
        rowPages.push({ rows: [], includeSummary: true });
      }
    } else {
      rowPages.push({ rows: slice, includeSummary: false });
    }
  }
  return rowPages;
}

function renderMatrixPageHtml(
  model: DisbursementMatrixModel,
  cols: DisbursementColumn[],
  colSetLabel: string,
  bodyItems: BodyRowItem[],
  includeSummary: boolean,
  blankRowsCount: number,
  pageNo: number,
  totalPages: number,
  isoStampLabel?: string,
): string {
  const colHeaders = cols
    .map(
      c =>
        `<th class="col-num ${c.isOther ? 'highlight-cell' : ''}">${escapeHtml(c.label)}${
          c.subLabel ? `<div class="sub">${escapeHtml(c.subLabel)}</div>` : ''
        }</th>`,
    )
    .join('');

  const bodyRowsHtml = bodyItems
    .map(item => {
      if (item.kind === 'month') {
        return `
          <tr class="month-row">
            <td class="col-label bold">${escapeHtml(item.monthLabel)}</td>
            <td class="col-num">-</td>
            ${cols.map(() => `<td class="col-num">-</td>`).join('')}
            <td class="col-remark"></td>
          </tr>`;
      }
      const cells = cols
        .map(c => {
          const val = item.amountsByCol[c.key] || 0;
          const qty = item.qtyByCol?.[c.key] || 0;
          return `<td class="col-num">${
            val > 0
              ? `${formatThaiMoney(val)}${qty > 0 ? `<div class="sub">(${formatReportNumber(qty)} ใบ)</div>` : ''}`
              : '-'
          }</td>`;
        })
        .join('');
      return `
        <tr class="tx-row">
          <td class="col-label">${escapeHtml(item.description)}</td>
          <td class="col-num">${item.totalAmount > 0 ? formatThaiMoney(item.totalAmount) : ''}</td>
          ${cells}
          <td class="col-remark">${escapeHtml(item.remark)}</td>
        </tr>`;
    })
    .join('');

  const blankRowsHtml = includeSummary
    ? Array.from({ length: Math.max(0, blankRowsCount) }, () => `
        <tr class="blank-row">
          <td class="col-label">&nbsp;</td>
          <td class="col-num"></td>
          ${cols.map(() => `<td class="col-num"></td>`).join('')}
          <td class="col-remark"></td>
        </tr>`).join('')
    : '';

  const summaryRowsHtml = includeSummary
    ? `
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
      </tr>`
    : '';

  return `
    <section class="page">
      <div class="top-bar">
        <div class="page-left"></div>
        <div class="title-center">${escapeHtml(model.title)}</div>
        <div class="badge-right">
          <span>${escapeHtml(model.badgeText)}</span>
          ${totalPages > 1 ? `<span class="page-no">หน้า ${pageNo}/${totalPages}</span>` : ''}
        </div>
      </div>
      <table>
        <thead>
          <tr>
            <th rowspan="2" class="col-label" style="text-align:center;">รายการ</th>
            <th colspan="${1 + cols.length}" class="highlight-cell" style="text-align:center;">
              ${escapeHtml(model.groupHeader)}${colSetLabel ? ` ${escapeHtml(colSetLabel)}` : ''}
            </th>
            <th rowspan="2" class="col-remark">หมายเหตุ</th>
          </tr>
          <tr>
            <th class="col-total">รวม</th>
            ${colHeaders}
          </tr>
          <tr class="baseline-row">
            <td class="col-label highlight-cell">${escapeHtml(model.budgetRowLabel)}</td>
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
          ${bodyRowsHtml}
          ${blankRowsHtml}
          ${summaryRowsHtml}
        </tbody>
      </table>
      ${includeSummary ? `<div class="footnote">${escapeHtml(model.footnote)}</div>` : ''}
      ${isoStampLabel ? `<div class="iso-stamp" data-testid="doc-iso-stamp">${escapeHtml(isoStampLabel)}</div>` : ''}
    </section>`;
}

function buildPrintableHtml(
  model: DisbursementMatrixModel,
  blankRowsCount: number,
  isoStampLabel?: string,
): string {
  const flatItems: BodyRowItem[] = [];
  for (const m of model.months) {
    flatItems.push({ kind: 'month', monthLabel: m.monthLabel });
    for (const r of m.rows) {
      flatItems.push({
        kind: 'tx',
        description: r.description,
        totalAmount: r.totalAmount,
        amountsByCol: r.amountsByCol,
        qtyByCol: r.qtyByCol,
        remark: r.remark,
      });
    }
  }

  const colChunks = chunkArray(model.columns, MAX_COLS_PER_PAGE);
  const rowPages = paginateBodyRows(flatItems, blankRowsCount);
  const totalPages = colChunks.length * rowPages.length;

  const pagesHtmlParts: string[] = [];
  let pageNo = 1;
  colChunks.forEach((cols, colIdx) => {
    const colSetLabel = colChunks.length > 1 ? `(ชุดที่ ${colIdx + 1}/${colChunks.length})` : '';
    rowPages.forEach(rp => {
      pagesHtmlParts.push(
        renderMatrixPageHtml(
          model,
          cols,
          colSetLabel,
          rp.rows,
          rp.includeSummary,
          blankRowsCount,
          pageNo++,
          totalPages,
          isoStampLabel,
        ),
      );
    });
  });

  return `<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(model.title)}</title>
<style>
  @page {
    size: A4 landscape;
    margin: 9mm 10mm 9mm 10mm;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    font-family: "TH Sarabun New", "Sarabun", "Tahoma", sans-serif;
    color: #111827;
    background: #ffffff;
    font-size: 11.5pt;
    line-height: 1.25;
  }
  .page {
    page-break-after: always;
    break-after: page;
  }
  .page:last-child {
    page-break-after: auto;
    break-after: auto;
  }
  .top-bar {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    margin-bottom: 6px;
  }
  .page-left {
    min-width: 90px;
  }
  .title-center {
    flex: 1;
    text-align: center;
    font-size: 14pt;
    font-weight: 700;
  }
  .badge-right {
    font-size: 12.5pt;
    font-weight: 700;
    color: #0C447C;
    white-space: nowrap;
    margin-left: 12px;
    display: flex;
    align-items: baseline;
    gap: 10px;
  }
  .page-no {
    font-size: 10.5pt;
    font-weight: 600;
    color: #374151;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
  }
  th, td {
    border: 1px solid #374151;
    padding: 3px 5px;
    vertical-align: middle;
    word-wrap: break-word;
  }
  thead th {
    background: #f8fafc;
    font-weight: 700;
    text-align: center;
    font-size: 10.5pt;
  }
  .highlight-cell {
    background: #fde68a !important;
  }
  .col-label {
    width: 17%;
    text-align: left;
  }
  .col-num {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .col-total {
    width: 7.5%;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .col-remark {
    width: 9.5%;
    text-align: center;
    font-size: 10pt;
  }
  .bold { font-weight: 700; }
  .sub { font-size: 8.5pt; color: #4b5563; font-weight: 400; }
  .baseline-row td {
    background: #fff7ed;
    font-weight: 700;
  }
  .month-row td {
    background: #f9fafb;
  }
  .blank-row td {
    height: 19px;
  }
  .summary-spent td {
    font-weight: 700;
    background: #f8fafc;
  }
  .summary-spent .col-num {
    text-decoration: underline;
  }
  .summary-remain td {
    font-weight: 700;
    background: #f1f5f9;
  }
  .summary-remain .col-num {
    text-decoration-line: underline;
    text-decoration-style: double;
  }
  .neg { color: #dc2626; }
  .footnote {
    margin-top: 6px;
    font-size: 11pt;
    font-weight: 600;
  }
  .iso-stamp {
    margin-top: 6px;
    text-align: right;
    font-size: 8.5pt;
    color: #4b5563;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
</style>
</head>
<body>
  ${pagesHtmlParts.join('')}
</body>
</html>`;
}

export function BudgetDisbursementPrintModal({ model, onClose }: BudgetDisbursementPrintModalProps) {
  const isoStampLabel = useDocumentIsoStamp('budget-disbursement');
  const [blankRowsCount, setBlankRowsCount] = useState(3);

  const html = useMemo(
    () => buildPrintableHtml(model, blankRowsCount, isoStampLabel),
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
    if (!doc || !iframe.contentWindow) {
      iframe.remove();
      return;
    }
    doc.open();
    doc.write(html);
    doc.close();
    setTimeout(() => {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
      setTimeout(() => iframe.remove(), 1200);
    }, 250);
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-3 sm:p-5">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-6xl h-[92vh] flex flex-col overflow-hidden">
        <div className="px-4 py-3 border-b bg-slate-50 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="font-bold text-sm text-[#0C447C]">
              ตัวอย่างก่อนพิมพ์ · รายงานตัดคุมงบ/ตัดใช้ (A4 แนวนอน หลายหน้าอัตโนมัติ)
            </h4>
            <p className="text-[11px] text-slate-500">
              แบ่งหน้าอัตโนมัติตามจำนวนรายการและคอลัมน์ แสดงหัวตารางซ้ำทุกหน้า เลข PV ในหมายเหตุ และสุทธิคงเหลืองบประมาณ
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs text-slate-600 flex items-center gap-1.5">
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
              className="px-3.5 py-1.5 rounded-lg bg-[#0C447C] text-white text-xs font-bold inline-flex items-center gap-1.5 hover:opacity-95"
            >
              <Printer size={14} /> พิมพ์ / บันทึก PDF
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200"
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
