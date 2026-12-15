'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { splitBatches, assertNoCrossDbWrite } = require('../safety-validator');

const migrationsDir = path.join(__dirname, '../migrations');
const downDir = path.join(migrationsDir, 'down');
const repairPath = path.join(__dirname, '../../docs/deploy/r740/sql/one-off/20261216_repair_dec_so_remark_3lines_and_refs.sql');
const readFile = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const sql315 = readFile(path.join(migrationsDir, '315_compact_booking_description_3lines_and_refs.sql'));
const sql315Down = readFile(path.join(downDir, '315_compact_booking_description_3lines_and_refs.down.sql'));
const sql312 = readFile(path.join(migrationsDir, '312_winspeed_103_valid_days_and_mixed_cut_ticket.sql'));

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

function extractFunc(sqlText, funcName) {
  const batches = splitBatches(sqlText);
  const re = new RegExp(`^ALTER\\s+FUNCTION\\s+wf\\.${funcName}\\b`, 'im');
  const found = batches.filter((b) => re.test(b));
  assert.equal(found.length, 1, `Expected 1 ALTER FUNCTION wf.${funcName}`);
  return found[0].slice(found[0].search(re)).trim();
}

test('migration 315, down/315, and one-off repair script are SQL Server 2008 R2 compat 80 with no dbo DDL or cross-DB writes', () => {
  const targets = [
    ['315', sql315, true],
    ['down/315', sql315Down, true],
  ];
  if (fs.existsSync(repairPath)) {
    targets.push(['one-off-20261216', readFile(repairPath), false]);
  }
  for (const [label, text, isMigration] of targets) {
    if (isMigration) {
      assert.match(text, /^-- @transaction/m, `${label} must start with -- @transaction`);
    }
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

test('down/315 restores exact Migration 312 procedures and drops new helper functions/procs', () => {
  assert.equal(
    stripSqlComments(extractProc(sql315Down, 'usp_WriteBookingDescription')),
    stripSqlComments(extractProc(sql312, 'usp_WriteBookingDescription'))
  );
  assert.equal(
    stripSqlComments(extractProc(sql315Down, 'sp_SyncDraftNative103')),
    stripSqlComments(extractProc(sql312, 'sp_SyncDraftNative103'))
  );
  assert.match(sql315Down, /IF OBJECT_ID\('wf\.fn_ShortCutTicketGoodName', 'FN'\) IS NOT NULL\s+DROP FUNCTION wf\.fn_ShortCutTicketGoodName;/);
  assert.match(sql315Down, /IF OBJECT_ID\('wf\.usp_AppendBookingTextMax', 'P'\) IS NOT NULL\s+DROP PROCEDURE wf\.usp_AppendBookingTextMax;/);
  assert.match(sql315Down, /IF OBJECT_ID\('wf\.fn_BookingNoteRowsMax', 'TF'\) IS NOT NULL\s+DROP FUNCTION wf\.fn_BookingNoteRowsMax;/);
});

test('migration 315 preserves fn_BookingNoteRows/usp_AppendBookingText and adds Max helpers + fn_ShortCutTicketGoodName', () => {
  assert.doesNotMatch(sql315, /\bALTER\s+FUNCTION\s+wf\.fn_BookingNoteRows\b(?!Max)/i);
  assert.doesNotMatch(sql315, /\bALTER\s+PROCEDURE\s+wf\.usp_AppendBookingText\b(?!Max)/i);

  const fnMax = extractFunc(sql315, 'fn_BookingNoteRowsMax');
  assert.match(fnMax, /@Text NVARCHAR\(MAX\),\s*@MaxLen INT/);
  assert.match(fnMax, /WHEN ISNULL\(@MaxLen, 100\) < 1 THEN 1\s+WHEN @MaxLen > 255 THEN 255/i);

  const appendMax = extractProc(sql315, 'usp_AppendBookingTextMax');
  assert.match(appendMax, /@SOID VARCHAR\(50\),\s*@Text NVARCHAR\(MAX\),\s*@MaxLen INT = 120/);
  assert.match(appendMax, /EXEC wf\.usp_ValidateBookingNote @Text;/);
  assert.match(appendMax, /FROM wf\.fn_BookingNoteRowsMax\(@Text, @MaxLen\)/);

  const shortFn = extractFunc(sql315, 'fn_ShortCutTicketGoodName');
  assert.match(shortFn, /@GoodName NVARCHAR\(255\)/);
  assert.match(shortFn, /N'ปุ๋ยเคมีเชิงผสม'[\s\S]*N'ปุ๋ยเคมี'[\s\S]*N'เชิงผสม'[\s\S]*N'เชิงประกอบ'[\s\S]*N'สูตร '[\s\S]*N'ตรา'/);
  assert.match(shortFn, /IF @Out = N''\s+RETURN @Orig;/);
});

test('migration 315 usp_WriteBookingDescription implements 3-line packing, I/K + C/D refs, CouponReservation fallback, and standalone control ticket', () => {
  const proc = extractProc(sql315, 'usp_WriteBookingDescription');

  // Primary CouponReservationId join FIRST, CarrierSoId fallback ONLY when primary yields no refs
  assert.match(proc, /ON cr\.Id = e\.CouponReservationId\s+AND cr\.Status IN \('RESERVED', 'COMMITTED', 'REDEEMED'\)/);
  assert.match(proc, /ON cr\.Id = sol\.CouponReservationId\s+AND cr\.Status IN \('RESERVED', 'COMMITTED', 'REDEEMED'\)/);
  assert.match(proc, /IF NOT EXISTS \(SELECT 1 FROM @CouponRefs WHERE SourceDocuNo <> N'' OR CouponNo <> N''\)/);
  assert.match(proc, /cr\.CarrierSoId = @SOID\s+OR \(@ResolvedDraftId IS NOT NULL AND cr\.CarrierSoId = CONVERT\(VARCHAR\(50\), @ResolvedDraftId\)\)/);

  // Never join WFCoupon on bare CouponNo; always join on CouponID
  assert.match(proc, /LEFT JOIN dbo\.WFCoupon c\s+ON c\.CouponID = cr\.CouponId/);
  assert.doesNotMatch(proc, /ON c\.CouponNo\s*=/i);

  // Source I/K and ticket C/D COALESCE resolution
  assert.match(proc, /COALESCE\(NULLIF\(LTRIM\(RTRIM\(c\.SONo\)\), N''\), NULLIF\(LTRIM\(RTRIM\(h104\.DocuNo\)\), N''\), NULLIF\(LTRIM\(RTRIM\(h103\.DocuNo\)\), N''\)\)/);
  assert.match(proc, /LEFT JOIN dbo\.SOHD h104\s+ON h104\.SOID = c\.DocuID AND h104\.DocuType = 104/);
  assert.match(proc, /LEFT JOIN dbo\.SODT d104\s+ON d104\.SOID = c\.DocuID AND d104\.ListNo = c\.RefListNo/);
  assert.match(proc, /LEFT JOIN dbo\.SOHD h103\s+ON h103\.SOID = d104\.RefSOID AND h103\.DocuType = 103/);
  assert.match(proc, /COALESCE\(NULLIF\(LTRIM\(RTRIM\(c\.CouponNo\)\), N''\), NULLIF\(LTRIM\(RTRIM\(cr\.CouponNo\)\), N''\), NULLIF\(LTRIM\(RTRIM\((?:e|sol)\.RefCouponDocuNo\)\), N''\)\)/);

  // Pure cut-ticket pre-312 detection + plate handling
  assert.match(proc, /d\.GoodPrice2 = 0 AND @HasActiveCouponRes = 1/);
  assert.match(proc, /SET @Plate = @Plate \+ N' \(ตัดตั๋ว\)';/);
  assert.match(proc, /N'ยังไม่ระบุรถ', N'ไม่ระบุทะเบียนรถ', N'ไม่ต้องระบุรถ', N'ตั๋วคุม'/);
  assert.match(proc, /@Plate NOT LIKE N'ตั๋วคุม%'/);

  // Compact mixed text + Line 2 ref placement + 120-char secondary greedy pack + standalone control ticket
  assert.match(proc, /wf\.fn_ShortCutTicketGoodName/);
  assert.match(proc, /SET @MixedText = N'รับพร้อม ' \+ LTRIM\(RTRIM\(@MixedJoined\)\) \+ N' ตัดตั๋ว'/);
  assert.match(proc, /LEN\(@MixedText\) \+ 1 \+ LEN\(@RefText\) <= 120/);
  assert.match(proc, /N'อ้างอิง ' \+ @RefText/);
  assert.match(proc, /LEN\(@PackBuf\) \+ 3 \+ LEN\(@Part\) <= 120/);
  assert.match(proc, /@PackBuf \+ N' \/ ' \+ @Part/);
  assert.match(proc, /EXEC wf\.usp_AppendBookingTextMax @SOID, @PackBuf, 120;/);
  assert.match(proc, /EXEC wf\.usp_WriteControlTicketRemark @SOID, @ResolvedDraftId, @Ticket;/);
});

test('migration 315 sp_SyncDraftNative103 maintains (ตัดตั๋ว) on pure cut-ticket TransRegistration and strips on mixed', () => {
  const proc = extractProc(sql315, 'sp_SyncDraftNative103');
  assert.match(proc, /DECLARE @IsMixed BIT, @IsPureCut BIT, @EffectivePlate NVARCHAR\(30\);/);
  assert.match(proc, /SET @IsPureCut = CASE/);
  assert.match(proc, /AND LEN\(@EffectivePlate\) <= 20\s+BEGIN\s+SET @EffectivePlate = @EffectivePlate \+ N' \(ตัดตั๋ว\)';/);
  assert.match(proc, /N'ยังไม่ระบุรถ', N'ไม่ระบุทะเบียนรถ', N'ไม่ต้องระบุรถ', N'ตั๋วคุม'/);
  assert.match(proc, /TransRegistration,\s*Remark[\s\S]*@EffectivePlate,\s*@Remark/);
  assert.match(proc, /TransRegistration = @EffectivePlate,/);
});

test('one-off repair script 20261216 follows safe dry-run, scope, lock, audit, and Before/After output rules', (t) => {
  if (!fs.existsSync(repairPath)) {
    t.skip('one-off repair script is gitignored / absent on clean checkout');
    return;
  }
  const sqlRepair = readFile(repairPath);
  assert.match(sqlRepair, /DECLARE @Apply BIT;\s*SET @Apply = 0;/);
  assert.match(sqlRepair, /wf\.fn_IsNativeDocumentTarget\(\) <> 1/);
  assert.match(sqlRepair, /WITH \(UPDLOCK, HOLDLOCK\)/);
  assert.match(sqlRepair, /h\.DocuType = 103[\s\S]*h\.DocuDate >= '2026-12-01'[\s\S]*ISNULL\(h\.DocuStatus, 'N'\) <> 'C'/);
  assert.match(sqlRepair, /d104\.RefSOID = h\.SOID[\s\S]*h104\.DocuType = 104/);
  assert.match(sqlRepair, /h104\.DocuType = 104[\s\S]*h104\.RefNo = COALESCE/);
  assert.match(sqlRepair, /IF @Apply = 1\s+BEGIN\s+INSERT INTO wf\.ChangeEvent/);
  assert.match(sqlRepair, /SOID, DocuNo, DocuDate, Kind,\s+BeforeTransReg, AfterTransReg,\s+BeforeLines, AfterLines,\s+BeforeL1, BeforeL2, BeforeL3, BeforeL4Plus,\s+AfterL1, AfterL2, AfterL3, AfterL4Plus,\s+Changed/);
  assert.match(sqlRepair, /IF @Apply = 1\s+BEGIN\s+COMMIT TRANSACTION;/);
  assert.match(sqlRepair, /ELSE\s+BEGIN\s+ROLLBACK TRANSACTION;/);
});

test('SQL compact 3-line logic matches TypeScript bookingDescription.ts across real December scenarios', async () => {
  const {
    formatShortCutTicketGoodName,
    buildCutTicketReferenceText,
    buildBookingDescriptionPreview,
  } = await import('../../WSSale-App/src/utils/bookingDescription.ts');

  // Verify short good name stripping rules match wf.fn_ShortCutTicketGoodName
  assert.equal(formatShortCutTicketGoodName('ปุ๋ยเคมีเชิงผสม สูตร 15-3-3 ตรารถเกษตร'), '15-3-3 รถเกษตร');
  assert.equal(formatShortCutTicketGoodName('ปุ๋ยเคมี 16-8-8 ตรารถเกษตร'), '16-8-8 รถเกษตร');
  assert.equal(formatShortCutTicketGoodName('ปุ๋ยเคมีเชิงประกอบ 15-15-15 ตราหัววัว-คันไถ'), '15-15-15 หัววัว-คันไถ');
  assert.equal(formatShortCutTicketGoodName('ปุ๋ยเคมี'), 'ปุ๋ยเคมี'); // empty after strip -> fallback original trimmed

  // Verify grouped deduplicated reference text preserving first-seen order
  assert.equal(
    buildCutTicketReferenceText([
      { refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: 'C6908595' },
      { refCouponSourceDocuNo: 'I69-04503', refCouponDocuNo: 'C6908538' },
      { refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: 'C6908595' },
      { refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: 'C6908592' },
      { refCouponSourceDocuNo: null, refCouponDocuNo: 'C6909999' },
    ]),
    'อ้างอิง I69-04524 (C6908595, C6908592), I69-04503 (C6908538), C6909999'
  );

  // I69-05734 (Mixed 3 cut-ticket items from I69-04524 -> fits in exact 3 lines!)
  const res5734 = buildBookingDescriptionPreview({
    truckPlate: 'อด70-7220/7221',
    lines: [
      { goodName: 'สารปรับปรุงดิน ตรารถเกษตร', qtyTon: 2, pricePerTon: 3400 },
      { goodName: 'ปุ๋ยเคมีเชิงผสม สูตร 15-3-3 ตรารถเกษตร', qtyTon: 10, isCouponDrawn: true, refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: 'C6908595' },
      { goodName: 'ปุ๋ยเคมีเชิงผสม สูตร 15-15-15 ตรารถเกษตร', qtyTon: 10, isCouponDrawn: true, refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: 'C6908592' },
      { goodName: 'ปุ๋ยเคมีเชิงผสม สูตร 15-7-18 ตรารถเกษตร', qtyTon: 12, isCouponDrawn: true, refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: 'C6908591' },
    ],
  });
  assert.deepEqual(res5734, [
    'อด70-7220/7221',
    'รับพร้อม 15-3-3 รถเกษตร 10 ตัน, 15-15-15 รถเกษตร 10 ตัน, 15-7-18 รถเกษตร 12 ตัน ตัดตั๋ว',
    'อ้างอิง I69-04524 (C6908595, C6908592, C6908591)',
  ]);

  // I69-05725 (Mixed 1 cut-ticket item -> fits on Line 2 together with refText in 2 lines!)
  const res5725 = buildBookingDescriptionPreview({
    truckPlate: '70-1234',
    lines: [
      { goodName: 'สารปรับปรุงดิน ตรารถเกษตร', qtyTon: 2, pricePerTon: 3400 },
      { goodName: 'ปุ๋ยเคมีเชิงผสม 16-8-8 ตรารถเกษตร', qtyTon: 19.5, isCouponDrawn: true, refCouponSourceDocuNo: 'I69-04498', refCouponDocuNo: 'C6908526' },
    ],
  });
  assert.deepEqual(res5725, [
    '70-1234',
    'รับพร้อม 16-8-8 รถเกษตร 19.5 ตัน ตัดตั๋ว อ้างอิง I69-04498 (C6908526)',
  ]);

  // I69-05689 (Pure multi-cut -> 2 lines with (ตัดตั๋ว) and grouped ref)
  const res5689 = buildBookingDescriptionPreview({
    truckPlate: 'กทม67-9626/3658',
    lines: [
      { goodName: '16-16-8 รถเกษตร', qtyTon: 10, isCouponDrawn: true, refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: 'C6908594' },
      { goodName: '16-8-8 รถเกษตร', qtyTon: 23.5, isCouponDrawn: true, refCouponSourceDocuNo: 'I69-04524', refCouponDocuNo: 'C6908590' },
    ],
  });
  assert.deepEqual(res5689, [
    'กทม67-9626/3658 (ตัดตั๋ว)',
    'อ้างอิง I69-04524 (C6908594, C6908590)',
  ]);

  // I69-05747 (Pure cut + giveaway -> 3 lines)
  const res5747 = buildBookingDescriptionPreview({
    truckPlate: 'นม.71-6370\\6371 (ตัดตั๋ว)',
    lines: [
      { goodName: '18-4-5 รถเกษตร', qtyTon: 35.5, isCouponDrawn: true, refCouponSourceDocuNo: 'I69-04559', refCouponDocuNo: 'C6908653' },
      { goodName: 'กระเป๋า สูตร 20-5-5 ตรารถเกษตร', isGiveaway: true, pieceQty: 100 },
    ],
  });
  assert.deepEqual(res5747, [
    'นม.71-6370\\6371 (ตัดตั๋ว)',
    'อ้างอิง I69-04559 (C6908653)',
    'ของแถม: กระเป๋า สูตร 20-5-5 ตรารถเกษตร 100 ชิ้น',
  ]);
});
