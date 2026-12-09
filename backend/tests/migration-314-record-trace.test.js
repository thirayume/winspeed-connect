'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { splitBatches, assertNoCrossDbWrite } = require('../safety-validator');

const migrationsDir = path.join(__dirname, '../migrations');
const downDir = path.join(migrationsDir, 'down');
const upPath = path.join(migrationsDir, '314_record_owner_and_audit_trace.sql');
const downPath = path.join(downDir, '314_record_owner_and_audit_trace.down.sql');

const INCOMPAT_RE =
  /\bCREATE\s+OR\s+ALTER\b|\bTHROW\b|\bIIF\s*\(|TRY_CONVERT|TRY_CAST|\bCONCAT\s*\(|\bOFFSET\b|\bSTRING_AGG\s*\(|\bFETCH\s+NEXT\s+\d+\s+ROWS\b|\bDROP\s+(?:TABLE|VIEW|PROCEDURE|PROC|FUNCTION|TRIGGER|INDEX|COLUMN)\s+IF\s+EXISTS\b|dbwins_worldfert/i;

const ADDED_COLUMNS = [
  { table: 'wf.SalesTrip', col: 'CreatedActorUserId', typeRe: /\bINT\s+NULL\b/i },
  { table: 'wf.SalesTrip', col: 'UpdatedBy', typeRe: /\bINT\s+NULL\b/i },
  { table: 'wf.SalesTrip', col: 'UpdatedActorUserId', typeRe: /\bINT\s+NULL\b/i },
  { table: 'wf.SalesTrip', col: 'UpdatedAt', typeRe: /\bDATETIME2\s+NULL\b/i },
  { table: 'wf.SalesOrder', col: 'EnteredActorUserId', typeRe: /\bINT\s+NULL\b/i },
  { table: 'wf.SalesOrder', col: 'UpdatedBy', typeRe: /\bINT\s+NULL\b/i },
  { table: 'wf.SalesOrder', col: 'UpdatedActorUserId', typeRe: /\bINT\s+NULL\b/i },
  { table: 'wf.SalesOrderExt', col: 'EnteredActorUserId', typeRe: /\bINT\s+NULL\b/i },
  { table: 'wf.SalesOrderExt', col: 'UpdatedBy', typeRe: /\bINT\s+NULL\b/i },
  { table: 'wf.SalesOrderExt', col: 'UpdatedActorUserId', typeRe: /\bINT\s+NULL\b/i },
  { table: 'wf.Quotation', col: 'EnteredByUserId', typeRe: /\bINT\s+NULL\b/i },
  { table: 'wf.Quotation', col: 'EnteredActorUserId', typeRe: /\bINT\s+NULL\b/i },
  { table: 'wf.Quotation', col: 'UpdatedBy', typeRe: /\bINT\s+NULL\b/i },
  { table: 'wf.Quotation', col: 'UpdatedActorUserId', typeRe: /\bINT\s+NULL\b/i },
];

const readNormalized = (filePath) => fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');

test('migration 314 up and down exist, declare -- @transaction, are SQL 2008 R2 compat 80, and touch wf.* only', () => {
  assert.equal(fs.existsSync(upPath), true, '314 up migration must exist');
  assert.equal(fs.existsSync(downPath), true, '314 down migration must exist');

  for (const [label, filePath] of [['314', upPath], ['down/314', downPath]]) {
    const text = readNormalized(filePath);
    assert.match(text, /^-- @transaction/m, `${label} must start with -- @transaction`);
    assert.match(text, /SET ANSI_NULLS ON;/i, `${label} must set ANSI_NULLS ON`);
    assert.match(text, /SET QUOTED_IDENTIFIER ON;/i, `${label} must set QUOTED_IDENTIFIER ON`);
    assert.doesNotMatch(
      text,
      /\b(CREATE|ALTER|DROP)\s+(TABLE|VIEW|PROCEDURE|FUNCTION|TRIGGER|INDEX)\s+(\[?dbo\]?\.)/i,
      `${label} must have zero dbo.* DDL`
    );
    assert.doesNotMatch(
      text,
      /\b(ALTER|CREATE|DROP)\s+PROCEDURE\s+wf\.sp_ConfirmSalesOrder\b/i,
      `${label} must not modify wf.sp_ConfirmSalesOrder`
    );

    const clean = text.replace(/--.*$/gm, '');
    assert.doesNotMatch(clean, INCOMPAT_RE, `${label} must remain SQL Server 2008 R2 compat 80`);
    assert.doesNotMatch(clean, /\b(CROSS|OUTER)\s+APPLY\b/i, `${label} should avoid APPLY for strict compat-80 safety`);

    const batches = splitBatches(text);
    assert.ok(batches.length >= 4, `${label} must split cleanly into GO batches`);
    for (const batch of batches) {
      assert.doesNotThrow(() => assertNoCrossDbWrite(batch), `${label} batch must pass cross-DB write check`);
    }
  }
});

test('migration 314 adds all 14 nullable columns with COL_LENGTH guards and down/314 drops all 14 in reverse table order', () => {
  const upSql = readNormalized(upPath);
  const downSql = readNormalized(downPath);

  assert.equal(ADDED_COLUMNS.length, 14);

  for (const { table, col, typeRe } of ADDED_COLUMNS) {
    const escapedTable = table.replace('.', '\\.');
    const upPattern = new RegExp(
      `IF\\s+COL_LENGTH\\('${escapedTable}',\\s*'${col}'\\)\\s+IS\\s+NULL\\s+ALTER\\s+TABLE\\s+${escapedTable}\\s+ADD\\s+${col}\\s+([^;]+);`,
      'i'
    );
    const upMatch = upSql.match(upPattern);
    assert.ok(upMatch, `314 up must guard and add ${table}.${col}`);
    assert.match(upMatch[1], typeRe, `314 up ${table}.${col} type mismatch: ${upMatch[1]}`);

    const downPattern = new RegExp(
      `IF\\s+COL_LENGTH\\('${escapedTable}',\\s*'${col}'\\)\\s+IS\\s+NOT\\s+NULL\\s+ALTER\\s+TABLE\\s+${escapedTable}\\s+DROP\\s+COLUMN\\s+${col};`,
      'i'
    );
    assert.match(downSql, downPattern, `down/314 must guard and drop ${table}.${col}`);
  }

  // Verify reverse table order in down/314: Quotation -> SalesOrderExt -> SalesOrder -> SalesTrip
  const idxQuotation = downSql.indexOf("OBJECT_ID('wf.Quotation', 'U')");
  const idxExt = downSql.indexOf("OBJECT_ID('wf.SalesOrderExt', 'U')");
  const idxOrder = downSql.indexOf("OBJECT_ID('wf.SalesOrder', 'U')");
  const idxTrip = downSql.indexOf("OBJECT_ID('wf.SalesTrip', 'U')");
  assert.ok(idxQuotation > -1 && idxExt > idxQuotation && idxOrder > idxExt && idxTrip > idxOrder,
    'down/314 must drop columns in reverse table order (Quotation -> SalesOrderExt -> SalesOrder -> SalesTrip)');
});

test('migration 314 backfill runs in a separate batch after all ALTER TABLE statements and is idempotent', () => {
  const upSql = readNormalized(upPath);
  const batches = splitBatches(upSql).map((b) => b.replace(/--.*$/gm, ''));
  const lastAlterIdx = batches.reduce((acc, b, idx) => (/\bALTER\s+TABLE\b/i.test(b) ? idx : acc), -1);
  const firstBackfillIdx = batches.findIndex((b) => /\bUPDATE\b/i.test(b));

  assert.ok(lastAlterIdx > -1, '314 must contain ALTER TABLE batches');
  assert.ok(firstBackfillIdx > lastAlterIdx, 'backfill UPDATE statements must run in a separate GO batch after all ALTER TABLE batches');

  const backfillBatch = batches.slice(firstBackfillIdx).join('\n');
  // 1. SalesOrder & SalesOrderExt audit backfill with SourceDraftId and IS NULL guards
  assert.match(backfillBatch, /FROM\s+wf\.SalesOrder\s+so[\s\S]*WHERE\s+so\.EnteredActorUserId\s+IS\s+NULL/i);
  assert.match(backfillBatch, /FROM\s+wf\.SalesOrder\s+so[\s\S]*WHERE\s+so\.UpdatedBy\s+IS\s+NULL/i);
  assert.match(backfillBatch, /ext\.SourceDraftId\s+IS\s+NOT\s+NULL\s+AND\s+a\.SoId\s*=\s*CAST\(ext\.SourceDraftId\s+AS\s+VARCHAR\(50\)\)/i);
  assert.match(backfillBatch, /WHERE\s+ext\.EnteredActorUserId\s+IS\s+NULL/i);
  assert.match(backfillBatch, /WHERE\s+ext\.UpdatedBy\s+IS\s+NULL/i);
  assert.match(backfillBatch, /DATEADD\(second,\s*2,\s*so\.CreatedAt\)/i);
  assert.match(backfillBatch, /DATEADD\(second,\s*2,\s*ext\.CreatedAt\)/i);

  // 2. Quotation EnteredByUserId backfill
  assert.match(backfillBatch, /UPDATE\s+wf\.Quotation\s+SET\s+EnteredByUserId\s*=\s*SalesUserId\s+WHERE\s+EnteredByUserId\s+IS\s+NULL\s+AND\s+SalesUserId\s+IS\s+NOT\s+NULL/i);

  // 3. SalesTrip UpdatedBy / UpdatedAt backfill from later of SaleConfirmed* and WarehouseAck*
  assert.match(backfillBatch, /UPDATE\s+wf\.SalesTrip[\s\S]*WarehouseAckAt\s*>=\s*SaleConfirmedAt[\s\S]*WHERE\s+UpdatedBy\s+IS\s+NULL/i);
});
