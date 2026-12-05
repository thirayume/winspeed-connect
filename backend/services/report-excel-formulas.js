'use strict';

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
      tryFormula(
        'TotalBag',
        () => {
          const t = numVal('TotalTon');
          return isFiniteNum(t) ? Math.round(t * 20) : null;
        },
        () => `ROUND(${ref('TotalTon')}*20,0)`,
        1,
      );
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
    } else if (reportType === 'sales-target-comparison') {
      tryFormula(
        'AchievedPct',
        () => {
          const a = numVal('ActualAmt');
          const t = numVal('TargetAmt');
          if (!isFiniteNum(a) || !isFiniteNum(t) || t <= 0) return null;
          return Math.round((a / t) * 10000) / 100;
        },
        () => `IF(${ref('TargetAmt')}>0,ROUND(${ref('ActualAmt')}/${ref('TargetAmt')}*100,2),"")`,
        0.05,
      );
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
      reportType === 'sales-target-comparison' &&
      colIdx.has('AchievedPct') &&
      colIdx.has('ActualAmt') &&
      colIdx.has('TargetAmt')
    ) {
      const actIdx = colIdx.get('ActualAmt');
      const tgtIdx = colIdx.get('TargetAmt');
      const pctIdx = colIdx.get('AchievedPct');
      const totTarget = rows.reduce((s, row) => s + (Number(row?.TargetAmt) || 0), 0);
      const totActual = rows.reduce((s, row) => s + (Number(row?.ActualAmt) || 0), 0);
      if (totTarget > 0) {
        setFormula(
          ws,
          totalRowIdx,
          tgtIdx,
          `SUM(${colLetter(tgtIdx)}${firstR + 1}:${colLetter(tgtIdx)}${lastR + 1})`,
          Number(totTarget.toFixed(2)),
          '#,##0.00',
        );
        setFormula(
          ws,
          totalRowIdx,
          pctIdx,
          `IF(${addr(totalRowIdx, tgtIdx)}>0,ROUND(${addr(totalRowIdx, actIdx)}/${addr(totalRowIdx, tgtIdx)}*100,2),"")`,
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

module.exports = { applyReportFormulas, numFmtForCol };
