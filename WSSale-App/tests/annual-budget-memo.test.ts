import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAnnualBudgetMemoModel,
  formatMemoAmount,
  formatSupervisorForMemo,
} from '../src/utils/annualBudgetMemo.ts';
import { buildAnnualBudgetDocxBytes } from '../src/utils/annualBudgetDocx.ts';
import {
  computePromoBreakdownSummary,
  DEFAULT_PROMO_REGIONS,
  formatPromoUnitPriceLabel,
  normalizePromoBreakdown,
  parsePromoUnitPrice,
  sortPromoAllocations,
  syncPromoBreakdownAmounts,
} from '../src/utils/budgetPlan.ts';

function extractZipEntries(zipBytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  assert.equal(view.getUint32(0, true), 0x04034b50, 'ZIP must start with local file header PK\\x03\\x04');

  // Verify EOCD at tail
  const eocdOffset = zipBytes.length - 22;
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50, 'ZIP must end with EOCD PK\\x05\\x06');

  const files = new Map<string, Uint8Array>();
  let pos = 0;
  const decoder = new TextDecoder();
  while (pos < view.getUint32(eocdOffset + 16, true)) {
    assert.equal(view.getUint32(pos, true), 0x04034b50);
    const compSize = view.getUint32(pos + 18, true);
    const nameLen = view.getUint16(pos + 26, true);
    const extraLen = view.getUint16(pos + 28, true);
    const nameStart = pos + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = decoder.decode(zipBytes.subarray(nameStart, nameStart + nameLen));
    files.set(name, zipBytes.subarray(dataStart, dataStart + compSize));
    pos = dataStart + compSize;
  }
  return files;
}

function makeMockPlan(periodYear: number, overrides?: { sec3Amount?: string }) {
  return {
    PlanId: 1,
    PeriodYear: periodYear,
    Title: `แผนงบประมาณประจำปี พ.ศ. ${periodYear}`,
    allocations: [
      { Region: 'ปุ๋ยเทพ (2)', Amount: 300000 },
      { Region: 'ภาคอีสานล่าง', Amount: 1100000 },
      { Region: 'ภาคเหนือ', Amount: 700000 },
      { Region: 'ภาคอีสานกลาง', Amount: 950000 },
      { Region: 'ภาคกลาง', Amount: 350000 },
      { Region: 'ภาคตะวันออก', Amount: 420000 },
      { Region: 'ภาคอีสานบน', Amount: 500000 },
      { Region: 'ปุ๋ยเทพ (1)', Amount: 300000 },
      { Region: 'ภาคใต้', Amount: 220000 },
      { Region: 'โรงงานน้ำตาล', Amount: 500000 },
    ],
    document: {
      version: 1,
      projects: [],
      annualBudget: {
        signers: {
          requester: {
            roleLabel: 'ผู้ขอพิจารณาอนุมัติ',
            name: 'Mock Requester A',
            title: 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด',
          },
          approver: {
            roleLabel: 'ผู้อนุมัติ',
            name: '',
            title: 'กรรมการบริหาร ฝ่ายขายและการตลาด',
          },
          acknowledger: {
            roleLabel: 'รับทราบ',
            name: 'Mock Acknowledger C',
            title: 'กรรมการบริหาร ผู้ช่วย การเงิน/HR (แทนกรรมการบริหาร)',
          },
        },
        sections: [
          { sectionNo: 1, key: 'promo_gifts', amount: '5340000.00', supervisor: '' },
          { sectionNo: 2, key: 'central_media', amount: '300000.00', supervisor: 'Lead One' },
          { sectionNo: 3, key: 'inspector_coord', amount: overrides?.sec3Amount ?? '0.00', supervisor: 'Lead One / Lead Two' },
          { sectionNo: 4, key: 'inspector_hospitality', amount: '360000.00', monthlyLimit: '30000.00', months: 12, supervisor: 'คุณLead Two' },
          { sectionNo: 5, key: 'local_police', amount: '10000.00', supervisor: '' },
          { sectionNo: 6, key: 'calendar_newyear', amount: '500000.00', supervisor: 'Lead Three' },
          { sectionNo: 7, key: 'factory_visit', amount: '200000.00', supervisor: 'Lead Three' },
          { sectionNo: 8, key: 'urgent_entertain', amount: '300000.00', supervisor: 'Lead Three' },
        ],
      },
    },
  };
}

test('sortPromoAllocations orders regions cleanly with ภาคอีสานกลาง between ภาคอีสานบน and ภาคอีสานล่าง', () => {
  const sorted = sortPromoAllocations(makeMockPlan(2569).allocations);
  assert.deepEqual(
    sorted.map(x => x.Region),
    [...DEFAULT_PROMO_REGIONS],
  );
  const idxUpper = DEFAULT_PROMO_REGIONS.indexOf('ภาคอีสานบน');
  const idxMid = DEFAULT_PROMO_REGIONS.indexOf('ภาคอีสานกลาง');
  const idxLower = DEFAULT_PROMO_REGIONS.indexOf('ภาคอีสานล่าง');
  assert.equal(idxMid, idxUpper + 1);
  assert.equal(idxLower, idxMid + 1);
});

test('formatMemoAmount and formatSupervisorForMemo format Thai accounting and honorifics accurately', () => {
  assert.equal(formatMemoAmount(5340000), '5,340,000');
  assert.equal(formatMemoAmount('5340000.50'), '5,340,000.50');
  assert.equal(formatSupervisorForMemo('Lead One / คุณLead Two'), 'คุณLead One / คุณLead Two');
  assert.equal(formatSupervisorForMemo(''), '');
});

test('buildAnnualBudgetMemoModel resolves dynamic BE year placeholders for 2569 and 2570', () => {
  const m2569 = buildAnnualBudgetMemoModel(makeMockPlan(2569));
  assert.equal(m2569.planYearBE, 2569);
  assert.equal(m2569.prevYearBE, 2568);
  assert.equal(m2569.prevYearShort, '68');
  assert.equal(m2569.nextYearBE, 2570);
  assert.match(m2569.openingParagraph, /ประจำปี 2569 \( ใช้ตัวเลขเดิมของปี 68 ยกเว้นแต่ \*\* \)/);
  assert.match(m2569.items[2].text, /เท่ากับปี 2568/);
  assert.match(m2569.items[5].text, /งบปฏิทินและของขวัญปีใหม่ 2570 : 500,000 บาท - คุณLead Three/);
  assert.equal(m2569.items[0].bullets?.map(b => b.region)[4], 'ภาคอีสานกลาง');

  // Test year 2570 (shifts 2569 / 69 / 2571) and non-zero sec3 amount
  const m2570 = buildAnnualBudgetMemoModel(makeMockPlan(2570, { sec3Amount: '180000.00' }));
  assert.equal(m2570.planYearBE, 2570);
  assert.equal(m2570.prevYearBE, 2569);
  assert.equal(m2570.prevYearShort, '69');
  assert.equal(m2570.nextYearBE, 2571);
  assert.match(m2570.openingParagraph, /ประจำปี 2570 \( ใช้ตัวเลขเดิมของปี 69 ยกเว้นแต่ \*\* \)/);
  assert.match(m2570.items[2].text, /180,000 บาท \(อ้างอิงปี 2569/);
  assert.match(m2570.items[5].text, /งบปฏิทินและของขวัญปีใหม่ 2571/);
});

test('buildAnnualBudgetDocxBytes produces valid OOXML ZIP with XML-escaped content and optional PNG logo', () => {
  const model = buildAnnualBudgetMemoModel(makeMockPlan(2569), {
    companyNameTh: 'บริษัท เวิลด์ & เฟอท จำกัด <Test>',
    companyNameEn: 'WORLD FERT CO., LTD.',
  });
  const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const bytes = buildAnnualBudgetDocxBytes(model, fakePng);
  const files = extractZipEntries(bytes);

  for (const required of [
    '[Content_Types].xml',
    '_rels/.rels',
    'word/_rels/document.xml.rels',
    'word/styles.xml',
    'word/footer1.xml',
    'word/document.xml',
    'word/media/logo.png',
  ]) {
    assert.equal(files.has(required), true, `Missing ZIP entry: ${required}`);
  }

  const decoder = new TextDecoder();
  const docXml = decoder.decode(files.get('word/document.xml'));
  const footerXml = decoder.decode(files.get('word/footer1.xml'));
  const relsXml = decoder.decode(files.get('word/_rels/document.xml.rels'));

  assert.match(docXml, /บริษัท เวิลด์ &amp; เฟอท จำกัด &lt;Test&gt;/);
  assert.match(docXml, /ประจำปี 2569 \( ใช้ตัวเลขเดิมของปี 68/);
  assert.match(docXml, /ภาคอีสานกลาง : 950,000 บาท/);
  assert.match(docXml, /งบปฏิทินและของขวัญปีใหม่ 2570/);
  assert.match(docXml, /r:embed="rIdLogo"/);
  assert.match(relsXml, /Id="rIdLogo"/);
  assert.match(footerXml, /Ruamdhanuthai Bldg\. 933 Mahachai Road/);
});

test('promoBreakdown unit price helpers parse legacy labels, reject ranges, and auto-calculate bag/shirt values', () => {
  assert.equal(parsePromoUnitPrice(undefined, 'หน่วย (11-11.5/ใบ)', 11), 11);
  assert.equal(parsePromoUnitPrice(undefined, 'หน่วย (37/ตัว)', 37), 37);
  assert.equal(parsePromoUnitPrice(11.5, 'หน่วย (11-11.5/ใบ)', 11), 11.5);
  assert.equal(formatPromoUnitPriceLabel(11, 'ใบ'), 'ราคาต่อหน่วย (11 บาท/ใบ)');
  assert.equal(formatPromoUnitPriceLabel(37, 'ตัว'), 'ราคาต่อหน่วย (37 บาท/ตัว)');

  const regions = ['ภาคเหนือ', 'ภาคกลาง'];
  const pb = normalizePromoBreakdown(
    {
      bagUnitPrice: 11,
      bagAmountByRegion: { ภาคเหนือ: 123 }, // stale manual value must be overwritten
      shirtUnitPrice: 37,
      shirtQtyByRegion: { ภาคเหนือ: 4000, ภาคกลาง: 5000 },
      shirtAmountByRegion: { ภาคเหนือ: 999 }, // stale manual value must be overwritten
      bagItems: [
        {
          id: 'b1',
          goodId: 1,
          goodCode: 'BG1',
          brand: 'ตรารถเกษตร',
          label: '16-8-8',
          isCustom: false,
          qtyByRegion: { ภาคเหนือ: 9000, ภาคกลาง: 15000 },
        },
      ],
    },
    regions,
  );

  assert.equal(pb.bagUnitPriceLabel, 'ราคาต่อหน่วย (11 บาท/ใบ)');
  assert.equal(pb.shirtUnitPriceLabel, 'ราคาต่อหน่วย (37 บาท/ตัว)');
  assert.equal(pb.bagAmountByRegion['ภาคเหนือ'], 99000);
  assert.equal(pb.bagAmountByRegion['ภาคกลาง'], 165000);
  assert.equal(pb.shirtAmountByRegion['ภาคเหนือ'], 148000);
  assert.equal(pb.shirtAmountByRegion['ภาคกลาง'], 185000);

  const decimalUpdated = syncPromoBreakdownAmounts({ ...pb, bagUnitPrice: 11.5 }, regions);
  assert.equal(decimalUpdated.bagAmountByRegion['ภาคเหนือ'], 103500);

  const summary = computePromoBreakdownSummary(pb, [
    { region: 'ภาคเหนือ', amount: 700000 },
    { region: 'ภาคกลาง', amount: 350000 },
  ]);
  assert.equal(summary.byRegion['ภาคเหนือ'].bagAmount, 99000);
  assert.equal(summary.byRegion['ภาคเหนือ'].shirtAmount, 148000);
  assert.equal(summary.grand.bagAmount, 264000);
  assert.equal(summary.grand.shirtAmount, 333000);
});

test('buildAnnualBudgetMemoModel signers show name in parens and title underneath without companyLine', () => {
  const m = buildAnnualBudgetMemoModel(makeMockPlan(2569));
  // Zero companyLine on any signer
  assert.equal(m.signers.requester.companyLine, undefined);
  assert.equal(m.signers.approver.companyLine, undefined);
  assert.equal(m.signers.acknowledger.companyLine, undefined);

  // Filled requester name -> ( name ) + titleLine
  assert.equal(m.signers.requester.nameLine, '( Mock Requester A )');
  assert.equal(m.signers.requester.titleLine, 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด');

  // Empty approver name -> dotted parens + separate titleLine (never title inside parens)
  assert.equal(m.signers.approver.nameLine, '( ............................................ )');
  assert.equal(m.signers.approver.titleLine, 'กรรมการบริหาร ฝ่ายขายและการตลาด');

  // Filled acknowledger name -> ( name ) + titleLine
  assert.equal(m.signers.acknowledger.nameLine, '( Mock Acknowledger C )');
  assert.equal(m.signers.acknowledger.titleLine, 'กรรมการบริหาร ผู้ช่วย การเงิน/HR (แทนกรรมการบริหาร)');

  // Empty acknowledger name falls back to dotted parens + default titleLine
  const emptyPlan = makeMockPlan(2569);
  emptyPlan.document.annualBudget.signers.acknowledger.name = '';
  emptyPlan.document.annualBudget.signers.acknowledger.title = '';
  const mEmpty = buildAnnualBudgetMemoModel(emptyPlan);
  assert.equal(mEmpty.signers.acknowledger.nameLine, '( ............................................ )');
  assert.equal(mEmpty.signers.acknowledger.titleLine, 'กรรมการบริหาร');

  // DOCX export must not include company name inside the signature table
  const docxBytes = buildAnnualBudgetDocxBytes(m, null);
  const files = extractZipEntries(docxBytes);
  const docXml = new TextDecoder().decode(files.get('word/document.xml'));
  const occurrences = docXml.split(m.companyNameTh).length - 1;
  assert.equal(occurrences, 1, 'companyNameTh should appear only once in letterhead, never in signer block');
});
