'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');
h.installDbStub(() => []);

const reports = require('../routes/reports');
const { REPORTS, REPORT_ROLES, runUnbilled103ByTripReport } = reports.__testing;

test('unbilled-103-by-trip is registered with TripGroup, DocuNo, organizationScope, no code columns, and no 103/104 labels', () => {
  const def = REPORTS['unbilled-103-by-trip'];
  assert.ok(def, 'REPORTS must include unbilled-103-by-trip');
  assert.equal(def.category, 'sales');
  assert.equal(def.organizationScope, true);
  assert.equal(REPORT_ROLES['unbilled-103-by-trip'], null);
  assert.equal(/(103|104)/.test(def.title), false, 'Title must use Thai terminology without 103/104');

  const keys = def.columns.map(c => c.key);
  assert.equal(keys.includes('TripGroup'), true);
  assert.equal(keys.includes('DocuNo'), true);
  assert.equal(keys.includes('AppvDocuNo'), true);
  for (const col of def.columns) {
    assert.equal(/(103|104)/.test(col.label), false, `Column ${col.key} label must not contain 103/104`);
  }
  for (const forbidden of ['CustCode', 'CustId', 'EmpCode', 'GoodCode', 'GoodId']) {
    assert.equal(keys.includes(forbidden), false, `Must not expose ${forbidden}`);
  }
});

test('runUnbilled103ByTripReport groups Trip -> TruckPlate -> DocuNo, filters DocuType 103 without 104, avoids 103/104 in user notes/status, and sets limit 10000', async () => {
  let capturedSql = '';
  let capturedInputs = null;
  const sampleRows = [
    {
      TripGroup: 'Sale Trip: TRIP-6911-001',
      DocuNo: 'SO6911-0010',
      AppvDocuNo: 'AI6911-0005',
      DocuDate: '2026-11-28',
      CustName: 'Customer Alpha',
      SalesName: 'Sales One',
      TruckPlate: '70-1234',
      GoodName: '15-15-15',
      QtyTon: 12.5,
      PricePerTon: 14000,
      Amount: 175000,
      Status: 'อนุมัติแล้ว',
    },
  ];
  const queryFn = async (text, inputs) => {
    capturedSql = text;
    capturedInputs = inputs;
    return { recordset: sampleRows };
  };

  const result = await runUnbilled103ByTripReport(
    {
      from: '2026-11-01',
      to: '2026-11-30',
      sales: 'EMP01',
      salesName: 'Sales One',
      custCode: 'CUST01',
    },
    {
      queryFn,
      readGlobalDataWindow: async () => ({ businessDate: '2026-10-09', utcInstant: '2026-10-08T17:00:00Z' }),
      scopes: [{ all: false, userIds: [10], empIds: ['1010'] }],
    },
  );

  assert.match(capturedSql, /TOP \(@limit\)/);
  assert.match(capturedSql, /hd\.DocuType = 103/);
  assert.match(capturedSql, /ISNULL\(hd\.DocuStatus, 'N'\) <> 'C'/);
  assert.match(capturedSql, /ISNULL\(ext\.IsDeleted, 0\) = 0/);
  assert.match(capturedSql, /LEFT JOIN wf\.SalesTrip st WITH \(NOLOCK\)/);
  assert.match(capturedSql, /THEN N'Sale Trip: ' \+ LTRIM\(RTRIM\(st\.TripCode\)\)/);
  assert.match(capturedSql, /THEN N'ทะเบียนรถ: ' \+ LTRIM\(RTRIM\(hd\.TransRegistration\)\)/);
  assert.match(capturedSql, /ELSE N'ใบสั่งจอง: ' \+ LTRIM\(RTRIM\(ISNULL\(hd\.DocuNo, N'-'\)\)\)/);
  assert.match(capturedSql, /ELSE N'รอออกใบสั่งขาย'/);
  assert.doesNotMatch(capturedSql, /ค้างออก 104/);
  assert.match(capturedSql, /ORDER BY[\s\S]*hd\.DocuNo ASC,\s*dt\.ListNo ASC/);
  assert.match(capturedSql, /NOT EXISTS\s*\(\s*SELECT 1[\s\S]*h104\.DocuType = 104[\s\S]*d104\.RefSOID = hd\.SOID/i);
  assert.doesNotMatch(capturedSql, /LTRIM\(RTRIM\(ISNULL\(h104\.DocuNo/i);
  assert.match(capturedSql, /hd\.DocuDate >= @globalStartDate/);

  assert.equal(capturedInputs.limit.value, 10000);
  assert.equal(capturedInputs.from.value, '2026-11-01');
  assert.equal(capturedInputs.to.value, '2026-11-30');
  assert.equal(capturedInputs.salesFilter.value, 'EMP01');
  assert.equal(capturedInputs.custFilter.value, 'CUST01');

  assert.deepEqual(result.meta.groupBy, ['TripGroup']);
  assert.equal(result.meta.dateBasis, 'DOCUMENT_DATE');
  assert.equal(result.meta.salespersonName, 'Sales One');
  assert.equal(/(103|104)/.test(result.meta.notes.join(' ')), false, 'Meta notes must not display 103/104');
  assert.equal(result.rows.length, 1);
});
