'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let assignmentRows = new Map();

function baseTemplateRow(overrides = {}) {
  return {
    ReportKey: 'default',
    AssignmentUpdatedBy: 'SYSTEM',
    TemplateId: 1,
    TemplateCode: 'TPL_STANDARD_TABLE',
    TemplateName: 'Standard Table',
    ReportCategory: 'GENERAL',
    Orientation: 'landscape',
    PaperSize: 'A4',
    ShowPageNumber: 1,
    ShowSignatures: 1,
    SignatureSalesLabel: 'ฝ่ายขาย',
    SignatureApprovedLabel: 'ผู้อนุมัติ',
    SignatureWarehouseLabel: 'คลังสินค้า',
    CustomCss: null,
    TemplateVersion: 1,
    HeaderId: 1,
    HeaderCode: 'HDR_MAIN',
    HeaderName: 'Main Header',
    CompanyNameTh: 'บริษัท เวิลด์ เฟอท จำกัด',
    CompanyNameEn: 'World Fertilizer Co., Ltd.',
    BranchNameTh: '',
    BranchCode: '',
    AddressTh: 'ที่อยู่ทดสอบ',
    Tel: '',
    Fax: '',
    TaxId: '0000000000000',
    LogoUrl: null,
    FooterNote: '',
    TermsAndConditions: '',
    HeaderVersion: 1,
    ...overrides,
  };
}

h.installDbStub(({ text, inputs }) => {
  if (/FROM\s+wf\.ReportTemplateAssignment\s+a/i.test(text)) {
    const key = String(inputs?.key || '').trim().toLowerCase();
    const row = assignmentRows.get(key);
    return row ? [row] : [];
  }
  if (/FROM\s+wf\.ReportTemplate\s+t/i.test(text)) {
    return [baseTemplateRow()];
  }
  return [];
});

const reportsRoute = require('../routes/reports');
const { resolveReportTemplate, REPORTS } = reportsRoute.__testing;

test.beforeEach(() => {
  assignmentRows = new Map();
  assignmentRows.set('default', baseTemplateRow({ ReportKey: 'default', AssignmentUpdatedBy: 'SYSTEM', ShowSignatures: 1 }));
});

test('analytical reports resolve showSignatures=false under SYSTEM_DEFAULT and SYSTEM-managed DIRECT assignment', async () => {
  const netSales = await resolveReportTemplate('net-sales-detail');
  assert.equal(netSales.assignmentType, 'SYSTEM_DEFAULT');
  assert.equal(netSales.showSignatures, false);

  assignmentRows.set(
    'ar-aging-summary',
    baseTemplateRow({ ReportKey: 'ar-aging-summary', AssignmentUpdatedBy: 'SYSTEM', ShowSignatures: 1 })
  );
  const arAging = await resolveReportTemplate('ar-aging-summary');
  assert.equal(arAging.assignmentType, 'DIRECT');
  assert.equal(arAging.showSignatures, false);

  assignmentRows.set(
    'daily-invoice',
    baseTemplateRow({ ReportKey: 'daily-invoice', AssignmentUpdatedBy: 'system', ShowSignatures: 1 })
  );
  const dailyInv = await resolveReportTemplate('daily-invoice');
  assert.equal(dailyInv.showSignatures, false);
});

test('pricelist_sheet, costlist_sheet, and budget-plan-approval default showSignatures=true and pricelist attaches signatories', async () => {
  assert.equal(REPORTS['pricelist_sheet'].defaultShowSignatures, true);
  assert.deepEqual(REPORTS['pricelist_sheet'].defaultIsoStamp, {
    code: 'SD-SA-001',
    revision: '00',
    effectiveDate: '2026-10-08',
  });
  assert.equal(REPORTS['costlist_sheet'].defaultShowSignatures, true);
  assert.equal(REPORTS['budget-plan-approval'].defaultShowSignatures, true);

  const pl = await resolveReportTemplate('pricelist_sheet');
  assert.equal(pl.showSignatures, true);
  assert.ok(pl.pricelistSignatories, 'pricelist_sheet must attach pricelistSignatories');
  assert.equal(pl.pricelistSignatories.showPositionTitle, false);
  assert.equal(pl.pricelistSignatories.left.positionCode, 'AMD-MKT');
  assert.equal(pl.pricelistSignatories.right.positionCode, 'EXEC-SALE');

  const cl = await resolveReportTemplate('costlist_sheet');
  assert.equal(cl.showSignatures, true);
  assert.equal(cl.pricelistSignatories, undefined);

  const bp = await resolveReportTemplate('budget-plan-approval');
  assert.equal(bp.showSignatures, true);
});

test('explicit admin DIRECT assignment overrides showSignatures in both directions', async () => {
  assignmentRows.set(
    'net-sales-detail',
    baseTemplateRow({ ReportKey: 'net-sales-detail', AssignmentUpdatedBy: 'admin', ShowSignatures: 1 })
  );
  const netSalesOverride = await resolveReportTemplate('net-sales-detail');
  assert.equal(netSalesOverride.assignmentType, 'DIRECT');
  assert.equal(netSalesOverride.showSignatures, true);

  assignmentRows.set(
    'pricelist_sheet',
    baseTemplateRow({ ReportKey: 'pricelist_sheet', AssignmentUpdatedBy: 'admin', ShowSignatures: 0 })
  );
  const plOverride = await resolveReportTemplate('pricelist_sheet');
  assert.equal(plOverride.assignmentType, 'DIRECT');
  assert.equal(plOverride.showSignatures, false);
  assert.ok(plOverride.pricelistSignatories);
});
