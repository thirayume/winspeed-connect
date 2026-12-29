import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KANIT_FONT_FAMILY,
  ECO_BW_PALETTE,
  buildKanitFontFaceCss,
  escapeHtml,
  segmentThaiWords,
  insertThaiWbrHtml,
  formatSignatoryNameLine,
  protectThaiSignatoryTitleHtml,
  SIGNATORY_BOXES_CSS,
  buildSignatoryBoxesHtml,
} from '../src/utils/printTypography.ts';
import {
  REPORT_FONT_STANDARD_PT,
  REPORT_FONT_WIDE_FLOOR_PT,
  REPORT_FONT_AUTO_MIN_PT,
  REPORT_FONT_FIT_ALL_MIN_PT,
  estimateNowrapColumnWidthMm,
  computeReportColumnBands,
  filterSheetColumnsAverageOnly,
} from '../src/utils/reportPrintLayout.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicFontsDir = path.resolve(__dirname, '../public/fonts');

function sumPctStrings(pcts) {
  return pcts.reduce((acc, s) => acc + parseFloat(String(s).replace('%', '')), 0);
}

function makeStandardColumns(count) {
  return [
    { key: 'CustName', label: 'ชื่อลูกค้า', type: 'text' },
    ...Array.from({ length: Math.max(0, count - 1) }, (_, idx) => ({
      key: `Col${idx + 1}`,
      label: `คอลัมน์ ${idx + 1}`,
      type: idx % 2 === 0 ? 'money' : 'quantity',
    })),
  ];
}

function makeFiveMonthPricelistFixture() {
  // 1 (GoodName) + 17 (5 months: 3,4,3,4,3) + 1 (StatusMarker) = 19 columns
  const counts = [3, 4, 3, 4, 3];
  const monthGroups = [];
  const monthColumns = [];

  counts.forEach((cnt, mIdx) => {
    const periodKey = `2026-${String(mIdx + 8).padStart(2, '0')}`;
    const groupCols = [];
    for (let j = 0; j < cnt; j += 1) {
      const isAverage = j === cnt - 1;
      const key = isAverage ? `${periodKey}_avg` : `${periodKey}_w${j + 1}`;
      const label = isAverage ? 'เฉลี่ย' : `รอบ ${j + 1}`;
      groupCols.push({
        key,
        periodKey,
        label,
        fullLabel: `${periodKey} ${label}`,
        isAverage,
        isCurrent: mIdx === counts.length - 1,
      });
      monthColumns.push({
        key,
        label,
        type: 'money',
        periodKey,
        isAverage,
        isCurrent: mIdx === counts.length - 1,
      });
    }
    monthGroups.push({
      periodKey,
      label: `เดือน ${mIdx + 1}/2569`,
      shortLabel: `ด.${mIdx + 1}`,
      offset: mIdx - 4,
      offsetLabel: mIdx === 4 ? 'ปัจจุบัน' : `-${4 - mIdx}`,
      isCurrent: mIdx === 4,
      bookCount: cnt - 1,
      columns: groupCols,
    });
  });

  const columns = [
    { key: 'GoodName', label: 'ชื่อสินค้า', type: 'text' },
    ...monthColumns,
    { key: 'StatusMarker', label: 'สถานะ', type: 'text' },
  ];

  return { columns, monthGroups };
}

test('buildKanitFontFaceCss emits valid @font-face rules matching copied woff2 files', () => {
  assert.ok(KANIT_FONT_FAMILY.includes('Kanit'));
  assert.equal(ECO_BW_PALETTE.primaryHeaderBg, '#E5E7EB');
  assert.equal(ECO_BW_PALETTE.textPrimary, '#111827');

  const css = buildKanitFontFaceCss('https://example.local');
  const matches = [...css.matchAll(/https:\/\/example\.local\/fonts\/([^')"]+\.woff2)/g)].map(m => m[1]);
  assert.equal(matches.length, 8, 'Expected 4 weights x 2 subsets (thai + latin)');

  for (const fileName of matches) {
    const filePath = path.join(publicFontsDir, fileName);
    assert.ok(fs.existsSync(filePath), `Missing font file in public/fonts: ${fileName}`);
    assert.ok(fs.statSync(filePath).size > 1000, `Font file unexpectedly small: ${fileName}`);
  }
});

test('segmentThaiWords and insertThaiWbrHtml segment Thai words, escape HTML, and protect numbers/dates/codes', () => {
  // Thai word segmentation inserts <wbr> between words
  const thaiSegs = segmentThaiWords('ปุ๋ยเคมีสูตรมาตรฐานสำหรับนาข้าว');
  assert.ok(thaiSegs.length >= 4, `Expected multiple Thai word segments, got: ${JSON.stringify(thaiSegs)}`);
  const thaiHtml = insertThaiWbrHtml('ปุ๋ยเคมีสูตรมาตรฐานสำหรับนาข้าว');
  assert.ok(thaiHtml.includes('<wbr>'), 'Expected <wbr> in Thai compound phrase');

  // HTML entities must be escaped before <wbr> output
  const xssHtml = insertThaiWbrHtml('<script>alert("x")</script> ทดสอบราคาปุ๋ย');
  assert.ok(!xssHtml.includes('<script>'));
  assert.ok(xssHtml.includes('&lt;script&gt;'));
  assert.ok(xssHtml.includes('&quot;x&quot;'));
  assert.equal(escapeHtml(`A & B < "C" 'D'`), 'A &amp; B &lt; &quot;C&quot; &#39;D&#39;');

  // Numbers, currency, dates, formulas, and short ASCII codes remain unbroken
  for (const token of ['1,234.56', '฿1,250.00', '29/12/2026', '2026-12-29', '15-15-15', 'SO-2026-001', 'INV69/001', '12.5%']) {
    assert.deepEqual(segmentThaiWords(token), [token], `Token must stay unbroken: ${token}`);
    assert.equal(insertThaiWbrHtml(token), token, `Token must not contain <wbr>: ${token}`);
  }

  // Mixed Thai + formula/money/date keeps protected tokens intact while wrapping Thai words
  const mixed = insertThaiWbrHtml('ปุ๋ยเคมีสูตร 15-15-15 ราคา 1,234.50 บาท วันที่ 29/12/2026');
  assert.ok(mixed.includes('15-15-15'));
  assert.ok(mixed.includes('1,234.50'));
  assert.ok(mixed.includes('29/12/2026'));
  assert.ok(mixed.includes('<wbr>'));
});

test('computeReportColumnBands keeps 5-col at 10pt (1 band) and 11-col at 10pt (1 band)', () => {
  const five = computeReportColumnBands({
    columns: makeStandardColumns(5),
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
  });
  assert.equal(REPORT_FONT_STANDARD_PT, 10);
  assert.equal(REPORT_FONT_WIDE_FLOOR_PT, 10);
  assert.equal(five.fontPt, 10);
  assert.equal(five.bandCount, 1);
  assert.equal(five.bands.length, 1);
  assert.ok(Math.abs(parseFloat(five.bands[0].indexWidthPct) + sumPctStrings(five.bands[0].pctWidths) - 100) < 0.1);

  const eleven = computeReportColumnBands({
    columns: makeStandardColumns(11),
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
  });
  assert.equal(eleven.fontPt, 10);
  assert.equal(eleven.bandCount, 1);
  assert.equal(eleven.bands.length, 1);
  assert.ok(Math.abs(parseFloat(eleven.bands[0].indexWidthPct) + sumPctStrings(eleven.bands[0].pctWidths) - 100) < 0.1);

  // Portrait A4: <=6 -> 10pt 1 band, 7-8 -> 10pt 1 band, >8 -> 10pt multi-band
  const portrait6 = computeReportColumnBands({
    columns: makeStandardColumns(6),
    paperSize: 'A4',
    isLandscape: false,
  });
  assert.equal(portrait6.fontPt, 10);
  assert.equal(portrait6.bandCount, 1);

  const portrait8 = computeReportColumnBands({
    columns: makeStandardColumns(8),
    paperSize: 'A4',
    isLandscape: false,
  });
  assert.equal(portrait8.fontPt, 10);
  assert.equal(portrait8.bandCount, 1);

  const portrait12 = computeReportColumnBands({
    columns: makeStandardColumns(12),
    paperSize: 'A4',
    isLandscape: false,
  });
  assert.equal(portrait12.fontPt, 10);
  assert.ok(portrait12.bandCount >= 2);
  for (const band of portrait12.bands) {
    assert.equal(band.columns[0].key, 'CustName', 'Frozen key column must repeat on every standard band');
  }
});

test('computeReportColumnBands splits 19-col 5-month Pricelist at 10pt with repeated GoodName and unbroken month groups', () => {
  const { columns, monthGroups } = makeFiveMonthPricelistFixture();
  assert.equal(columns.length, 19);

  const result = computeReportColumnBands({
    columns,
    monthGroups,
    isSheetReport: true,
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
  });

  assert.equal(result.fontPt, REPORT_FONT_WIDE_FLOOR_PT);
  assert.ok(result.fontPt >= 10);
  assert.ok(result.bandCount >= 2);
  assert.equal(result.bands.length, result.bandCount);

  // Verify every band repeats GoodName, labels match ชุดคอลัมน์ X/N, and widths sum to ~100%
  result.bands.forEach((band, idx) => {
    assert.equal(band.columns[0].key, 'GoodName');
    assert.equal(band.label, `ชุดคอลัมน์ ${idx + 1}/${result.bandCount}`);
    assert.equal(band.indexWidthPct, '0%');
    assert.ok(Math.abs(sumPctStrings(band.pctWidths) - 100) < 0.1);
  });

  // Every month group must appear completely inside exactly ONE band
  for (const origMg of monthGroups) {
    const hostingBands = result.bands.filter(b => b.monthGroups.some(m => m.periodKey === origMg.periodKey));
    assert.equal(hostingBands.length, 1, `Month group ${origMg.periodKey} must stay unbroken in 1 band`);
    const hosted = hostingBands[0].monthGroups.find(m => m.periodKey === origMg.periodKey);
    assert.deepEqual(
      hosted.columns.map(c => c.key),
      origMg.columns.map(c => c.key),
    );
  }

  // Trailing StatusMarker must appear on the final band
  const lastBand = result.bands[result.bands.length - 1];
  assert.ok(lastBand.columns.some(c => c.key === 'StatusMarker'));
});

test('filterSheetColumnsAverageOnly shrinks 19-col 5-month Pricelist to 7 cols fitting 10pt single band', () => {
  const { columns, monthGroups } = makeFiveMonthPricelistFixture();
  assert.equal(columns.length, 19);

  const avgOnly = filterSheetColumnsAverageOnly(columns, monthGroups);
  assert.equal(avgOnly.columns.length, 7);
  assert.equal(avgOnly.monthGroups.length, 5);
  assert.equal(avgOnly.columns[0].key, 'GoodName');
  assert.equal(avgOnly.columns[avgOnly.columns.length - 1].key, 'StatusMarker');
  for (const mg of avgOnly.monthGroups) {
    assert.equal(mg.columns.length, 1);
    assert.equal(mg.columns[0].isAverage, true);
  }

  const banded = computeReportColumnBands({
    columns: avgOnly.columns,
    monthGroups: avgOnly.monthGroups,
    isSheetReport: true,
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
  });
  assert.equal(banded.fontPt, 10);
  assert.equal(banded.bandCount, 1);
});

test('computeReportColumnBands enforces minimum nowrap width floors for DocuDate, DocuNo, and numeric columns at 10pt', () => {
  const netSalesCols = [
    { key: 'DocuDate', label: 'วันที่', type: 'date' },
    { key: 'DocuNo', label: 'เลขที่เอกสาร', type: 'identifier' },
    { key: 'CustName', label: 'ชื่อลูกค้า', type: 'text' },
    { key: 'GoodName', label: 'ชื่อสินค้า', type: 'text' },
    { key: 'SalesName', label: 'พนักงานขาย', type: 'text' },
    { key: 'Qty', label: 'จำนวน', type: 'quantity' },
    { key: 'PricePerTon', label: 'ราคา/ตัน', type: 'money' },
    { key: 'NetAmt', label: 'ยอดสุทธิ', type: 'money' },
    { key: 'Remark', label: 'หมายเหตุ', type: 'text' },
  ];

  const result = computeReportColumnBands({
    columns: netSalesCols,
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
  });

  assert.equal(result.fontPt, 10);
  assert.equal(result.bandCount, 1);

  const band = result.bands[0];
  const totalPct = parseFloat(band.indexWidthPct) + sumPctStrings(band.pctWidths);
  assert.ok(Math.abs(totalPct - 100) < 0.05, `Expected total pct ~100%, got ${totalPct}`);

  const mmOf = key => {
    const idx = band.columns.findIndex(c => c.key === key);
    return (parseFloat(band.pctWidths[idx]) / 100) * result.usableWidthMm;
  };

  assert.ok(mmOf('DocuDate') >= 22, `Expected DocuDate >= 22mm, got ${mmOf('DocuDate').toFixed(2)}mm`);
  assert.ok(mmOf('DocuNo') >= 23, `Expected DocuNo >= 23mm, got ${mmOf('DocuNo').toFixed(2)}mm`);
  assert.ok(mmOf('Qty') >= 20, `Expected Qty >= 20mm, got ${mmOf('Qty').toFixed(2)}mm`);
  assert.ok(mmOf('PricePerTon') >= 22, `Expected PricePerTon >= 22mm, got ${mmOf('PricePerTon').toFixed(2)}mm`);
  assert.ok(mmOf('NetAmt') >= 24.5, `Expected NetAmt >= 24.5mm, got ${mmOf('NetAmt').toFixed(2)}mm`);
});

test('buildSignatoryBoxesHtml renders bordered 2, 3, and 4 column grids with protected Thai titles', () => {
  assert.ok(SIGNATORY_BOXES_CSS.includes('.wf-sig-grid'));
  assert.ok(SIGNATORY_BOXES_CSS.includes('margin: 0 auto;'));
  assert.ok(SIGNATORY_BOXES_CSS.includes('.wf-sig-box'));
  assert.ok(SIGNATORY_BOXES_CSS.includes('.wf-sig-pin-bottom'));
  assert.equal(formatSignatoryNameLine(''), '( ........................ )');
  assert.equal(formatSignatoryNameLine('  นายทดสอบ ซ้าย  '), '( นายทดสอบ ซ้าย )');

  const twoHtml = buildSignatoryBoxesHtml(
    [
      { name: 'นายทดสอบ ซ้าย', title: 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด' },
      { name: 'นายทดสอบ ขวา', title: 'กรรมการบริหาร ฝ่ายขายและการตลาด' },
    ],
    { maxWidthCss: '90%' },
  );
  assert.ok(twoHtml.includes('data-count="2"'));
  assert.ok(twoHtml.includes('repeat(2, minmax(0, 1fr))'));
  assert.ok(twoHtml.includes('margin: 0 auto'));
  assert.ok(twoHtml.includes('max-width: 90%'));
  assert.ok(twoHtml.includes('( นายทดสอบ ซ้าย )'));
  assert.ok(twoHtml.includes('( นายทดสอบ ขวา )'));
  assert.ok(twoHtml.includes('วันที่ ____/____/____'));
  assert.ok(twoHtml.includes('ฝ่ายการตลาด'));
  assert.ok(twoHtml.includes('ฝ่ายขายและการตลาด'));
  assert.ok(!protectThaiSignatoryTitleHtml('ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด').includes('ฝ่ายการ<wbr>ตลาด'));
  assert.ok(!protectThaiSignatoryTitleHtml('กรรมการบริหาร ฝ่ายขายและการตลาด').includes('ฝ่ายขาย<wbr>'));

  const threeHtml = buildSignatoryBoxesHtml([
    { heading: 'ผู้จัดทำ', name: '', title: 'ผู้จัดทำ' },
    { heading: 'ผู้ตรวจสอบ', name: 'นายตรวจสอบ ทดสอบ', title: 'หัวหน้าบัญชี' },
    { heading: 'ผู้อนุมัติ', name: '', title: 'กรรมการบริหาร', showDate: false },
  ]);
  assert.ok(threeHtml.includes('data-count="3"'));
  assert.ok(threeHtml.includes('repeat(3, minmax(0, 1fr))'));
  assert.ok(!threeHtml.includes('class="wf-sig-heading">ผู้จัดทำ'), 'Heading must be omitted when equal to title');
  assert.ok(!threeHtml.includes('class="wf-sig-heading">ผู้<wbr>จัดทำ'), 'Heading must be omitted when equal to title');
  assert.ok(threeHtml.replaceAll('<wbr>', '').includes('<div class="wf-sig-heading">ผู้ตรวจสอบ</div>'));
  assert.ok(threeHtml.includes('( ........................ )'));
  assert.equal((threeHtml.match(/class="wf-sig-date"/g) || []).length, 2, 'showDate: false must omit date on 3rd box');

  const fourHtml = buildSignatoryBoxesHtml([
    { name: 'A', title: 'ผู้จัดทำ' },
    { name: 'B', title: 'ผู้ตรวจสอบ' },
    { name: 'C', title: 'ฝ่ายการตลาด' },
    { name: 'D', title: 'ผู้อนุมัติ' },
  ]);
  assert.ok(fourHtml.includes('data-count="4"'));
  assert.ok(fourHtml.includes('repeat(4, minmax(0, 1fr))'));
  assert.equal((fourHtml.match(/class="wf-sig-box"/g) || []).length, 4);
  assert.equal(buildSignatoryBoxesHtml([]), '');
});

test('AR Credit & Aging realistic PROD case gives 8-9 digit money columns >=28mm while keeping 0.00 compact', () => {
  const columns = [
    { key: 'CustName', label: 'ชื่อลูกค้า', type: 'text' },
    { key: 'SalesName', label: 'พนักงานขาย', type: 'text' },
    { key: 'HoldStatus', label: 'สถานะเครดิต', type: 'text' },
    { key: 'CreditLimit', label: 'วงเงิน', type: 'money' },
    { key: 'TotalAR', label: 'ยอดหนี้รวม', type: 'money' },
    { key: 'CurrentAR', label: 'ยังไม่ครบกำหนด', type: 'money' },
    { key: 'Overdue1_30', label: '1-30 วัน', type: 'money' },
    { key: 'Overdue31_60', label: '31-60 วัน', type: 'money' },
    { key: 'Overdue61_90', label: '61-90 วัน', type: 'money' },
    { key: 'Overdue91_120', label: '91-120 วัน', type: 'money' },
    { key: 'Overdue121_180', label: '121-180 วัน', type: 'money' },
    { key: 'Overdue180Plus', label: '>180 วัน', type: 'money' },
  ];
  const rows = [
    {
      CustName: 'บริษัท เกษตรพัฒนาการค้า จำกัด',
      SalesName: 'สมชาย ใจดี',
      HoldStatus: 'NORMAL',
      CreditLimit: 58800000,
      TotalAR: 42000000,
      CurrentAR: 16800000,
      Overdue1_30: 12500000,
      Overdue31_60: 0,
      Overdue61_90: 0,
      Overdue91_120: 0,
      Overdue121_180: 0,
      Overdue180Plus: 0,
    },
    {
      CustName: 'หจก. รวมสินเกษตรกรรม',
      SalesName: 'สมหญิง มั่งมี',
      HoldStatus: 'HOLD',
      CreditLimit: 18500000,
      TotalAR: 12000000,
      CurrentAR: 8000000,
      Overdue1_30: 4000000,
      Overdue31_60: 0,
      Overdue61_90: 0,
      Overdue91_120: 0,
      Overdue121_180: 0,
      Overdue180Plus: 0,
    },
  ];
  const totals = {
    CreditLimit: 250000000,
    TotalAR: 180000000,
    CurrentAR: 120000000,
    Overdue1_30: 60000000,
    Overdue31_60: 0,
    Overdue61_90: 0,
    Overdue91_120: 0,
    Overdue121_180: 0,
    Overdue180Plus: 0,
  };

  assert.ok(estimateNowrapColumnWidthMm(columns[3], rows, totals, 10) >= 29);
  assert.equal(estimateNowrapColumnWidthMm(columns[7], rows, totals, 10), 16);

  const result = computeReportColumnBands({
    columns,
    rows,
    totals,
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
  });

  assert.ok(result.bandCount >= 1 && result.bandCount <= 2, `Expected 1 or 2 bands, got ${result.bandCount}`);
  const bigKeys = ['CreditLimit', 'TotalAR', 'CurrentAR', 'Overdue1_30'];
  const zeroKeys = ['Overdue31_60', 'Overdue61_90', 'Overdue91_120', 'Overdue121_180', 'Overdue180Plus'];

  for (const band of result.bands) {
    const totalPct = parseFloat(band.indexWidthPct) + sumPctStrings(band.pctWidths);
    assert.ok(Math.abs(totalPct - 100) < 0.05, `Band total pct must be ~100%, got ${totalPct}`);
    band.columns.forEach((col, i) => {
      const mm = (parseFloat(band.pctWidths[i]) / 100) * result.usableWidthMm;
      if (bigKeys.includes(col.key)) {
        assert.ok(mm >= 28, `Big money col ${col.key} must be >= 28mm, got ${mm.toFixed(2)}mm`);
      }
      if (zeroKeys.includes(col.key)) {
        assert.ok(mm >= 15.9 && mm <= 22, `Zero money col ${col.key} must stay compact (16-22mm), got ${mm.toFixed(2)}mm`);
      }
    });
  }
});

test('AR Credit & Aging stress case splits into >=2 bands repeating CustName with every money col >=29mm', () => {
  const columns = [
    { key: 'CustName', label: 'ชื่อลูกค้า', type: 'text' },
    { key: 'SalesName', label: 'พนักงานขาย', type: 'text' },
    { key: 'HoldStatus', label: 'สถานะเครดิต', type: 'text' },
    { key: 'CreditLimit', label: 'วงเงิน', type: 'money' },
    { key: 'TotalAR', label: 'ยอดหนี้รวม', type: 'money' },
    { key: 'CurrentAR', label: 'ยังไม่ครบกำหนด', type: 'money' },
    { key: 'Overdue1_30', label: '1-30 วัน', type: 'money' },
    { key: 'Overdue31_60', label: '31-60 วัน', type: 'money' },
    { key: 'Overdue61_90', label: '61-90 วัน', type: 'money' },
    { key: 'Overdue91_120', label: '91-120 วัน', type: 'money' },
    { key: 'Overdue121_180', label: '121-180 วัน', type: 'money' },
    { key: 'Overdue180Plus', label: '>180 วัน', type: 'money' },
  ];
  const rows = [
    {
      CustName: 'บริษัท มหาชนเกษตรไทย จำกัด',
      SalesName: 'สมชาย ใจดี',
      HoldStatus: 'NORMAL',
      CreditLimit: 125450000,
      TotalAR: 98750000,
      CurrentAR: 58800000,
      Overdue1_30: 62100000,
      Overdue31_60: 71200000,
      Overdue61_90: 84500000,
      Overdue91_120: 59300000,
      Overdue121_180: 68400000,
      Overdue180Plus: 91200000,
    },
  ];
  const totals = {
    CreditLimit: 250000000,
    TotalAR: 250000000,
    CurrentAR: 250000000,
    Overdue1_30: 250000000,
    Overdue31_60: 250000000,
    Overdue61_90: 250000000,
    Overdue91_120: 250000000,
    Overdue121_180: 250000000,
    Overdue180Plus: 250000000,
  };

  const result = computeReportColumnBands({
    columns,
    rows,
    totals,
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
  });

  assert.ok(result.bandCount >= 2, `Expected >= 2 bands for stress case, got ${result.bandCount}`);
  assert.deepEqual(result.frozenKeys, ['CustName']);

  for (const band of result.bands) {
    assert.equal(band.columns[0].key, 'CustName', 'Frozen CustName must repeat on every band');
    const totalPct = parseFloat(band.indexWidthPct) + sumPctStrings(band.pctWidths);
    assert.ok(Math.abs(totalPct - 100) < 0.05, `Band total pct must be ~100%, got ${totalPct}`);
    band.columns.forEach((col, i) => {
      if (col.type === 'money') {
        const mm = (parseFloat(band.pctWidths[i]) / 100) * result.usableWidthMm;
        assert.ok(mm >= 29, `Stress money col ${col.key} must be >= 29mm, got ${mm.toFixed(2)}mm`);
      }
    });
  }
});

function makeSixToSevenBigArAgingFixture() {
  const columns = [
    { key: 'CustName', label: 'ชื่อลูกค้า', type: 'text' },
    { key: 'SalesName', label: 'พนักงานขาย', type: 'text' },
    { key: 'HoldStatus', label: 'สถานะเครดิต', type: 'text' },
    { key: 'CreditLimit', label: 'วงเงิน', type: 'money' },
    { key: 'TotalAR', label: 'ยอดหนี้รวม', type: 'money' },
    { key: 'CurrentAR', label: 'ยังไม่ครบกำหนด', type: 'money' },
    { key: 'Overdue1_30', label: '1-30 วัน', type: 'money' },
    { key: 'Overdue31_60', label: '31-60 วัน', type: 'money' },
    { key: 'Overdue61_90', label: '61-90 วัน', type: 'money' },
    { key: 'Overdue91_120', label: '91-120 วัน', type: 'money' },
    { key: 'Overdue121_180', label: '121-180 วัน', type: 'money' },
    { key: 'Overdue180Plus', label: '>180 วัน', type: 'money' },
  ];
  const rows = [
    {
      CustName: 'บริษัท เกษตรพัฒนาการค้า จำกัด',
      SalesName: 'สมชาย ใจดี',
      HoldStatus: 'NORMAL',
      CreditLimit: 58800000,
      TotalAR: 42000000,
      CurrentAR: 16800000,
      Overdue1_30: 12500000,
      Overdue31_60: 11200000,
      Overdue61_90: 10500000,
      Overdue91_120: 9800000,
      Overdue121_180: 0,
      Overdue180Plus: 0,
    },
  ];
  const totals = {
    CreditLimit: 250000000,
    TotalAR: 180000000,
    CurrentAR: 120000000,
    Overdue1_30: 60000000,
    Overdue31_60: 45000000,
    Overdue61_90: 25000000,
    Overdue91_120: 18000000,
    Overdue121_180: 0,
    Overdue180Plus: 0,
  };
  return { columns, rows, totals };
}

function makeFourteenColPricelistFixture() {
  // 1 (GoodName) + 12 (4 months x 3 cols) + 1 (StatusMarker) = 14 columns
  const counts = [3, 3, 3, 3];
  const monthGroups = [];
  const monthColumns = [];
  counts.forEach((cnt, mIdx) => {
    const periodKey = `2026-${String(mIdx + 9).padStart(2, '0')}`;
    const groupCols = [];
    for (let j = 0; j < cnt; j += 1) {
      const isAverage = j === cnt - 1;
      const key = isAverage ? `${periodKey}_avg` : `${periodKey}_w${j + 1}`;
      const label = isAverage ? 'เฉลี่ย' : `รอบ ${j + 1}`;
      groupCols.push({
        key,
        periodKey,
        label,
        fullLabel: `${periodKey} ${label}`,
        isAverage,
        isCurrent: mIdx === counts.length - 1,
      });
      monthColumns.push({
        key,
        label,
        type: 'money',
        periodKey,
        isAverage,
        isCurrent: mIdx === counts.length - 1,
      });
    }
    monthGroups.push({
      periodKey,
      label: `เดือน ${mIdx + 1}/2569`,
      shortLabel: `ด.${mIdx + 1}`,
      offset: mIdx - 3,
      offsetLabel: mIdx === 3 ? 'ปัจจุบัน' : `-${3 - mIdx}`,
      isCurrent: mIdx === 3,
      bookCount: cnt - 1,
      columns: groupCols,
    });
  });
  const columns = [
    { key: 'GoodName', label: 'ชื่อสินค้า', type: 'text' },
    ...monthColumns,
    { key: 'StatusMarker', label: 'สถานะ', type: 'text' },
  ];
  return { columns, monthGroups };
}

test('auto fitMode shrinks 1-2 col overflow AR Aging to 9-9.5pt single band while lock10 splits into 2 bands', () => {
  assert.equal(REPORT_FONT_AUTO_MIN_PT, 9);
  assert.equal(REPORT_FONT_FIT_ALL_MIN_PT, 8);
  const { columns, rows, totals } = makeSixToSevenBigArAgingFixture();

  const autoRes = computeReportColumnBands({
    columns,
    rows,
    totals,
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
    fitMode: 'auto',
  });
  assert.equal(autoRes.fitMode, 'auto');
  assert.equal(autoRes.bandCount, 1);
  assert.equal(autoRes.wasAutoScaled, true);
  assert.ok(autoRes.fontPt === 9.5 || autoRes.fontPt === 9, `Expected 9.5 or 9pt, got ${autoRes.fontPt}`);
  const band = autoRes.bands[0];
  assert.ok(Math.abs(parseFloat(band.indexWidthPct) + sumPctStrings(band.pctWidths) - 100) < 0.05);
  band.columns.forEach((col, i) => {
    if (col.type === 'money') {
      const allocMm = (parseFloat(band.pctWidths[i]) / 100) * autoRes.usableWidthMm;
      const reqMm = estimateNowrapColumnWidthMm(col, rows, totals, autoRes.fontPt);
      assert.ok(allocMm + 0.05 >= reqMm, `${col.key}: alloc ${allocMm.toFixed(2)}mm < req ${reqMm.toFixed(2)}mm`);
    }
  });

  const lockRes = computeReportColumnBands({
    columns,
    rows,
    totals,
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
    fitMode: 'lock10',
  });
  assert.equal(lockRes.fitMode, 'lock10');
  assert.equal(lockRes.fontPt, 10);
  assert.equal(lockRes.wasAutoScaled, false);
  assert.ok(lockRes.bandCount >= 2);
  lockRes.bands.forEach(b => assert.equal(b.columns[0].key, 'CustName'));
});

test('AR Aging extreme 9x250M stress case splits in auto (10pt) and fits 1 band in fit-all (8-8.5pt)', () => {
  const columns = [
    { key: 'CustName', label: 'ชื่อลูกค้า', type: 'text' },
    { key: 'SalesName', label: 'พนักงานขาย', type: 'text' },
    { key: 'HoldStatus', label: 'สถานะเครดิต', type: 'text' },
    { key: 'CreditLimit', label: 'วงเงิน', type: 'money' },
    { key: 'TotalAR', label: 'ยอดหนี้รวม', type: 'money' },
    { key: 'CurrentAR', label: 'ยังไม่ครบกำหนด', type: 'money' },
    { key: 'Overdue1_30', label: '1-30 วัน', type: 'money' },
    { key: 'Overdue31_60', label: '31-60 วัน', type: 'money' },
    { key: 'Overdue61_90', label: '61-90 วัน', type: 'money' },
    { key: 'Overdue91_120', label: '91-120 วัน', type: 'money' },
    { key: 'Overdue121_180', label: '121-180 วัน', type: 'money' },
    { key: 'Overdue180Plus', label: '>180 วัน', type: 'money' },
  ];
  const rows = [
    {
      CustName: 'บริษัท มหาชนเกษตรไทย จำกัด',
      SalesName: 'สมชาย ใจดี',
      HoldStatus: 'NORMAL',
      CreditLimit: 125450000,
      TotalAR: 98750000,
      CurrentAR: 58800000,
      Overdue1_30: 62100000,
      Overdue31_60: 71200000,
      Overdue61_90: 84500000,
      Overdue91_120: 59300000,
      Overdue121_180: 68400000,
      Overdue180Plus: 91200000,
    },
  ];
  const totals = Object.fromEntries(
    columns.filter(c => c.type === 'money').map(c => [c.key, 250000000]),
  );

  const autoRes = computeReportColumnBands({
    columns,
    rows,
    totals,
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
    fitMode: 'auto',
  });
  assert.ok(autoRes.bandCount >= 2, `Expected >= 2 bands in auto, got ${autoRes.bandCount}`);
  assert.equal(autoRes.fontPt, 10);
  assert.equal(autoRes.wasAutoScaled, false);

  const fitAllRes = computeReportColumnBands({
    columns,
    rows,
    totals,
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
    fitMode: 'fit-all',
  });
  assert.equal(fitAllRes.fitMode, 'fit-all');
  assert.equal(fitAllRes.bandCount, 1);
  assert.equal(fitAllRes.wasAutoScaled, true);
  assert.ok(fitAllRes.fontPt === 8.5 || fitAllRes.fontPt === 8, `Expected 8.5 or 8pt, got ${fitAllRes.fontPt}`);
  const band = fitAllRes.bands[0];
  assert.ok(Math.abs(parseFloat(band.indexWidthPct) + sumPctStrings(band.pctWidths) - 100) < 0.05);
  band.columns.forEach((col, i) => {
    if (col.type === 'money') {
      const allocMm = (parseFloat(band.pctWidths[i]) / 100) * fitAllRes.usableWidthMm;
      const reqMm = estimateNowrapColumnWidthMm(col, rows, totals, fitAllRes.fontPt);
      assert.ok(allocMm + 0.05 >= reqMm, `${col.key}: alloc ${allocMm.toFixed(2)}mm < req ${reqMm.toFixed(2)}mm`);
    }
  });
});

test('14-col Pricelist fits 1 band in auto (9-9.5pt) vs 2 bands in lock10 (10pt)', () => {
  const { columns, monthGroups } = makeFourteenColPricelistFixture();
  assert.equal(columns.length, 14);

  const autoRes = computeReportColumnBands({
    columns,
    monthGroups,
    isSheetReport: true,
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
    fitMode: 'auto',
  });
  assert.equal(autoRes.bandCount, 1);
  assert.equal(autoRes.wasAutoScaled, true);
  assert.ok(autoRes.fontPt === 9.5 || autoRes.fontPt === 9, `Expected 9.5 or 9pt, got ${autoRes.fontPt}`);

  // Also verify with real rows where list cols are integer (precision: 0) and avg cols are 2-decimal (precision: 2).
  const typedCols = columns.map(c =>
    c.type === 'money' ? { ...c, precision: c.isAverage ? 2 : 0 } : c,
  );
  const sampleRows = [{
    GoodName: 'ปุ๋ยเคมีสูตร 15-15-15',
    StatusMarker: 'ปกติ',
    ...Object.fromEntries(typedCols.filter(c => c.type === 'money').map(c => [c.key, c.isAverage ? 15300.5 : 15200])),
  }];
  const autoWithRows = computeReportColumnBands({
    columns: typedCols,
    rows: sampleRows,
    monthGroups,
    isSheetReport: true,
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
    fitMode: 'auto',
  });
  assert.equal(autoWithRows.bandCount, 1, '14-col Pricelist with precision 0 list cols & precision 2 avg cols must fit 1 band in auto');
  assert.equal(autoWithRows.wasAutoScaled, true);
  assert.ok(autoWithRows.fontPt === 9.5 || autoWithRows.fontPt === 9, `Expected 9.5 or 9pt, got ${autoWithRows.fontPt}`);

  const lockRes = computeReportColumnBands({
    columns,
    monthGroups,
    isSheetReport: true,
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
    fitMode: 'lock10',
  });
  assert.ok(lockRes.bandCount >= 2);
  assert.equal(lockRes.fontPt, 10);
  assert.equal(lockRes.wasAutoScaled, false);
});

test('19-col 5-month Pricelist still splits into 2 bands at 10pt even under fit-all', () => {
  const { columns, monthGroups } = makeFiveMonthPricelistFixture();
  assert.equal(columns.length, 19);

  const fitAllRes = computeReportColumnBands({
    columns,
    monthGroups,
    isSheetReport: true,
    paperSize: 'A4',
    isLandscape: true,
    printMarginMm: 6,
    fitMode: 'fit-all',
  });
  assert.ok(fitAllRes.bandCount >= 2, `Expected >= 2 bands, got ${fitAllRes.bandCount}`);
  assert.equal(fitAllRes.fontPt, 10);
  assert.equal(fitAllRes.wasAutoScaled, false);
});
