'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { splitBatches, assertNoCrossDbWrite } = require('../safety-validator');

const migrationsDir = path.join(__dirname, '../migrations');
const downDir = path.join(migrationsDir, 'down');
const readSql = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');

const sql312 = readSql(migrationsDir, '312_winspeed_103_valid_days_and_mixed_cut_ticket.sql');
const sql312Down = readSql(downDir, '312_winspeed_103_valid_days_and_mixed_cut_ticket.down.sql');
const sql309 = readSql(migrationsDir, '309_packed_booking_description_and_draft_sync.sql');
const sql306 = readSql(migrationsDir, '306_relax_compartment_weight_rule.sql');
const sql165 = readSql(migrationsDir, '165_giveaway_stays_out_of_winspeed.sql');
const sql137 = readSql(migrationsDir, '137_booking_description_and_rebate.sql');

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

function extractView(sqlText, viewName) {
  const batches = splitBatches(sqlText);
  const re = new RegExp(`^ALTER\\s+VIEW\\s+wf\\.${viewName}\\b`, 'im');
  const found = batches.filter((b) => re.test(b));
  assert.equal(found.length, 1, `Expected 1 ALTER VIEW wf.${viewName}`);
  return found[0].slice(found[0].search(re)).trim();
}

test('migration 312 and down/312 are transactional, SQL 2008 R2 compat 80, and have no dbo DDL or cross-DB writes', () => {
  for (const [label, text] of [['312', sql312], ['down/312', sql312Down]]) {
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

test('down/312 restores exact baseline objects from 137, 165, 306, and 309 and drops all 8 added columns', () => {
  assert.equal(stripSqlComments(extractProc(sql312Down, 'usp_RefreshBookingHeader')), stripSqlComments(extractProc(sql137, 'usp_RefreshBookingHeader')));
  assert.equal(stripSqlComments(extractProc(sql312Down, 'sp_ConfirmSalesOrder')), stripSqlComments(extractProc(sql306, 'sp_ConfirmSalesOrder')));
  assert.equal(stripSqlComments(extractProc(sql312Down, 'usp_WriteBookingDescription')), stripSqlComments(extractProc(sql309, 'usp_WriteBookingDescription')));
  assert.equal(stripSqlComments(extractProc(sql312Down, 'sp_SyncDraftNative103')), stripSqlComments(extractProc(sql309, 'sp_SyncDraftNative103')));
  assert.equal(stripSqlComments(extractView(sql312Down, 'v_AllSalesOrderLines')), stripSqlComments(extractView(sql165, 'v_AllSalesOrderLines')));

  for (const col of [
    'IsCouponDrawn',
    'CouponReservationId',
    'RefCouponDocuNo',
    'ExcludedGoodId',
    'ExcludedGoodCode',
    'ExcludedGoodName',
    'ExcludedQtyTon',
    'ExcludedQtyBag',
  ]) {
    assert.match(sql312, new RegExp(`COL_LENGTH\\('wf\\.SalesOrderLineExt',\\s*'${col}'\\)`));
    assert.match(sql312Down, new RegExp(`DROP COLUMN ${col}\\b`));
  }
});

test('migration 312 sets ValidDays = ISNULL(CreditDays, 0) and ShipDate = DocuDate + ValidDays across draft, confirm, and refresh', () => {
  const syncProc = extractProc(sql312, 'sp_SyncDraftNative103');
  assert.match(syncProc, /SET @ValidDays = CASE WHEN ISNULL\(@CreditDays, 0\) < 0 THEN 0 ELSE ISNULL\(@CreditDays, 0\) END;/);
  assert.match(syncProc, /SET @ShipDate = DATEADD\(day, @ValidDays, @NativeDocuDate\);/);
  assert.doesNotMatch(syncProc, /DATEDIFF\(day,\s*@NativeDocuDate,\s*@ShipDate\)/i);

  const confirmProc = extractProc(sql312, 'sp_ConfirmSalesOrder');
  assert.match(confirmProc, /SET @ValidDays = CASE WHEN ISNULL\(@CreditDays, 0\) < 0 THEN 0 ELSE ISNULL\(@CreditDays, 0\) END;/);
  assert.match(confirmProc, /SET @ShipDate = DATEADD\(day, @ValidDays, @NativeDocuDate\);/);
  assert.doesNotMatch(confirmProc, /DATEDIFF\(day,\s*@NativeDocuDate,\s*@PickupDueDate\)/i);
  assert.match(confirmProc, /@PickupDueDate,\s*@PickupDueType,\s*@ConfirmedAt,\s*@PickupPolicySnapshotId/);

  const refreshProc = extractProc(sql312, 'usp_RefreshBookingHeader');
  assert.match(refreshProc, /CreditDays = @RefreshCreditDays,\s*ValidDays = @RefreshCreditDays,\s*ShipDate = DATEADD\(day, @RefreshCreditDays, h\.DocuDate\)/);
  assert.match(refreshProc, /UPDATE d\s+SET ShipDate = DATEADD\(day, @RefreshCreditDays, h\.DocuDate\)\s+FROM dbo\.SODT d/i);
});

test('migration 312 excludes cut-ticket lines from dbo.SODT only on mixed bills and writes WinSpeed remark', () => {
  const syncProc = extractProc(sql312, 'sp_SyncDraftNative103');
  assert.match(syncProc, /@IsMixed = 0 OR \(ISNULL\(sol\.IsCouponDrawn, 0\) = 0 AND ISNULL\(sol\.IsControlTicketDrawn, 0\) = 0\)/);
  assert.match(syncProc, /EXEC wf\.usp_WriteBookingDescription @ReservedSoidStr, @SoId;/);

  const confirmProc = extractProc(sql312, 'sp_ConfirmSalesOrder');
  assert.match(confirmProc, /@IsMixed = 0 OR \(ISNULL\(sol\.IsCouponDrawn, 0\) = 0 AND ISNULL\(sol\.IsControlTicketDrawn, 0\) = 0\)/);
  assert.match(confirmProc, /ExcludedGoodId, ExcludedGoodCode, ExcludedGoodName, ExcludedQtyTon, ExcludedQtyBag/);
  assert.match(confirmProc, /UPDATE cr\s+SET cr\.LineNum = ml\.NewListNo/i);

  const descProc = extractProc(sql312, 'usp_WriteBookingDescription');
  assert.match(descProc, /N'รับพร้อม '/);
  assert.match(descProc, /N' ตัน ตัดตั๋ว'/);
  assert.match(descProc, /e\.ExcludedGoodName/);

  const viewSql = extractView(sql312, 'v_AllSalesOrderLines');
  assert.match(viewSql, /ext\.ExcludedGoodId AS GoodId/);
  assert.match(viewSql, /AND ext\.ExcludedGoodId IS NOT NULL/);
});

test('frontend bookingDescription.ts preview matches WinSpeed mixed purchase + cut-ticket remark and plain plate', () => {
  const tsPath = path.join(__dirname, '../../WSSale-App/src/utils/bookingDescription.ts');
  const tsSource = fs.readFileSync(tsPath, 'utf8');
  assert.match(tsSource, /formatShortCutTicketGoodName/);
  assert.match(tsSource, /buildCutTicketReferenceText/);
  assert.match(tsSource, /รับพร้อม \$\{mixedItems\.join\(', '\)\} ตัดตั๋ว/);
  assert.match(tsSource, /isMixedCutTicket/);
  assert.match(tsSource, /isPureCutTicket/);
});

test('backend routes (so.js, trips.js, draft-confirmation.js) strip (ตัดตั๋ว) on mixed bills and align ListNo buckets', () => {
  const soJs = fs.readFileSync(path.join(__dirname, '../routes/so.js'), 'utf8');
  const tripsJs = fs.readFileSync(path.join(__dirname, '../routes/trips.js'), 'utf8');
  const confirmJs = fs.readFileSync(path.join(__dirname, '../services/draft-confirmation.js'), 'utf8');

  assert.match(soJs, /sortOrderLinesWithBuckets/);
  assert.match(soJs, /formatPlateForBillLines\(effectiveTruckPlate, lines, 30\)/);
  assert.match(soJs, /isMixedOrder && isCutTicketLine\(l\) && hasExcludedCols/);
  assert.match(soJs, /ExcludedGoodId, ExcludedGoodCode, ExcludedGoodName, ExcludedQtyTon, ExcludedQtyBag/);

  assert.match(tripsJs, /PureCutCount/);
  assert.match(tripsJs, /truckPlate:baseTruckPlate|truckPlate: baseTruckPlate/);

  assert.match(confirmJs, /formatPlateForBillLines\(so\.TruckPlate, lines, 30\)/);
  assert.match(confirmJs, /sodtDraftLines/);
  assert.match(confirmJs, /bucketA = \(isMixedOrder && isCutTicketLine\(a\)\) \? 1 : 0/);
});
