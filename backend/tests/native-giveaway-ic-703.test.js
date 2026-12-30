'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { splitBatches } = require('../run_migrations');
const { assertNoCrossDbWrite } = require('../safety-validator');
const h = require('./helpers/route-harness.cjs');

let routeStubHandler = () => [];
const db = h.installDbStub((call) => routeStubHandler(call), { activeUserIds: h.TEST_USERS });

const uuid = n => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;

// ── 1. Migration 328 & down/328 compat 80 + hard guardrails ─────────────────
test('Migration 328 up & down satisfy SQL Server 2008 R2 compat 80, zero EXECUTE AS, zero triggers, and cover all requirements', () => {
  const upPath = path.join(__dirname, '../migrations/328_native_giveaway_ic_703_writer.sql');
  const downPath = path.join(__dirname, '../migrations/down/328_native_giveaway_ic_703_writer.down.sql');
  const upSql = fs.readFileSync(upPath, 'utf8');
  const downSql = fs.readFileSync(downPath, 'utf8');

  for (const [label, text] of [['up', upSql], ['down', downSql]]) {
    const codeOnly = text.replace(/--[^\r\n]*/g, '');
    assert.match(text, /^--\s*@transaction/m, `${label} must include -- @transaction`);
    assert.doesNotMatch(codeOnly, /\b(CREATE|ALTER|DROP)\s+(TABLE|VIEW|PROCEDURE|FUNCTION|TRIGGER|INDEX)\s+(\[?dbo\]?\.)/i, `${label} must not run dbo.* DDL`);
    assert.doesNotMatch(codeOnly, /\bCREATE\s+TRIGGER\b/i, `${label} must not create triggers`);
    assert.doesNotMatch(codeOnly, /\bWITH\s+EXECUTE\s+AS\b/i, `${label} must NOT use EXECUTE AS (relies on dbo ownership chaining)`);
    for (const forbidden of [
      /\bCREATE\s+OR\s+ALTER\b/i,
      /\bTHROW\b/i,
      /\bTRY_CAST\b/i,
      /\bTRY_CONVERT\b/i,
      /\bCONCAT\s*\(/i,
      /\bIIF\s*\(/i,
      /\bFORMAT\s*\(/i,
      /\bOFFSET\s+\d+\s+ROWS\b/i,
      /\bDROP\s+\w+\s+IF\s+EXISTS\b/i,
    ]) {
      assert.doesNotMatch(codeOnly, forbidden, `${label} must not use ${forbidden}`);
    }
    assert.doesNotMatch(codeOnly, /CREATE\s+(?:UNIQUE\s+)?NONCLUSTERED\s+INDEX[^;]*?\)\s*WHERE\s+/i, `${label} must not use filtered indexes`);
    for (const batch of splitBatches(text)) {
      assert.doesNotThrow(() => assertNoCrossDbWrite(batch), `${label} batch must not cross-db write`);
    }
  }

  // Up assertions
  assert.match(upSql, /WHEN N'icstockhd'\s+THEN N'ICStockHD'/i);
  assert.match(upSql, /CREATE TABLE wf\.GiveawayNativeIcReceipt/i);
  assert.match(upSql, /CHECK \(Source IN \('APP', 'IMPORT', 'WINSPEED_IC', 'APP_NATIVE_IC'\)\)/i);
  assert.match(upSql, /VOIDED_IN_APP/i);
  assert.match(upSql, /QuarantinedQty/i);
  assert.match(upSql, /'giveaway\.issue-native-703'/i);
  assert.match(upSql, /WHERE p\.Code IN \('WAREHOUSE', 'COUNTER_SALES', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'\)/i);
  assert.doesNotMatch(upSql, /WHERE p\.BaseRole IN/i);
  assert.match(upSql, /ALTER PROCEDURE wf\.usp_IssueNativeGiveaway703/i);
  assert.match(upSql, /ALTER PROCEDURE wf\.usp_VoidNativeGiveaway703/i);
  assert.match(upSql, /wf\.fn_IsNativeDocumentTarget\(\) <> 1/i);
  assert.match(upSql, /NATIVE_IC_703_WRONG_GROUP/i);
  assert.match(upSql, /990000005/);
  // Exact WinSpeed Desktop hard-delete sequence in void proc: ICStockDetail BEFORE ICStockHD
  const delDetailIdx = upSql.indexOf('DELETE FROM dbo.ICStockDetail');
  const delHdIdx = upSql.indexOf('DELETE FROM dbo.ICStockHD');
  assert.ok(delDetailIdx > 0 && delHdIdx > delDetailIdx, 'must delete ICStockDetail before ICStockHD');

  // Down safety assertions
  assert.match(downSql, /CANNOT_ROLLBACK_328_RECEIPTS_EXIST/);
  assert.match(downSql, /CANNOT_ROLLBACK_328_NATIVE_WITHDRAWALS_EXIST/);
  assert.match(downSql, /DROP PROCEDURE wf\.usp_VoidNativeGiveaway703/i);
  assert.match(downSql, /DROP PROCEDURE wf\.usp_IssueNativeGiveaway703/i);
  assert.match(downSql, /DROP TABLE wf\.GiveawayNativeIcReceipt/i);
});

// ── 2. RBAC & Audit Screen ──────────────────────────────────────────────────
test('role-capabilities and winspeed-audit register giveaway.issue-native-703 and SCREEN.IC_GIVEAWAY_703', () => {
  const { ACTIONS, capabilitiesFor, featureEnabled, hasPermission } = require('../services/role-capabilities');
  const { SCREEN } = require('../services/winspeed-audit');
  assert.deepEqual(
    [...ACTIONS['giveaway.issue-native-703']].sort(),
    ['ACCOUNTING', 'ADMIN', 'COUNTER_SALES', 'C_LEVEL', 'MANAGER', 'WAREHOUSE']
  );
  assert.equal(hasPermission({ sub: 2, role: 'WAREHOUSE' }, 'giveaway.issue-native-703'), true);
  assert.equal(hasPermission({ sub: 5, role: 'SALES' }, 'giveaway.issue-native-703'), false);
  const prev = process.env.NATIVE_GIVEAWAY_IC_703_ENABLED;
  try {
    process.env.NATIVE_GIVEAWAY_IC_703_ENABLED = 'false';
    assert.equal(featureEnabled('giveaway.issue-native-703', process.env), false);
    assert.equal(capabilitiesFor('WAREHOUSE').actions.includes('giveaway.issue-native-703'), false);
    assert.equal(capabilitiesFor('COUNTER_SALES').actions.includes('giveaway.issue-native-703'), false);
    process.env.NATIVE_GIVEAWAY_IC_703_ENABLED = 'true';
    assert.equal(featureEnabled('giveaway.issue-native-703', process.env), true);
    assert.equal(capabilitiesFor('WAREHOUSE').actions.includes('giveaway.issue-native-703'), true);
    assert.equal(capabilitiesFor('COUNTER_SALES').actions.includes('giveaway.issue-native-703'), true);
  } finally {
    if (prev === undefined) delete process.env.NATIVE_GIVEAWAY_IC_703_ENABLED;
    else process.env.NATIVE_GIVEAWAY_IC_703_ENABLED = prev;
  }
  assert.equal(SCREEN.IC_GIVEAWAY_703, 990000005);
});

// ── 3. Service unit tests ───────────────────────────────────────────────────
test('native-giveaway-ic-703 service enforces feature flag, target fence, group 1005, central stock, paired APP credit, and void', async () => {
  const svc = require('../services/native-giveaway-ic-703');
  assert.equal(svc.buildLinesXml([{ goodId: 28000, qty: 5, brand: 'A&B', itemName: 'เสื้อ"1"' }]),
    '<lines><line goodId="28000" qty="5.00" brand="A&amp;B" itemName="เสื้อ&quot;1&quot;" /></lines>');

  const whUser = { sub: 2, role: 'WAREHOUSE', username: 'wh1' };
  const salesUser = { sub: 5, role: 'SALES', username: 'sales1' };

  await assert.rejects(
    svc.issueNativeGiveaway703(salesUser, { requestId: uuid(1), lines: [{ goodId: 28000, qty: 1 }] }, { featureEnabled: true }),
    { code: 'NATIVE_IC_703_FORBIDDEN', status: 403 }
  );
  await assert.rejects(
    svc.issueNativeGiveaway703(whUser, { requestId: uuid(1), lines: [{ goodId: 28000, qty: 1 }] }, { featureEnabled: false }),
    { code: 'NATIVE_IC_703_DISABLED', status: 409 }
  );

  // Build mock tx runner
  function makeDeps({ isTarget = 1, goodGroupId = 1005, wsStock = 50, unmatchedApp = 10, personalRemaining = 20, pairedRow = null, existingReceipt = null } = {}) {
    const execCalls = [];
    const tx = {
      request() {
        const inputs = {};
        return {
          input(k, _t, v) { inputs[k] = v === undefined ? _t : v; return this; },
          output() { return this; },
          async query(text) {
            if (/fn_IsNativeDocumentTarget/.test(text)) return { recordset: [{ IsTarget: isTarget }] };
            if (/sp_getapplock/.test(text)) return { recordset: [{ LockResult: 0 }] };
            if (/FROM wf\.GiveawayWithdrawal w WITH \(UPDLOCK, HOLDLOCK\)/.test(text)) return { recordset: pairedRow ? [pairedRow] : [] };
            if (/FROM wf\.GiveawayNativeIcReceipt WITH \(UPDLOCK, HOLDLOCK\)/.test(text)) return { recordset: existingReceipt ? [existingReceipt] : [] };
            if (/FROM dbo\.EMGood g WITH \(NOLOCK\)/.test(text)) {
              return { recordset: [{ GoodID: inputs.gid, GoodCode: 'PM001', GoodName: 'เสื้อยืด', GoodGroupID: goodGroupId, UnitId: 1001, UnitName: 'ตัว' }] };
            }
            if (/FROM wf\.AppUser u WITH \(NOLOCK\)/.test(text)) {
              return { recordset: [{ Id: 2, EmpId: 8006, EmpCode: 'EMP-WH', RegionName: 'ส่วนกลาง' }, { Id: 34, EmpId: 1007, EmpCode: 'EMP-34', RegionName: 'ภาคกลาง' }] };
            }
            if (/FROM dbo\.ICStockDetail/.test(text)) return { recordset: [{ WsStock: wsStock, RowCount: 1 }] };
            if (/FROM wf\.GiveawayWithdrawal/.test(text)) return { recordset: [{ UnmatchedApp: unmatchedApp }] };
            if (/FROM wf\.SalesOrderLine l/.test(text)) return { recordset: [] };
            if (/FROM wf\.v_GiveawayBudgetStatus/.test(text)) return { recordset: [{ RemainingQty: personalRemaining }] };
            return { recordset: [] };
          },
          async execute(proc) {
            execCalls.push({ proc, inputs: { ...inputs } });
            if (proc === 'wf.usp_IssueNativeGiveaway703') {
              return { output: { OutReceiptId: 77, OutDocuId: 49001, OutDocuNo: 'SP6912-091' } };
            }
            if (proc === 'wf.usp_VoidNativeGiveaway703') {
              return { output: { OutDocuNo: 'SP6912-091' } };
            }
            return { output: {} };
          },
        };
      },
    };
    return {
      featureEnabled: true,
      wfTransaction: async fn => fn(tx),
      execCalls,
    };
  }

  // Target fence (CO2)
  await assert.rejects(
    svc.issueNativeGiveaway703(whUser, { requestId: uuid(2), quotaOwnerUserId: 34, lines: [{ goodId: 28000, qty: 5 }] }, makeDeps({ isTarget: 0 })),
    { code: 'NATIVE_IC_703_DISABLED', status: 409 }
  );

  // Wrong group (1003 fertilizer)
  await assert.rejects(
    svc.issueNativeGiveaway703(whUser, { requestId: uuid(3), quotaOwnerUserId: 34, lines: [{ goodId: 25065, qty: 5 }] }, makeDeps({ goodGroupId: 1003 })),
    { code: 'NATIVE_IC_703_WRONG_GROUP', status: 409 }
  );

  // Central stock short
  await assert.rejects(
    svc.issueNativeGiveaway703(whUser, { requestId: uuid(4), quotaOwnerUserId: 34, lines: [{ goodId: 28000, qty: 45 }] }, makeDeps({ wsStock: 50, unmatchedApp: 10 })),
    { code: 'GIVEAWAY_CENTRAL_STOCK_INSUFFICIENT', status: 409, canBorrow: false }
  );

  // Paired SO_LINKED APP row (qty 10) is credited back so 50 - 10 + 10 = 50 allows issuing 10 cleanly
  const pairedDeps = makeDeps({
    wsStock: 10,
    unmatchedApp: 10,
    personalRemaining: 0,
    pairedRow: {
      Id: 501, Source: 'APP', ReconciledStatus: 'UNMATCHED',
      SoId: 292001, WfRef: 'I69-05001', SalesUserId: 34, EmpId: '1007',
      Region: 'ภาคกลาง', GoodId: '28000', Brand: 'รถเกษตร', ItemName: 'เสื้อยืด', Qty: 10,
    },
  });
  const issued = await svc.issueNativeGiveaway703(whUser, {
    requestId: uuid(5),
    sourceKind: 'SO_LINKED',
    pairedAppWithdrawalId: 501,
    remark: 'ส่งพร้อมรถ',
    docuDate: '2026-12-30',
  }, pairedDeps);
  assert.equal(issued.ok, true);
  assert.equal(issued.replayed, false);
  assert.equal(issued.docuId, 49001);
  assert.equal(issued.docuNo, 'SP6912-091');
  assert.equal(pairedDeps.execCalls.length, 1);
  assert.equal(pairedDeps.execCalls[0].proc, 'wf.usp_IssueNativeGiveaway703');
  assert.equal(pairedDeps.execCalls[0].inputs.SaveEmpId, 1007);
  assert.equal(pairedDeps.execCalls[0].inputs.ReceEmpId, 8006);

  // Void requires non-empty reason
  await assert.rejects(
    svc.voidNativeGiveaway703(whUser, 49001, '   ', makeDeps()),
    { code: 'NATIVE_IC_703_VOID_REASON_REQUIRED', status: 400 }
  );
  const voidDeps = makeDeps();
  const voided = await svc.voidNativeGiveaway703(whUser, 49001, 'คีย์ผิดจำนวน', voidDeps);
  assert.equal(voided.ok, true);
  assert.equal(voided.status, 'VOIDED');
  assert.equal(voidDeps.execCalls[0].proc, 'wf.usp_VoidNativeGiveaway703');
});

// ── 4. Handout queue, print data & route wiring ─────────────────────────────
test('giveaway routes wire handout-queue, native-703 issue/void RBAC, and print data', async () => {
  const prevFlag = process.env.NATIVE_GIVEAWAY_IC_703_ENABLED;
  process.env.NATIVE_GIVEAWAY_IC_703_ENABLED = 'false';

  routeStubHandler = ({ text }) => {
    if (/fn_IsNativeDocumentTarget/.test(text)) return [{ IsTarget: 1 }];
    if (/FROM wf\.GiveawayWithdrawal w WITH \(NOLOCK\)/.test(text) && /AS WithdrawalId/.test(text)) {
      return [{
        WithdrawalId: 501, SourceKind: 'SO_LINKED', SoId: 292001, WfRef: 'I69-05001', DocuNo: 'I69-05001',
        IssueDate: '2026-12-30', PeriodYear: 2569, QuotaOwnerUserId: 34, QuotaOwnerEmpCode: 'EMP-34',
        QuotaOwnerName: 'Rep A', Region: 'ภาคกลาง', GoodId: '28000', GoodCode: 'PM001', GoodName: 'เสื้อยืด',
        Brand: 'รถเกษตร', ItemName: 'เสื้อยืด', Qty: 5, Note: 'SO test', PersonalRemainingQty: 15,
      }];
    }
    if (/FROM dbo\.ICStockDetail/.test(text)) return [{ WsStock: 100, RowCount: 1 }];
    if (/FROM wf\.GiveawayNativeIcReceipt r WITH \(NOLOCK\)/.test(text) && /WHERE r\.DocuId = @docuId/.test(text)) {
      return [{
        ReceiptId: 77, DocuId: 49001, DocuNo: 'SP6912-091', DocuDate: '2026-12-30',
        SourceKind: 'SO_LINKED', SoId: 292001, WfRef: 'I69-05001', Status: 'ISSUED', Remark: 'ok',
        OwnerEmpCode: 'EMP-34', OwnerName: 'Rep A', OwnerRegion: 'ภาคกลาง',
        IssuerEmpCode: 'EMP-WH', IssuerName: 'WH 1',
      }];
    }
    if (/FROM wf\.GiveawayWithdrawal w WITH \(NOLOCK\)/.test(text) && /WinSpeedDocuId = @docuId/.test(text)) {
      return [{ ListNo: 1, GoodCode: 'PM001', GoodName: 'เสื้อยืด', Qty: 5, UnitName: 'ตัว' }];
    }
    if (/FROM dbo\.EMComp/.test(text)) return [{ CompName: 'WF Co', TaxID: '0100000000000' }];
    return [];
  };

  const app = await h.startApp([['/api/giveaway', '../../routes/giveaway']]);
  try {
    const q = await app.call('GET', '/api/giveaway/handout-queue?year=2569', { user: { sub: 2, role: 'WAREHOUSE' } });
    assert.equal(q.status, 200, JSON.stringify(q.body));
    assert.equal(q.body.featureEnabled, false);
    assert.equal(q.body.canIssueNative703, true);
    assert.equal(q.body.isNativeTarget, true);
    assert.equal(q.body.pending.length, 1);
    assert.equal(q.body.pending[0].WithdrawalId, 501);
    assert.equal(q.body.summary.pendingCount, 1);

    // SALES (user 34 in TEST_USERS) forbidden on issue & void
    assert.equal((await app.call('POST', '/api/giveaway/native-703/issue', { user: { sub: 34, role: 'SALES' }, body: {} })).status, 403);
    assert.equal((await app.call('POST', '/api/giveaway/native-703/49001/void', { user: { sub: 34, role: 'SALES' }, body: { reason: 'x' } })).status, 403);

    // WAREHOUSE gets 409 NATIVE_IC_703_DISABLED when flag is false
    const dis = await app.call('POST', '/api/giveaway/native-703/issue', {
      user: { sub: 2, role: 'WAREHOUSE' },
      body: { requestId: uuid(9), lines: [{ goodId: 28000, qty: 1 }] },
    });
    assert.equal(dis.status, 409);
    assert.equal(dis.body.code, 'NATIVE_IC_703_DISABLED');

    // Print endpoint returns expected shape
    const pr = await app.call('GET', '/api/giveaway/native-703/49001/print', { user: { sub: 2, role: 'WAREHOUSE' } });
    assert.equal(pr.status, 200, JSON.stringify(pr.body));
    assert.equal(pr.body.docuNo, 'SP6912-091');
    assert.equal(pr.body.owner.empCode, 'EMP-34');
    assert.equal(pr.body.issuer.empCode, 'EMP-WH');
    assert.equal(pr.body.lines.length, 1);
    assert.equal(pr.body.lines[0].unitName, 'ตัว');
  } finally {
    await app.close();
    if (prevFlag === undefined) delete process.env.NATIVE_GIVEAWAY_IC_703_ENABLED;
    else process.env.NATIVE_GIVEAWAY_IC_703_ENABLED = prevFlag;
  }
});
