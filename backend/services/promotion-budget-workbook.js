'use strict';

const XLSX = require('xlsx');
const {
  addr,
  setFormula,
  setNumberFormat,
  setLandscapePageSetup,
} = require('./excel-formula-utils');
const { applyReportFormulas } = require('./report-excel-formulas');
const { formatThaiBeDate } = require('./thai-format');

function fmtBeDateCell(v) {
  return formatThaiBeDate(v, false) || v || '';
}

function fmtFilterSummary(filters = {}) {
  const out = {};
  for (const [k, v] of Object.entries(filters || {})) {
    out[k] = /^\d{4}-\d{2}-\d{2}$/.test(String(v || '').trim()) ? (formatThaiBeDate(v, false) || v) : v;
  }
  return JSON.stringify(out);
}

function workbook(data) {
  const wb = XLSX.utils.book_new();
  const stamp = data.isoStamp
    ? `${data.isoStamp.code} Rev.${data.isoStamp.revision} ${formatThaiBeDate(data.isoStamp.effectiveDate, false) || ''}`.trim()
    : '';

  function add(name, rows) {
    const sheet = XLSX.utils.aoa_to_sheet([[data.title], [stamp], ...rows]);
    sheet['!cols'] = [
      { wch: 22 },
      { wch: 30 },
      { wch: 35 },
      { wch: 24 },
      { wch: 24 },
      { wch: 20 },
      { wch: 20 },
    ];
    setLandscapePageSetup(sheet);
    XLSX.utils.book_append_sheet(wb, sheet, name);
    return sheet;
  }

  // Sheet 1: Report
  const context = [
    ['รอบปี', fmtBeDateCell(data.meta?.periodFrom), fmtBeDateCell(data.meta?.periodTo)],
    ['ฐานข้อมูลรายงาน', data.meta?.basis || ''],
    ['เงื่อนไข', fmtFilterSummary(data.meta?.filters)],
  ];
  if (data.meta?.missingPlanDetailsCount) {
    context.push(['ข้อมูลไม่ครบ: แผนเดิมยังไม่มีรายละเอียดประมาณการ', data.meta.missingPlanDetailsCount]);
  }
  const budgetSummaryList = Array.isArray(data.meta?.budgetSummary) ? data.meta.budgetSummary : [];
  let budgetStartIdx = null;
  let budgetTotIdx = null;
  if (budgetSummaryList.length) {
    context.push(['ภาค / หน่วยงาน', 'วงเงินรายปี', 'ประมาณการ', 'คงเหลือหลังประมาณการ']);
    budgetStartIdx = 2 + context.length; // 2 title/stamp rows precede context
    for (const s of budgetSummaryList) {
      context.push([
        s.region,
        Number(s.allocatedAmount || 0),
        Number(s.estimatedAmount || 0),
        Math.round((Number(s.allocatedAmount || 0) - Number(s.estimatedAmount || 0)) * 100) / 100,
      ]);
    }
    const bAllocTot = Math.round(budgetSummaryList.reduce((sum, s) => sum + Number(s.allocatedAmount || 0), 0) * 100) / 100;
    const bEstTot = Math.round(budgetSummaryList.reduce((sum, s) => sum + Number(s.estimatedAmount || 0), 0) * 100) / 100;
    budgetTotIdx = 2 + context.length;
    context.push(['รวมงบประมาณ', bAllocTot, bEstTot, Math.round((bAllocTot - bEstTot) * 100) / 100]);
  }

  const reportPreRows = [...context, [], data.columns.map(c => c.label)];
  const dataStartRowIdx = 2 + reportPreRows.length;
  const dataRows = data.rows.map(r => data.columns.map(c => {
    const val = r[c.key];
    if (val === null || val === undefined) return '';
    if (c.type === 'date') return formatThaiBeDate(val, false) || String(val);
    if (c.type === 'datetime') return formatThaiBeDate(val, true) || String(val);
    return val;
  }));
  const totals = data.columns.map((c, i) =>
    i === 0
      ? 'รวมข้อมูลที่แสดง'
      : c.aggregation === 'sum'
        ? data.rows.reduce((s, r) => s + Math.round(Number(r[c.key] || 0) * 100), 0) / 100
        : '',
  );
  const totalRowIdx = dataRows.length > 0 ? dataStartRowIdx + dataRows.length : null;
  const reportSheet = add('Report', [...reportPreRows, ...dataRows, ...(dataRows.length > 0 ? [totals] : [])]);

  if (budgetStartIdx != null) {
    for (let i = 0; i < budgetSummaryList.length; i++) {
      const r = budgetStartIdx + i;
      const s = budgetSummaryList[i];
      const rem = Math.round((Number(s.allocatedAmount || 0) - Number(s.estimatedAmount || 0)) * 100) / 100;
      setNumberFormat(reportSheet, r, 1, '#,##0.00');
      setNumberFormat(reportSheet, r, 2, '#,##0.00');
      setFormula(reportSheet, r, 3, `B${r + 1}-C${r + 1}`, rem, '#,##0.00');
    }
    if (budgetTotIdx != null) {
      const first1 = budgetStartIdx + 1;
      const last1 = budgetTotIdx;
      const bAllocTot = Math.round(budgetSummaryList.reduce((sum, s) => sum + Number(s.allocatedAmount || 0), 0) * 100) / 100;
      const bEstTot = Math.round(budgetSummaryList.reduce((sum, s) => sum + Number(s.estimatedAmount || 0), 0) * 100) / 100;
      setFormula(reportSheet, budgetTotIdx, 1, `SUM(B${first1}:B${last1})`, bAllocTot, '#,##0.00');
      setFormula(reportSheet, budgetTotIdx, 2, `SUM(C${first1}:C${last1})`, bEstTot, '#,##0.00');
      setFormula(reportSheet, budgetTotIdx, 3, `B${budgetTotIdx + 1}-C${budgetTotIdx + 1}`, Math.round((bAllocTot - bEstTot) * 100) / 100, '#,##0.00');
    }
  }
  applyReportFormulas(reportSheet, data, dataStartRowIdx, totalRowIdx);

  // Sheet 2: Annual Summary
  const annualMetaRows = [
    ['รอบปี', fmtBeDateCell(data.meta?.periodFrom), fmtBeDateCell(data.meta?.periodTo)],
    ['ฐานข้อมูลรายงาน', data.meta?.basis || ''],
    ['ภาค / หน่วยงาน', 'วงเงินรายปี', 'ประมาณการ', 'คงเหลือหลังประมาณการ'],
  ];
  const annStartRow = 2 + annualMetaRows.length;
  const annRows = budgetSummaryList.map(s => [
    s.region,
    Number(s.allocatedAmount || 0),
    Number(s.estimatedAmount || 0),
    Number(s.allocatedAmount || 0) - Number(s.estimatedAmount || 0),
  ]);
  const annTotAlloc = budgetSummaryList.reduce((sum, s) => sum + Number(s.allocatedAmount || 0), 0);
  const annTotEst = budgetSummaryList.reduce((sum, s) => sum + Number(s.estimatedAmount || 0), 0);
  const annTotRowIdx = annStartRow + annRows.length;
  const annSheet = add('Annual Summary', [
    ...annualMetaRows,
    ...annRows,
    ...(annRows.length > 0 ? [['รวมทั้งสิ้น', annTotAlloc, annTotEst, annTotAlloc - annTotEst]] : []),
  ]);
  for (let i = 0; i < annRows.length; i++) {
    const r = annStartRow + i;
    setNumberFormat(annSheet, r, 1, '#,##0.00');
    setNumberFormat(annSheet, r, 2, '#,##0.00');
    setFormula(annSheet, r, 3, `B${r + 1}-C${r + 1}`, annRows[i][3], '#,##0.00');
  }
  if (annRows.length > 0) {
    setFormula(annSheet, annTotRowIdx, 1, `SUM(B${annStartRow + 1}:B${annTotRowIdx})`, annTotAlloc, '#,##0.00');
    setFormula(annSheet, annTotRowIdx, 2, `SUM(C${annStartRow + 1}:C${annTotRowIdx})`, annTotEst, '#,##0.00');
    setFormula(annSheet, annTotRowIdx, 3, `B${annTotRowIdx + 1}-C${annTotRowIdx + 1}`, annTotAlloc - annTotEst, '#,##0.00');
  }

  // Sheet 3: Branch Summary
  if (data.meta?.branchSummary?.length) {
    const bList = data.meta.branchSummary;
    const bStart = 3; // 2 title rows + 1 header row
    const bTot = bList.reduce((sum, b) => sum + Number(b.estimatedAmount || 0), 0);
    const bSheet = add('Branch Summary', [
      ['รหัสสายงาน', 'สายงานเจ้าของแผน', 'ประมาณการรวม'],
      ...bList.map(b => [b.branchPositionCode, b.branchName, Number(b.estimatedAmount || 0)]),
      ['', 'รวมทั้งสิ้น', bTot],
    ]);
    for (let i = 0; i < bList.length; i++) {
      setNumberFormat(bSheet, bStart + i, 2, '#,##0.00');
    }
    setFormula(bSheet, bStart + bList.length, 2, `SUM(C${bStart + 1}:C${bStart + bList.length})`, bTot, '#,##0.00');
  }

  // Sheet 4 & 5: Projects & Participants
  const projects = data.meta?.projects || [];
  if (projects.length) {
    const pStart = 3;
    const pTotBudget = projects.reduce((sum, p) => sum + (Number(p.budgetAmount) || 0), 0);
    const pSheet = add('Projects', [
      ['โครงการ', 'หมวด', 'อ้างอิง', 'ภาค', 'วงเงิน', 'เริ่ม', 'ถึง', 'วัตถุประสงค์', 'สูตรอ้างอิง', 'สิทธิประโยชน์', 'ราคา NET อ้างอิง', 'หมายเหตุ'],
      ...projects.map(p => [p.title, p.category, p.refDoc, p.region, p.budgetAmount ?? '', fmtBeDateCell(p.validFrom), fmtBeDateCell(p.validTo), p.objective, p.goodCodePattern, p.returnType, p.netPrice ?? '', p.note]),
      ['', '', '', 'รวมวงเงิน', pTotBudget, '', '', '', '', '', '', ''],
    ]);
    for (let i = 0; i < projects.length; i++) {
      setNumberFormat(pSheet, pStart + i, 4, '#,##0.00');
      if (projects[i].netPrice !== '' && projects[i].netPrice != null) {
        setNumberFormat(pSheet, pStart + i, 10, '#,##0.00');
      }
    }
    setFormula(pSheet, pStart + projects.length, 4, `SUM(E${pStart + 1}:E${pStart + projects.length})`, pTotBudget, '#,##0.00');

    add('Participants', [
      ['โครงการ', 'ประเภท', 'ชื่อ / ลูกค้า', 'ตำแหน่ง / รหัสลูกค้า', 'แผนก / หมายเหตุ'],
      ...projects.flatMap(p => [
        ...(p.internalParticipants || []).map(v => [p.title, 'ภายใน', v.name, v.role, v.dept]),
        ...(p.externalParticipants || []).map(v => [p.title, 'ภายนอก', v.custName, v.custCode, v.note]),
      ]),
    ]);
  }

  if (data.meta?.signatures) {
    add('Approval', [
      ['ขั้น', 'ผู้ลงนาม', 'วันที่/เวลา (พ.ศ. 24 ชม.)'],
      ...['prepared', 'reviewed', 'approved'].map(k => [
        k,
        data.meta.signatures[k] || '',
        formatThaiBeDate(data.meta.signatures[k + 'At'], true) || '',
      ]),
    ]);
  }

  return wb;
}

module.exports = { workbook };
