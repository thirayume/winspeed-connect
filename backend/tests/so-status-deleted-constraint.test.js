'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./helpers/route-harness.cjs');
const { splitBatches, assertNoCrossDbWrite } = require('../safety-validator');

let bills = {};
let trips = {};

const db = h.installDbStub(({ text, inputs, proc }) => {
  const q = String(text || '');
  if (/FROM wf\.v_AllSalesOrders WHERE (CAST\(Id AS INT\)|Id) = @id/.test(q)) {
    const row = bills[String(inputs.id)];
    return row ? [row] : [];
  }
  if (/FROM wf\.EditReason\s+WHERE ReasonCode = @code/.test(q)) {
    return [{ ReasonCode: inputs.code, ReasonText: 'ลบบิลทดสอบ', AppliesTo: 'SO_CANCEL,SO_DELETE', IsActive: 1 }];
  }
  if (/OBJECT_ID\('wf\.sp_SyncDraftNative103'/.test(q)) {
    return [{ HasProcs: 1 }];
  }
  if (proc === 'wf.sp_CancelDraftNative103') {
    return { output: { CancelledSoid: null } };
  }
  if (/SELECT TripId, Status FROM wf\.SalesTrip WITH \(UPDLOCK, HOLDLOCK\) WHERE TripId = @tripLockId/.test(q)) {
    const t = trips[Number(inputs.tripLockId)];
    return t ? [t] : [];
  }
  if (/SELECT COUNT\(\*\) AS Cnt\s+FROM \(/i.test(q) && q.includes('wf.SalesOrder so')) {
    return [{ Cnt: 0 }];
  }
  if (/UPDATE wf\.SalesTrip SET Status = 'DELETED'/.test(q)) {
    const t = trips[Number(inputs.tripDeleteId)];
    if (t) t.Status = 'DELETED';
    return { recordset: [], rowsAffected: [1] };
  }
  return [];
}, { activeUserIds: h.TEST_USERS });

const { assertNoUnreservedLegacyReferences } = require('../services/coupon-service');
const { tripScopeSql } = require('../services/trip-record-scope');

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/so', '../../routes/so'],
  ]);
});
test.after(async () => { await app.close(); });

test.beforeEach(() => {
  trips = {
    91: { TripId: 91, Status: 'DRAFT' },
  };
  bills = {
    '801': { Id: 801, Status: 'DRAFT', SalesUserId: 34, ImportedDocuNo: null, WfRef: 'I69-08010', SoPrefix: 'I', CustId: '1086', TripId: 91 },
    '802': { Id: 802, Status: 'DELETED', SalesUserId: 34, ImportedDocuNo: null, WfRef: 'I69-08020', SoPrefix: 'I', CustId: '1086', TripId: null },
  };
  db.calls.length = 0;
});

const migrationsDir = path.join(__dirname, '../migrations');
const downDir = path.join(migrationsDir, 'down');
const readFile = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const sql317 = readFile(path.join(migrationsDir, '317_allow_deleted_so_status.sql'));
const sql317Down = readFile(path.join(downDir, '317_allow_deleted_so_status.down.sql'));

const INCOMPAT_RE = /\bCREATE\s+OR\s+ALTER\b|\bTHROW\b|\bIIF\s*\(|TRY_CONVERT|TRY_CAST|\bCONCAT\s*\(|\bOFFSET\b|\bSTRING_AGG\s*\(|\bFETCH\s+NEXT\s+\d+\s+ROWS\b|dbwins_worldfert/i;

function getCheckAllowlist(sqlText) {
  const m = sqlText.match(/CHECK\s*\(\s*\[?Status\]?\s+IN\s*\(([^)]+)\)\s*\)/i);
  assert.ok(m, 'Expected CHECK (Status IN (...)) constraint');
  return [...m[1].matchAll(/'([A-Z_]+)'/g)].map((x) => x[1]);
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Migration 317 & Down 317 SQL Server 2008 R2 Compat 80 & Rollback Tests
// ─────────────────────────────────────────────────────────────────────────────

test('migration 317 and down/317 are transactional, SQL 2008 R2 compat 80, and have no dbo DDL or cross-DB writes', () => {
  for (const [label, text] of [['317', sql317], ['down/317', sql317Down]]) {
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

test('migration 317 dynamically drops existing Status CHECK constraint and allows DELETED; down/317 safeguards DELETED rows', () => {
  assert.match(sql317, /OBJECT_ID\('wf\.chk_SO_Status', 'C'\) IS NOT NULL/);
  assert.match(sql317, /QUOTENAME\(cc\.name\)[\s\S]*FROM sys\.check_constraints cc[\s\S]*EXEC sp_executesql/);
  assert.deepEqual(getCheckAllowlist(sql317), [
    'DRAFT',
    'CONFIRMED',
    'PICKING',
    'LOADED',
    'SHIPPED',
    'IMPORTED',
    'CANCELLED',
    'QUOTATION',
    'DELETED',
  ]);

  assert.match(sql317Down, /IF EXISTS \(SELECT 1 FROM wf\.SalesOrder WHERE Status = 'DELETED'\)\s+RAISERROR\('Cannot rollback 317 while DELETED rows exist in wf\.SalesOrder', 16, 1\)/);
  assert.deepEqual(getCheckAllowlist(sql317Down), [
    'DRAFT',
    'CONFIRMED',
    'PICKING',
    'LOADED',
    'SHIPPED',
    'IMPORTED',
    'CANCELLED',
    'QUOTATION',
  ]);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Static Contract: Every wf.SalesOrder Status Written in Backend Matches 317
// ─────────────────────────────────────────────────────────────────────────────

test('every wf.SalesOrder.Status written by backend routes/services is allowed by migration 317 chk_SO_Status', () => {
  const allowed = new Set(getCheckAllowlist(sql317));
  const backendRoot = path.resolve(__dirname, '..');
  const dirs = ['routes', 'services'].map((d) => path.join(backendRoot, d));
  const writtenStatuses = [];

  for (const dir of dirs) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
      const filePath = path.join(dir, entry.name);
      const src = readFile(filePath);

      const updateDirectRe = /UPDATE\s+wf\.SalesOrder\s+SET\s+[\s\S]{0,400}?\bStatus\s*=\s*'([A-Z_]+)'/gi;
      let m;
      while ((m = updateDirectRe.exec(src)) !== null) {
        writtenStatuses.push({ file: entry.name, status: m[1] });
      }

      const updateAliasRe = /UPDATE\s+[a-zA-Z0-9_]+\s+SET\s+[\s\S]{0,400}?\bStatus\s*=\s*'([A-Z_]+)'[\s\S]{0,400}?\bFROM\s+wf\.SalesOrder\b/gi;
      while ((m = updateAliasRe.exec(src)) !== null) {
        writtenStatuses.push({ file: entry.name, status: m[1] });
      }

      const insertRe = /INSERT\s+INTO\s+wf\.SalesOrder\s*\(([\s\S]{0,1200}?)\)\s*VALUES\s*\(([\s\S]{0,1200}?)\)/gi;
      let im;
      while ((im = insertRe.exec(src)) !== null) {
        const cols = im[1].split(',').map((c) => c.trim().replace(/^\[|\]$/g, ''));
        const statusIdx = cols.findIndex((c) => c.toLowerCase() === 'status');
        if (statusIdx >= 0) {
          const vals = im[2].split(',').map((v) => v.trim());
          const lit = vals[statusIdx]?.match(/^'([A-Z_]+)'$/);
          if (lit) {
            writtenStatuses.push({ file: entry.name, status: lit[1] });
          }
        }
      }
    }
  }

  assert.ok(writtenStatuses.some((x) => x.status === 'DELETED'), 'Expected DELETED status writer in backend');
  assert.ok(writtenStatuses.some((x) => x.status === 'DRAFT'), 'Expected DRAFT status writer in backend');
  for (const item of writtenStatuses) {
    assert.ok(allowed.has(item.status), `Status '${item.status}' written in ${item.file} is missing from chk_SO_Status`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Behavioral Regression Tests for DELETED Exclusion & Bulk-Delete Cleanup
// ─────────────────────────────────────────────────────────────────────────────

test('POST /api/so/bulk-cancel-delete (DELETE) on web draft sets Status=DELETED, releases RebateClaim, and deletes empty trip', async () => {
  const r = await app.call('POST', '/api/so/bulk-cancel-delete', {
    body: { soIds: [801], action: 'DELETE', reasonCode: 'SO_DELETED', reasonText: 'ลบทริปทดสอบ' },
    user: { sub: 12, role: 'ADMIN' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  assert.ok(db.calls.some((c) => /UPDATE wf\.SalesOrder SET Status='DELETED'/.test(c.text)));
  assert.ok(db.calls.some((c) => /UPDATE wf\.RebateClaim[\s\S]*SET AppliedDraftSoId = NULL/i.test(c.text)));
  assert.equal(trips[91].Status, 'DELETED');
});

test('PATCH /api/so/:id/cancel rejects already DELETED drafts with 400', async () => {
  const r = await app.call('PATCH', '/api/so/802/cancel', {
    body: { reasonCode: 'SO_CANCELLED', reason: 'ยกเลิกซ้ำ' },
    user: { sub: 12, role: 'ADMIN' },
  });
  assert.equal(r.status, 400, JSON.stringify(r.body));
});

test('coupon-service, quotation, master, reports, and trip-record-scope exclude DELETED drafts', async () => {
  // 1. coupon-service.js assertNoUnreservedLegacyReferences
  const seenSql = [];
  const fakeTx = {
    request() {
      return {
        input() { return this; },
        async query(sqlText) {
          seenSql.push(sqlText);
          return { recordset: [] };
        },
      };
    },
  };
  await assertNoUnreservedLegacyReferences(fakeTx, 'I69-09999');
  assert.equal(seenSql.length, 1);
  assert.match(seenSql[0], /s\.Status\s+NOT\s+IN\s*\(\s*'CANCELLED'\s*,\s*'DELETED'\s*\)/i);

  // 2. trip-record-scope.js tripScopeSql
  const scope = await tripScopeSql({ sub: 34, role: 'SALES' }, 't', async () => ({
    recordset: [{ Role: 'SALES', EmpId: null, PositionCode: null }],
  }));
  assert.match(scope.sql, /DELETED/);
  assert.match(scope.sql, /CANCELLED/);

  // 3. quotation.js, master.js, reports.js SQL filters
  const quotationJs = readFile(path.join(__dirname, '../routes/quotation.js'));
  const masterJs = readFile(path.join(__dirname, '../routes/master.js'));
  const reportsJs = readFile(path.join(__dirname, '../routes/reports.js'));

  assert.match(quotationJs, /so\.Status\s+NOT\s+IN\s*\(\s*'CANCELLED'\s*,\s*'DELETED'\s*\)/);
  assert.match(masterJs, /so\.Status\s+NOT\s+IN\s*\(\s*'DRAFT'\s*,\s*'CANCELLED'\s*,\s*'DELETED'\s*\)/);
  assert.equal((masterJs.match(/so\.Status\s+NOT\s+IN\s*\(\s*'DRAFT'\s*,\s*'CANCELLED'\s*,\s*'DELETED'\s*\)/g) || []).length >= 2, true);
  assert.match(reportsJs, /WITH WfDraft AS \([\s\S]*?Status\s*<>\s*'DELETED'/);
});
