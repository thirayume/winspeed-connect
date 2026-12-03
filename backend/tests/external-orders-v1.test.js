'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ordersSvc = require('../services/external-orders-service');

function sampleHeaderRow(overrides = {}) {
  return {
    SOID: 1001,
    DocuType: 103,
    DocuNo: 'SO6911-00100',
    WfRef: 'WF6911-00100',
    DocuDate: new Date('2026-11-28T00:00:00Z'),
    DocuStatus: 'N',
    AppvFlag: 'Y',
    AppvDocuNo: 'AI6911-00050',
    CustID: 45,
    CustCode: 'C-0045',
    CustName: 'บริษัท ปุ๋ยไทย จำกัด',
    TransRegistration: '70-1234',
    DeliveryDate: new Date('2026-11-30T00:00:00Z'),
    RefSOID: null,
    RefNo: null,
    TotalQtyTon: 15.0,
    TotalQtyBag: 300,
    Remark: 'ส่งช่วงเช้า',
    SumGoodAmnt: 210000,
    BillAftrDiscAmnt: 210000,
    VatAmnt: 0,
    NetAmnt: 210000,
    TotalCount: 1,
    ...overrides,
  };
}

function sampleLineRow(overrides = {}) {
  return {
    SOID: 1001,
    ListNo: 1,
    GoodID: 205,
    GoodCode: '15-15-15',
    GoodName: 'ปุ๋ยสูตร 15-15-15',
    GoodQty2: 15.0,
    GoodQty1: 300,
    GoodPrice2: 14000,
    GoodAmnt: 210000,
    FreeFlag: 'N',
    ...overrides,
  };
}

test('Scope filtering restricts DocuType and masks amounts when orders:amounts:read is absent', async () => {
  const captured = [];
  const mockQuery = async (sqlText, inputs) => {
    captured.push({ sqlText, inputs });
    if (sqlText.includes('FROM dbo.SODT dt')) return [sampleLineRow()];
    return [sampleHeaderRow()];
  };

  const clientNoAmounts = {
    scopes: ['orders:103:read', 'orders:lines:read'],
    maxPageSize: 100,
    maxDateRangeDays: 90,
  };

  // Requesting 104 without orders:104:read -> 403
  await assert.rejects(
    () => ordersSvc.listOrders({ docuType: '104', docuDateFrom: '2026-11-01', docuDateTo: '2026-11-30' }, clientNoAmounts, { queryFn: mockQuery }),
    err => err.status === 403 && err.code === 'INSUFFICIENT_SCOPE'
  );

  // Omitting docuType auto-filters to permitted DocuType IN (103) and masks financial amounts
  const res = await ordersSvc.listOrders(
    { docuDateFrom: '2026-11-01', docuDateTo: '2026-11-30', includeLines: 'true', limit: '20' },
    clientNoAmounts,
    { queryFn: mockQuery }
  );
  assert.equal(res.data.length, 1);
  assert.match(captured[0].sqlText, /hd\.DocuType IN \(103\)/);
  assert.match(captured[0].sqlText, /ROW_NUMBER\(\) OVER/);
  assert.match(captured[0].sqlText, /ISNULL\(hd\.DocuStatus, ''\) <> 'C'/);
  assert.doesNotMatch(captured[0].sqlText, /\bOFFSET\b/i);
  assert.doesNotMatch(captured[0].sqlText, /\bCONCAT\s*\(/i);

  const item = res.data[0];
  assert.equal(item.docuTypeName, 'BOOKING');
  assert.equal(item.totalQtyTon, 15);
  assert.equal('netAmount' in item, false);
  assert.equal('vatAmount' in item, false);
  assert.equal(item.lines.length, 1);
  assert.equal('pricePerTon' in item.lines[0], false);
  assert.equal('lineAmount' in item.lines[0], false);

  // With orders:amounts:read granted, amounts appear
  const clientWithAmounts = {
    scopes: ['orders:103:read', 'orders:lines:read', 'orders:amounts:read'],
    maxPageSize: 100,
    maxDateRangeDays: 90,
  };
  const res2 = await ordersSvc.listOrders(
    { docuDateFrom: '2026-11-01', docuDateTo: '2026-11-30', includeLines: 'true', limit: '20' },
    clientWithAmounts,
    { queryFn: mockQuery }
  );
  assert.equal(res2.data[0].netAmount, 210000);
  assert.equal(res2.data[0].lines[0].pricePerTon, 14000);
});

test('Guardrails enforce date range, page size, includeLines scope, and cancelled status scope', async () => {
  const mockQuery = async () => [];
  const client = {
    scopes: ['orders:103:read', 'orders:104:read'],
    maxPageSize: 50,
    maxDateRangeDays: 30,
    minDocuDate: '2026-10-01',
  };

  await assert.rejects(
    () => ordersSvc.listOrders({ docuDateFrom: '2026-10-01', docuDateTo: '2026-11-30' }, client, { queryFn: mockQuery }),
    err => err.status === 400 && err.code === 'DATE_RANGE_EXCEEDED'
  );

  await assert.rejects(
    () => ordersSvc.listOrders({ docuDateFrom: '2026-11-01', docuDateTo: '2026-11-10', limit: '60' }, client, { queryFn: mockQuery }),
    err => err.status === 400 && err.code === 'LIMIT_EXCEEDED'
  );

  await assert.rejects(
    () => ordersSvc.listOrders({ docuDateFrom: '2026-11-01', docuDateTo: '2026-11-10', includeLines: 'true' }, client, { queryFn: mockQuery }),
    err => err.status === 403 && err.code === 'INSUFFICIENT_SCOPE'
  );

  await assert.rejects(
    () => ordersSvc.listOrders({ docuDateFrom: '2026-11-01', docuDateTo: '2026-11-10', status: 'CANCELLED' }, client, { queryFn: mockQuery }),
    err => err.status === 403 && err.code === 'INSUFFICIENT_SCOPE'
  );

  // includeLines caps limit at 25 even if maxPageSize is 100
  const clientLines = { scopes: ['orders:103:read', 'orders:lines:read'], maxPageSize: 100, maxDateRangeDays: 90 };
  await assert.rejects(
    () => ordersSvc.listOrders({ docuDateFrom: '2026-11-01', docuDateTo: '2026-11-10', includeLines: 'true', limit: '30' }, clientLines, { queryFn: mockQuery }),
    err => err.status === 400 && err.code === 'LIMIT_EXCEEDED'
  );
});

test('Detail and by-docuno endpoints validate inputs, enforce doc scopes, and omit lines when orders:lines:read is missing', async () => {
  const mockQuery = async sqlText => {
    if (sqlText.includes('FROM dbo.SODT dt')) return [sampleLineRow({ SOID: 2002 })];
    return [sampleHeaderRow({ SOID: 2002, DocuType: 104, DocuNo: 'SL6911-00200', RefSOID: 1001 })];
  };

  await assert.rejects(
    () => ordersSvc.getOrderBySoid('abc', { scopes: ['orders:104:read'] }, { queryFn: mockQuery }),
    err => err.status === 400 && err.code === 'INVALID_SOID'
  );

  await assert.rejects(
    () => ordersSvc.getOrderBySoid(2002, { scopes: ['orders:103:read'] }, { queryFn: mockQuery }),
    err => err.status === 403 && err.code === 'INSUFFICIENT_SCOPE'
  );

  const detailNoLines = await ordersSvc.getOrderBySoid(2002, { scopes: ['orders:104:read'] }, { queryFn: mockQuery });
  assert.equal(detailNoLines.docuTypeName, 'SALES_ORDER');
  assert.equal(detailNoLines.refSoId, 1001);
  assert.equal('lines' in detailNoLines, false);

  const byDocu = await ordersSvc.getOrderByDocuNo(
    'SL6911-00200',
    { docuType: '104' },
    { scopes: ['orders:104:read', 'orders:lines:read', 'orders:amounts:read'] },
    { queryFn: mockQuery }
  );
  assert.equal(byDocu.docuNo, 'SL6911-00200');
  assert.equal(byDocu.lines.length, 1);
  assert.equal(byDocu.netAmount, 210000);
});
