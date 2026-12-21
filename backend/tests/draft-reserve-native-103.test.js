'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sql } = require('../db');
const { splitBatches, assertNoCrossDbWrite } = require('../safety-validator');

function makeMockTx({ hasProcs = true, reservedSoid = 99001, execLog = [], queryLog = [] } = {}) {
  return {
    request() {
      const inputs = {};
      const outputs = {};
      const r = {
        input(name, type, value) { inputs[name] = value; return r; },
        output(name, type) { outputs[name] = type; return r; },
        async query(text) {
          queryLog.push({ text, inputs: { ...inputs } });
          if (text.includes('sp_SyncDraftNative103') && text.includes('OBJECT_ID')) {
            return { recordset: [{ HasProcs: hasProcs ? 1 : 0 }] };
          }
          if (text.includes('EMRunBrch') || text.includes('EMRunChar')) {
            return { recordset: [] };
          }
          if (text.includes('SMAudit') || text.includes('Audit')) {
            return { recordset: [{ NextId: 1 }] };
          }
          return { recordset: [], rowsAffected: [1] };
        },
        async execute(procName) {
          execLog.push({ procName, inputs: { ...inputs } });
          if (procName === 'wf.sp_SyncDraftNative103') {
            return { output: { ReservedSoid: reservedSoid } };
          }
          if (procName === 'wf.sp_CancelDraftNative103') {
            return { output: { CancelledSoid: reservedSoid } };
          }
          return { output: {} };
        },
      };
      return r;
    },
  };
}

test('syncDraftNative103 creates held 103, advances counter, and writes SMAudit I', async () => {
  const counterCalls = [];
  const auditCalls = [];
  const counterModPath = require.resolve('../services/winspeed-counter');
  const auditModPath = require.resolve('../services/winspeed-audit');
  const origCounter = require.cache[counterModPath];
  const origAudit = require.cache[auditModPath];
  const servicePath = require.resolve('../services/draft-native-103');
  delete require.cache[servicePath];

  require.cache[counterModPath] = {
    id: counterModPath, filename: counterModPath, loaded: true,
    exports: {
      advanceDocuNoCounter: async (docuNo, opts) => { counterCalls.push({ docuNo, strict: opts?.strict }); return { updated: true }; },
      readBookCounter: async () => ({ lastNo: null }),
      RUN_CODE_BY_PREFIX: { I: '103', K: '103' },
    },
  };
  require.cache[auditModPath] = {
    id: auditModPath, filename: auditModPath, loaded: true,
    exports: {
      SCREEN: { SO_CONFIRM: 9001 },
      auditUser: u => u?.username || 'tester',
      writeAudit: async (entry, opts) => { auditCalls.push({ entry, strict: opts?.strict }); },
    },
  };

  try {
    const svc = require('../services/draft-native-103');
    svc._resetDraftNative103Cache();
    const execLog = [];
    const tx = makeMockTx({ hasProcs: true, reservedSoid: 77103, execLog });
    const result = await svc.syncDraftNative103(tx, {
      soId: 12,
      wfRef: 'I69-05555',
      deliveryDate: '2026-11-27',
      custId: '3001',
      user: { sub: 1, username: 'sales1' },
      isCreate: true,
    });
    assert.deepEqual(result, { synced: true, reservedSoid: 77103 });
    assert.equal(execLog.length, 1);
    assert.equal(execLog[0].procName, 'wf.sp_SyncDraftNative103');
    assert.equal(execLog[0].inputs.SoId, 12);
    assert.deepEqual(counterCalls, [{ docuNo: 'I69-05555', strict: true }]);
    assert.equal(auditCalls.length, 1);
    assert.equal(auditCalls[0].entry.action, 'I');
    assert.equal(auditCalls[0].entry.docuNo, 'I69-05555');
    assert.equal(auditCalls[0].entry.refId, '77103');
    assert.match(auditCalls[0].entry.note, /OnHold=Y/);
  } finally {
    delete require.cache[servicePath];
    if (origCounter) require.cache[counterModPath] = origCounter; else delete require.cache[counterModPath];
    if (origAudit) require.cache[auditModPath] = origAudit; else delete require.cache[auditModPath];
  }
});

test('syncDraftNative103 on edit updates held 103 without re-advancing counter and writes SMAudit U', async () => {
  const counterCalls = [];
  const auditCalls = [];
  const counterModPath = require.resolve('../services/winspeed-counter');
  const auditModPath = require.resolve('../services/winspeed-audit');
  const origCounter = require.cache[counterModPath];
  const origAudit = require.cache[auditModPath];
  const servicePath = require.resolve('../services/draft-native-103');
  delete require.cache[servicePath];

  require.cache[counterModPath] = {
    id: counterModPath, filename: counterModPath, loaded: true,
    exports: { advanceDocuNoCounter: async docuNo => { counterCalls.push(docuNo); } },
  };
  require.cache[auditModPath] = {
    id: auditModPath, filename: auditModPath, loaded: true,
    exports: { SCREEN: { SO_CONFIRM: 9001 }, auditUser: u => u?.username || 'tester', writeAudit: async entry => { auditCalls.push(entry); } },
  };

  try {
    const svc = require('../services/draft-native-103');
    svc._resetDraftNative103Cache();
    const tx = makeMockTx({ hasProcs: true, reservedSoid: 77103 });
    const result = await svc.syncDraftNative103(tx, {
      soId: 12,
      wfRef: 'I69-05555',
      deliveryDate: '2026-11-27',
      custId: '3001',
      user: { sub: 1, username: 'sales1' },
      isCreate: false,
    });
    assert.deepEqual(result, { synced: true, reservedSoid: 77103 });
    assert.equal(counterCalls.length, 0);
    assert.equal(auditCalls.length, 1);
    assert.equal(auditCalls[0].action, 'U');
  } finally {
    delete require.cache[servicePath];
    if (origCounter) require.cache[counterModPath] = origCounter; else delete require.cache[counterModPath];
    if (origAudit) require.cache[auditModPath] = origAudit; else delete require.cache[auditModPath];
  }
});

test('cancelDraftNative103 cancels reserved 103 and records SMAudit U', async () => {
  const auditCalls = [];
  const auditModPath = require.resolve('../services/winspeed-audit');
  const origAudit = require.cache[auditModPath];
  const servicePath = require.resolve('../services/draft-native-103');
  delete require.cache[servicePath];

  require.cache[auditModPath] = {
    id: auditModPath, filename: auditModPath, loaded: true,
    exports: { SCREEN: { SO_CONFIRM: 9001 }, auditUser: u => u?.username || 'tester', writeAudit: async entry => { auditCalls.push(entry); } },
  };

  try {
    const svc = require('../services/draft-native-103');
    svc._resetDraftNative103Cache();
    const execLog = [];
    const tx = makeMockTx({ hasProcs: true, reservedSoid: 77103, execLog });
    const result = await svc.cancelDraftNative103(tx, {
      soId: 12,
      wfRef: 'I69-05555',
      deliveryDate: '2026-11-27',
      user: { sub: 1, username: 'sales1' },
    });
    assert.deepEqual(result, { cancelled: true, reservedSoid: 77103 });
    assert.equal(execLog[0].procName, 'wf.sp_CancelDraftNative103');
    assert.equal(auditCalls.length, 1);
    assert.equal(auditCalls[0].action, 'U');
    assert.match(auditCalls[0].note, /DocuStatus=C/);
  } finally {
    delete require.cache[servicePath];
    if (origAudit) require.cache[auditModPath] = origAudit; else delete require.cache[auditModPath];
  }
});

test('confirmDraft preserves WfRef when ReservedSOID is present and active, and blocks if cancelled', async () => {
  const realDb = require('../db');
  const dbPath = require.resolve('../db');
  const confPath = require.resolve('../services/draft-confirmation');
  const costPath = require.resolve('../services/cost-authority');
  const outboxPath = require.resolve('../services/outbox');
  const auditPath = require.resolve('../services/winspeed-audit');
  const originPath = require.resolve('../services/initial-booking-ai');
  const counterPath = require.resolve('../services/winspeed-counter');
  const pickupPath = require.resolve('../services/so-pickup-policy');
  const holdPath = require.resolve('../services/coupon-authorization-hold');
  const reqCtxPath = require.resolve('../services/request-context');

  const backups = new Map();
  for (const p of [dbPath, confPath, costPath, outboxPath, auditPath, originPath, counterPath, pickupPath, holdPath, reqCtxPath]) {
    backups.set(p, require.cache[p]);
    delete require.cache[p];
  }

  let docuStatus = 'N';
  let hasAiProc = false;
  let aiResult = 'AI69-09999';
  let writeAuditCalls = [];
  let queryTexts = [];
  let execCalls = [];
  const mockSql = {
    ...realDb.sql,
    Request: function MockRequest(tx) { return tx.request(); },
  };
  const plainDbExports = {};
  for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(realDb))) {
    if ('value' in d) plainDbExports[k] = d.value;
  }
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { ...plainDbExports, sql: mockSql, wfQuery: async () => ({ recordset: [] }) } };
  require.cache[costPath] = { id: costPath, filename: costPath, loaded: true, exports: { assertPricesAboveCost: async () => {}, assertPriceBookLinesSellable: async () => {} } };
  require.cache[outboxPath] = { id: outboxPath, filename: outboxPath, loaded: true, exports: { enqueue: async () => {} } };
  require.cache[auditPath] = { id: auditPath, filename: auditPath, loaded: true, exports: { SCREEN: { SO_CONFIRM: 9001 }, auditUser: () => 'u1', writeAudit: async e => { writeAuditCalls.push(e); } } };
  require.cache[originPath] = { id: originPath, filename: originPath, loaded: true, exports: { captureBookingOrigin: async () => {} } };
  require.cache[counterPath] = { id: counterPath, filename: counterPath, loaded: true, exports: { advanceDocuNoCounter: async () => ({ updated: false }), readBookCounter: async () => ({ lastNo: null }), RUN_CODE_BY_PREFIX: { I: '103' } } };
  require.cache[holdPath] = { id: holdPath, filename: holdPath, loaded: true, exports: { assertCarrierHasNoActiveAuthorization: async () => {} } };
  require.cache[reqCtxPath] = { id: reqCtxPath, filename: reqCtxPath, loaded: true, exports: { currentActorId: () => 1, hasColumn: async () => false } };
  require.cache[pickupPath] = {
    id: pickupPath, filename: pickupPath, loaded: true,
    exports: {
      calculateConfirmationPickupDue: async ({ explicitDate, confirmedAt }) => ({ pickupDueDate: explicitDate || '2026-11-28', pickupDueType: 'EXPLICIT', confirmedAt, pickupPolicySnapshotId: 1, policy: { strictMode: false } }),
      normalizeDateString: d => d,
      getBangkokDateString: () => '2026-11-27',
      diffBangkokCalendarDays: () => 0,
    },
  };

  const makeConfirmTx = () => ({
    request() {
      const inputs = {};
      const r = {
        input(k, t, v) { inputs[k] = v; return r; },
        output() { return r; },
        async query(text) {
          queryTexts.push(text);
          if (text.includes('sp_getapplock')) return { recordset: [{ LockResult: 0 }] };
          if (text.includes('FROM wf.SalesOrder ')) {
            return {
              recordset: [{
                Id: 44, WfRef: 'I69-09999', SoPrefix: 'I', CustId: '3001', Status: 'DRAFT',
                DocumentRevision: 1, SalesUserId: 1, TruckPlate: 'กก-1234', ReservedSOID: 88103,
                RequiresPriceApproval: false, PriceApprovalStatus: 'NONE', NoTruckRequired: 0, RebateDiscountAmt: 0,
              }],
            };
          }
          if (text.includes('wf.CouponAuthorizationHold') || text.includes('CouponAuthorization')) return { recordset: [] };
          if (text.includes('wf.PriceApproval')) return { recordset: [] };
          if (text.includes('wf.QuotationSourceSO')) return { recordset: [] };
          if (text.includes('wf.SalesOrderLine ')) return { recordset: [{ LineNum: 1, GoodId: '1', QtyTon: 5, PricePerTon: 15000, IsGiveaway: false }] };
          if (text.includes('wf.CreditMaster')) return { recordset: [{ CreditHold: false }] };
          if (text.includes("OBJECT_ID('wf.usp_AutoIssueBookingAI', 'P')") && text.includes('HasProc')) {
            return { recordset: [{ HasProc: hasAiProc ? 1 : 0 }] };
          }
          if (text.includes('FROM dbo.SOHD')) {
            return { recordset: [{ SOID: 88103, DocuNo: 'I69-09999', DocuStatus: docuStatus }] };
          }
          return { recordset: [] };
        },
        async execute(name) {
          execCalls.push({ name, inputs: { ...inputs } });
          if (name === 'wf.sp_ConfirmSalesOrder') {
            return { output: { NewSoid: '88103' } };
          }
          if (name === 'wf.usp_AutoIssueBookingAI') {
            assert.equal(inputs.SOID, 88103);
            assert.equal(inputs.UserId, 1);
            assert.equal(inputs.AuditUser, 'u1');
            return { output: { AiNo: aiResult }, recordset: [{ AiNo: aiResult }] };
          }
          assert.fail(`Unexpected stored procedure call: ${name}`);
        },
      };
      return r;
    },
  });

  try {
    const { confirmDraft } = require('../services/draft-confirmation');
    // Missing/cancelled reserved 103 fails 409
    docuStatus = 'C';
    await assert.rejects(
      confirmDraft({ tx: makeConfirmTx(), draftId: 44, user: { sub: 1, role: 'ADMIN' }, ip: '127.0.0.1', explicitPickup: '2026-11-28' }),
      err => err.status === 409
    );

    // Active reserved 103 confirms seamlessly preserving WfRef and writing audit action 'U'
    docuStatus = 'N';
    hasAiProc = false;
    writeAuditCalls = [];
    queryTexts = [];
    execCalls = [];
    const res = await confirmDraft({ tx: makeConfirmTx(), draftId: 44, user: { sub: 1, role: 'ADMIN' }, ip: '127.0.0.1', explicitPickup: '2026-11-28' });
    assert.equal(res.id, '88103');
    assert.equal(res.status, 'CONFIRMED');
    assert.equal(res.aiNo, null);
    assert.equal(writeAuditCalls.length, 1);
    assert.equal(writeAuditCalls[0].action, 'U');
    assert.equal(writeAuditCalls[0].docuNo, 'I69-09999');

    // When wf.usp_AutoIssueBookingAI exists, confirmDraft invokes it via ownership chaining (no ad-hoc UPDATE dbo.SOHD)
    hasAiProc = true;
    aiResult = 'AI69-09999';
    writeAuditCalls = [];
    queryTexts = [];
    execCalls = [];
    const resWithAi = await confirmDraft({ tx: makeConfirmTx(), draftId: 44, user: { sub: 1, role: 'ADMIN' }, ip: '127.0.0.1', explicitPickup: '2026-11-28' });
    assert.equal(resWithAi.id, '88103');
    assert.equal(resWithAi.status, 'CONFIRMED');
    assert.equal(resWithAi.aiNo, 'AI69-09999');
    assert.match(writeAuditCalls[0].note, /ออก AI AI69-09999/);
    assert.equal(execCalls.some(c => c.name === 'wf.usp_AutoIssueBookingAI'), true);
    assert.equal(
      queryTexts.some(t => /\b(UPDATE|INSERT|DELETE|MERGE)\b[\s\S]*\bdbo\.SOHD\b/i.test(t) || (/\bUPDATE\b/i.test(t) && /\b(AppvDocuNo|AppvFlag|Appvid|AppvDate)\b/i.test(t))),
      false,
      'confirmDraft must not issue ad-hoc UPDATE dbo.SOHD for AI columns'
    );

    // Non-native target (e.g. Company 2): proc returns AiNo=null and confirmation still succeeds
    hasAiProc = true;
    aiResult = null;
    writeAuditCalls = [];
    queryTexts = [];
    execCalls = [];
    const resNoAi = await confirmDraft({ tx: makeConfirmTx(), draftId: 44, user: { sub: 1, role: 'ADMIN' }, ip: '127.0.0.1', explicitPickup: '2026-11-28' });
    assert.equal(resNoAi.id, '88103');
    assert.equal(resNoAi.status, 'CONFIRMED');
    assert.equal(resNoAi.aiNo, null);
    assert.doesNotMatch(writeAuditCalls[0].note, /ออก AI/);
    assert.equal(execCalls.some(c => c.name === 'wf.usp_AutoIssueBookingAI'), true);
  } finally {
    for (const [p, v] of backups) {
      if (v) require.cache[p] = v; else delete require.cache[p];
    }
  }
});

test('Migration 292 and rollback SQL are SQL Server 2008 R2 compatible with valid transaction header', () => {
  const upPath = path.resolve(__dirname, '../migrations/292_draft_reserve_native_103.sql');
  const downPath = path.resolve(__dirname, '../migrations/down/292_draft_reserve_native_103.down.sql');
  const forbidden = [
    /\bCREATE\s+OR\s+ALTER\b/i,
    /(?:^|[;\s])THROW(?:\s*;|\s+\d+|\s+@\w+)/i,
    /\bTRY_CAST\s*\(/i,
    /\bTRY_CONVERT\s*\(/i,
    /\bCONCAT\s*\(/i,
    /\bIIF\s*\(/i,
    /\bDROP\s+(?:TABLE|VIEW|PROCEDURE|PROC|FUNCTION|TRIGGER|INDEX)\s+IF\s+EXISTS\b/i,
  ];
  for (const filePath of [upPath, downPath]) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.match(content, /^--\s*@transaction/m, `${path.basename(filePath)} must declare -- @transaction`);
    assert.ok(splitBatches(content).length >= 3, `${path.basename(filePath)} must have multiple GO batches`);
    for (const line of content.split(/\r?\n/)) {
      const clean = line.replace(/--.*$/, '');
      for (const re of forbidden) {
        assert.equal(re.test(clean), false, `Forbidden SQL2008 pattern ${re} in ${path.basename(filePath)}: ${line}`);
      }
    }
  }
});

test('Migration 305 and rollback SQL are SQL Server 2008 R2 compatible and encapsulate auto-AI SOHD update in wf proc', () => {
  const upPath = path.resolve(__dirname, '../migrations/305_confirm_auto_ai_procedure.sql');
  const downPath = path.resolve(__dirname, '../migrations/down/305_confirm_auto_ai_procedure.down.sql');
  const forbidden = [
    /\bCREATE\s+OR\s+ALTER\b/i,
    /(?:^|[;\s])THROW(?:\s*;|\s+\d+|\s+@\w+)/i,
    /\bTRY_CAST\s*\(/i,
    /\bTRY_CONVERT\s*\(/i,
    /\bCONCAT\s*\(/i,
    /\bIIF\s*\(/i,
    /\bDROP\s+(?:TABLE|VIEW|PROCEDURE|PROC|FUNCTION|TRIGGER|INDEX)\s+IF\s+EXISTS\b/i,
  ];
  for (const filePath of [upPath, downPath]) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.match(content, /^--\s*@transaction/m, `${path.basename(filePath)} must declare -- @transaction`);
    assert.ok(splitBatches(content).length >= 2, `${path.basename(filePath)} must have valid GO batches`);
    assert.doesNotThrow(() => assertNoCrossDbWrite(content));
    for (const line of content.split(/\r?\n/)) {
      const clean = line.replace(/--.*$/, '');
      for (const re of forbidden) {
        assert.equal(re.test(clean), false, `Forbidden SQL2008 pattern ${re} in ${path.basename(filePath)}: ${line}`);
      }
    }
  }

  const upSql = fs.readFileSync(upPath, 'utf8');
  assert.match(upSql, /ALTER PROCEDURE wf\.usp_AutoIssueBookingAI/i);
  assert.match(upSql, /wf\.fn_IsNativeDocumentTarget\(\)\s*<>\s*1/i);
  assert.match(upSql, /EXEC wf\.usp_AllocateNativeDocumentNo\s+'119',\s*'AI'/i);
  assert.match(upSql, /UPDATE dbo\.SOHD[\s\S]*AppvFlag\s*=\s*'Y'[\s\S]*AppvDocuNo\s*=\s*@AiNo/i);

  const downSql = fs.readFileSync(downPath, 'utf8');
  assert.match(downSql, /DROP PROCEDURE wf\.usp_AutoIssueBookingAI/i);
});
