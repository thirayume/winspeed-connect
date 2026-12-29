'use strict';

const XLSX = require('xlsx');
const {
  addr,
  colLetter,
  range,
  setFormula,
  setNumberFormat,
  setLandscapePageSetup,
  isFiniteNum,
  approxEqual,
} = require('./excel-formula-utils');
const { formatThaiBeDate } = require('./thai-format');

function numFmtForCol(col) {
  if (!col) return '#,##0.00';
  if (col.type === 'integer') return '#,##0';
  if (col.type === 'quantity') return col.precision === 4 ? '#,##0.0000' : '#,##0.000';
  if (col.type === 'percent') return '#,##0.00';
  return '#,##0.00';
}

/**
 * Applies live Excel formulas to calculated detail cells and aggregation='sum'
 * total rows on exported report worksheets, preserving cached numeric values.
 */
function applyReportFormulas(ws, data, dataStartRowIdx, totalRowIdx) {
  if (!ws || !data || !Array.isArray(data.columns)) return;
  const columns = data.columns;
  const rows = Array.isArray(data.rows) ? data.rows : [];
  const reportType = String(data.type || '');

  const colIdx = new Map();
  columns.forEach((c, idx) => colIdx.set(c.key, idx));

  const pivotRegionCols = columns
    .map((c, idx) => ({ key: c.key, idx }))
    .filter(x => /^Region\d+$/.test(x.key));

  // 1. Row-level derived formulas
  for (let i = 0; i < rows.length; i++) {
    const r = dataStartRowIdx + i;
    const row = rows[i] || {};

    const numVal = (key) => {
      const idx = colIdx.get(key);
      if (idx == null) return null;
      const cell = ws[addr(r, idx)];
      if (cell && cell.t === 'n' && isFiniteNum(cell.v)) return cell.v;
      const raw = row[key];
      if (raw === '' || raw == null) return null;
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    };

    const ref = (key) => addr(r, colIdx.get(key));

    const tryFormula = (targetKey, calcFn, formulaFn, tol = 0.02) => {
      const idx = colIdx.get(targetKey);
      if (idx == null) return;
      const actual = numVal(targetKey);
      if (!isFiniteNum(actual)) return;
      const expected = calcFn();
      if (!isFiniteNum(expected) || !approxEqual(expected, actual, tol)) return;
      const fmla = formulaFn();
      if (!fmla) return;
      setFormula(ws, r, idx, fmla, actual, numFmtForCol(columns[idx]));
    };

    // Format all numeric cells cleanly
    columns.forEach((c, idx) => {
      if (['money', 'quantity', 'integer', 'percent'].includes(c.type)) {
        setNumberFormat(ws, r, idx, numFmtForCol(c));
      }
    });

    if (reportType === 'rebate-pools') {
      tryFormula(
        'Available',
        () => {
          const a = numVal('AccruedAmt');
          const b = numVal('ClaimedAmt');
          return isFiniteNum(a) && isFiniteNum(b) ? a - b : null;
        },
        () => `${ref('AccruedAmt')}-${ref('ClaimedAmt')}`,
      );
    } else if (reportType === 'giveaway') {
      tryFormula(
        'RemainingQty',
        () => {
          const a = numVal('BudgetQty');
          const b = numVal('WithdrawnQty');
          return isFiniteNum(a) && isFiniteNum(b) ? a - b : null;
        },
        () => `${ref('BudgetQty')}-${ref('WithdrawnQty')}`,
        0.5,
      );
    } else if (reportType === 'wh-dispatch-daily') {
      tryFormula(
        'QtyBag',
        () => {
          const t = numVal('QtyTon');
          return isFiniteNum(t) ? Math.round(t * 20) : null;
        },
        () => `ROUND(${ref('QtyTon')}*20,0)`,
        1,
      );
    } else if (reportType === 'wh-stock-balance') {
      tryFormula(
        'QtyBag',
        () => {
          const t = numVal('QtyOnHand');
          return isFiniteNum(t) ? Math.round(t * 20) : null;
        },
        () => `ROUND(${ref('QtyOnHand')}*20,0)`,
        1,
      );
    } else if (reportType === 'sales-order-detail') {
      tryFormula(
        'TotalAmt',
        () => {
          const q = numVal('QtyTon');
          const p = numVal('PricePerTon');
          return isFiniteNum(q) && isFiniteNum(p) ? Math.round(q * p * 100) / 100 : null;
        },
        () => `ROUND(${ref('QtyTon')}*${ref('PricePerTon')},2)`,
      );
    } else if (reportType === 'customer-dispatch' || reportType === 'unbilled-103-by-trip') {
      tryFormula(
        'Amount',
        () => {
          const q = numVal('QtyTon');
          const p = numVal('PricePerTon');
          return isFiniteNum(q) && isFiniteNum(p) ? Math.round(q * p * 100) / 100 : null;
        },
        () => `ROUND(${ref('QtyTon')}*${ref('PricePerTon')},2)`,
      );
    } else if (reportType === 'remain-delivery-as-of') {
      tryFormula(
        'OrderAmount',
        () => {
          const q = numVal('OrderQty');
          const p = numVal('PricePerTon');
          return isFiniteNum(q) && isFiniteNum(p) ? Math.round(q * p * 100) / 100 : null;
        },
        () => `ROUND(${ref('OrderQty')}*${ref('PricePerTon')},2)`,
      );
      tryFormula(
        'RemainQty',
        () => {
          const o = numVal('OrderQty');
          const s = numVal('ShippedQty');
          const ret = numVal('ReturnedQty');
          return isFiniteNum(o) && isFiniteNum(s) && isFiniteNum(ret)
            ? Math.round((o - s - ret) * 1000) / 1000
            : null;
        },
        () => `ROUND(${ref('OrderQty')}-${ref('ShippedQty')}-${ref('ReturnedQty')},3)`,
        0.005,
      );
      tryFormula(
        'RemainAmount',
        () => {
          const rem = numVal('RemainQty');
          const p = numVal('PricePerTon');
          return isFiniteNum(rem) && isFiniteNum(p) ? Math.round(rem * p * 100) / 100 : null;
        },
        () => `ROUND(${ref('RemainQty')}*${ref('PricePerTon')},2)`,
      );
    } else if (reportType === 'sales-performance') {
      if (colIdx.has('ActualBag') && colIdx.has('ActualTon')) {
        tryFormula(
          'ActualBag',
          () => {
            const t = numVal('ActualTon');
            return isFiniteNum(t) ? Math.round(t * 20) : null;
          },
          () => `ROUND(${ref('ActualTon')}*20,0)`,
          1,
        );
      } else if (colIdx.has('TotalBag') && colIdx.has('TotalTon')) {
        tryFormula(
          'TotalBag',
          () => {
            const t = numVal('TotalTon');
            return isFiniteNum(t) ? Math.round(t * 20) : null;
          },
          () => `ROUND(${ref('TotalTon')}*20,0)`,
          1,
        );
      }
      if (colIdx.has('AchievedPct') && colIdx.has('ActualAmt') && colIdx.has('TargetAmt')) {
        tryFormula(
          'AchievedPct',
          () => {
            const a = numVal('ActualAmt');
            const t = numVal('TargetAmt');
            if (!isFiniteNum(a) || !isFiniteNum(t) || t <= 0) return null;
            return Math.round((a / t) * 10000) / 100;
          },
          () => `IF(${ref('TargetAmt')}>0,ROUND(${ref('ActualAmt')}/${ref('TargetAmt')}*100,2),0)`,
          0.05,
        );
      }
    } else if (reportType === 'ar-receipt-history') {
      const cashIdx = colIdx.has('CashAmount') ? colIdx.get('CashAmount') : colIdx.get('TransferAmount');
      const otherIdx = colIdx.get('OtherAmount');
      if (cashIdx != null && otherIdx != null && otherIdx > cashIdx) {
        const payKeys = columns.slice(cashIdx, otherIdx + 1).map(c => c.key);
        tryFormula(
          'Amount',
          () => payKeys.reduce((s, k) => s + (numVal(k) || 0), 0),
          () => `SUM(${range(r, cashIdx, r, otherIdx)})`,
        );
      }
    } else if (reportType === 'ar-aging-summary') {
      const b1 = colIdx.get('Overdue1_30');
      const bLast = colIdx.get('OverdueOver120');
      const bucketSum = b1 != null && bLast != null && bLast > b1
        ? columns.slice(b1, bLast + 1).reduce((s, c) => s + (numVal(c.key) || 0), 0)
        : null;
      const actualOverdue = numVal('OverdueTotal');
      if (isFiniteNum(bucketSum) && isFiniteNum(actualOverdue) && approxEqual(bucketSum, actualOverdue, 0.02)) {
        setFormula(ws, r, colIdx.get('OverdueTotal'), `SUM(${range(r, b1, r, bLast)})`, actualOverdue, numFmtForCol(columns[colIdx.get('OverdueTotal')]));
      } else {
        tryFormula(
          'OverdueTotal',
          () => {
            const o = numVal('OutstandingBal');
            const n = numVal('NotDue');
            return isFiniteNum(o) && isFiniteNum(n) ? o - n : null;
          },
          () => `${ref('OutstandingBal')}-${ref('NotDue')}`,
        );
      }
    } else if (reportType === 'ap-liabilities') {
      tryFormula(
        'OutstandingBal',
        () => {
          const c = numVal('CurrentBal');
          const o = numVal('OverdueBal');
          return isFiniteNum(c) && isFiniteNum(o) ? c + o : null;
        },
        () => `${ref('CurrentBal')}+${ref('OverdueBal')}`,
      );
    } else if (reportType === 'so-backlog') {
      tryFormula(
        'BacklogTon',
        () => {
          const o = numVal('OrderedTon');
          const s = numVal('ShippedTon');
          return isFiniteNum(o) && isFiniteNum(s) ? o - s : null;
        },
        () => `${ref('OrderedTon')}-${ref('ShippedTon')}`,
        0.002,
      );
    } else if (reportType === 'weighbridge-variance') {
      tryFormula(
        'DiffKg',
        () => {
          const a = numVal('ActualNet');
          const t = numVal('TargetWeight');
          return isFiniteNum(a) && isFiniteNum(t) ? a - t : null;
        },
        () => `${ref('ActualNet')}-${ref('TargetWeight')}`,
        1,
      );
      tryFormula(
        'VariancePct',
        () => {
          const d = numVal('DiffKg');
          const t = numVal('TargetWeight');
          if (!isFiniteNum(d) || !isFiniteNum(t)) return null;
          return t > 0 ? Math.round((d / t) * 10000) / 100 : 0;
        },
        () => `IF(${ref('TargetWeight')}>0,ROUND((${ref('DiffKg')}/${ref('TargetWeight')})*100,2),0)`,
        0.05,
      );
    } else if (reportType === 'weighbridge-log') {
      tryFormula(
        'WeightNet',
        () => {
          const wi = numVal('WeightIn');
          const wo = numVal('WeightOut');
          return isFiniteNum(wi) && isFiniteNum(wo) ? Math.abs(wo - wi) : null;
        },
        () => `ABS(${ref('WeightOut')}-${ref('WeightIn')})`,
        1,
      );
    } else if (reportType === 'weighbridge-detail') {
      tryFormula(
        'NetKg',
        () => {
          const g = numVal('GrossKg');
          const t = numVal('TareKg');
          return isFiniteNum(g) && isFiniteNum(t) ? Math.abs(g - t) : null;
        },
        () => `ABS(${ref('GrossKg')}-${ref('TareKg')})`,
        1,
      );
    } else if (reportType === 'rebate-claim-detail') {
      tryFormula(
        'RebatePerTon',
        () => {
          const pr = numVal('PricePerTon');
          const np = numVal('NetPricePerTon');
          return isFiniteNum(pr) && isFiniteNum(np) ? pr - np : null;
        },
        () => `${ref('PricePerTon')}-${ref('NetPricePerTon')}`,
      );
      tryFormula(
        'LineRebateAmt',
        () => {
          const q = numVal('QtyTon');
          const rp = numVal('RebatePerTon');
          return isFiniteNum(q) && isFiniteNum(rp) ? Math.round(q * rp * 100) / 100 : null;
        },
        () => `ROUND(${ref('QtyTon')}*${ref('RebatePerTon')},2)`,
      );
    } else if (reportType === 'daily-invoice') {
      tryFormula(
        'GrossProfit',
        () => {
          const a = numVal('Amount');
          const c = numVal('CostAmount');
          return isFiniteNum(a) && isFiniteNum(c) ? a - c : null;
        },
        () => `${ref('Amount')}-${ref('CostAmount')}`,
      );
    } else if (reportType === 'net-sales-detail' || reportType === 'cn-returns') {
      if (colIdx.has('CreditAmount') && colIdx.has('DebitAmount')) {
        tryFormula(
          'Amount',
          () => {
            const s = numVal('SaleAmount');
            const cr = numVal('CreditAmount');
            const ret = numVal('ReturnAmount');
            const db = numVal('DebitAmount');
            return isFiniteNum(s) && isFiniteNum(cr) && isFiniteNum(ret) && isFiniteNum(db)
              ? s - cr - ret + db
              : null;
          },
          () => `${ref('SaleAmount')}-${ref('CreditAmount')}-${ref('ReturnAmount')}+${ref('DebitAmount')}`,
        );
      }
    } else if (reportType === 'budget-annual-estimate' || reportType === 'budget-plan-approval') {
      if (pivotRegionCols.length > 0 && colIdx.has('Amount')) {
        const firstC = pivotRegionCols[0].idx;
        const lastC = pivotRegionCols[pivotRegionCols.length - 1].idx;
        tryFormula(
          'Amount',
          () => pivotRegionCols.reduce((s, x) => s + (numVal(x.key) || 0), 0),
          () => `SUM(${range(r, firstC, r, lastC)})`,
        );
      } else if (colIdx.has('Quantity') && colIdx.has('UnitPrice') && colIdx.has('Amount')) {
        tryFormula(
          'Amount',
          () => {
            const q = numVal('Quantity');
            const p = numVal('UnitPrice');
            return isFiniteNum(q) && isFiniteNum(p) ? Math.round(q * p * 100) / 100 : null;
          },
          () => `ROUND(${ref('Quantity')}*${ref('UnitPrice')},2)`,
        );
      }
    }
  }

  // 2. Total Row SUM formulas
  if (totalRowIdx != null && rows.length > 0) {
    const firstR = dataStartRowIdx;
    const lastR = dataStartRowIdx + rows.length - 1;
    columns.forEach((c, idx) => {
      if (c.aggregation === 'sum') {
        const colL = colLetter(idx);
        const existingCell = ws[addr(totalRowIdx, idx)];
        const cached = existingCell && isFiniteNum(existingCell.v)
          ? existingCell.v
          : rows.reduce((s, row) => {
              const n = Number(row?.[c.key]);
              return s + (Number.isFinite(n) ? n : 0);
            }, 0);
        const finalCached = c.precision != null ? Number(cached.toFixed(c.precision)) : cached;
        setFormula(
          ws,
          totalRowIdx,
          idx,
          `SUM(${colL}${firstR + 1}:${colL}${lastR + 1})`,
          finalCached,
          numFmtForCol(c),
        );
      }
    });

    if (
      (reportType === 'net-sales-detail' || reportType === 'cn-returns') &&
      colIdx.has('AmountPerTon') &&
      colIdx.has('QtyTon') &&
      colIdx.has('Amount')
    ) {
      const qtyIdx = colIdx.get('QtyTon');
      const amtIdx = colIdx.get('Amount');
      const perTonIdx = colIdx.get('AmountPerTon');
      const totQty = rows.reduce((s, row) => s + (Number(row?.QtyTon) || 0), 0);
      const totAmt = rows.reduce((s, row) => s + (Number(row?.Amount) || 0), 0);
      const cachedPerTon = totQty > 0 ? Number((totAmt / totQty).toFixed(2)) : '';
      setFormula(
        ws,
        totalRowIdx,
        perTonIdx,
        `IF(${addr(totalRowIdx, qtyIdx)}>0,ROUND(${addr(totalRowIdx, amtIdx)}/${addr(totalRowIdx, qtyIdx)},2),"")`,
        cachedPerTon,
        '#,##0.00',
      );
    }

    if (
      reportType === 'sales-performance' &&
      colIdx.has('AchievedPct') &&
      colIdx.has('ActualAmt') &&
      colIdx.has('TargetAmt')
    ) {
      const actIdx = colIdx.get('ActualAmt');
      const tgtIdx = colIdx.get('TargetAmt');
      const pctIdx = colIdx.get('AchievedPct');
      const hasAnyTarget = rows.some((row) => row?.TargetAmt != null && Number.isFinite(Number(row.TargetAmt)));
      const totTarget = rows.reduce((s, row) => s + (Number(row?.TargetAmt) || 0), 0);
      const totActual = rows.reduce((s, row) => s + (Number(row?.ActualAmt) || 0), 0);
      if (hasAnyTarget) {
        setFormula(
          ws,
          totalRowIdx,
          tgtIdx,
          `SUM(${colLetter(tgtIdx)}${firstR + 1}:${colLetter(tgtIdx)}${lastR + 1})`,
          Number(totTarget.toFixed(2)),
          '#,##0.00',
        );
      }
      if (totTarget > 0) {
        setFormula(
          ws,
          totalRowIdx,
          pctIdx,
          `IF(${addr(totalRowIdx, tgtIdx)}>0,ROUND(${addr(totalRowIdx, actIdx)}/${addr(totalRowIdx, tgtIdx)}*100,2),0)`,
          Number(((totActual / totTarget) * 100).toFixed(2)),
          '#,##0.00',
        );
      }
    }

    if (
      reportType === 'weighbridge-variance' &&
      colIdx.has('VariancePct') &&
      colIdx.has('DiffKg') &&
      colIdx.has('TargetWeight')
    ) {
      const diffIdx = colIdx.get('DiffKg');
      const tgtIdx = colIdx.get('TargetWeight');
      const pctIdx = colIdx.get('VariancePct');
      const totTarget = rows.reduce((s, row) => s + (Number(row?.TargetWeight) || 0), 0);
      const totDiff = rows.reduce((s, row) => s + (Number(row?.DiffKg) || 0), 0);
      if (totTarget > 0) {
        setFormula(
          ws,
          totalRowIdx,
          pctIdx,
          `IF(${addr(totalRowIdx, tgtIdx)}>0,ROUND((${addr(totalRowIdx, diffIdx)}/${addr(totalRowIdx, tgtIdx)})*100,2),0)`,
          Number(((totDiff / totTarget) * 100).toFixed(2)),
          '#,##0.00',
        );
      }
    }
  }

  setLandscapePageSetup(ws);
}

const UNIFIED_SUMMARY_SHEET_NAME = 'สรุปตามผังองค์กร';
const UNIFIED_DETAIL_SHEET_NAME = 'รายละเอียดรายพนักงาน-ลูกค้า';

const UNIFIED_SUMMARY_COLS = Object.freeze([
  { key: 'SalesName', label: 'พนักงานขาย', type: 'text', wch: 26 },
  { key: 'PositionName', label: 'ตำแหน่ง', type: 'text', wch: 28 },
  { key: 'InvoiceCount', label: 'บิลขาย', type: 'integer', wch: 11, sum: true },
  { key: 'ActualTon', label: 'ขายจริง (ตัน)', type: 'quantity', precision: 3, wch: 15, sum: true },
  { key: 'ActualBag', label: 'กระสอบ', type: 'integer', wch: 13, sum: true },
  { key: 'ActualAmt', label: 'ยอดขายสุทธิ (บาท)', type: 'money', precision: 2, wch: 18, sum: true },
  { key: 'SoCount', label: 'จำนวน SO', type: 'integer', wch: 11, sum: true },
  { key: 'SoTon', label: 'ยอดจอง SO (ตัน)', type: 'quantity', precision: 3, wch: 16, sum: true },
  { key: 'SoAmt', label: 'มูลค่า SO (บาท)', type: 'money', precision: 2, wch: 18, sum: true },
  { key: 'TargetAmt', label: 'เป้ายอดขาย (บาท)', type: 'money', precision: 2, wch: 18, sumTarget: true },
  { key: 'AchievedPct', label: 'บรรลุเป้า (%)', type: 'percent', precision: 2, wch: 14 },
  { key: 'TargetState', label: 'สถานะเป้า', type: 'text', wch: 28 },
]);

const UNIFIED_DETAIL_COLS = Object.freeze([
  { key: 'CustCode', label: 'รหัสลูกค้า', type: 'identifier', wch: 16 },
  { key: 'CustName', label: 'ชื่อลูกค้า', type: 'text', wch: 34 },
  { key: 'InvoiceCount', label: 'บิลขาย', type: 'integer', wch: 11, sum: true },
  { key: 'ActualTon', label: 'ขายจริง (ตัน)', type: 'quantity', precision: 3, wch: 15, sum: true },
  { key: 'ActualBag', label: 'กระสอบ', type: 'integer', wch: 13, sum: true },
  { key: 'ActualAmt', label: 'ยอดขายสุทธิ (บาท)', type: 'money', precision: 2, wch: 18, sum: true },
  { key: 'SoCount', label: 'จำนวน SO', type: 'integer', wch: 11, sum: true },
  { key: 'SoTon', label: 'ยอดจอง SO (ตัน)', type: 'quantity', precision: 3, wch: 16, sum: true },
  { key: 'SoAmt', label: 'มูลค่า SO (บาท)', type: 'money', precision: 2, wch: 18, sum: true },
]);

function sumCellsFormula(colIdx, rowIndices) {
  if (!rowIndices || rowIndices.length === 0) return null;
  const colL = colLetter(colIdx);
  if (rowIndices.length === 1) {
    return `SUM(${colL}${rowIndices[0] + 1}:${colL}${rowIndices[0] + 1})`;
  }
  return `SUM(${rowIndices.map((r) => `${colL}${r + 1}`).join(',')})`;
}

/**
 * Builds a rich 2-sheet Excel workbook for the Unified Sales Performance & Target report:
 *  - Sheet 1: สรุปตามผังองค์กร (org-team grouped with live SUM team subtotals, SUM grand total,
 *    ROUND(ton*20,0) bags, and IF(Target>0,ROUND(Actual/Target*100,2),0) achievement %)
 *  - Sheet 2: รายละเอียดรายพนักงาน-ลูกค้า (grouped by salesperson with per-salesperson SUM subtotals)
 *
 * Accepts either:
 *  - buildUnifiedSalesExcelWorkbook(reportData, header)
 *  - buildUnifiedSalesExcelWorkbook(existingWorkbook, reportData, header)
 */
function buildUnifiedSalesExcelWorkbook(arg1, arg2, arg3) {
  let wb;
  let reportData;
  let header;
  if (arg1 && Array.isArray(arg1.SheetNames) && arg1.Sheets && typeof arg1.Sheets === 'object') {
    wb = arg1;
    reportData = arg2 || {};
    header = arg3 || {};
  } else {
    wb = XLSX.utils.book_new();
    reportData = arg1 || {};
    header = arg2 || {};
  }

  const meta = reportData.meta || {};
  const rows = Array.isArray(reportData.rows) ? reportData.rows : [];
  const groups = Array.isArray(meta.groups) ? meta.groups : [];
  const pages = Array.isArray(meta.salespersonPages) ? meta.salespersonPages : [];
  const grandTotal = meta.grandTotal || reportData.total || {};

  const companyTitle = header.companyNameTh || 'บริษัท เวิลด์ เฟอท จำกัด';
  const reportTitle = reportData.title || reportData.name || 'รายงานสรุปยอดขายและเทียบเป้าหมายตามผังองค์กร (Sales Performance & Target)';
  const fromTh = meta.from ? (formatThaiBeDate(meta.from, false) || meta.from) : '';
  const toTh = meta.to ? (formatThaiBeDate(meta.to, false) || meta.to) : '';
  const scopeLabel = meta.scope?.scopeLabel || '';
  const isSelfOnly = Boolean(meta.scope?.isSelfOnly);
  const targetLabel = meta.targetSummary?.label || '';
  const stamp = reportData.isoStamp
    ? `${reportData.isoStamp.code} Rev.${reportData.isoStamp.revision} ${formatThaiBeDate(reportData.isoStamp.effectiveDate, false) || ''}`.trim()
    : '';

  // ── Sheet 1: สรุปตามผังองค์กร ─────────────────────────────────────────
  const aoa1 = [
    [companyTitle],
    [reportTitle],
    [`ช่วงวันที่: ${fromTh} ถึง ${toTh}  |  ขอบเขต: ${scopeLabel || '-'}  |  เป้าหมาย: ${targetLabel || '-'}`],
    [`พิมพ์เมื่อ: ${formatThaiBeDate(new Date(), true)}`],
  ];
  if (meta.filters?.customerSearch) {
    aoa1.push([`ตัวกรองลูกค้า: "${meta.filters.customerSearch}" (คำนวณยอดรวมใหม่เฉพาะลูกค้าที่กรอง)`]);
  }
  if (stamp) aoa1.push([stamp]);
  aoa1.push([]);
  aoa1.push(UNIFIED_SUMMARY_COLS.map((c) => c.label));

  const merges1 = [];
  const detailRowMeta1 = [];
  const subtotalRowMeta1 = [];

  const summaryGroups = groups.length > 0
    ? groups
    : (rows.length > 0
        ? [{ groupKey: rows[0]._groupKey || 'ALL', groupName: rows[0].OrgGroupName || 'ทั้งหมด', rowCount: rows.length, subtotal: grandTotal }]
        : []);
  const skipDuplicateTotals = isSelfOnly && summaryGroups.length === 1 && rows.length === 1;

  for (const grp of summaryGroups) {
    const grpRows = groups.length > 0
      ? rows.filter((r) => r._groupKey === grp.groupKey)
      : rows;
    if (grpRows.length === 0) continue;

    const realCount = grpRows.filter((r) => !r.isUnassigned).length;
    const hasUnassigned = grpRows.some((r) => r.isUnassigned);
    const countLabel = hasUnassigned
      ? (realCount > 0 ? `(${realCount} คน + ไม่ระบุพนักงานขาย)` : '(รายการไม่ระบุพนักงานขาย)')
      : `(${realCount} คน)`;

    const bannerIdx = aoa1.length;
    aoa1.push([`สายงาน / ทีม: ${grp.groupName} ${countLabel}`]);
    merges1.push({ s: { r: bannerIdx, c: 0 }, e: { r: bannerIdx, c: UNIFIED_SUMMARY_COLS.length - 1 } });

    const firstDataIdx = aoa1.length;
    for (const r of grpRows) {
      const rowIdx = aoa1.length;
      const positionDisplay = r.isUnassigned
        ? 'ไม่ระบุตำแหน่ง — คีย์ตรงใน WinSpeed (ไม่ระบุเซลล์)'
        : String(r.PositionName || '');
      aoa1.push([
        String(r.SalesName || ''),
        positionDisplay,
        Number(r.InvoiceCount || 0),
        Number(r.ActualTon || 0),
        Number(r.ActualBag || 0),
        Number(r.ActualAmt || 0),
        Number(r.SoCount || 0),
        Number(r.SoTon || 0),
        Number(r.SoAmt || 0),
        r.TargetAmt != null && Number.isFinite(Number(r.TargetAmt)) ? Number(r.TargetAmt) : '',
        r.AchievedPct != null && Number.isFinite(Number(r.AchievedPct)) ? Number(r.AchievedPct) : '',
        String(r.TargetState || ''),
      ]);
      detailRowMeta1.push({ rowIdx, row: r });
    }
    const lastDataIdx = aoa1.length - 1;

    if (!skipDuplicateTotals) {
      const subIdx = aoa1.length;
      const sub = grp.subtotal || {};
      const hasGrpTarget = sub.TargetAmt != null && Number.isFinite(Number(sub.TargetAmt));
      aoa1.push([
        `รวมทีม: ${grp.groupName}`,
        '',
        Number(sub.InvoiceCount || 0),
        Number(sub.ActualTon || 0),
        Number(sub.ActualBag || 0),
        Number(sub.ActualAmt || 0),
        Number(sub.SoCount || 0),
        Number(sub.SoTon || 0),
        Number(sub.SoAmt || 0),
        hasGrpTarget ? Number(sub.TargetAmt) : '',
        sub.AchievedPct != null && Number.isFinite(Number(sub.AchievedPct)) ? Number(sub.AchievedPct) : '',
        '',
      ]);
      subtotalRowMeta1.push({
        rowIdx: subIdx,
        firstDataIdx,
        lastDataIdx,
        subtotal: sub,
        hasTarget: hasGrpTarget,
      });
    }
  }

  let grandTotalRowIdx1 = null;
  if (!skipDuplicateTotals && subtotalRowMeta1.length > 0) {
    grandTotalRowIdx1 = aoa1.length;
    const hasGrandTarget = grandTotal.TargetAmt != null && Number.isFinite(Number(grandTotal.TargetAmt));
    aoa1.push([
      'รวมทั้งสิ้น (Grand Total)',
      '',
      Number(grandTotal.InvoiceCount || 0),
      Number(grandTotal.ActualTon || 0),
      Number(grandTotal.ActualBag || 0),
      Number(grandTotal.ActualAmt || 0),
      Number(grandTotal.SoCount || 0),
      Number(grandTotal.SoTon || 0),
      Number(grandTotal.SoAmt || 0),
      hasGrandTarget ? Number(grandTotal.TargetAmt) : '',
      grandTotal.AchievedPct != null && Number.isFinite(Number(grandTotal.AchievedPct)) ? Number(grandTotal.AchievedPct) : '',
      '',
    ]);
  }

  const ws1 = XLSX.utils.aoa_to_sheet(aoa1);
  ws1['!cols'] = UNIFIED_SUMMARY_COLS.map((c) => ({ wch: c.wch }));
  if (merges1.length > 0) ws1['!merges'] = merges1;

  // Apply row-level formulas & number formats on Sheet 1
  for (const { rowIdx, row } of detailRowMeta1) {
    UNIFIED_SUMMARY_COLS.forEach((c, cIdx) => {
      if (['money', 'quantity', 'integer', 'percent'].includes(c.type)) {
        setNumberFormat(ws1, rowIdx, cIdx, numFmtForCol(c));
      }
    });
    setFormula(
      ws1,
      rowIdx,
      4, // ActualBag
      `ROUND(${addr(rowIdx, 3)}*20,0)`,
      Number(row.ActualBag || 0),
      '#,##0',
    );
    if (row.TargetAmt != null && Number(row.TargetAmt) > 0 && isFiniteNum(Number(row.AchievedPct))) {
      setFormula(
        ws1,
        rowIdx,
        10, // AchievedPct
        `IF(${addr(rowIdx, 9)}>0,ROUND(${addr(rowIdx, 5)}/${addr(rowIdx, 9)}*100,2),0)`,
        Number(row.AchievedPct),
        '#,##0.00',
      );
    }
  }

  // Apply Team Subtotal SUM & AchievedPct formulas on Sheet 1
  for (const st of subtotalRowMeta1) {
    UNIFIED_SUMMARY_COLS.forEach((c, cIdx) => {
      if (c.sum) {
        const colL = colLetter(cIdx);
        setFormula(
          ws1,
          st.rowIdx,
          cIdx,
          `SUM(${colL}${st.firstDataIdx + 1}:${colL}${st.lastDataIdx + 1})`,
          Number(st.subtotal?.[c.key] || 0),
          numFmtForCol(c),
        );
      }
    });
    if (st.hasTarget) {
      const colL = colLetter(9);
      setFormula(
        ws1,
        st.rowIdx,
        9,
        `SUM(${colL}${st.firstDataIdx + 1}:${colL}${st.lastDataIdx + 1})`,
        Number(st.subtotal.TargetAmt || 0),
        '#,##0.00',
      );
      if (Number(st.subtotal.TargetAmt) > 0 && st.subtotal.AchievedPct != null) {
        setFormula(
          ws1,
          st.rowIdx,
          10,
          `IF(${addr(st.rowIdx, 9)}>0,ROUND(${addr(st.rowIdx, 5)}/${addr(st.rowIdx, 9)}*100,2),0)`,
          Number(st.subtotal.AchievedPct),
          '#,##0.00',
        );
      }
    }
  }

  // Apply Grand Total SUM & AchievedPct formulas on Sheet 1
  if (grandTotalRowIdx1 != null) {
    const subRows = subtotalRowMeta1.map((s) => s.rowIdx);
    UNIFIED_SUMMARY_COLS.forEach((c, cIdx) => {
      if (c.sum) {
        setFormula(
          ws1,
          grandTotalRowIdx1,
          cIdx,
          sumCellsFormula(cIdx, subRows),
          Number(grandTotal[c.key] || 0),
          numFmtForCol(c),
        );
      }
    });
    const targetSubRows = subtotalRowMeta1.filter((s) => s.hasTarget).map((s) => s.rowIdx);
    if (targetSubRows.length > 0 && grandTotal.TargetAmt != null) {
      setFormula(
        ws1,
        grandTotalRowIdx1,
        9,
        sumCellsFormula(9, targetSubRows),
        Number(grandTotal.TargetAmt || 0),
        '#,##0.00',
      );
      if (Number(grandTotal.TargetAmt) > 0 && grandTotal.AchievedPct != null) {
        setFormula(
          ws1,
          grandTotalRowIdx1,
          10,
          `IF(${addr(grandTotalRowIdx1, 9)}>0,ROUND(${addr(grandTotalRowIdx1, 5)}/${addr(grandTotalRowIdx1, 9)}*100,2),0)`,
          Number(grandTotal.AchievedPct),
          '#,##0.00',
        );
      }
    }
  }
  setLandscapePageSetup(ws1);

  // ── Sheet 2: รายละเอียดรายพนักงาน-ลูกค้า ────────────────────────────────
  const aoa2 = [
    [companyTitle],
    [`รายละเอียดรายพนักงานขายและลูกค้า — ${reportTitle}`],
    [`ช่วงวันที่: ${fromTh} ถึง ${toTh}  |  ขอบเขต: ${scopeLabel || '-'}`],
    [],
    UNIFIED_DETAIL_COLS.map((c) => c.label),
  ];

  const merges2 = [];
  const detailRowMeta2 = [];
  const spSubtotalMeta2 = [];

  for (const sp of pages) {
    const bannerIdx = aoa2.length;
    const targetNote = sp.summary?.TargetAmt != null
      ? `  |  เป้า: ${Number(sp.summary.TargetAmt).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท (${sp.summary.AchievedPct != null ? `${sp.summary.AchievedPct}%` : '-'})`
      : '';
    const unassignedNote = sp.isUnassigned
      ? `  |  ${sp.unassignedNote || 'รายการคีย์ตรงใน WinSpeed โดยไม่ระบุพนักงานขาย'}`
      : '';
    aoa2.push([
      `พนักงานขาย: ${sp.salesName || ''} (${sp.positionName || ''}) — ${sp.orgGroupName || ''}${targetNote}${unassignedNote}`,
    ]);
    merges2.push({ s: { r: bannerIdx, c: 0 }, e: { r: bannerIdx, c: UNIFIED_DETAIL_COLS.length - 1 } });

    const customers = Array.isArray(sp.customers) ? sp.customers : [];
    const firstCustIdx = aoa2.length;
    for (const c of customers) {
      const rowIdx = aoa2.length;
      aoa2.push([
        String(c.CustCode || ''),
        String(c.CustName || ''),
        Number(c.InvoiceCount || 0),
        Number(c.ActualTon || 0),
        Number(c.ActualBag || 0),
        Number(c.ActualAmt || 0),
        Number(c.SoCount || 0),
        Number(c.SoTon || 0),
        Number(c.SoAmt || 0),
      ]);
      detailRowMeta2.push({ rowIdx, cust: c });
    }
    const lastCustIdx = aoa2.length - 1;

    const subIdx = aoa2.length;
    const sum = sp.summary || {};
    aoa2.push([
      '',
      `รวม: ${sp.salesName || ''}`,
      Number(sum.InvoiceCount || 0),
      Number(sum.ActualTon || 0),
      Number(sum.ActualBag || 0),
      Number(sum.ActualAmt || 0),
      Number(sum.SoCount || 0),
      Number(sum.SoTon || 0),
      Number(sum.SoAmt || 0),
    ]);
    spSubtotalMeta2.push({
      rowIdx: subIdx,
      firstCustIdx,
      lastCustIdx,
      hasCustomers: customers.length > 0,
      summary: sum,
    });
  }

  let grandTotalRowIdx2 = null;
  if (spSubtotalMeta2.length > 0) {
    grandTotalRowIdx2 = aoa2.length;
    aoa2.push([
      '',
      'รวมทั้งสิ้น (ทุกพนักงาน)',
      Number(grandTotal.InvoiceCount || 0),
      Number(grandTotal.ActualTon || 0),
      Number(grandTotal.ActualBag || 0),
      Number(grandTotal.ActualAmt || 0),
      Number(grandTotal.SoCount || 0),
      Number(grandTotal.SoTon || 0),
      Number(grandTotal.SoAmt || 0),
    ]);
  }

  const ws2 = XLSX.utils.aoa_to_sheet(aoa2);
  ws2['!cols'] = UNIFIED_DETAIL_COLS.map((c) => ({ wch: c.wch }));
  if (merges2.length > 0) ws2['!merges'] = merges2;

  // Format customer detail rows + live bag formulas + string CustCode
  for (const { rowIdx, cust } of detailRowMeta2) {
    const codeRef = addr(rowIdx, 0);
    if (ws2[codeRef]) {
      ws2[codeRef].t = 's';
      ws2[codeRef].v = String(cust.CustCode || '');
    }
    UNIFIED_DETAIL_COLS.forEach((c, cIdx) => {
      if (['money', 'quantity', 'integer'].includes(c.type)) {
        setNumberFormat(ws2, rowIdx, cIdx, numFmtForCol(c));
      }
    });
    setFormula(
      ws2,
      rowIdx,
      4, // ActualBag
      `ROUND(${addr(rowIdx, 3)}*20,0)`,
      Number(cust.ActualBag || 0),
      '#,##0',
    );
  }

  // Per-salesperson SUM subtotals on Sheet 2
  for (const spSub of spSubtotalMeta2) {
    UNIFIED_DETAIL_COLS.forEach((c, cIdx) => {
      if (!c.sum) return;
      if (spSub.hasCustomers) {
        const colL = colLetter(cIdx);
        setFormula(
          ws2,
          spSub.rowIdx,
          cIdx,
          `SUM(${colL}${spSub.firstCustIdx + 1}:${colL}${spSub.lastCustIdx + 1})`,
          Number(spSub.summary?.[c.key] || 0),
          numFmtForCol(c),
        );
      } else {
        setNumberFormat(ws2, spSub.rowIdx, cIdx, numFmtForCol(c));
      }
    });
  }

  // Grand Total SUM on Sheet 2
  if (grandTotalRowIdx2 != null) {
    const spSubRows = spSubtotalMeta2.map((s) => s.rowIdx);
    UNIFIED_DETAIL_COLS.forEach((c, cIdx) => {
      if (!c.sum) return;
      setFormula(
        ws2,
        grandTotalRowIdx2,
        cIdx,
        sumCellsFormula(cIdx, spSubRows),
        Number(grandTotal[c.key] || 0),
        numFmtForCol(c),
      );
    });
  }
  setLandscapePageSetup(ws2);

  XLSX.utils.book_append_sheet(wb, ws1, UNIFIED_SUMMARY_SHEET_NAME);
  XLSX.utils.book_append_sheet(wb, ws2, UNIFIED_DETAIL_SHEET_NAME);
  return wb;
}

module.exports = {
  applyReportFormulas,
  numFmtForCol,
  buildUnifiedSalesExcelWorkbook,
  UNIFIED_SUMMARY_SHEET_NAME,
  UNIFIED_DETAIL_SHEET_NAME,
};
