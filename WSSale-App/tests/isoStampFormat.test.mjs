import test from 'node:test';
import assert from 'node:assert/strict';

import {
  formatIsoEffectiveDateBE,
  formatIsoStampLabel,
} from '../src/utils/isoStampFormat.ts';
import { buildAnnualBudgetMemoModel } from '../src/utils/annualBudgetMemo.ts';
import { buildAnnualBudgetDocxBytes } from '../src/utils/annualBudgetDocx.ts';

test('formatIsoEffectiveDateBE converts YYYY-MM-DD wall-clock safely to d/m/BE', () => {
  assert.equal(formatIsoEffectiveDateBE('2026-10-08'), '8/10/2569');
  assert.equal(formatIsoEffectiveDateBE('2026-01-05'), '5/1/2569');
  // ISO timestamp prefix must not shift date across timezones
  assert.equal(formatIsoEffectiveDateBE('2026-10-08T23:59:59Z'), '8/10/2569');
  // Already Buddhist Era year stays intact
  assert.equal(formatIsoEffectiveDateBE('2569-10-08'), '8/10/2569');
  // Empty / invalid inputs return ""
  assert.equal(formatIsoEffectiveDateBE(''), '');
  assert.equal(formatIsoEffectiveDateBE(null), '');
  assert.equal(formatIsoEffectiveDateBE(undefined), '');
  assert.equal(formatIsoEffectiveDateBE('2026-13-08'), '');
  assert.equal(formatIsoEffectiveDateBE('not-a-date'), '');
});

test('formatIsoStampLabel formats full/partial stamps, guards Rev.Rev., and handles null/empty', () => {
  assert.equal(
    formatIsoStampLabel({ code: 'FM-WH-018', revision: '00', effectiveDate: '2026-10-08' }),
    'FM-WH-018 Rev.00 (8/10/2569)',
  );
  // Rev.Rev. guards
  assert.equal(
    formatIsoStampLabel({ code: 'FM-SA-001', revision: 'Rev.00', effectiveDate: '2026-10-08' }),
    'FM-SA-001 Rev.00 (8/10/2569)',
  );
  assert.equal(
    formatIsoStampLabel({ code: 'FM-SA-002', revision: 'rev. 01', effectiveDate: '2026-03-15' }),
    'FM-SA-002 Rev.01 (15/3/2569)',
  );
  assert.equal(
    formatIsoStampLabel({ code: 'FM-SA-003', revision: 'REV 02', effectiveDate: '' }),
    'FM-SA-003 Rev.02',
  );
  // Code only or code + effective date
  assert.equal(formatIsoStampLabel({ code: 'FM-AC-010' }), 'FM-AC-010');
  assert.equal(
    formatIsoStampLabel({ code: 'FM-AC-010', revision: '', effectiveDate: '2026-10-08' }),
    'FM-AC-010 (8/10/2569)',
  );
  // Null / undefined / blank code -> ""
  assert.equal(formatIsoStampLabel(null), '');
  assert.equal(formatIsoStampLabel(undefined), '');
  assert.equal(
    formatIsoStampLabel({ code: '   ', revision: '00', effectiveDate: '2026-10-08' }),
    '',
  );
});

test('annualBudgetMemo & annualBudgetDocx emit ISO footer when set and omit when empty', () => {
  const samplePlan = {
    PeriodYear: 2026,
    allocations: [{ Region: 'ภาคกลาง', Amount: 100000 }],
    document: { annualBudget: { sections: [] } },
  };

  const withIso = buildAnnualBudgetMemoModel(
    samplePlan,
    {},
    { isoStampLabel: 'FM-BD-001 Rev.00 (8/10/2569)' },
  );
  assert.equal(withIso.isoStampLabel, 'FM-BD-001 Rev.00 (8/10/2569)');
  const docxWithIso = Buffer.from(buildAnnualBudgetDocxBytes(withIso)).toString('utf8');
  assert.ok(
    docxWithIso.includes('FM-BD-001 Rev.00 (8/10/2569)'),
    'Expected generated .docx footer to contain ISO stamp text',
  );
  assert.ok(
    docxWithIso.includes('<w:jc w:val="right"/>'),
    'Expected ISO footer paragraph to be right-aligned in word/footer1.xml',
  );

  const withoutIso = buildAnnualBudgetMemoModel(samplePlan, {}, { isoStampLabel: '   ' });
  assert.equal(withoutIso.isoStampLabel, undefined);
  const docxWithoutIso = Buffer.from(buildAnnualBudgetDocxBytes(withoutIso)).toString('utf8');
  assert.ok(
    !docxWithoutIso.includes('FM-BD-001'),
    'Expected generated .docx footer to omit ISO text when empty',
  );
  assert.ok(
    !docxWithoutIso.includes('<w:jc w:val="right"/>'),
    'Expected right-aligned ISO footer paragraph to be omitted when empty',
  );
});
