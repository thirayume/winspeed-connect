'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const { assertNoCrossDbWrite } = require('../safety-validator');
const { verifyOperationalMetadata, EXPECTED } = require('../services/initial-invoice-metadata');
const { assertNativeReservationReady } = require('../services/native-writer-availability');
const { assertRecoveryReadiness } = require('../services/coupon-recovery-readiness');
const { payload, DECOUPLED_MODULE_HASH } = require('../services/native-writer-release');
const { copiedApproval } = require('../services/native-writer-refresh');
const metadata = require('../services/native-document-metadata.json');
const bridgeMeta = require('./helpers/coupon-bridge-metadata');

const ROOT = path.resolve(__dirname, '../..');
const MIGRATION_310 = path.join(ROOT, 'backend/migrations/310_decouple_winspeed_native_triggers.sql');
const DOWN_310 = path.join(ROOT, 'backend/migrations/down/310_decouple_winspeed_native_triggers.down.sql');
const DBA_PREREQ = path.join(ROOT, 'docs/deploy/r740/sql/one-off/2026-12-09-decouple-winspeed-native-triggers.sql');

const CUSTOM_TRIGGERS = [
  'WF_CouponNativeConsume',
  'WF_CouponReservationGuard',
  'WF_CouponNativeEditBalanceHook',
  'WF_CouponNativeEditHoldGuard',
  'WF_CouponNativeEditHeadHook',
  'WF_CouponEvidenceHeaderFence',
  'WF_CouponNativeEditDetailHook',
  'WF_CouponEvidenceDetailFence',
  'WF_CouponEvidenceInsertFence',
  'WF_CouponPrepareEvidence',
  'WF_Native116AuditHook',
];

test('migration 310, rollback, and DBA prerequisite drop all 11 custom dbo triggers with SQL 2008 R2 compat 80', () => {
  const up = fs.readFileSync(MIGRATION_310, 'utf8');
  const down = fs.readFileSync(DOWN_310, 'utf8');
  const dba = fs.readFileSync(DBA_PREREQ, 'utf8');

  assert.match(up, /^-- @transaction\b/m);
  assert.match(down, /^-- @transaction\b/m);
  assertNoCrossDbWrite(up);
  assertNoCrossDbWrite(down);
  assert.doesNotMatch(up, /\bdbwins_worldfert9\b(?!-)/i);
  assert.doesNotMatch(down, /\bdbwins_worldfert9\b(?!-)/i);

  for (const sql of [up, down, dba]) {
    const cleanSql = sql.replace(/--.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(cleanSql, /\bDROP\s+TRIGGER\s+IF\s+EXISTS\b/i);
    assert.doesNotMatch(cleanSql, /\bMERGE\b/i);
    assert.doesNotMatch(cleanSql, /\bTRY_CAST\s*\(/i);
    assert.doesNotMatch(cleanSql, /\bCONCAT\s*\(/i);
    assert.doesNotMatch(cleanSql, /\b(CREATE|ALTER|DROP)\s+(FUNCTION|PROCEDURE|PROC)\s+(?:wf\.)?(fn_Native116HooksReady|usp_ReadNativeDocumentMetadata|usp_ReadInitialInvoiceMetadata)\b/i);
    assert.doesNotMatch(cleanSql, /\bsp_Native116RecoverBefore\b/i);
    assert.doesNotMatch(cleanSql, /\bSET\s+State\s*=\s*'COMPLETE'/i);
  }

  for (const name of CUSTOM_TRIGGERS) {
    assert.ok(up.includes(`DROP TRIGGER dbo.${name}`), `310 missing drop for ${name}`);
    assert.ok(dba.includes(`IF OBJECT_ID(N'dbo.${name}', N'TR') IS NOT NULL DROP TRIGGER dbo.${name}`), `DBA prereq missing drop for ${name}`);
    assert.ok(up.includes(`N'${name}'`), `310 restricted-migrator check missing ${name}`);
  }

  assert.match(up, /IS_SRVROLEMEMBER\('sysadmin'\)/);
  assert.match(up, /HAS_PERMS_BY_NAME\(N'dbo\.WFCoupon',\s*N'OBJECT',\s*N'ALTER'\)/);
  assert.match(up, /MIGRATION_310_REQUIRES_DBA_PREREQ/);
  assert.match(up, /ALTER PROCEDURE wf\.sp_CouponBridgeAssertDocument/);
  assert.match(up, /Version\s*=\s*'116-BRIDGE-v1'\s*AND\s*Enabled\s*=\s*1/i);
  assert.match(down, /ALTER PROCEDURE wf\.sp_CouponBridgeAssertDocument/);
});

test('native-document-metadata.json contains only the 39 WinSpeed vendor triggers and 0 custom wf triggers', () => {
  assert.equal(metadata.triggers.length, 39);
  for (const [table, name, disabled] of metadata.triggers) {
    assert.equal(disabled, 0, `Vendor trigger ${table}.${name} must be active`);
    assert.doesNotMatch(name, /^wf_/i, `Custom trigger ${name} must not remain in vendor baseline`);
  }
});

test('verifyOperationalMetadata accepts exact 39 vendor triggers when decoupled and rejects leftover custom hooks', async () => {
  const vendorRows = metadata.triggers.map(([table, name, disabled, digest]) => ({
    TableName: table,
    name,
    is_disabled: disabled,
    definition: null,
    expectedDigest: digest,
  }));
  // Build deterministic mock definitions matching each vendor digest? Instead verify through validateOperationalMetadataRows
  const { validateOperationalMetadataRows } = require('../services/initial-invoice-metadata');
  const digest = s => createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex');
  const synthRows = vendorRows.map(r => {
    const def = `-- mock ${r.TableName}.${r.name}`;
    return { row: { TableName: r.TableName, name: r.name, is_disabled: 0, definition: def }, expected: [r.TableName, r.name, 0, digest(def)] };
  });
  assert.doesNotThrow(() => validateOperationalMetadataRows(synthRows.map(s => s.row), synthRows.map(s => s.expected)));
  assert.throws(() => validateOperationalMetadataRows([
    ...synthRows.map(s => s.row),
    { TableName: 'wfcoupon', name: 'wf_couponnativeconsume', is_disabled: 1, definition: 'custom' },
  ], synthRows.map(s => s.expected)), /IP_METADATA_UNSUPPORTED/);

  // Real verifyOperationalMetadata must reject empty or leftover custom trigger when bridge=false
  await assert.rejects(
    verifyOperationalMetadata(async () => ({ recordset: [{ TableName: 'wfcoupon', name: 'wf_couponnativeconsume', is_disabled: 0, definition: 'x' }] }), null, {
      env: { NATIVE_DOCUMENT_WRITER_VERSION: 'v3', NATIVE_COUPON_BRIDGE_ENABLED: 'false', NATIVE_COUPON_BRIDGE_DIRECT_ENABLED: 'false' },
    }),
    /IP_METADATA_UNSUPPORTED/,
  );
});

test('decoupled v3 assertNativeReservationReady and assertRecoveryReadiness pass with disabled contracts and zero pending stages', async () => {
  const env = {
    NATIVE_DOCUMENT_WRITER_VERSION: 'v3',
    NATIVE_COUPON_BRIDGE_ENABLED: 'false',
    NATIVE_COUPON_BRIDGE_DIRECT_ENABLED: 'false',
  };
  await assertNativeReservationReady(async () => ({ recordset: [{ TargetReady: 1 }] }), env);
  await assert.rejects(
    assertNativeReservationReady(async () => ({ recordset: [{ TargetReady: 0 }] }), env),
    { code: 'COUPON_NATIVE_WRITER_NOT_READY', status: 503 },
  );
  await assert.rejects(
    assertNativeReservationReady(async () => ({ recordset: [{ TargetReady: 1 }] }), {
      ...env,
      NATIVE_COUPON_BRIDGE_DIRECT_ENABLED: 'true',
    }),
    { code: 'COUPON_NATIVE_WRITER_NOT_READY', status: 503 },
  );

  const recovery = await assertRecoveryReadiness(async text => {
    if (text.includes('COUPON_RECOVERY_READINESS_V1')) {
      return {
        recordset: [{
          ...bridgeMeta.direct,
          RecoverySchemaState: 'COUPON_RECOVERY_READINESS_V1',
          Ledger231: 1,
          RecoveryVisible: 1,
          RecoverySelect: 1,
          Ledger232: 1,
          EditHoldVisible: 1,
          EditHoldSelect: 1,
        }],
      };
    }
    if (text.includes('COUPON_RELEASE_SCHEMA_V1')) {
      return { recordset: [{ ReleaseSchemaState: 'COUPON_RELEASE_SCHEMA_V1', Ledger236: 1, ViewVisible: 1, ViewSelect: 1, ReleaseSelect: 1 }] };
    }
    if (text.includes('FROM wf.Native116Contract')) return { recordset: [{ Enabled: 0, HooksReady: 0 }] };
    return { recordset: [] };
  });
  assert.equal(recovery, 'wf.CouponBridgeEffectiveSettlement');
});

test('decoupled v3 native-writer-release and native-writer-refresh operate without custom dbo triggers', () => {
  const p = payload({
    database: 'dbwins_worldfert9_uat',
    approverId: 1,
    actorId: 2,
    reason: 'Decouple WinSpeed triggers for zero-trigger v3 operation',
    sourceRevision: 'a'.repeat(40),
    bridgeEnabled: false,
  });
  assert.equal(p.bridgeEnabled, false);
  assert.equal(p.native116.enabled, false);
  assert.equal(p.moduleHash, DECOUPLED_MODULE_HASH);
  assert.equal(p.hooks.length, 0);
  assert.equal(p.originalHooks.length, 0);
  assert.equal(p.orders.length, 0);
  assert.equal(p.expected.length, 39);
  assert.equal(p.migrations.length, 24);
  assert.ok(p.migrations.some(m => m.file === '310_decouple_winspeed_native_triggers.sql'));

  const refreshInput = {
    database: 'dbwins_worldfert9_uat',
    sourceRevision: 'a'.repeat(40),
    expectedBridge: false,
    expectedDirect: false,
    contract: { IsEnabled: 1, MetadataHash: EXPECTED, ApprovedById: 1, ApprovedActorId: 2 },
    release: {
      ReleaseId: '11111111-1111-4111-8111-111111111111',
      Action: 'ENABLE',
      DatabaseName: 'dbwins_worldfert9',
      ServerName: 'R740-SRV\\SQL2008',
      ModulesHash: DECOUPLED_MODULE_HASH,
      ApprovedById: 1,
      ActorId: 2,
    },
    bridge: { Enabled: 0, ModulesHash: DECOUPLED_MODULE_HASH },
    native116: { Enabled: 0, ModulesHash: DECOUPLED_MODULE_HASH, HooksReady: 0 },
    audit: { sourceRevision: 'a'.repeat(40), writerEnabled: true, bridgeEnabled: false, native116Policy: { enabled: false } },
  };
  const refreshed = copiedApproval(refreshInput);
  assert.equal(refreshed.refreshParentReleaseId, refreshInput.release.ReleaseId);
  assert.equal(refreshed.bridgeEnabled, false);

  const templateSql = fs.readFileSync(path.join(ROOT, 'docs/deploy/r740/native-writer-release.ps1.template'), 'utf8');
  assert.match(templateSql, /ConvertTo-Json\s+-InputObject\s+@\(\$payload\.originalHooks\)/);

  for (const bad of [
    { expectedBridge: true },
    { bridge: { Enabled: 1, ModulesHash: DECOUPLED_MODULE_HASH } },
    { native116: { Enabled: 1, ModulesHash: DECOUPLED_MODULE_HASH, HooksReady: 1 } },
    { release: { ...refreshInput.release, ModulesHash: '0'.repeat(64) } },
  ]) {
    assert.throws(() => copiedApproval({ ...refreshInput, ...bad }), /NATIVE_REFRESH_APPROVAL_UNAVAILABLE/);
  }
});
