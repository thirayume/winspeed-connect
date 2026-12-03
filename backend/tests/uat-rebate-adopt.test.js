'use strict';
// Owner, 21 Nov 2026: Rebate and every other function stay on in UAT after every nightly restore.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..', '..');
const sql = fs.readFileSync(path.join(root, 'docs', 'deploy', 'r740', 'sql', 'r740-uat-rebate-adopt.sql'), 'utf8').replace(/\r\n/g, '\n');
const ps = fs.readFileSync(path.join(root, 'docs', 'deploy', 'r740', 'host', 'Refresh-UAT.ps1'), 'utf8').replace(/\r\n/g, '\n');
const has = (text, part) => assert.ok(text.includes(part), part);
const BS = String.fromCharCode(92);

test('the relabel runs on the UAT copy only, in one transaction, with a checked UAT digest', () => {
  has(sql, "IF DB_NAME() <> 'dbwins_worldfert9_uat' OR @@SERVERNAME <> 'R740-SRV" + BS + "SQL2008'\n    RAISERROR('UAT_ADOPT_WRONG_DATABASE");
  has(sql, "LOWER('$(UatDigest)')");
  has(sql, "IF LEN(@digest) <> 64 OR @digest LIKE '%[^0-9a-f]%'");
  has(sql, 'SET XACT_ABORT ON');
  assert.equal(sql.split('\n').filter(l => l === 'BEGIN TRAN;').length, 1);
  assert.equal(sql.split('\n').filter(l => l === 'COMMIT TRAN;').length, 1);
  assert.ok(!sql.includes('dbo.'));
  assert.ok(!/\bDELETE\b/i.test(sql));
});

test('every table that carries the environment kind is relabelled, and the primary and digest follow UAT', () => {
  for (const t of ['RebateResetCoordinator', 'RebateResetParticipant', 'RebateResetBootstrap', 'RebateResetBootstrapTarget',
    'RebateResetAttempt', 'RebateResetAttemptTarget', 'RebateResetReceipt', 'RebateResetClaimCancellation',
    'RebateShipmentEvidence', 'RebateEvidenceDiscoveryCursor', 'RebateShipmentAccrual', 'RebateConversionApprovalRequest']) {
    const i = sql.indexOf(`UPDATE wf.${t} SET EnvironmentKind = 'uat'`);
    assert.ok(i >= 0, t);
    const stmt = sql.slice(i, sql.indexOf(';', i));
    assert.ok(stmt.includes("WHERE EnvironmentKind = 'production'"), t);
  }
  has(sql, "UPDATE wf.RebateResetCoordinator SET EnvironmentKind = 'uat', PrimaryDatabase = 'dbwins_worldfert9_uat', ManifestDigest = @digest");
  has(sql, "UPDATE wf.RebateResetParticipant SET EnvironmentKind = 'uat', ManifestDigest = @digest");
});

test('a copy already relabelled is left alone; both states at once is refused; the result is verified', () => {
  has(sql, "IF ISNULL(@prod, 0) > 0 AND ISNULL(@uat, 0) > 0\n    RAISERROR('UAT_ADOPT_BOTH_STATES");
  has(sql, "IF ISNULL(@prod, 0) = 0\nBEGIN\n    SELECT 'UAT_ADOPT_SKIPPED'");
  has(sql, "RAISERROR('UAT_ADOPT_VERIFY_FAILED'");
});

test('the accrual trigger and the two foreign keys are only suspended inside the transaction and come back checked', () => {
  has(sql, 'IF @accruals > 0 DISABLE TRIGGER wf.trg_RebateShipmentAccrual_Verified');
  has(sql, 'IF @accruals > 0 ENABLE TRIGGER wf.trg_RebateShipmentAccrual_Verified');
  has(sql, "RAISERROR('UAT_ADOPT_TRIGGER_LEFT_DISABLED'");
  for (const fk of ['FK_RebateResetAttemptTarget_Attempt', 'FK_RebateResetClaimCancellation_Receipt']) {
    has(sql, `NOCHECK CONSTRAINT ${fk}`);
    has(sql, `WITH CHECK CHECK CONSTRAINT ${fk}`);
  }
  for (const bad of ['CONCAT(', 'THROW', 'TRY_CAST', 'IIF(']) assert.ok(!sql.includes(bad), bad);
});

test('the nightly refresh preserves UAT switches and fails for outer recovery when relabel fails', () => {
  assert.ok(!ps.includes('Rebate switches turned off for the restored copy'));
  assert.ok(!ps.includes('Set-UatRebateSwitches $true'));
  for (const k of ['REBATE_POOL_103_ENABLED', 'REBATE_CONVERSION_APPROVAL_ENABLED', 'REBATE_CONVERSION_ENABLED', 'REBATE_TICKET_PREVIEW_ENABLED',
    'REBATE_RESET_ADMIN_ENABLED', 'REBATE_RESET_FENCE_AUDIT_COMPLETE', 'REBATE_EVIDENCE_DISCOVERY_ENABLED']) has(ps, `${k} = $On`);
  has(ps, "'dbwins_worldfert9_uat:DISCOUNT'");
  has(ps, 'docker exec saleapp-uat-backend-1 node scripts/rebate-manifest-digest.js');
  has(ps, `'-v', "UatDigest=$digest"`);
  assert.ok(ps.indexOf('unattended deploy failed') < ps.indexOf("$adoptSql = Join-Path"), 'relabel runs after the deploy');
  assert.ok(!ps.includes('Set-UatRebateSwitches $false'));
  has(ps, 'outer recovery required');
  // only REBATE_* lines are rewritten; the file holds secrets
  has(ps, "$line -match '^(REBATE_[A-Z0-9_]+)=(.*)$' -and $want.Contains($Matches[1])");
});

test('the digest script prints the manifest digest and nothing else', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'rebate-manifest-digest.js'), 'utf8');
  has(js, 'digestTargets(resolvePhysicalResetTargets(process.env))');
  assert.ok(!js.includes("require('../db')"));
});
// Exercise orchestration in Windows PowerShell without SQL, WSL, or host writes.
for (const scenario of ['ok','backup-only','first-failed','second-failed','refresh-failed','copy-failed','plan','bad-unc','child-warning','child-nonzero']) {
  require('node:test').test(`verified nightly backup: ${scenario}`, {skip:process.platform!=='win32'}, () => {
    const cp=require('node:child_process');
    const result=cp.spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',
      require('node:path').join(__dirname,'fixtures/nightly-backup.ps1'),'-RepositoryRoot',require('node:path').resolve(__dirname,'../..'),'-Case',scenario],
      {encoding:'utf8',windowsHide:true,timeout:15000});
    const assert=require('node:assert/strict');
    assert.equal(result.status,0,result.stderr||result.error?.message);
    const data=JSON.parse(result.stdout);
    assert.equal(data.success,['ok','backup-only','plan','child-warning'].includes(scenario),JSON.stringify(data));
    if(scenario.startsWith('child-')){assert.ok(data.events.includes('CHILD_PROOF'));return;}
    if(['plan','bad-unc'].includes(scenario)){assert.deepEqual(data.events,[]);return;}
    assert.deepEqual(data.events.slice(0,2),['backup:dbwins_worldfert9','backup:dbwins_worldfert2']);
    assert.equal(data.events.some(e=>e.startsWith('refresh:')), !['backup-only','first-failed','second-failed'].includes(scenario));
    assert.equal(data.events.filter(e=>e.startsWith('copy:')).length,['first-failed','second-failed'].includes(scenario)?1:2);
  });
}

test('Uat-ApiState.ps1 parses cleanly, rejects unsafe paths, and is wired into nightly refresh and installer', () => {
  const backupPs = fs.readFileSync(path.join(root, 'docs', 'deploy', 'r740', 'host', 'Invoke-NightlyBackup.ps1'), 'utf8').replace(/\r\n/g, '\n');
  const taskPs = fs.readFileSync(path.join(root, 'docs', 'deploy', 'r740', 'host', 'Set-NightlyBackupTask.ps1'), 'utf8').replace(/\r\n/g, '\n');
  const apiStatePath = path.join(root, 'docs', 'deploy', 'r740', 'host', 'Uat-ApiState.ps1');
  const apiPs = fs.readFileSync(apiStatePath, 'utf8').replace(/\r\n/g, '\n');

  has(apiPs, "Assert-UatApiStatePath");
  has(apiPs, "Test-UatApiTablesPresent");
  has(apiPs, "Save-UatApiState");
  has(apiPs, "Restore-UatApiState");
  has(apiPs, "DB_NAME()<>N'dbwins_worldfert9_uat' OR DB_ID()<>10");
  has(backupPs, "Save-UatApiState");
  has(backupPs, "Restore-UatApiState");
  assert.ok(backupPs.indexOf('Save-UatApiState') < backupPs.indexOf('Restore-BackupToUat $Source.file'), 'save UAT API state before restore');
  assert.ok(backupPs.indexOf('Restore-BackupToUat $Source.file') < backupPs.indexOf('Restore-UatApiState'), 'restore UAT API state after DB restore');
  has(taskPs, "Uat-ApiState.ps1");

  if (process.platform === 'win32') {
    const cp = require('node:child_process');
    const script = `
      $ErrorActionPreference = 'Stop'
      $tokens = $null; $errors = $null
      [void][Management.Automation.Language.Parser]::ParseFile('${apiStatePath.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors)
      if ($errors.Count) { throw ($errors | Out-String) }
      . '${apiStatePath.replace(/'/g, "''")}'
      foreach ($bad in @('C:\\Temp\\x.bin', 'D:\\SaleApp\\uat\\api-state\\x.txt', 'D:\\SaleApp\\uat\\api-state\\..\\x.bin', 'D:\\SaleApp\\uat\\api-state\\sub\\x.bin')) {
        $threw = $false
        try { Assert-UatApiStatePath $bad } catch { if ($_.Exception.Message -eq 'API_STATE_PATH_REJECTED') { $threw = $true } else { throw } }
        if (-not $threw) { throw ('Expected rejection for ' + $bad) }
      }
      Write-Output 'API_STATE_OFFLINE_OK'
    `;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const res = cp.spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.ok(res.stdout.includes('API_STATE_OFFLINE_OK'), res.stdout);
  }
});
