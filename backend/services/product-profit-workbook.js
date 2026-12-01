'use strict';

/**
 * product-profit-workbook.js — สร้างไฟล์ Excel (.xlsx) สำหรับรายงานวิเคราะห์กำไรของสินค้า
 * รองรับหัวตาราง 2 ชั้น แถวกลุ่ม แถวสรุปย่อยแต่ละกลุ่ม แถวรวมทั้งสิ้น และสูตร Excel จริง
 */

const XLSX = require('xlsx');
const {
  addr,
  colLetter,
  setFormula,
  setNumberFormat,
  setLandscapePageSetup,
} = require('./excel-formula-utils');
const { formatThaiBeDate } = require('./thai-format');

function buildRowFormulae(ws, rowIdx, colIdx, rowData, cols) {
  const ref = (k) => addr(rowIdx, colIdx.get(k));
  const num = (k) => Number(rowData[k] || 0);

  for (const c of cols) {
    const idx = colIdx.get(c.key);
    if (c.type === 'identifier') {
      const cellRef = addr(rowIdx, idx);
      if (ws[cellRef] && ws[cellRef].v !== undefined) {
        ws[cellRef].t = 's';
        ws[cellRef].v = String(ws[cellRef].v);
      }
    } else if (['money', 'quantity', 'integer', 'percent'].includes(c.type)) {
      setNumberFormat(ws, rowIdx, idx, '#,##0.00');
    }
  }

  setFormula(
    ws, rowIdx, colIdx.get('NetQty'),
    `${ref('SaleQty')}+${ref('AddQty')}-${ref('ReturnQty')}`,
    num('NetQty'), '#,##0.00',
  );
  setFormula(
    ws, rowIdx, colIdx.get('NetAmt'),
    `${ref('SaleAmt')}+${ref('AddAmt')}-${ref('ReturnAmt')}`,
    num('NetAmt'), '#,##0.00',
  );
  setFormula(
    ws, rowIdx, colIdx.get('GrossProfit'),
    `${ref('NetAmt')}-${ref('TotalCost')}`,
    num('GrossProfit'), '#,##0.00',
  );
  setFormula(
    ws, rowIdx, colIdx.get('GrossProfitPct'),
    `IF(${ref('NetAmt')}<>0,ROUND((${ref('GrossProfit')}/${ref('NetAmt')})*100,2),0)`,
    num('GrossProfitPct'), '#,##0.00',
  );
  setFormula(
    ws, rowIdx, colIdx.get('NetProfit'),
    `${ref('GrossProfit')}-${ref('PriceDiffAmt')}-${ref('SellingExpenseAmt')}-${ref('AdminExpenseAmt')}-${ref('OtherExpenseAmt')}`,
    num('NetProfit'), '#,##0.00',
  );
  setFormula(
    ws, rowIdx, colIdx.get('NetProfitPct'),
    `IF(${ref('NetAmt')}<>0,ROUND((${ref('NetProfit')}/${ref('NetAmt')})*100,2),0)`,
    num('NetProfitPct'), '#,##0.00',
  );
}

function buildProfitAnalysisWorkbook(data, header = {}) {
  const cols = data.columns || [];
  const colIdx = new Map(cols.map((c, idx) => [c.key, idx]));
  const meta = data.meta || {};
  const filters = meta.filters || {};
  const expSum = meta.profitExpenseSummary || {};
  const groups = Array.isArray(meta.groups) ? meta.groups : [];
  const isFlat = filters.reportOption === 'good_code' || groups.length <= 1 && groups[0]?.key === 'ALL';

  const companyTitle = header.companyNameTh || 'บริษัท เวิลด์ เฟอท จำกัด';
  const fromTh = filters.from ? formatThaiBeDate(filters.from, false) : '';
  const toTh = filters.to ? formatThaiBeDate(filters.to, false) : '';
  const stamp = data.isoStamp
    ? `${data.isoStamp.code} Rev.${data.isoStamp.revision} ${formatThaiBeDate(data.isoStamp.effectiveDate, false) || ''}`.trim()
    : '';

  const aoa = [
    [companyTitle],
    [`${data.title} — ${meta.reportOptionLabel || ''}`],
    [`ช่วงวันที่ (${meta.dateOptionLabel || ''}): ${fromTh} ถึง ${toTh}  |  พิมพ์เมื่อ: ${formatThaiBeDate(new Date(), true)}`],
    [
      `ข้อมูล App-So: ส่วนต่างราคา + ค่าใช้จ่ายขาย ${Number(expSum.totalSellingExpense || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท, บริหาร ${Number(expSum.totalAdminExpense || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท, อื่นๆ ${Number(expSum.totalOtherExpense || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท ÷ ตันผลิตรวม ${Number(expSum.totalProducedTons || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })} ตัน`,
    ],
  ];
  if (stamp) aoa.push([stamp]);
  aoa.push([]);

  // 2-tier table headers matching WinSpeed Image 2 + App-So extension
  const tier1RowIdx = aoa.length;
  const tier2RowIdx = aoa.length + 1;
  const tier1 = cols.map(c => c.groupHeader || c.label);
  const tier2 = cols.map(c => c.label);
  aoa.push(tier1);
  aoa.push(tier2);

  // Merge spans for 2-tier headers
  const merges = [];
  let spanStart = 0;
  while (spanStart < cols.length) {
    const gh = cols[spanStart].groupHeader;
    if (!gh) {
      merges.push({ s: { r: tier1RowIdx, c: spanStart }, e: { r: tier2RowIdx, c: spanStart } });
      spanStart += 1;
      continue;
    }
    let spanEnd = spanStart;
    while (spanEnd + 1 < cols.length && cols[spanEnd + 1].groupHeader === gh) {
      spanEnd += 1;
    }
    if (spanEnd > spanStart) {
      merges.push({ s: { r: tier1RowIdx, c: spanStart }, e: { r: tier1RowIdx, c: spanEnd } });
    }
    spanStart = spanEnd + 1;
  }

  const rowsByGroup = new Map();
  for (const row of data.rows || []) {
    const gk = row._groupKey || 'ALL';
    if (!rowsByGroup.has(gk)) rowsByGroup.set(gk, []);
    rowsByGroup.get(gk).push(row);
  }

  const itemFormulaJobs = [];
  const subtotalFormulaJobs = [];
  const numericSumKeys = cols.filter(c => c.aggregation === 'sum').map(c => c.key);

  const renderGroupList = groups.length > 0
    ? groups
    : [{ key: 'ALL', code: '', name: 'ทุกรายการสินค้า', title: '', itemCount: (data.rows || []).length, totals: meta.grandTotal?.totals || {} }];

  for (const grp of renderGroupList) {
    const grpRows = rowsByGroup.get(grp.key) || [];
    if (!isFlat && grp.key !== 'ALL') {
      const hdrArr = cols.map(() => '');
      hdrArr[0] = grp.code || grp.name || '';
      hdrArr[1] = grp.code ? grp.name : '';
      aoa.push(hdrArr);
    }

    const firstItemExcelIdx = aoa.length;
    for (const r of grpRows) {
      const rowIdx = aoa.length;
      aoa.push(cols.map(c => {
        const v = r[c.key];
        if (v == null) return '';
        if (c.type === 'identifier' || c.type === 'text') return String(v);
        return Number(v);
      }));
      itemFormulaJobs.push({ rowIdx, data: r });
    }
    const lastItemExcelIdx = aoa.length - 1;

    if (!isFlat && grpRows.length > 0) {
      const subIdx = aoa.length;
      const tot = grp.totals || {};
      const subArr = cols.map(c => {
        if (c.key === 'ItemCode') return `รวม ${grpRows.length} รายการ`;
        if (c.key === 'GoodName' || c.key === 'UnitName') return '';
        return tot[c.key] != null ? Number(tot[c.key]) : '';
      });
      aoa.push(subArr);
      subtotalFormulaJobs.push({
        rowIdx: subIdx,
        firstItemIdx: firstItemExcelIdx,
        lastItemIdx: lastItemExcelIdx,
        totals: tot,
      });
    }
  }

  // Grand total row
  let grandTotalIdx = null;
  if ((data.rows || []).length > 0) {
    grandTotalIdx = aoa.length;
    const gt = meta.grandTotal || {};
    const gtTotals = gt.totals || {};
    const countLabel = isFlat
      ? `${(data.rows || []).length} รายการ`
      : `${gt.groupCount || groups.length} กลุ่ม (${(data.rows || []).length} รายการ)`;
    aoa.push(cols.map(c => {
      if (c.key === 'ItemCode') return 'รวมทั้งสิ้น';
      if (c.key === 'GoodName') return countLabel;
      if (c.key === 'UnitName') return '';
      return gtTotals[c.key] != null ? Number(gtTotals[c.key]) : '';
    }));
  }

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!merges'] = merges;
  ws['!cols'] = cols.map(c => ({
    wch: c.key === 'GoodName' ? 32 : c.key === 'ItemCode' ? 20 : c.key === 'UnitName' ? 10 : 15,
  }));

  for (const job of itemFormulaJobs) {
    buildRowFormulae(ws, job.rowIdx, colIdx, job.data, cols);
  }

  for (const sub of subtotalFormulaJobs) {
    for (const k of numericSumKeys) {
      if (['NetQty', 'NetAmt', 'GrossProfit', 'NetProfit'].includes(k)) continue;
      const cIdx = colIdx.get(k);
      const letter = colLetter(cIdx);
      setFormula(
        ws, sub.rowIdx, cIdx,
        `SUM(${letter}${sub.firstItemIdx + 1}:${letter}${sub.lastItemIdx + 1})`,
        Number(sub.totals[k] || 0), '#,##0.00',
      );
    }
    buildRowFormulae(ws, sub.rowIdx, colIdx, sub.totals, cols);
  }

  if (grandTotalIdx != null) {
    const gtTotals = meta.grandTotal?.totals || {};
    const refRows = subtotalFormulaJobs.length > 0
      ? subtotalFormulaJobs.map(s => s.rowIdx + 1)
      : itemFormulaJobs.map(j => j.rowIdx + 1);
    for (const k of numericSumKeys) {
      if (['NetQty', 'NetAmt', 'GrossProfit', 'NetProfit'].includes(k)) continue;
      const cIdx = colIdx.get(k);
      const letter = colLetter(cIdx);
      const expr = subtotalFormulaJobs.length > 50
        ? `SUMIF($A$${itemFormulaJobs[0].rowIdx + 1}:$A$${grandTotalIdx},"รวม *",${letter}$${itemFormulaJobs[0].rowIdx + 1}:${letter}$${grandTotalIdx})`
        : subtotalFormulaJobs.length > 0
          ? refRows.map(rn => `${letter}${rn}`).join('+')
          : `SUM(${letter}${refRows[0]}:${letter}${refRows[refRows.length - 1]})`;
      setFormula(ws, grandTotalIdx, cIdx, expr, Number(gtTotals[k] || 0), '#,##0.00');
    }
    buildRowFormulae(ws, grandTotalIdx, colIdx, gtTotals, cols);
  }

  setLandscapePageSetup(ws);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'ProfitAnalysis');
  return wb;
}

module.exports = { buildProfitAnalysisWorkbook };
