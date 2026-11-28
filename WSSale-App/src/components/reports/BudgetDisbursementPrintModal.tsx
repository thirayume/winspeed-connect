import { useMemo, useState } from 'react';
import { Printer, X } from 'lucide-react';
import { formatReportNumber } from '../../utils/budgetPlan';
import type { DisbursementMatrixModel } from '../../utils/budgetDisbursement';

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

function buildPrintableHtml(model: DisbursementMatrixModel, blankRowsCount: number): string {
  const colHeaders = model.columns
    .map(
      c =>
        `<th class="col-num ${c.isOther ? 'highlight-cell' : ''}">${escapeHtml(c.label)}${
          c.subLabel ? `<div class="sub">${escapeHtml(c.subLabel)}</div>` : ''
        }</th>`,
    )
    .join('');

  const monthRowsHtml = model.months
    .map(m => {
      const mHeader = `
        <tr class="month-row">
          <td class="col-label bold">${escapeHtml(m.monthLabel)}</td>
          <td class="col-num">-</td>
          ${model.columns.map(() => `<td class="col-num">-</td>`).join('')}
          <td class="col-remark"></td>
        </tr>`;
      const txRows = m.rows
        .map(r => {
          const cells = model.columns
            .map(c => {
              const val = r.amountsByCol[c.key] || 0;
              const qty = r.qtyByCol?.[c.key] || 0;
              return `<td class="col-num">${
                val > 0
                  ? `${formatReportNumber(val, '-')}${qty > 0 ? `<div class="sub">(${formatReportNumber(qty)} ใบ)</div>` : ''}`
                  : '-'
              }</td>`;
            })
            .join('');
          return `
            <tr class="tx-row">
              <td class="col-label">${escapeHtml(r.description)}</td>
              <td class="col-num">${r.totalAmount > 0 ? formatReportNumber(r.totalAmount, '-') : ''}</td>
              ${cells}
              <td class="col-remark">${escapeHtml(r.remark)}</td>
            </tr>`;
        })
        .join('');
      return mHeader + txRows;
    })
    .join('');

  const blankRowsHtml = Array.from({ length: Math.max(0, blankRowsCount) }, () => {
    return `
      <tr class="blank-row">
        <td class="col-label">&nbsp;</td>
        <td class="col-num"></td>
        ${model.columns.map(() => `<td class="col-num"></td>`).join('')}
        <td class="col-remark"></td>
      </tr>`;
  }).join('');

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
  .top-bar {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    margin-bottom: 6px;
  }
  .title-center {
    flex: 1;
    text-align: center;
    font-size: 14pt;
    font-weight: 700;
  }
  .badge-right {
    font-size: 13pt;
    font-weight: 700;
    color: #0C447C;
    white-space: nowrap;
    margin-left: 12px;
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
</style>
</head>
<body>
  <div class="top-bar">
    <div class="title-center">${escapeHtml(model.title)}</div>
    <div class="badge-right">${escapeHtml(model.badgeText)}</div>
  </div>
  <table>
    <thead>
      <tr>
        <th rowspan="2" class="col-label" style="text-align:center;">รายการ</th>
        <th colspan="${1 + model.columns.length}" class="highlight-cell" style="text-align:center;">
          ${escapeHtml(model.groupHeader)}
        </th>
        <th rowspan="2" class="col-remark">หมายเหตุ</th>
      </tr>
      <tr>
        <th class="col-total">รวม</th>
        ${colHeaders}
      </tr>
      <tr class="baseline-row">
        <td class="col-label highlight-cell">${escapeHtml(model.budgetRowLabel)}</td>
        <td class="col-num bold">${formatReportNumber(model.totalBudget, '0')}</td>
        ${model.columns
          .map(
            c =>
              `<td class="col-num">${c.hasColumnBudget ? formatReportNumber(c.budget, '0') : '-'}</td>`,
          )
          .join('')}
        <td class="col-remark"></td>
      </tr>
    </thead>
    <tbody>
      ${monthRowsHtml}
      ${blankRowsHtml}
      <tr class="summary-spent">
        <td class="col-label" style="text-align:center;">รวมค่าใช้จ่าย</td>
        <td class="col-num">${formatReportNumber(model.totalSpent, '0')}</td>
        ${model.columns
          .map(c => `<td class="col-num">${formatReportNumber(model.spentByCol[c.key] || 0, '0')}</td>`)
          .join('')}
        <td class="col-remark"></td>
      </tr>
      <tr class="summary-remain">
        <td class="col-label" style="text-align:center;">สุทธิคงเหลืองบประมาณ</td>
        <td class="col-num ${model.totalRemaining < 0 ? 'neg' : ''}">${formatReportNumber(model.totalRemaining, '0')}</td>
        ${model.columns
          .map(c => {
            const rem = model.remainingByCol[c.key];
            if (rem == null) return `<td class="col-num">-</td>`;
            return `<td class="col-num ${rem < 0 ? 'neg' : ''}">${formatReportNumber(rem, '0')}</td>`;
          })
          .join('')}
        <td class="col-remark"></td>
      </tr>
    </tbody>
  </table>
  <div class="footnote">${escapeHtml(model.footnote)}</div>
</body>
</html>`;
}

export function BudgetDisbursementPrintModal({ model, onClose }: BudgetDisbursementPrintModalProps) {
  const [blankRowsCount, setBlankRowsCount] = useState(3);

  const html = useMemo(
    () => buildPrintableHtml(model, blankRowsCount),
    [model, blankRowsCount],
  );

  const handlePrint = () => {
    const win = window.open('', '_blank', 'width=1200,height=820');
    if (!win) return;
    win.document.open();
    win.document.write(html);
    win.document.close();
    win.focus();
    setTimeout(() => {
      win.print();
    }, 300);
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-3 sm:p-5">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-6xl h-[92vh] flex flex-col overflow-hidden">
        <div className="px-4 py-3 border-b bg-slate-50 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="font-bold text-sm text-[#0C447C]">
              ตัวอย่างก่อนพิมพ์ · รายงานตัดคุมงบ/ตัดใช้ (A4 แนวนอน)
            </h4>
            <p className="text-[11px] text-slate-500">
              แสดงยอดตั้งต้น รายการเบิกจ่ายรายเดือน หมายเลข PV ในช่องหมายเหตุ และสุทธิคงเหลืองบประมาณ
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
