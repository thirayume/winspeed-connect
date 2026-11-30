'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const h = require('./helpers/route-harness.cjs');
h.installDbStub(() => []);

const employeeAutoSync = require('../services/employee-auto-sync');
const { resolveInitialPassword, syncNewWinSpeedEmployees, __testing } = employeeAutoSync;

test('syncNewWinSpeedEmployees provisions active missing WinSpeed employee with LOWER(EmpCode), EmpId, SALES role, and MustChangePassword=1', async () => {
  __testing.resetCooldown();
  const prevPwd = process.env.DEFAULT_EMPLOYEE_PASSWORD;
  process.env.DEFAULT_EMPLOYEE_PASSWORD = 'TempSyncPassword#2026';
  try {
    let findSql = '';
    const txQueries = [];
    let rebateCalls = 0;

    const queryFn = async sqlText => {
      findSql = sqlText;
      return {
        recordset: [{ EmpID: 11000, EmpCode: 'EMP-00099', EmpName: 'Sample New Sale Staff' }],
      };
    };

    const runTransaction = async fn => {
      return fn(async (sqlText, inputs) => {
        txQueries.push({ sqlText, inputs });
        if (sqlText.includes('FROM wf.AppUser WITH')) return { recordset: [] };
        if (sqlText.includes('INSERT INTO wf.AppUser')) {
          return {
            recordset: [{
              Id: 777,
              Username: inputs.username.value,
              DisplayName: inputs.displayName.value,
              Role: 'SALES',
              EmpId: inputs.empId.value,
            }],
          };
        }
        return { recordset: [] };
      });
    };

    const res = await syncNewWinSpeedEmployees({
      force: true,
      allowAnyDb: true,
      reason: 'manual',
      actorId: 1,
      includeGeneratedPasswords: true,
      queryFn,
      runTransaction,
      ensureRebateDocCode: async id => {
        assert.equal(id, 777);
        rebateCalls++;
      },
    });

    assert.match(findSql, /ISNULL\(e\.EmpStatus, '1'\) = '1'/);
    assert.match(findSql, /e\.EmpResignDate IS NULL/);
    assert.match(findSql, /NOT EXISTS/);

    assert.equal(res.skipped, false);
    assert.equal(res.createdCount, 1);
    assert.equal(res.usedConfiguredDefaultPassword, true);
    assert.equal(res.created[0].username, 'emp-00099');
    assert.equal(res.created[0].empId, '11000');
    assert.equal(res.created[0].role, 'SALES');
    assert.equal(res.created[0].passwordMode, 'configured');
    // Must never leak configured env password in API payload
    assert.equal(res.created[0].temporaryPassword, undefined);

    const insUser = txQueries.find(q => q.sqlText.includes('INSERT INTO wf.AppUser'));
    assert.ok(insUser);
    assert.match(insUser.sqlText, /'SALES', 'SALES', @empId, 1, 1/);
    assert.equal(await bcrypt.compare('TempSyncPassword#2026', insUser.inputs.hash.value), true);

    const insRole = txQueries.find(q => q.sqlText.includes('INSERT INTO wf.UserRole'));
    assert.ok(insRole);
    assert.equal(insRole.inputs.uid.value, 777);

    const audit = txQueries.find(q => q.sqlText.includes('INSERT INTO wf.AdminChangeAudit'));
    assert.ok(audit);
    assert.doesNotMatch(audit.inputs.detail.value, /TempSyncPassword/);
    assert.equal(rebateCalls, 1);
  } finally {
    if (prevPwd === undefined) delete process.env.DEFAULT_EMPLOYEE_PASSWORD;
    else process.env.DEFAULT_EMPLOYEE_PASSWORD = prevPwd;
  }
});

test('resolveInitialPassword and syncNewWinSpeedEmployees generate per-user random secret when env default is unset', async () => {
  __testing.resetCooldown();
  const prev1 = process.env.DEFAULT_EMPLOYEE_PASSWORD;
  const prev2 = process.env.DEFAULT_SEED_PASSWORD;
  delete process.env.DEFAULT_EMPLOYEE_PASSWORD;
  delete process.env.DEFAULT_SEED_PASSWORD;
  try {
    const a = resolveInitialPassword();
    const b = resolveInitialPassword();
    assert.equal(a.mode, 'random');
    assert.equal(b.mode, 'random');
    assert.notEqual(a.password, b.password);
    assert.ok(a.password.length >= 16);

    const res = await syncNewWinSpeedEmployees({
      force: true,
      allowAnyDb: true,
      includeGeneratedPasswords: true,
      queryFn: async () => ({ recordset: [{ EmpID: 11001, EmpCode: 'EMP-00101', EmpName: 'Random Staff' }] }),
      runTransaction: async fn => fn(async sqlText => {
        if (sqlText.includes('FROM wf.AppUser WITH')) return { recordset: [] };
        if (sqlText.includes('INSERT INTO wf.AppUser')) {
          return { recordset: [{ Id: 778, Username: 'emp-00101', DisplayName: 'Random Staff', Role: 'SALES', EmpId: '11001' }] };
        }
        return { recordset: [] };
      }),
      ensureRebateDocCode: async () => {},
    });
    assert.equal(res.createdCount, 1);
    assert.equal(res.usedConfiguredDefaultPassword, false);
    assert.equal(res.created[0].passwordMode, 'random');
    assert.ok(res.created[0].temporaryPassword && res.created[0].temporaryPassword.length >= 16);
  } finally {
    if (prev1 !== undefined) process.env.DEFAULT_EMPLOYEE_PASSWORD = prev1;
    if (prev2 !== undefined) process.env.DEFAULT_SEED_PASSWORD = prev2;
  }
});

test('syncNewWinSpeedEmployees skips SQL duplicate key 2627/2601 cleanly and respects test guard unless forced', async () => {
  __testing.resetCooldown();
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  try {
    const guardSkip = await syncNewWinSpeedEmployees({
      allowAnyDb: true,
      queryFn: async () => { throw new Error('Should not query when guarded'); },
    });
    assert.equal(guardSkip.skipped, true);
    assert.equal(guardSkip.createdCount, 0);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }

  const dupRes = await syncNewWinSpeedEmployees({
    force: true,
    allowAnyDb: true,
    queryFn: async () => ({ recordset: [{ EmpID: 11002, EmpCode: 'EMP-00102', EmpName: 'Dup Staff' }] }),
    runTransaction: async () => {
      throw Object.assign(new Error('Violation of UNIQUE KEY constraint'), { number: 2627 });
    },
    ensureRebateDocCode: async () => {},
  });
  assert.equal(dupRes.skipped, false);
  assert.equal(dupRes.createdCount, 0);
});
