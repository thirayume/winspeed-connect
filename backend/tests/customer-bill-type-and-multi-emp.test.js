'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');
const { resolveCustomerBillPrefix, enrichCustomerBillType } = require('../services/customer-bill-type');

let user = { sub: 1, role: 'ADMIN' };
const auth = require.resolve('../middleware/auth');
require.cache[auth] = {
  id: auth,
  filename: auth,
  loaded: true,
  exports: {
    requireAuth: (req, _res, next) => { req.user = user; next(); },
    requireRole: () => (_req, _res, next) => next(),
    requireCapability: () => (_req, _res, next) => next(),
  },
};

const sampleCustomerRows = [
  { CustID: 9001, CustCode: 'CUST-I-01', CustName: 'ลูกค้าทดสอบ บัญชี I', CustTypeID: 1000, CustTypeCode: 'I', CustTypeName: 'บัญชี-(I)', CustTypeRemark: 'ลูกค้าบัญชี-1', salespersonId: '55', salespersonName: 'Test Sales A' },
  { CustID: 9002, CustCode: 'CUST-K-01', CustName: 'ลูกค้าทดสอบ บัญชี K', CustTypeID: 1001, CustTypeCode: 'II', CustTypeName: 'บัญชี-(K)', CustTypeRemark: 'ลูกค้าบัญชี-2', salespersonId: '55', salespersonName: 'Test Sales A, Test Sales B' },
  { CustID: 9003, CustCode: 'CUST-III-01', CustName: 'ลูกค้าทดสอบ บัญชี III', CustTypeID: 1002, CustTypeCode: 'III', CustTypeName: 'บัญชี-(III)', CustTypeRemark: 'ลูกค้าบัญชี-อื่นๆ', salespersonId: '55', salespersonName: 'Test Sales B' },
  { CustID: 9004, CustCode: 'CUST-NULL-01', CustName: 'ลูกค้าทดสอบ ไม่ระบุประเภท', CustTypeID: null, CustTypeCode: null, CustTypeName: null, CustTypeRemark: null, salespersonId: null, salespersonName: null },
];

const db = h.installDbStub(({ text, inputs }) => {
  const hierarchy = require('./helpers/ownership-hierarchy.cjs').ownershipHierarchy(text, inputs);
  if (hierarchy) return hierarchy;
  if (/FROM dbo\.EMCust c WITH \(NOLOCK\)/.test(text)) {
    return sampleCustomerRows;
  }
  return [];
});

const { customerPredicate } = require('../services/secondary-customer-scope');

let app;
test.before(async () => {
  app = await h.startApp([['/api/master', '../../routes/master']]);
});
test.after(async () => {
  await app.close();
});

test('resolveCustomerBillPrefix maps CustType I/K to locked prefixes and leaves III/null open', () => {
  assert.equal(resolveCustomerBillPrefix({ CustTypeID: 1000, CustTypeCode: 'I', CustTypeName: 'บัญชี-(I)' }), 'I');
  assert.equal(resolveCustomerBillPrefix({ CustTypeID: 1001, CustTypeCode: 'II', CustTypeName: 'บัญชี-(K)' }), 'K');
  assert.equal(resolveCustomerBillPrefix({ CustTypeID: null, CustTypeCode: null, CustTypeName: 'บัญชี-(K)' }), 'K');
  assert.equal(resolveCustomerBillPrefix({ CustTypeID: 1002, CustTypeCode: 'III', CustTypeName: 'บัญชี-(III)' }), null);
  assert.equal(resolveCustomerBillPrefix({ CustTypeID: null, CustTypeCode: null, CustTypeName: null }), null);
  assert.equal(enrichCustomerBillType({ CustID: 1, CustTypeID: 1001 }).DefaultBillPrefix, 'K');
});

test('customerPredicate includes dbo.EMCustMultiEmp for both direct salesperson and org-hierarchy manager', async () => {
  const salesQueryFn = async (sqlText, params) => {
    if (/SELECT Id, EmpId, PositionCode FROM wf\.AppUser/.test(sqlText)) {
      return { recordset: [{ Id: 55, EmpId: '8011', PositionCode: 'TEST-SALES' }] };
    }
    if (/SELECT PositionCode,ReportsTo,RecordScope,IsActive/.test(sqlText)) {
      return { recordset: [{ PositionCode: 'TEST-SALES', ReportsTo: 'TEST-DIR', RecordScope: 'ORG', IsActive: 1 }] };
    }
    if (/;WITH tree AS/.test(sqlText)) {
      return { recordset: [{ Id: 55, EmpId: '8011' }] };
    }
    if (/wf\.PolicySetting|GlobalDataWindow|BusinessStartDate|GlobalDataStart/i.test(sqlText)) {
      return { recordset: [{ SettingValue: '2026-01-01' }] };
    }
    return { recordset: [] };
  };

  const salesPred = await customerPredicate({ sub: 55, role: 'SALES' }, { queryFn: salesQueryFn });
  assert.match(salesPred.sql, /FROM dbo\.EMCustMultiEmp cme WITH \(NOLOCK\)/);
  assert.match(salesPred.sql, /cme\.EmpID IS NOT NULL/);
  assert.match(salesPred.sql, /CAST\(cme\.EmpID AS VARCHAR\(20\)\) IN \(@customerMultiEmp0E0\)/);
  assert.equal(salesPred.inputs.customerMultiEmp0E0?.value ?? salesPred.inputs.customerMultiEmp0E0, '8011');

  const managerQueryFn = async (sqlText, params) => {
    if (/SELECT Id, EmpId, PositionCode FROM wf\.AppUser/.test(sqlText)) {
      return { recordset: [{ Id: 21, EmpId: '1020', PositionCode: 'TEST-DIR' }] };
    }
    if (/SELECT PositionCode,ReportsTo,RecordScope,IsActive/.test(sqlText)) {
      return { recordset: [{ PositionCode: 'TEST-DIR', ReportsTo: 'TEST-EXEC', RecordScope: 'ORG', IsActive: 1 }] };
    }
    if (/;WITH tree AS/.test(sqlText)) {
      assert.equal(params.pos?.value ?? params.pos, 'TEST-DIR');
      return { recordset: [{ Id: 21, EmpId: '1020' }, { Id: 55, EmpId: '8011' }] };
    }
    return salesQueryFn(sqlText, params);
  };

  const mgrPred = await customerPredicate({ sub: 21, role: 'MANAGER' }, { queryFn: managerQueryFn });
  assert.match(mgrPred.sql, /CAST\(cme\.EmpID AS VARCHAR\(20\)\) IN \(@customerMultiEmp0E0, @customerMultiEmp0E1\)/);
  assert.deepEqual(
    [
      mgrPred.inputs.customerMultiEmp0E0?.value ?? mgrPred.inputs.customerMultiEmp0E0,
      mgrPred.inputs.customerMultiEmp0E1?.value ?? mgrPred.inputs.customerMultiEmp0E1,
    ].sort(),
    ['1020', '8011'],
  );
});

test('GET /api/master/customers joins EMCustType, derives DefaultBillPrefix, and supports EMCustMultiEmp filter', async () => {
  user = { sub: 17, role: 'MANAGER' };
  db.calls.length = 0;
  const r = await app.call('GET', '/api/master/customers?salesperson=8');
  assert.equal(r.status, 200);
  assert.deepEqual(
    r.body.map(c => [c.CustID, c.DefaultBillPrefix]),
    [
      [9001, 'I'],
      [9002, 'K'],
      [9003, null],
      [9004, null],
    ],
  );
  const q = db.calls.find(c => /FROM dbo\.EMCust c WITH \(NOLOCK\)/.test(c.text));
  assert.ok(q);
  assert.match(q.text, /LEFT JOIN dbo\.EMCustType ct WITH \(NOLOCK\) ON ct\.CustTypeID = c\.CustTypeID/);
  assert.match(q.text, /FROM dbo\.EMCustMultiEmp cme WITH \(NOLOCK\)/);
  assert.match(q.text, /FROM dbo\.EMCustMultiEmp cmeF WITH \(NOLOCK\)/);
  assert.equal(q.inputs.salesperson, '8');
});
