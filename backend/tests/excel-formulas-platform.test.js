'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');

function roundtrip(wb) {
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  return XLSX.read(buf, { type: 'buffer', cellFormula: true });
}

function findCellByText(ws, substr) {
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
  for (let r = 0; r < rows.length; r++) {
    for (let c = 0; c < rows[r].length; c++) {
      if (String(rows[r][c] || '').includes(substr)) {
        return { r, c, rows };
      }
    }
  }
  return null;
}

test('promo-breakdown-workbook exports live SUM, SUMIF cross-sheet customer link, and remaining formulas in landscape', () => {
  const { workbook } = require('../services/promo-breakdown-workbook');
  const plan = {
    PlanId: 10,
    PeriodYear: 2569,
    Title: 'แผนประจำปี 2569',
    allocations: [
      { Region: 'ภาคเหนือ', Amount: 700000 },
      { Region: 'ภาคกลาง', Amount: 350000 },
    ],
    document: {
      promoBreakdown: {
        bagSectionSubtitle: 'ขนาด 12x3x17',
        bagUnitPriceLabel: 'หน่วย (11-11.5/ใบ)',
        bagAmountByRegion: { ภาคเหนือ: 99000, ภาคกลาง: 165000 },
        shirtUnitPriceLabel: 'หน่วย (37/ตัว)',
        shirtQtyByRegion: { ภาคเหนือ: 4000, ภาคกลาง: 5000 },
        shirtAmountByRegion: { ภาคเหนือ: 148000, ภาคกลาง: 185000 },
        bagItems: [
          { id: 'b1', label: '16-8-8', qtyByRegion: { ภาคเหนือ: 3000, ภาคกลาง: 0 } },
          { id: 'b2', label: '30-0-0', qtyByRegion: { ภาคเหนือ: 6000, ภาคกลาง: 15000 } },
        ],
        salesEvents: [
          { id: 'e1', region: 'ภาคเหนือ', custName: 'ส.เจริญ', amount: 50000 },
          { id: 'e2', region: 'ภาคเหนือ', custName: 'ทวีชัย', amount: 100000 },
        ],
        radioByRegion: { ภาคเหนือ: 10000, ภาคกลาง: 0 },
        otherByRegion: { ภาคเหนือ: 26000, ภาคกลาง: 0 },
        remark: 'ทดสอบ',
      },
    },
  };

  const rawWb = workbook(plan);
  assert.equal(rawWb.Sheets['งบส่งเสริม_2569']['!pageSetup']?.orientation, 'landscape');
  const wb = roundtrip(rawWb);
  assert.deepEqual(wb.SheetNames, ['งบส่งเสริม_2569', 'รายชื่อลูกค้า_1.3']);

  const ws1 = wb.Sheets['งบส่งเสริม_2569'];

  const bagQtyHit = findCellByText(ws1, 'หน่วย (11-11.5/ใบ)');
  assert.ok(bagQtyHit);
  const bagNorthCell = ws1[XLSX.utils.encode_cell({ r: bagQtyHit.r, c: 1 })];
  assert.match(bagNorthCell.f, /^SUM\(B\d+:B\d+\)$/);
  assert.equal(bagNorthCell.v, 9000);
  const bagTotalCell = ws1[XLSX.utils.encode_cell({ r: bagQtyHit.r, c: 3 })];
  assert.match(bagTotalCell.f, /^SUM\(B\d+:C\d+\)$/);
  assert.equal(bagTotalCell.v, 24000);

  const evHit = findCellByText(ws1, '1.3 จัดงานขายฯ');
  assert.ok(evHit);
  const evNorthCell = ws1[XLSX.utils.encode_cell({ r: evHit.r, c: 1 })];
  assert.match(evNorthCell.f, /^SUMIF\('รายชื่อลูกค้า_1\.3'!\$A\$2:\$A\$\d+,B\d+,'รายชื่อลูกค้า_1\.3'!\$C\$2:\$C\$\d+\)$/);
  assert.equal(evNorthCell.v, 150000);

  const grandHit = findCellByText(ws1, 'รวม');
  // Find exact row where col 0 === 'รวม'
  const grandRowIdx = bagQtyHit.rows.findIndex((row) => row[0] === 'รวม');
  assert.ok(grandRowIdx > 0);
  const grandNorth = ws1[XLSX.utils.encode_cell({ r: grandRowIdx, c: 1 })];
  assert.match(grandNorth.f, /^[A-Z]+\d+\+[A-Z]+\d+\+[A-Z]+\d+\+[A-Z]+\d+\+[A-Z]+\d+$/);
  assert.equal(grandNorth.v, 433000);

  const remRowIdx = bagQtyHit.rows.findIndex((row) => row[0] === 'คงเหลือเทียบงบปี');
  const remNorth = ws1[XLSX.utils.encode_cell({ r: remRowIdx, c: 1 })];
  assert.match(remNorth.f, /^B\d+-B\d+$/);
  assert.equal(remNorth.v, 267000);

  const ws2 = wb.Sheets['รายชื่อลูกค้า_1.3'];
  const evSumCell = ws2['C4'];
  assert.equal(evSumCell.f, 'SUM(C2:C3)');
  assert.equal(evSumCell.v, 150000);
});

test('budget-disbursement-workbook emits live formulas across matrix tabs, annual 1-8, promo 1-3, and PV register', () => {
  const { workbook } = require('../services/budget-disbursement-workbook');
  const plan = {
    PlanId: 10,
    PeriodYear: 2569,
    Title: 'แผน 2569',
    allocations: [{ Region: 'ภาคเหนือ', Amount: 700000 }],
    document: {
      annualBudget: {
        sections: [
          { sectionNo: '1', key: 'promo_gifts', title: 'งบส่งเสริมการขาย', amount: 700000 },
          { sectionNo: '2', key: 'central_media', title: 'งบสื่อส่วนกลาง', amount: 100000 },
        ],
      },
      promoBreakdown: {
        bagAmountByRegion: { ภาคเหนือ: 99000 },
        shirtAmountByRegion: { ภาคเหนือ: 148000 },
        bagItems: [{ id: 'b1', label: '16-8-8', qtyByRegion: { ภาคเหนือ: 3000 } }],
        salesEvents: [
          { id: 'e1', region: 'ภาคเหนือ', custId: 1, custName: 'ส.เจริญ', amount: 50000 },
          { id: 'e2', region: 'ภาคเหนือ', custId: 2, custName: 'ทวีชัย', amount: 100000 },
        ],
        radioByRegion: { ภาคเหนือ: 0 },
        otherByRegion: { ภาคเหนือ: 26000 },
      },
    },
  };
  const disbursements = [
    {
      disbursementId: 1,
      disburseMonth: 3,
      disburseDate: '2026-03-10',
      pvNumber: 'PV6902-079',
      scopeType: 'PROMO_CUSTOMER',
      region: 'ภาคเหนือ',
      description: 'จัดงานขาย',
      remark: '',
      items: [
        { targetKey: 'e1', targetLabel: 'ส.เจริญ', region: 'ภาคเหนือ', custId: 1, amount: 50000 },
        { targetKey: 'e2', targetLabel: 'ทวีชัย', region: 'ภาคเหนือ', custId: 2, amount: 100000 },
      ],
    },
    {
      disbursementId: 2,
      disburseMonth: 4,
      disburseDate: '2026-04-05',
      pvNumber: 'PV6904-001',
      scopeType: 'ANNUAL_SECTION',
      region: '',
      description: 'ค่าป้ายประชาสัมพันธ์',
      remark: '',
      items: [{ targetKey: 'central_media', targetLabel: 'งบสื่อส่วนกลาง', region: '', amount: 25000 }],
    },
  ];

  // Customer mode
  const rawWbCust = workbook(plan, disbursements, { mode: 'customer', region: 'ภาคเหนือ' });
  assert.equal(rawWbCust.Sheets['ตัดงบ_ภาคเหนือ']['!pageSetup']?.orientation, 'landscape');
  const wbCust = roundtrip(rawWbCust);
  assert.deepEqual(wbCust.SheetNames, ['ตัดงบ_ภาคเหนือ', 'สรุปคุมงบ_1-8', 'สรุปงบส่งเสริม_1-3', 'ทะเบียน_PV']);
  const wsCust = wbCust.Sheets['ตัดงบ_ภาคเหนือ'];

  const baseHit = findCellByText(wsCust, 'งบฯจัดงานขายฯ 2569');
  assert.equal(wsCust[XLSX.utils.encode_cell({ r: baseHit.r, c: 1 })].f, 'SUM(C5:E5)');
  assert.equal(wsCust[XLSX.utils.encode_cell({ r: baseHit.r, c: 1 })].v, 150000);

  const txRowIdx = baseHit.rows.findIndex((row) => row[0] === 'จัดงานขาย');
  assert.ok(txRowIdx > baseHit.r);
  assert.match(wsCust[XLSX.utils.encode_cell({ r: txRowIdx, c: 1 })].f, /^IF\(COUNT\(C\d+:E\d+\)>0,SUM\(C\d+:E\d+\),""\)$/);
  assert.equal(wsCust[XLSX.utils.encode_cell({ r: txRowIdx, c: 1 })].v, 150000);

  const spentHit = findCellByText(wsCust, 'รวมค่าใช้จ่าย');
  assert.match(wsCust[XLSX.utils.encode_cell({ r: spentHit.r, c: 1 })].f, /^SUM\(B\d+:B\d+\)$/);
  assert.equal(wsCust[XLSX.utils.encode_cell({ r: spentHit.r, c: 1 })].v, 150000);

  const remHit = findCellByText(wsCust, 'สุทธิคงเหลืองบประมาณ');
  assert.match(wsCust[XLSX.utils.encode_cell({ r: remHit.r, c: 1 })].f, /^B\d+-B\d+$/);
  assert.equal(wsCust[XLSX.utils.encode_cell({ r: remHit.r, c: 1 })].v, 0);

  // สรุปคุมงบ_1-8
  const wsSec = wbCust.Sheets['สรุปคุมงบ_1-8'];
  assert.equal(wsSec['O5'].f, 'SUM(C5:N5)');
  assert.equal(wsSec['O5'].v, 150000);
  assert.equal(wsSec['Q5'].f, 'P5-O5');
  assert.equal(wsSec['Q5'].v, 550000);
  assert.equal(wsSec['R5'].f, 'IF(P5>0,ROUND(O5/P5*100,1),0)');
  assert.equal(wsSec['O7'].f, 'SUM(O5:O6)');
  assert.equal(wsSec['O7'].v, 175000);

  // สรุปงบส่งเสริม_1-3
  const wsPromo = wbCust.Sheets['สรุปงบส่งเสริม_1-3'];
  const evRow = findCellByText(wsPromo, '1.3 จัดงานขายฯ');
  assert.equal(wsPromo[XLSX.utils.encode_cell({ r: evRow.r, c: 4 })].f, `C${evRow.r + 1}-D${evRow.r + 1}`);
  assert.equal(wsPromo[XLSX.utils.encode_cell({ r: evRow.r, c: 4 })].v, 0);

  // ทะเบียน_PV
  const wsReg = wbCust.Sheets['ทะเบียน_PV'];
  const regTot = findCellByText(wsReg, 'รวมทั้งสิ้น');
  assert.equal(wsReg[XLSX.utils.encode_cell({ r: regTot.r, c: 8 })].f, `SUM(I4:I${regTot.r})`);
  assert.equal(wsReg[XLSX.utils.encode_cell({ r: regTot.r, c: 8 })].v, 175000);

  // bag_item & promo_category modes
  const wbBag = roundtrip(workbook(plan, disbursements, { mode: 'bag_item', region: 'ALL' }));
  assert.ok(wbBag.SheetNames[0].startsWith('ตัดงบกระเป๋า_'));
  const wbCat = roundtrip(workbook(plan, disbursements, { mode: 'promo_category', region: 'ภาคเหนือ' }));
  assert.ok(wbCat.SheetNames[0].startsWith('ตัดงบหมวดย่อย_'));
});

test('promotion-budget-workbook and pricelist compare export live Excel formulas', () => {
  const { workbook: budgetWb } = require('../services/promotion-budget-workbook');
  const wbB = roundtrip(
    budgetWb({
      title: 'Budget Forecast',
      columns: [
        { key: 'Region', label: 'ภาค', type: 'text' },
        { key: 'Quantity', label: 'จำนวน', type: 'quantity', precision: 2 },
        { key: 'UnitPrice', label: 'ราคาต่อหน่วย', type: 'money', precision: 2 },
        { key: 'Amount', label: 'ประมาณการ', type: 'money', precision: 2, aggregation: 'sum' },
      ],
      rows: [{ Region: 'เหนือ', Quantity: 10, UnitPrice: 120, Amount: 1200 }],
      meta: {
        budgetSummary: [{ region: 'เหนือ', allocatedAmount: 5000, estimatedAmount: 1200 }],
        branchSummary: [{ branchPositionCode: 'N1', branchName: 'North', estimatedAmount: 1200 }],
      },
    }),
  );
  const wsRep = wbB.Sheets.Report;
  const sumHit = findCellByText(wsRep, 'เหนือ');
  assert.equal(wsRep[XLSX.utils.encode_cell({ r: sumHit.r, c: 3 })].f, `B${sumHit.r + 1}-C${sumHit.r + 1}`);
  const rowHit = findCellByText(wsRep, 'รวมข้อมูลที่แสดง');
  assert.match(wsRep[XLSX.utils.encode_cell({ r: rowHit.r, c: 3 })].f, /^SUM\(D\d+:D\d+\)$/);
  assert.equal(wsRep[XLSX.utils.encode_cell({ r: rowHit.r, c: 3 })].v, 1200);
  const wsAnn = wbB.Sheets['Annual Summary'];
  const annTot = findCellByText(wsAnn, 'รวมทั้งสิ้น');
  assert.equal(wsAnn[XLSX.utils.encode_cell({ r: annTot.r, c: 3 })].f, `B${annTot.r + 1}-C${annTot.r + 1}`);

  // Pricelist compare
  const { buildSheetWorkbook } = require('../services/pricelist-report');
  const wbP = roundtrip(
    buildSheetWorkbook({
      reportData: {
        columns: [
          { key: 'SectionLabel', label: 'หมวด' },
          { key: 'ItemNo', label: 'ที่' },
          { key: 'GoodCode', label: 'รหัส' },
          { key: 'GoodName', label: 'สินค้า' },
          { key: 'p_0', label: 'รอบก่อน' },
          { key: 'p_1', label: 'รอบนี้' },
          { key: 'Delta', label: 'ส่วนต่าง' },
          { key: 'StatusMarker', label: 'สถานะ' },
        ],
        rows: [
          { SectionLabel: 'ปุ๋ยสูตร', ItemNo: 1, GoodCode: '16-8-8', GoodName: '16-8-8', p_0: 10000, p_1: 10500, Delta: 500, StatusMarker: 'ปกติ' },
        ],
        meta: {
          sheetLayout: {
            mode: 'compare',
            title: 'Price Compare',
            periodSubtitle: 'Oct - Nov',
            generatedAt: '29/11/2569',
            selectedPeriods: [{ key: '1' }, { key: '2' }],
            signatures: { leftLabel: 'ฝ่ายขาย', rightLabel: 'ผู้อนุมัติ' },
            footnote: '',
          },
        },
      },
    }),
  );
  const wsCmp = wbP.Sheets.Comparison;
  assert.equal(wsCmp['G5'].f, 'IF(AND(ISNUMBER(E5),ISNUMBER(F5)),F5-E5,"")');
  assert.equal(wsCmp['G5'].v, 500);
});

test('applyReportFormulas converts calculated columns and total rows while preserving opening rows', () => {
  const { applyReportFormulas } = require('../services/report-excel-formulas');

  // Test so-backlog skipping opening rows without Ordered/Shipped
  const columns = [
    { key: 'DocuNo', label: 'เลขที่', type: 'identifier' },
    { key: 'OrderedTon', label: 'สั่ง', type: 'quantity', precision: 3, aggregation: 'sum' },
    { key: 'ShippedTon', label: 'ส่ง', type: 'quantity', precision: 3, aggregation: 'sum' },
    { key: 'BacklogTon', label: 'ค้าง', type: 'quantity', precision: 3, aggregation: 'sum' },
  ];
  const rows = [
    { DocuNo: 'SO-1', OrderedTon: 10, ShippedTon: 4, BacklogTon: 6 },
    { DocuNo: 'ยอดค้างส่งยกมา', OrderedTon: null, ShippedTon: null, BacklogTon: 5 },
  ];
  const ws = XLSX.utils.aoa_to_sheet([
    columns.map((c) => c.label),
    ['SO-1', 10, 4, 6],
    ['ยอดค้างส่งยกมา', '', '', 5],
    ['รวมทั้งสิ้น', 10, 4, 11],
  ]);
  applyReportFormulas(ws, { type: 'so-backlog', columns, rows }, 1, 3);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Report');
  const parsed = roundtrip(wb).Sheets.Report;
  assert.equal(parsed['D2'].f, 'B2-C2');
  assert.equal(parsed['D2'].v, 6);
  assert.equal(parsed['D3'].f, undefined);
  assert.equal(parsed['D3'].v, 5);
  assert.equal(parsed['D4'].f, 'SUM(D2:D3)');
  assert.equal(parsed['D4'].v, 11);

  // Test weighbridge-variance DiffKg and VariancePct
  const wbCols = [
    { key: 'Movebill', label: 'ใบชั่ง', type: 'identifier' },
    { key: 'TargetWeight', label: 'สั่ง', type: 'integer' },
    { key: 'ActualNet', label: 'สุทธิ', type: 'integer' },
    { key: 'DiffKg', label: 'ต่าง', type: 'integer' },
    { key: 'VariancePct', label: '%', type: 'percent', precision: 2 },
  ];
  const wbRows = [{ Movebill: 'W-1', TargetWeight: 10000, ActualNet: 10200, DiffKg: 200, VariancePct: 2 }];
  const wsWb = XLSX.utils.aoa_to_sheet([wbCols.map((c) => c.label), ['W-1', 10000, 10200, 200, 2]]);
  applyReportFormulas(wsWb, { type: 'weighbridge-variance', columns: wbCols, rows: wbRows }, 1, null);
  assert.equal(wsWb['D2'].f, 'C2-B2');
  assert.equal(wsWb['E2'].f, 'IF(B2>0,ROUND((D2/B2)*100,2),0)');
});
