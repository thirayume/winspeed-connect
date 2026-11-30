'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

const capturedQueries = [];
h.installDbStub(({ text }) => {
  capturedQueries.push(text);
  if (/INFORMATION_SCHEMA\.COLUMNS/.test(text)) {
    return [{ COLUMN_NAME: 'SaleAreaID' }, { COLUMN_NAME: 'RegionID' }];
  }
  return [];
}, { activeUserIds: h.TEST_USERS });

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/master', '../../routes/master'],
    ['/api/budget', '../../routes/budget'],
    ['/api/auth', '../../routes/auth'],
    ['/api/rebate', '../../routes/rebate'],
  ]);
});
test.after(async () => app.close());

test('GET /api/master/employees excludes inactive, resigned, and SEPARATION staff by default', async () => {
  capturedQueries.length = 0;
  const response = await app.call('GET', '/api/master/employees', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(response.status, 200, JSON.stringify(response.body));

  const empSql = capturedQueries.find(q => /FROM dbo\.EMEmp e/i.test(q));
  assert.ok(empSql, 'Expected dbo.EMEmp query');
  assert.match(empSql, /e\.EmpStatus\s*=\s*'1'\s+AND\s+e\.EmpResignDate IS NULL/i);
  assert.match(empSql, /NOT EXISTS\s*\([\s\S]*SEPARATION/i);
  assert.match(empSql, /au1\.IsActive\s*=\s*1/i);
});

test('GET /api/master/employees?includeInactive=true skips the default active-only filter', async () => {
  capturedQueries.length = 0;
  const response = await app.call('GET', '/api/master/employees?includeInactive=true', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(response.status, 200, JSON.stringify(response.body));

  const empSql = capturedQueries.find(q => /FROM dbo\.EMEmp e/i.test(q));
  assert.ok(empSql, 'Expected dbo.EMEmp query');
  assert.match(empSql, /WHERE \(\(1=1\)\)\s*ORDER BY/i);
  assert.doesNotMatch(empSql, /SEPARATION/i);
  assert.doesNotMatch(empSql, /au1\.IsActive\s*=\s*1/i);
});

test('GET /api/master/customer-filters excludes inactive customers and disabled/SEPARATION salespeople', async () => {
  capturedQueries.length = 0;
  const response = await app.call('GET', '/api/master/customer-filters', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(response.status, 200, JSON.stringify(response.body));

  const spSql = capturedQueries.find(q => /FROM wf\.AppUser u LEFT JOIN visibleCustomers/i.test(q));
  assert.ok(spSql, 'Expected customer-filters salesperson query');
  assert.match(spSql, /c\.Inactive/i);
  assert.match(spSql, /c\.InactiveDate IS NOT NULL/i);
  assert.match(spSql, /ISNULL\(u\.IsActive,\s*0\)\s*=\s*1/i);
  assert.match(spSql, /UPPER\(ISNULL\(u\.Role,\s*''\)\)\s*<>\s*'SEPARATION'/i);
  assert.match(spSql, /UPPER\(ISNULL\(u\.RoleCode,\s*''\)\)\s*<>\s*'SEPARATION'/i);
  assert.match(spSql, /urSep\.RoleCode\)\s*=\s*'SEPARATION'/i);
});

test('GET /api/master/customers and /goods exclude inactive and soft-deleted records by default', async () => {
  capturedQueries.length = 0;
  const custRes = await app.call('GET', '/api/master/customers', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(custRes.status, 200, JSON.stringify(custRes.body));
  const custSql = capturedQueries.find(q => /FROM dbo\.EMCust c/i.test(q));
  assert.ok(custSql);
  assert.match(custSql, /c\.InactiveDate IS NOT NULL/i);
  assert.match(custSql, /NOT IN \('I', 'Y', '1'\)/i);

  capturedQueries.length = 0;
  const goodRes = await app.call('GET', '/api/master/goods', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(goodRes.status, 200, JSON.stringify(goodRes.body));
  const goodSql = capturedQueries.find(q => /FROM dbo\.EMGood g/i.test(q));
  assert.ok(goodSql);
  assert.match(goodSql, /g\.Inactive/i);
  assert.match(goodSql, /g\.InactiveDate IS NOT NULL/i);
});

test('GET /api/master/truck-types filters IsActive=1 by default and allows ?includeInactive=true', async () => {
  capturedQueries.length = 0;
  const activeRes = await app.call('GET', '/api/master/truck-types', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(activeRes.status, 200, JSON.stringify(activeRes.body));
  const activeSql = capturedQueries.find(q => /FROM wf\.TruckType/i.test(q));
  assert.match(activeSql, /WHERE ISNULL\(IsActive,\s*1\)\s*=\s*1/i);

  capturedQueries.length = 0;
  const allRes = await app.call('GET', '/api/master/truck-types?includeInactive=true', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(allRes.status, 200, JSON.stringify(allRes.body));
  const allSql = capturedQueries.find(q => /FROM wf\.TruckType/i.test(q));
  assert.doesNotMatch(allSql, /WHERE ISNULL\(IsActive,\s*1\)\s*=\s*1/i);
});

test('GET /api/budget/customers, /api/budget/staff, /api/auth/users?activeOnly=true, and /api/rebate/candidates exclude inactive and SEPARATION', async () => {
  capturedQueries.length = 0;
  const bc = await app.call('GET', '/api/budget/customers', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(bc.status, 200, JSON.stringify(bc.body));
  const bcSql = capturedQueries.find(q => /FROM dbo\.EMCust c/i.test(q));
  assert.match(bcSql, /c\.InactiveDate IS NOT NULL/i);

  capturedQueries.length = 0;
  const bs = await app.call('GET', '/api/budget/staff', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(bs.status, 200, JSON.stringify(bs.body));
  const bsSql = capturedQueries.find(q => /FROM wf\.AppUser u/i.test(q));
  assert.match(bsSql, /urSep\.RoleCode\)\s*=\s*'SEPARATION'/i);

  capturedQueries.length = 0;
  const au = await app.call('GET', '/api/auth/users?activeOnly=true', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(au.status, 200, JSON.stringify(au.body));
  const auSql = capturedQueries.find(q => /FROM wf\.AppUser u[\s\S]*LEFT JOIN dbo\.EMEmp e/i.test(q));
  assert.match(auSql, /ISNULL\(u\.IsActive,\s*0\)\s*=\s*1/i);
  assert.match(auSql, /SEPARATION/i);

  capturedQueries.length = 0;
  const rc = await app.call('GET', '/api/rebate/candidates', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(rc.status, 200, JSON.stringify(rc.body));
  const rcSql = capturedQueries.find(q => /FROM wf\.AppUser u LEFT JOIN dbo\.EMEmp e/i.test(q));
  assert.match(rcSql, /ISNULL\(u\.IsActive,\s*0\)\s*=\s*1/i);
  assert.match(rcSql, /SEPARATION/i);
});
