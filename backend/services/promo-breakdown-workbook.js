'use strict';

const XLSX = require('xlsx');
const {
  addr,
  colLetter,
  quoteSheet,
  setFormula,
  setNumberFormat,
  setLandscapePageSetup,
} = require('./excel-formula-utils');

const PROMO_REGION_ORDER = [
  'ภาคเหนือ',
  'ภาคกลาง',
  'ภาคตะวันออก',
  'ภาคอีสานบน',
  'ภาคอีสานกลาง',
  'ภาคอีสานล่าง',
  'ภาคใต้',
  'โรงงานน้ำตาล',
  'ปุ๋ยเทพ (1)',
  'ปุ๋ยเทพ (2)',
];

function sortRegions(allocations = []) {
  const rank = new Map(PROMO_REGION_ORDER.map((r, i) => [r, i]));
  return [...allocations].sort((a, b) => {
    const ra = rank.has(a.Region) ? rank.get(a.Region) : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b.Region) ? rank.get(b.Region) : Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    return String(a.Region || '').localeCompare(String(b.Region || ''));
  });
}

function n2(v) {
  const num = Number(v || 0);
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : 0;
}

function workbook(plan) {
  const wb = XLSX.utils.book_new();
  const beYear = Number(plan.PeriodYear) < 2400 ? Number(plan.PeriodYear) + 543 : Number(plan.PeriodYear);
  const sortedAllocs = sortRegions(plan.allocations || []);
  const regions = sortedAllocs.map(a => String(a.Region));
  const pb = plan.document?.promoBreakdown || {
    bagSectionSubtitle: 'ขนาด 12x3x17',
    bagUnitPriceLabel: 'หน่วย (11-11.5/ใบ)',
    bagAmountByRegion: {},
    shirtUnitPriceLabel: 'หน่วย (37/ตัว)',
    shirtQtyByRegion: {},
    shirtAmountByRegion: {},
    bagItems: [],
    salesEvents: [],
    radioByRegion: {},
    otherByRegion: {},
    remark: '',
  };

  const sumRegions = fn => regions.reduce((s, r) => s + fn(r), 0);
  const bagQtyTotal = r => (pb.bagItems || []).reduce((s, it) => s + Number(it.qtyByRegion?.[r] || 0), 0);
  const eventTotal = r => (pb.salesEvents || []).filter(e => e.region === r).reduce((s, e) => s + n2(e.amount), 0);
  const colTotal = r => n2(
    n2(pb.bagAmountByRegion?.[r]) +
    n2(pb.shirtAmountByRegion?.[r]) +
    eventTotal(r) +
    n2(pb.radioByRegion?.[r]) +
    n2(pb.otherByRegion?.[r])
  );

  // Sheet 2 data: รายชื่อลูกค้า_1.3 (allows live SUMIF link from Sheet 1)
  const customerSheetName = 'รายชื่อลูกค้า_1.3';
  const sortedEvents = [];
  for (const r of regions) {
    for (const ev of (pb.salesEvents || []).filter(e => e.region === r)) {
      sortedEvents.push(ev);
    }
  }
  const evOther = (pb.salesEvents || []).filter(e => !regions.includes(e.region));
  sortedEvents.push(...evOther);

  const rows = [];
  const pushRow = (arr) => {
    const idx = rows.length;
    rows.push(arr);
    return idx;
  };

  pushRow([`ประมาณการงบค่าใช้จ่ายส่งเสริมการขายและโฆษณาประชาสัมพันธ์ ปี พ.ศ. ${beYear}`]);
  pushRow([`อ้างอิงแผน #${plan.PlanId} · ${plan.Title || ''}`]);
  pushRow([]);
  const headerRowIdx = pushRow(['รายการ', ...regions, 'รวม']);
  const capRowIdx = pushRow([
    `งบฯ ปี ${beYear}`,
    ...sortedAllocs.map(a => n2(a.Amount)),
    n2(sumRegions(r => Number(sortedAllocs.find(a => a.Region === r)?.Amount || 0))),
  ]);
  pushRow(['1. ส่งเสริมการขาย']);
  pushRow(['1.1 กระเป๋ากระสอบ']);
  pushRow([`   ${pb.bagSectionSubtitle || 'ขนาด 12x3x17'}`]);

  const bagItemRowIndices = [];
  for (const it of (pb.bagItems || [])) {
    bagItemRowIndices.push(
      pushRow([
        `   ${it.label}`,
        ...regions.map(r => Number(it.qtyByRegion?.[r] || 0)),
        sumRegions(r => Number(it.qtyByRegion?.[r] || 0)),
      ])
    );
  }

  const bagQtySumRowIdx = pushRow([
    `   ${pb.bagUnitPriceLabel || 'หน่วย (11-11.5/ใบ)'}`,
    ...regions.map(r => bagQtyTotal(r)),
    sumRegions(r => bagQtyTotal(r)),
  ]);
  const bagAmtRowIdx = pushRow([
    '   มูลค่า (บาท)',
    ...regions.map(r => n2(pb.bagAmountByRegion?.[r])),
    n2(sumRegions(r => n2(pb.bagAmountByRegion?.[r]))),
  ]);
  pushRow(['1.2 เสื้อยืดแขนยาว']);
  const shirtQtyRowIdx = pushRow([
    `   ${pb.shirtUnitPriceLabel || 'หน่วย (37/ตัว)'}`,
    ...regions.map(r => Number(pb.shirtQtyByRegion?.[r] || 0)),
    sumRegions(r => Number(pb.shirtQtyByRegion?.[r] || 0)),
  ]);
  const shirtAmtRowIdx = pushRow([
    '   มูลค่า (บาท)',
    ...regions.map(r => n2(pb.shirtAmountByRegion?.[r])),
    n2(sumRegions(r => n2(pb.shirtAmountByRegion?.[r]))),
  ]);
  const eventSumRowIdx = pushRow([
    '1.3 จัดงานขายฯ',
    ...regions.map(r => eventTotal(r)),
    n2(sumRegions(r => eventTotal(r))),
  ]);

  const eventsByRegion = new Map(regions.map(r => [r, (pb.salesEvents || []).filter(e => e.region === r)]));
  const maxEvents = Math.max(0, ...regions.map(r => eventsByRegion.get(r).length));
  for (let i = 0; i < maxEvents; i++) {
    pushRow([
      i === 0 ? '   รายชื่อลูกค้า (งานขาย)' : '',
      ...regions.map(r => {
        const ev = eventsByRegion.get(r)[i];
        return ev ? `${ev.custName}: ${n2(ev.amount).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '';
      }),
      '',
    ]);
  }

  const radioRowIdx = pushRow([
    '2. โฆษณา/วิทยุ',
    ...regions.map(r => n2(pb.radioByRegion?.[r])),
    n2(sumRegions(r => n2(pb.radioByRegion?.[r]))),
  ]);
  const otherRowIdx = pushRow([
    '3. อื่นๆ',
    ...regions.map(r => n2(pb.otherByRegion?.[r])),
    n2(sumRegions(r => n2(pb.otherByRegion?.[r]))),
  ]);
  const grandTotalRowIdx = pushRow([
    'รวม',
    ...regions.map(r => colTotal(r)),
    n2(sumRegions(r => colTotal(r))),
  ]);
  const remainRowIdx = pushRow([
    'คงเหลือเทียบงบปี',
    ...sortedAllocs.map(a => n2(Number(a.Amount || 0) - colTotal(a.Region))),
    n2(sortedAllocs.reduce((s, a) => s + Number(a.Amount || 0), 0) - sumRegions(r => colTotal(r))),
  ]);
  pushRow([]);
  pushRow([`หมายเหตุ : ${pb.remark || '-'}`]);

  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet['!cols'] = [{ wch: 34 }, ...regions.map(() => ({ wch: 16 })), { wch: 18 }];

  const totalCol = 1 + regions.length;
  const firstRegCol = 1;
  const lastRegCol = regions.length;
  const hasRegions = regions.length > 0;
  const rowSumFmla = (rIdx) =>
    hasRegions
      ? `SUM(${addr(rIdx, firstRegCol)}:${addr(rIdx, lastRegCol)})`
      : '0';

  // Format numeric cells and inject live Excel formulas (2 decimals for money, 0 decimals for piece counts)
  for (let c = firstRegCol; c <= lastRegCol; c++) {
    setNumberFormat(sheet, capRowIdx, c, '#,##0.00');
    setNumberFormat(sheet, bagAmtRowIdx, c, '#,##0.00');
    setNumberFormat(sheet, shirtQtyRowIdx, c, '#,##0');
    setNumberFormat(sheet, shirtAmtRowIdx, c, '#,##0.00');
    setNumberFormat(sheet, radioRowIdx, c, '#,##0.00');
    setNumberFormat(sheet, otherRowIdx, c, '#,##0.00');
    for (const rIdx of bagItemRowIndices) {
      setNumberFormat(sheet, rIdx, c, '#,##0');
    }
  }

  // Row sums for "รวม" column on input rows
  const moneyInputRows = new Set([capRowIdx, bagAmtRowIdx, shirtAmtRowIdx, radioRowIdx, otherRowIdx]);
  for (const rIdx of [capRowIdx, ...bagItemRowIndices, bagAmtRowIdx, shirtQtyRowIdx, shirtAmtRowIdx, radioRowIdx, otherRowIdx]) {
    const cached = sheet[addr(rIdx, totalCol)]?.v ?? 0;
    setFormula(sheet, rIdx, totalCol, rowSumFmla(rIdx), cached, moneyInputRows.has(rIdx) ? '#,##0.00' : '#,##0');
  }

  // 1.1 Bag Qty Sum per region & total
  for (let c = firstRegCol; c <= lastRegCol; c++) {
    const colL = colLetter(c);
    const fmla = bagItemRowIndices.length > 0
      ? `SUM(${colL}${bagItemRowIndices[0] + 1}:${colL}${bagItemRowIndices[bagItemRowIndices.length - 1] + 1})`
      : '0';
    setFormula(sheet, bagQtySumRowIdx, c, fmla, sheet[addr(bagQtySumRowIdx, c)]?.v ?? 0, '#,##0');
  }
  setFormula(
    sheet,
    bagQtySumRowIdx,
    totalCol,
    rowSumFmla(bagQtySumRowIdx),
    sheet[addr(bagQtySumRowIdx, totalCol)]?.v ?? 0,
    '#,##0',
  );

  // 1.3 Event totals per region linked via SUMIF to Sheet 2 (`รายชื่อลูกค้า_1.3`)
  const qEvSheet = quoteSheet(customerSheetName);
  const evLastRow1 = 1 + Math.max(1, sortedEvents.length);
  for (let c = firstRegCol; c <= lastRegCol; c++) {
    const fmla = sortedEvents.length > 0
      ? `SUMIF(${qEvSheet}!$A$2:$A$${evLastRow1},${addr(headerRowIdx, c)},${qEvSheet}!$C$2:$C$${evLastRow1})`
      : '0';
    setFormula(sheet, eventSumRowIdx, c, fmla, sheet[addr(eventSumRowIdx, c)]?.v ?? 0, '#,##0.00');
  }
  setFormula(
    sheet,
    eventSumRowIdx,
    totalCol,
    rowSumFmla(eventSumRowIdx),
    sheet[addr(eventSumRowIdx, totalCol)]?.v ?? 0,
    '#,##0.00',
  );

  // Grand total ("รวม") per region & total
  for (let c = firstRegCol; c <= lastRegCol; c++) {
    const colL = colLetter(c);
    const fmla = `${colL}${bagAmtRowIdx + 1}+${colL}${shirtAmtRowIdx + 1}+${colL}${eventSumRowIdx + 1}+${colL}${radioRowIdx + 1}+${colL}${otherRowIdx + 1}`;
    setFormula(sheet, grandTotalRowIdx, c, fmla, sheet[addr(grandTotalRowIdx, c)]?.v ?? 0, '#,##0.00');
  }
  setFormula(
    sheet,
    grandTotalRowIdx,
    totalCol,
    rowSumFmla(grandTotalRowIdx),
    sheet[addr(grandTotalRowIdx, totalCol)]?.v ?? 0,
    '#,##0.00',
  );

  // Remaining ("คงเหลือเทียบงบปี") = cap - grand total for every region + total col
  for (let c = firstRegCol; c <= totalCol; c++) {
    const colL = colLetter(c);
    const fmla = `${colL}${capRowIdx + 1}-${colL}${grandTotalRowIdx + 1}`;
    setFormula(sheet, remainRowIdx, c, fmla, sheet[addr(remainRowIdx, c)]?.v ?? 0, '#,##0.00');
  }

  setLandscapePageSetup(sheet);
  XLSX.utils.book_append_sheet(wb, sheet, `งบส่งเสริม_${beYear}`);

  // Sheet 2: Customer Event Detail Schedule (`รายชื่อลูกค้า_1.3`)
  const evRows = [
    ['ภาค / หน่วยงาน', 'ชื่อลูกค้า', 'งบจัดงานขาย (บาท)'],
    ...sortedEvents.map(ev => [String(ev.region || ''), String(ev.custName || ''), n2(ev.amount)]),
  ];
  const evSum = n2(sortedEvents.reduce((s, ev) => s + n2(ev.amount), 0));
  const evTotalRowIdx = evRows.length;
  evRows.push(['', 'รวมงบจัดงานขายทั้งหมด (1.3)', evSum]);
  const evSheet = XLSX.utils.aoa_to_sheet(evRows);
  evSheet['!cols'] = [{ wch: 20 }, { wch: 36 }, { wch: 20 }];
  for (let r = 1; r < evTotalRowIdx; r++) {
    setNumberFormat(evSheet, r, 2, '#,##0.00');
  }
  if (sortedEvents.length > 0) {
    setFormula(evSheet, evTotalRowIdx, 2, `SUM(C2:C${evTotalRowIdx})`, evSum, '#,##0.00');
  } else {
    setFormula(evSheet, evTotalRowIdx, 2, '0', 0, '#,##0.00');
  }
  setLandscapePageSetup(evSheet);
  XLSX.utils.book_append_sheet(wb, evSheet, customerSheetName);

  return wb;
}

module.exports = { workbook };
