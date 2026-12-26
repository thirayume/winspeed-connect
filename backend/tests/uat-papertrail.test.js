'use strict';

/**
 * UAT batch 5, SHP-04 — Paper Trail:
 *  - printing again returns the same 4-colour set (same QR, scan history kept); it used to delete the copies and
 *    scans every time the print preview opened;
 *  - the paper set of a bill is visible/printable only inside the user's own + team scope;
 *  - scanning is for the roles that handle the paper.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');
const windowPath = require.resolve('../services/global-data-window-store');
require.cache[windowPath] = {id:windowPath,filename:windowPath,loaded:true,exports:{readGlobalDataWindow:async()=>({businessDate:'2026-01-01',utcInstant:new Date('2025-12-31T17:00:00Z')})}};

const copies = [];
let multiRoleFixture = false;
let copiesBeforeWindow = false;
let boardStageFixture = false;
let boardHoldTimestampFixture = false;
const db = h.installDbStub(({ text, inputs }) => {
  if (/FROM\s+wf\.SystemSetting/i.test(text) && /PAPER_COPY_QR_TRACKING_ENABLED/.test(text + String(inputs?.k || ''))) {
    return [{ SettingKey: 'PAPER_COPY_QR_TRACKING_ENABLED', SettingValue: 'true' }];
  }
  if (boardHoldTimestampFixture && /WITH Orders AS/.test(text)) return [
    {
      Id: '601', WfRef: 'I69-0601', ImportedDocuNo: 'I69-0601', DocuType: 104,
      BookingSoid: 5001, TripId: 77, Status: 'PICKING', TotalQtyTon: 15,
      CreatedAt: '2026-11-28T01:00:00.000Z', UpdatedAt: '2026-11-28T02:00:00.000Z',
      TripUpdatedAt: '2026-11-28T03:00:00.000Z', DocuDate: '2026-11-28',
    },
    {
      Id: '602', WfRef: 'I69-0602', ImportedDocuNo: 'I69-0602', DocuType: 103,
      BookingSoid: 602, TripId: 88, Status: 'CONFIRMED', TotalQtyTon: 10,
      CreatedAt: '2026-11-29T00:00:00.000Z', UpdatedAt: null,
      TripUpdatedAt: null, DocuDate: '2026-11-29',
    },
  ];
  if (boardHoldTimestampFixture && /FROM dbo\.SOHD h WITH \(NOLOCK\)/.test(text)) return [
    { SOID: 601, DocuNo: 'I69-0601', DocuType: 104, DocuStatus: 'N', AppvFlag: 'Y', HasApproval: 1 },
    { SOID: 602, DocuNo: 'I69-0602', DocuType: 103, DocuStatus: 'N', AppvFlag: 'W', HasApproval: 0 },
  ];
  if (boardHoldTimestampFixture && /FROM Requested r/.test(text)) return [
    {
      RequestedSOID: 601, RequestedDocuType: 104, BookingSOID: 5001, BookingPlate: '70-1234',
      WeighId: 991, WghdStatus: 2, WghdPlate: '70-1234', MoveBill: '1234567',
      // 2026-11-29 14:30 Bangkok wall clock (= 07:30Z) — newer than 06:00Z hold only? Let's test holdRequestedAt = 08:15Z winning!
      WghdLastAt: '2026-11-29 14:30:00',
    },
  ];
  if (boardHoldTimestampFixture && /FROM dbo\.SMAudit a WITH \(NOLOCK\)/.test(text)) return [
    { DocuNo: 'I69-0602', LastAuditAt: '2026-11-29 08:55:08' },
  ];
  if (boardHoldTimestampFixture && /FROM wf\.EditRequest er WITH \(NOLOCK\)/.test(text)) return [
    {
      Id: 9001, SOID: '5001', TripId: 77, RequestType: 'EDIT',
      ReasonCode: 'QTY', ReasonText: 'ปรับจำนวน', ReasonDetail: 'ลดยอดเหลือ 12 ตัน',
      RequestedAt: '2026-11-29T08:15:00.000Z', RequestedByName: 'Tester',
    },
  ];
  if (boardStageFixture && /WITH Orders AS/.test(text)) return [
    {Id:'501',WfRef:'QA-501',ImportedDocuNo:'QA-501',Status:'PENDING_APPROVAL',CreatedAt:'2026-06-01',TotalQtyTon:1},
    {Id:'502',WfRef:'DRAFT-QA',ImportedDocuNo:null,Status:'DRAFT',CreatedAt:'2026-06-01',TotalQtyTon:1},
  ];
  if (boardStageFixture && /FROM dbo\.SOHD h WITH \(NOLOCK\)/.test(text))
    return [{SOID:501,DocuNo:'QA-501',DocuType:103,DocuStatus:'N',AppvFlag:'W',HasApproval:0}];
  if (multiRoleFixture && /AS PolicySchemaMissing/.test(text)) return [{ Role: 'SALES', RoleCode: 'SALES', AuthVersion: 0, IsActive: 1 }];
  if (multiRoleFixture && /FROM wf\.vUserRole u/.test(text)) return Number(inputs.id) === 64
    ? [{ Code: 'SALES', BaseRole: 'SALES', PermissionCode: 'access-as' }]
    : [{ Code: 'SALES', BaseRole: 'SALES', PermissionCode: null }, { Code: 'WAREHOUSE', BaseRole: 'WAREHOUSE', PermissionCode: null }];
  if (/SELECT Id, EmpId, PositionCode FROM wf\.AppUser WHERE Id = @id/.test(text)) return [{ Id: inputs.id, EmpId: String(7000 + inputs.id), PositionCode: null }];
  if (/SELECT TOP 2 so\.SalesUserId, CAST\(h\.EmpID AS VARCHAR\(20\)\) AS EmpID/.test(text)) return inputs.id === '900' ? [{ SalesUserId: 43, EmpID: '7043', InWindow: 1 }] : [];
  if (/SELECT TOP 2 WfRef FROM wf\.v_AllSalesOrders WHERE Id = @id/.test(text)) return [{ WfRef: 'I69-09000' }];
  if (/SELECT CopyColor, CopyLabel, QrNonce, CASE WHEN PrintedAt/.test(text)) return copies.map(c => ({ CopyColor: c.color, CopyLabel: c.label, QrNonce: c.nonce, InWindow: copiesBeforeWindow ? 0 : 1 }));
  if (/INSERT INTO wf\.PaperCopy/.test(text)) { copies.push({ color: inputs.col, label: inputs.lbl, nonce: inputs.nonce }); return []; }
  return [];
}, { activeUserIds: h.TEST_USERS });

let app;
test.before(async () => { app = await h.startApp([['/api/papertrail', '../../routes/papertrail']]); });
test.after(async () => { await app.close(); });

test('SHP-04: a second print returns the same set and deletes nothing', async () => {
  const first = await app.call('POST', '/api/papertrail/900/print', { body: { docType: 'ISSUE' }, user: { sub: 43, role: 'SALES' } });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.copies.length, 4);
  const before = db.calls.length;
  const again = await app.call('POST', '/api/papertrail/900/print', { body: { docType: 'ISSUE' }, user: { sub: 64, role: 'COUNTER_SALES' } });
  assert.equal(again.status, 200);
  assert.equal(again.body.reused, true);
  assert.deepEqual(again.body.copies.map(c => c.qrNonce), first.body.copies.map(c => c.qrNonce));
  assert.ok(!db.calls.slice(before).some(c => /DELETE FROM wf\.Paper/.test(c.text)), 'no copy or scan deleted');
});

test('SHP-04: another salesperson cannot open or print the set (404); SALES cannot scan (403)', async () => {
  assert.equal((await app.call('POST', '/api/papertrail/900/print', { body: {}, user: { sub: 19, role: 'SALES' } })).status, 404);
  assert.equal((await app.call('GET', '/api/papertrail/document/900', { user: { sub: 19, role: 'SALES' } })).status, 404);
  assert.equal((await app.call('POST', '/api/papertrail/scan', { body: { qrNonce: 'x', action: 'LOST' }, user: { sub: 43, role: 'SALES' } })).status, 403);
});

test('old or missing bills cannot be opened or printed even by an administrator', async () => {
  const before = db.calls.length;
  const user = { sub: 12, role: 'ADMIN' };
  assert.equal((await app.call('GET', '/api/papertrail/document/901', { user })).status, 404);
  assert.equal((await app.call('POST', '/api/papertrail/901/print', { body: {}, user })).status, 404);
  const calls = db.calls.slice(before);
  const guard = calls.find(c => /SELECT TOP 2 so\.SalesUserId/.test(c.text));
  assert.match(guard.text, /so\.CreatedAt >= @globalStartUtc/);
  assert.match(guard.text, /h\.DocuDate >= @globalStartDate/);
  assert.equal(guard.inputs.globalStartUtc.toISOString(), '2025-12-31T17:00:00.000Z');
  assert.equal(guard.inputs.globalStartDate, '2026-01-01');
  assert.ok(!calls.some(c => /INSERT INTO wf\.PaperCopy|DELETE FROM wf\.Paper/i.test(c.text)));
});

test('paper copies and lost alerts apply the date window and scope', async () => {
  const before = db.calls.length;
  const user = { sub: 12, role: 'ADMIN' };
  assert.equal((await app.call('GET', '/api/papertrail/900/copies', { user })).status, 200);
  assert.equal((await app.call('GET', '/api/papertrail/lost', { user })).status, 200);
  const calls = db.calls.slice(before);
  const copiesQuery = calls.find(c => /FROM wf\.PaperCopy pc LEFT JOIN wf\.AppUser/.test(c.text) && /pc\.SoId = @id/.test(c.text));
  assert.match(copiesQuery.text, /pc\.PrintedAt >= @globalStartUtc/);
  const lostQuery = calls.find(c => /DATEDIFF\(day, pc\.UpdatedAt/.test(c.text));
  assert.match(lostQuery.text, /pc\.PrintedAt >= @globalStartUtc/);
  assert.match(lostQuery.text, /so\.CreatedAt >= @globalStartUtc/);
  assert.match(lostQuery.text, /h\.DocuDate >= @globalStartDate/);
});

test('an old paper set is not exposed, deleted or recreated by print preview', async () => {
  copiesBeforeWindow = true;
  try {
    const before = db.calls.length;
    const response = await app.call('POST', '/api/papertrail/900/print', { body: { reissue: true }, user: { sub: 12, role: 'ADMIN' } });
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.ok(!db.calls.slice(before).some(c => /DELETE FROM wf\.Paper|INSERT INTO wf\.PaperCopy/i.test(c.text)));
  } finally { copiesBeforeWindow = false; }
});

test('SHP-04: a reissue by SALES is refused once a set exists', async () => {
  const r = await app.call('POST', '/api/papertrail/900/print', { body: { docType: 'ISSUE', reissue: true }, user: { sub: 43, role: 'SALES' } });
  assert.equal(r.status, 403);
});

test('paper reissue accepts an assigned operational role even when SALES is primary', async () => {
  multiRoleFixture = true;
  try {
    const r = await app.call('POST', '/api/papertrail/900/print', {
      body: { docType: 'ISSUE', reissue: true }, user: { sub: 43, role: 'SALES' },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const acting = await app.call('POST', '/api/papertrail/900/print', {
      body: { docType: 'ISSUE', reissue: true }, user: { sub: 43, role: 'SALES', actorSub: 64 },
    });
    // The real actor cannot see this other salesperson's SO, so the scope
    // guard hides it before the reissue permission check is reached.
    assert.equal(acting.status, 404, JSON.stringify(acting.body));
  } finally { multiRoleFixture = false; }
});

// UAT batch 5, SO-11 — a reservation made by the person saving, or by the bill's salesperson, may be drawn
test('SO-11: the counter keying a bill for a salesperson can draw the coupon it reserved', async () => {
  const { validateAndLockCouponReservations } = require('../services/coupon-service');
  const row = { Id: 1, CouponId: 9, CouponNo: 'C6906911', GoodId: 1156, GoodUnit: 'ตัน', ReservedQty: 1, Status: 'RESERVED', BeneficiaryCustId: '1158', OwnerCustId: '1158', CarrierSoId: null, ExpiresAt: null, CreatedBy: 64 };
  const tx = { request: () => ({ input() { return this; }, query: async text => require('./helpers/native-hold-legacy.cjs')(text) || ({ recordset: text.includes('FROM wf.CouponReservation WITH (UPDLOCK, ROWLOCK)') ? [row] : text.includes('AS NativeRemainingQty') ? [{NativeRemainingQty:1,ActiveRemainingQty:1,InvalidReservations:0}] : [] }) }) };
  const lines = [{ couponReservationId: 1, goodId: '1156', qtyTon: 1, goodUnit: 'ตัน' }];
  await validateAndLockCouponReservations(tx, lines, '1158', null, { userId: 64, altUserIds: [36], role: 'COUNTER_SALES' }, 'I');
  await assert.rejects(validateAndLockCouponReservations(tx, lines, '1158', null, { userId: 36, altUserIds: [], role: 'SALES' }, 'I'), /ถูกสร้างโดยผู้ใช้อื่น/);
  row.CreatedBy = 36;
  await validateAndLockCouponReservations(tx, lines, '1158', null, { userId: 64, altUserIds: [36], role: 'COUNTER_SALES' }, 'I');
});

// The board keeps 103 in CONFIRMED (merged ready-for-pickup column), and the
// remark scan for drawn tons runs for control tickets only (8.8 s → 0.7 s).
test('board: merges 103 into CONFIRMED and limits drawn-tons scan to control tickets', async () => {
  const before = db.calls.length;
  const r = await app.call('GET', '/api/papertrail/board', { user: { sub: 12, role: 'ACCOUNTING' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.stages.slice(0, 3), ['DRAFT', 'CONFIRMED', 'PICKING']);
  assert.equal(r.body.stages.includes('PENDING_APPROVAL'), false);
  const sqlText = db.calls.slice(before).find(c => /WITH Orders AS/.test(c.text)).text;
  const boardCall = db.calls.slice(before).find(c => /WITH Orders AS/.test(c.text));
  assert.match(sqlText, /so\.CreatedAt >= @globalStartUtc/);
  assert.match(sqlText, /hd\.DocuDate >= @globalStartDate/);
  assert.equal(boardCall.inputs.globalStartDate,'2026-01-01');
  assert.equal(boardCall.inputs.globalStartUtc.toISOString(),'2025-12-31T17:00:00.000Z');
  assert.match(sqlText, /CASE WHEN so\.ImportedDocuNo IS NOT NULL\s+AND \(so\.SoPrefix = 'AI' OR LTRIM\(RTRIM\(ISNULL\(so\.TruckPlate, N''\)\)\) LIKE N'ตั๋วคุม%' OR so\.NoTruckRequired = 1\) THEN \(/);
});

test('board attaches stages only after the existing scoped, cutoff-filtered board query',async()=>{
  boardStageFixture=true;
  try {
    const before=db.calls.length;
    const r=await app.call('GET','/api/papertrail/board?fresh=1',{user:{sub:12,role:'ACCOUNTING'}});
    assert.equal(r.status,200);
    assert.equal(r.body.board.CONFIRMED[0].docStage.code,'BOOKING_WAITING_APPROVAL');
    assert.equal(r.body.board.DRAFT[0].docStage.code,'DRAFT');
    const calls=db.calls.slice(before),board=calls.findIndex(c=>/WITH Orders AS/.test(c.text));
    const stage=calls.findIndex(c=>/FROM dbo\.SOHD h WITH \(NOLOCK\)/.test(c.text));
    assert.ok(board>=0&&stage>board);
    assert.match(calls[board].text,/hd\.DocuDate >= @globalStartDate/);
    assert.equal(calls[stage].inputs.dsId0,501);
    assert.equal(calls[stage].inputs.stageStartDate,'2026-01-01');
  } finally {boardStageFixture=false;}
});

// UAT batch 6 — two print previews opened together each found no set and each issued one (8 copies); the check and
// the insert now run in one transaction under a lock per bill and document
test('print: the existing-set check runs under a per-bill lock inside the transaction', async () => {
  copies.length = 0;
  const before = db.calls.length;
  const r = await app.call('POST', '/api/papertrail/900/print', { body: { docType: 'ISSUE' }, user: { sub: 43, role: 'SALES' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const calls = db.calls.slice(before);
  const lock = calls.findIndex(c => /sp_getapplock/.test(c.text));
  const check = calls.findIndex(c => /SELECT CopyColor, CopyLabel, QrNonce, CASE WHEN PrintedAt/.test(c.text));
  assert.ok(lock >= 0 && check > lock, 'lock first, then the check');
  assert.equal(calls[lock].kind, 'tx');
  assert.equal(calls[check].kind, 'tx');
  assert.equal(calls[lock].inputs.res, 'PaperSet_900_ISSUE');
});

test('identical board requests share one read for a few seconds; fresh=1 reads again', async () => {
  const user = { sub: 12, role: 'ACCOUNTING' };
  const reads = () => db.calls.filter(c => /WITH Orders AS/.test(c.text)).length;
  await app.call('GET', '/api/papertrail/board?fresh=1', { user });
  const after = reads();
  assert.equal((await app.call('GET', '/api/papertrail/board', { user })).status, 200);
  assert.equal(reads(), after, 'second identical request is served from the shared read');
  await app.call('GET', '/api/papertrail/board?fresh=1', { user });
  assert.equal(reads(), after + 1);
});

test('board classifies WGHD Status=3 in SQL before RN<=100 and validates docDateFrom', async () => {
  const user = { sub: 12, role: 'ACCOUNTING' };
  const bad = await app.call('GET', '/api/papertrail/board?docDateFrom=invalid', { user });
  assert.equal(bad.status, 400);

  const before = db.calls.length;
  const res = await app.call('GET', '/api/papertrail/board?docDateFrom=2026-10-30&fresh=1', { user });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const boardQ = db.calls.slice(before).find(c => /WITH Orders AS/.test(c.text));
  assert.ok(boardQ);
  assert.equal(boardQ.inputs.docDateFrom, '2026-10-30');
  assert.match(boardQ.text, /INTO #WS[\s\S]*FROM dbo\.WGHD w WITH \(NOLOCK\)[\s\S]*w\.Status = '3'[\s\S]*ISNULL\(ws\.IsOut, 0\) = 1[\s\S]*LEFT JOIN #WS ws ON ws\.SPID = hd\.SOID/);
  assert.match(boardQ.text, /hd\.DocuDate >= @docDateFrom/);
});

test('board materializes #WS and #ActiveSO once and computes BookingSoid after RN<=100', async () => {
  const user = { sub: 12, role: 'ACCOUNTING' };
  const before = db.calls.length;
  const res = await app.call('GET', '/api/papertrail/board?fresh=1', { user });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const boardQ = db.calls.slice(before).find(c => /WITH Orders AS/.test(c.text));
  assert.ok(boardQ);
  const q = boardQ.text;
  assert.match(q, /IF OBJECT_ID\('tempdb\.\.#ActiveSO'\) IS NOT NULL DROP TABLE #ActiveSO;/);
  assert.match(q, /IF OBJECT_ID\('tempdb\.\.#WS'\) IS NOT NULL DROP TABLE #WS;/);
  assert.match(q, /CREATE CLUSTERED INDEX IX_tmp_WS ON #WS \(SPID\);/);
  assert.match(q, /LEFT JOIN #WS ws ON ws\.SPID = hd\.SOID/);
  assert.match(q, /INTO #ActiveSO\s+FROM RankedSO r\s+WHERE r\.RN <= 100/);
  assert.match(q, /FROM #ActiveSO a\s+JOIN wf\.CouponReservation/);
  assert.match(q, /WHERE pc\.SoId IN \(SELECT Id FROM #ActiveSO\)/);
  assert.match(q, /DROP TABLE #ActiveSO;\s+DROP TABLE #WS;/);
  assert.equal((q.match(/OPTION \(RECOMPILE\)/g) || []).length, 1);
  const ordersBlock = q.slice(q.indexOf('WITH Orders AS'), q.indexOf('RankedSO AS'));
  assert.doesNotMatch(ordersBlock, /AS BookingSoid/, 'BookingSoid must be computed after RN<=100 in #ActiveSO');
  assert.match(q.slice(q.indexOf('RankedSO AS'), q.indexOf('INTO #ActiveSO')), /AS BookingSoid/);
});

test('board attaches On-Hold state from pending EditRequest and computes latest statusUpdatedAt', async () => {
  boardHoldTimestampFixture = true;
  try {
    const res = await app.call('GET', '/api/papertrail/board?fresh=1', { user: { sub: 12, role: 'ACCOUNTING' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const heldCard = (res.body.board.LOADED || []).find(c => String(c.id) === '601');
    assert.ok(heldCard, 'WGHD Status=2 reconciles card 601 into LOADED');
    assert.equal(heldCard.isOnHold, true);
    assert.equal(heldCard.holdCount, 1);
    assert.equal(heldCard.holdRequestType, 'EDIT');
    assert.match(heldCard.holdReason, /ปรับจำนวน.*ลดยอดเหลือ 12 ตัน/);
    assert.equal(heldCard.holdRequestedAt, '2026-11-29T08:15:00.000Z');
    // holdRequestedAt (08:15Z = 15:15 BKK) > wghdLastAt (14:30 BKK = 07:30Z) > TripUpdatedAt (03:00Z)
    assert.equal(heldCard.statusUpdatedAt, '2026-11-29T08:15:00.000Z');

    const auditTimestampCard = (res.body.board.CONFIRMED || []).find(c => String(c.id) === '602');
    assert.ok(auditTimestampCard, 'card 602 stays in CONFIRMED');
    assert.equal(auditTimestampCard.isOnHold, false);
    // 2026-11-29 08:55:08 Bangkok wall clock from dbo.SMAudit -> 2026-11-29T01:55:08.000Z
    assert.equal(auditTimestampCard.statusUpdatedAt, '2026-11-29T01:55:08.000Z');
  } finally {
    boardHoldTimestampFixture = false;
  }
});
