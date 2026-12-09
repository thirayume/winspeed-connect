'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { splitBatches, assertNoCrossDbWrite } = require('../safety-validator');
const { resolveConfiguredAiApprover } = require('../services/native-document-service');

const migrationsDir = path.join(__dirname, '../migrations');
const downDir = path.join(migrationsDir, 'down');
const readSql = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');

const sql313 = readSql(migrationsDir, '313_native_ai_approver_position.sql');
const sql313Down = readSql(downDir, '313_native_ai_approver_position.down.sql');
const sql305 = readSql(migrationsDir, '305_confirm_auto_ai_procedure.sql');
const sql294 = readSql(migrationsDir, '294_warehouse_picking_ai_104_and_edit_requests.sql');
const sql265 = readSql(migrationsDir, '265_native_document_request_writer.sql');

const INCOMPAT_RE = /\bCREATE\s+OR\s+ALTER\b|\bTHROW\b|\bIIF\s*\(|TRY_CONVERT|TRY_CAST|\bCONCAT\s*\(|\bOFFSET\b|\bSTRING_AGG\s*\(|\bFETCH\s+NEXT\s+\d+\s+ROWS\b|dbwins_worldfert/i;

const stripSqlComments = (s) =>
  String(s || '')
    .split('\n')
    .map((line) => line.replace(/--.*$/, '').trimEnd())
    .filter((line) => line.trim() !== '')
    .join('\n');

function extractProc(sqlText, procName) {
  const batches = splitBatches(sqlText);
  const re = new RegExp(`^ALTER\\s+PROCEDURE\\s+wf\\.${procName}\\b`, 'im');
  const found = batches.filter((b) => re.test(b));
  assert.equal(found.length, 1, `Expected 1 ALTER PROCEDURE wf.${procName}`);
  return found[0].slice(found[0].search(re)).trim();
}

test('migration 313 and down/313 are transactional, SQL 2008 R2 compat 80, and have no dbo DDL or hardcoded staff names', () => {
  for (const [label, text] of [['313', sql313], ['down/313', sql313Down]]) {
    assert.match(text, /^-- @transaction/m, `${label} must start with -- @transaction`);
    assert.doesNotMatch(
      text,
      /\b(CREATE|ALTER|DROP)\s+(TABLE|VIEW|PROCEDURE|FUNCTION|TRIGGER|INDEX)\s+(\[?dbo\]?\.)/i,
      `${label} must not alter dbo.*`
    );
    const clean = text.replace(/--.*$/gm, '');
    assert.doesNotMatch(clean, INCOMPAT_RE, `${label} must remain SQL 2008 R2 compat 80`);
    for (const batch of splitBatches(text)) {
      assert.doesNotThrow(() => assertNoCrossDbWrite(batch), `${label} batch must pass cross-DB write check`);
    }
  }
});

test('down/313 restores exact baseline AI procedures from 265, 294, and 305', () => {
  assert.equal(stripSqlComments(extractProc(sql313Down, 'usp_AutoIssueBookingAI')), stripSqlComments(extractProc(sql305, 'usp_AutoIssueBookingAI')));
  assert.equal(stripSqlComments(extractProc(sql313Down, 'usp_WarehouseStartPickingIssue104')), stripSqlComments(extractProc(sql294, 'usp_WarehouseStartPickingIssue104')));
  assert.equal(stripSqlComments(extractProc(sql313Down, 'usp_WriteNativeBookingApproval')), stripSqlComments(extractProc(sql265, 'usp_WriteNativeBookingApproval')));
  assert.match(sql313Down, /DROP PROCEDURE wf\.usp_ResolveNativeAiApprover/);
  assert.match(sql313Down, /DELETE FROM wf\.SystemSetting WHERE SettingKey = N'NATIVE_AI_APPROVER_POSITION'/);
});

test('wf.usp_ResolveNativeAiApprover is fail-closed, ignores MustChangePassword, and drives all 3 AI writer SPs', () => {
  const resolver = extractProc(sql313, 'usp_ResolveNativeAiApprover');
  assert.match(resolver, /SettingKey = N'NATIVE_AI_APPROVER_POSITION'/);
  assert.match(resolver, /RAISERROR\('ND_AI_APPROVER_UNCONFIGURED', 16, 1\)/);
  assert.match(resolver, /RAISERROR\('ND_AI_APPROVER_UNRESOLVED', 16, 1\)/);
  assert.match(resolver, /RAISERROR\('ND_AI_APPROVER_AMBIGUOUS', 16, 1\)/);
  assert.doesNotMatch(stripSqlComments(resolver), /u\.MustChangePassword\s*=\s*0/i, 'Resolver must NOT require MustChangePassword = 0');

  const autoAi = extractProc(sql313, 'usp_AutoIssueBookingAI');
  assert.match(autoAi, /EXEC @ResolveRc = wf\.usp_ResolveNativeAiApprover @ApproverEmpId = @AiApproverEmp OUTPUT/);
  assert.match(autoAi, /Appvid = @AiApproverEmp/);
  assert.doesNotMatch(autoAi, /COALESCE\(@Emp,\s*@SoEmp\)/);

  const pickingAi = extractProc(sql313, 'usp_WarehouseStartPickingIssue104');
  assert.match(pickingAi, /EXEC @ResolveRc = wf\.usp_ResolveNativeAiApprover @ApproverEmpId = @AiApproverEmp OUTPUT/);
  assert.match(pickingAi, /Appvid = @AiApproverEmp/);

  const manualAi = extractProc(sql313, 'usp_WriteNativeBookingApproval');
  assert.match(manualAi, /EXEC @ResolveRc\s*=\s*wf\.usp_ResolveNativeAiApprover @ApproverEmpId\s*=\s*@AiApproverEmp OUTPUT/);
  assert.match(manualAi, /Appvid\s*=\s*@AiApproverEmp/);
  assert.match(manualAi, /NULLIF\(RTRIM\(ISNULL\(AppvDocuNo,''\)\),''\) IS NULL/, 'Must handle WinSpeed-unapproved docs with empty-string AppvDocuNo');
});

test('resolveConfiguredAiApprover resolves single holder (even MustChangePassword=1) and fails closed on 0, >1, or blank config', async () => {
  const makeQuery = ({ settingRows, posRows, holderRows }) => async (sqlText) => {
    if (/FROM wf\.SystemSetting/i.test(sqlText)) return { recordset: settingRows };
    if (/FROM wf\.OrgPosition/i.test(sqlText)) return { recordset: posRows };
    if (/FROM wf\.AppUser u/i.test(sqlText)) {
      assert.doesNotMatch(sqlText, /u\.MustChangePassword\s*=\s*0/i);
      return { recordset: holderRows };
    }
    throw new Error(`Unexpected query: ${sqlText}`);
  };

  // Success: 1 holder on EXEC-SALE -> EMP-00008 / EmpID=1007
  const ok = await resolveConfiguredAiApprover(
    makeQuery({
      settingRows: [{ SettingValue: 'EXEC-SALE' }],
      posRows: [{ PositionCode: 'EXEC-SALE' }],
      holderRows: [{ empId: 1007, empCode: 'EMP-00008', empName: 'Executive Sales' }],
    })
  );
  assert.deepEqual(ok, { positionCode: 'EXEC-SALE', empId: 1007, empCode: 'EMP-00008', empName: 'Executive Sales' });

  // Blank config -> ND_AI_APPROVER_UNCONFIGURED (409)
  await assert.rejects(
    resolveConfiguredAiApprover(makeQuery({ settingRows: [{ SettingValue: '   ' }], posRows: [], holderRows: [] })),
    (e) => e.code === 'ND_AI_APPROVER_UNCONFIGURED' && e.status === 409
  );

  // Vacant position -> ND_AI_APPROVER_UNRESOLVED (409)
  await assert.rejects(
    resolveConfiguredAiApprover(makeQuery({ settingRows: [], posRows: [{ PositionCode: 'EXEC-SALE' }], holderRows: [] })),
    (e) => e.code === 'ND_AI_APPROVER_UNRESOLVED' && e.status === 409
  );

  // Multiple holders -> ND_AI_APPROVER_AMBIGUOUS (409)
  await assert.rejects(
    resolveConfiguredAiApprover(
      makeQuery({
        settingRows: [],
        posRows: [{ PositionCode: 'EXEC-SALE' }],
        holderRows: [
          { empId: 1007, empCode: 'EMP-00008', empName: 'Holder 1' },
          { empId: 1008, empCode: 'EMP-00009', empName: 'Holder 2' },
        ],
      })
    ),
    (e) => e.code === 'ND_AI_APPROVER_AMBIGUOUS' && e.status === 409
  );
});

test('one-off PROD repair script exists, defaults to @Apply = 0 preview, and includes explicit guards + ChangeEvent audit', () => {
  const repairPath = path.join(__dirname, '../../docs/deploy/r740/sql/one-off/20261209_repair_dec_so_valid_days_mixed_and_ai_approver.sql');
  const repairSql = fs.readFileSync(repairPath, 'utf8');
  assert.match(repairSql, /SET @Apply = 0;/);
  assert.match(repairSql, /wf\.usp_ResolveNativeAiApprover/);
  assert.match(repairSql, /292018/);
  assert.match(repairSql, /292016/);
  assert.match(repairSql, /292005/);
  assert.match(repairSql, /INSERT INTO wf\.ChangeEvent/);
  const clean = repairSql.replace(/--.*$/gm, '');
  assert.doesNotMatch(clean, INCOMPAT_RE);
});
