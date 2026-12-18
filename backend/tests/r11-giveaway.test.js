'use strict';

/**
 * R11 B — giveaways: U-5 pieces, U-7/U-8 server quota (save + approval, one matcher),
 * U-6 borrow (regions, one transaction, 400/409), plus R12 item 8 (borrow cap setting).
 * Real routers over HTTP with a recording DB stub.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

// Scenario state the stub reads; each test sets what it needs.
const state = {
  so: null,              // row returned by wf.v_AllSalesOrders
  draftLines: [],        // wf.SalesOrderLine rows of that draft
  quotaRows: [],         // wf.v_GiveawayBudgetStatus rows of the sales user
  otherDrafts: [],       // giveaway lines on the user's other open drafts
  mapping: { '28000': { Brand: 'รถเกษตร', ItemName: 'เสื้อยืดแขนยาว' } },
  borrow: null,          // wf.GiveawayBorrowRequest row
  lenderBudget: null, lenderWithdrawn: 0, requesterBudget: null,
  borrowPct: null,       // GIVEAWAY_BORROW_MAX_PCT
  allowNegativeQuota: null, // GIVEAWAY_ALLOW_NEGATIVE_QUOTA
  lenderLine: null, requesterLine: null,
};

const db = h.installDbStub(({ text, inputs }) => {
  if(text.includes('AS HasBorrow'))return [...new Set([inputs.effective,inputs.actor])].map(Id=>({Id,IsActive:1,MustChangePassword:0,HasBorrow:1,HasAdmin:0,HasCLevel:0,HasManager:Number(Id)===25?1:0,CanManage:Number(Id)===25?1:0}));
  if(text.includes('fn_IsOrganizationSuperior'))return [{Allowed:Number(inputs.supervisor)===25&&[34,40,41].includes(Number(inputs.employee))?1:0}];
  if(text.includes('SELECT Id, EmpId, PositionCode'))return [{Id:inputs.id,EmpId:null,PositionCode:Number(inputs.id)===25?'QA-GIVEAWAY-MGR':[34,40,41].includes(Number(inputs.id))?'QA-GIVEAWAY-SALES':null}];
  if(text.includes('SELECT PositionCode,ReportsTo,RecordScope,IsActive'))return [{PositionCode:inputs.pos,ReportsTo:inputs.pos==='QA-GIVEAWAY-MGR'?null:'QA-GIVEAWAY-MGR',RecordScope:'ORG',IsActive:1}];
  if(text.includes(';WITH tree AS'))return (Number(inputs.id)===25?[25,34,40,41]:[inputs.id]).map(Id=>({Id,EmpId:null}));
  if(text.includes(';WITH leads AS'))return [25,34,40,41].map(Id=>({Id}));
  // shared
  if (/GIVEAWAY_BORROW_MAX_PCT/.test(text)) return state.borrowPct == null ? [] : [{ SettingValue: String(state.borrowPct) }];
  if (/GIVEAWAY_ALLOW_NEGATIVE_QUOTA/.test(text)) return state.allowNegativeQuota == null ? [] : [{ SettingValue: String(state.allowNegativeQuota) }];
  if (/FROM wf\.GiveawayItemMapping/.test(text)) { const m = state.mapping[String(inputs.g)]; return m ? [m] : []; }
  if (/FROM wf\.v_GiveawayBudgetStatus\s+WHERE SalesUserId = @su AND PeriodYear = @y/.test(text)) return state.quotaRows;
  if (/JOIN wf\.SalesOrder s ON s\.Id = l\.SoId/.test(text)) return state.otherDrafts;
  // so.js approval route
  if (/FROM wf\.v_AllSalesOrders/.test(text)) return state.so ? [state.so] : [];
  if (/COL_LENGTH\('wf\.SalesOrderLine', 'GiveawayApprovalStatus'\)/.test(text)) return [{ HasColumns: 1 }];
  if (/FROM wf\.SalesOrderLine WHERE SoId = @soId/.test(text)) return state.draftLines;
  if (/SET GiveawayApprovalStatus='APPROVED'/.test(text)) return [{ Affected: 1 }];
  // giveaway.js borrow
  if (/SELECT \* FROM wf\.GiveawayBorrowRequest WITH \(UPDLOCK, ROWLOCK\)/.test(text)) return state.borrow ? [state.borrow] : [];
  if (/SELECT RequesterId, LenderId, Status FROM wf\.GiveawayBorrowRequest/.test(text)) return state.borrow ? [state.borrow] : [];
  if (/SET Status\s*=\s*'REJECTED'/.test(text)) return { recordset: [], rowsAffected: [1] };
  if (/FROM wf\.GiveawayBudget WITH \(UPDLOCK, ROWLOCK\)/.test(text)) {
    return inputs.rg === state.borrow?.LenderRegion ? (state.lenderBudget ? [state.lenderBudget] : [])
      : (state.requesterBudget ? [state.requesterBudget] : []);
  }
  if (/SUM\(Qty\), 0\) AS Withdrawn/.test(text)) return [{ Withdrawn: state.lenderWithdrawn }];
  if (/UPDATE wf\.GiveawayBudget/.test(text)) return { recordset: [], rowsAffected: [1] };
  if (/SET Status = 'APPROVED'/.test(text)) return { recordset: [], rowsAffected: [1] };
  if (/SELECT TOP 1 Region, RemainingQty FROM wf\.v_GiveawayBudgetStatus/.test(text)) return state.lenderLine ? [state.lenderLine] : [];
  if (/SELECT TOP 1 Region FROM wf\.GiveawayBudget WHERE SalesUserId=@u/.test(text)) return state.requesterLine ? [state.requesterLine] : [];
  if (/COL_LENGTH\('wf\.GiveawayBorrowRequest', 'RequesterRegion'\)/.test(text)) return [{ HasCol: 1 }];
  if (/INSERT INTO wf\.GiveawayBorrowRequest/.test(text)) return [{ Id: 501 }];
  return [];
}, { activeUserIds: h.TEST_USERS });

const { checkGiveawayQuota, linePieces } = require('../services/giveaway-quota');
const quotaRow = (remaining) => ({ Region: 'ภาคกลาง', Brand: 'รถเกษตร', ItemName: 'เสื้อยืดแขนยาว', BudgetQty: 5000, WithdrawnQty: 5000 - remaining, RemainingQty: remaining });
const gwLine = (pieces, extra = {}) => ({ isGiveaway: true, goodId: '28000', goodName: 'เสื้อยืดแขนยาว ตรารถเกษตร', qtyTon: pieces, ...extra });

let app;
test.before(async () => {
  app = await h.startApp([['/api/so', '../../routes/so'], ['/api/giveaway', '../../routes/giveaway']]);
});
test.after(async () => { await app.close(); });

// ── U-5: one piece rule ─────────────────────────────────────────────────────
test('U-5: pieces come from pieceQty, then the editor ton field, then QtyBag (rows since U-5)', () => {
  assert.equal(linePieces({ pieceQty: 250, qtyTon: 1, qtyBag: 20 }), 250);
  assert.equal(linePieces({ qtyTon: 250, qtyBag: 5000 }), 250, 'editor keeps pieces in qtyTon; qtyBag = qtyTon × BagPerTon is ignored');
  assert.equal(linePieces({ QtyTon: 0, QtyBag: 250 }), 250, 'rows saved since U-5');
  assert.equal(linePieces({}), 0);
});

// ── U-7/U-8: quota check unit ───────────────────────────────────────────────
test('U-8: within quota passes; over quota and missing budget line fail with the borrow hint data', async () => {
  const queryFn = (text, inputs) => db.stub.wfQuery(text, inputs);
  state.quotaRows = [quotaRow(300)]; state.otherDrafts = [];
  const ok = await checkGiveawayQuota({ queryFn, salesUserId: 34, lines: [gwLine(300)] });
  assert.equal(ok.ok, true);
  assert.equal(ok.checked[0].available, 300);

  state.otherDrafts = [{ SoId: '900', GoodId: '28000', GoodName: 'เสื้อยืดแขนยาว ตรารถเกษตร', QtyTon: 0, QtyBag: 100 }];
  const over = await checkGiveawayQuota({ queryFn, salesUserId: 34, lines: [gwLine(250)] });
  assert.equal(over.ok, false, 'other open drafts reduce what is available');
  assert.equal(over.problems[0].reason, 'OVER_QUOTA');
  assert.equal(over.problems[0].available, 200);

  state.quotaRows = [];
  const none = await checkGiveawayQuota({ queryFn, salesUserId: 34, lines: [gwLine(1)] });
  assert.equal(none.problems[0].reason, 'NO_BUDGET_LINE');
  state.otherDrafts = [];
});

// ── U-7: approval re-checks quota ───────────────────────────────────────────
test('U-7: MANAGER approval is refused when the draft is now over quota (no approval UPDATE)', async () => {
  state.so = { Id: 123, Status: 'DRAFT', SalesUserId: 34, WfRef: 'I69-09999' };
  state.draftLines = [{ LineNum: 1, GoodId: '28000', GoodName: 'เสื้อยืดแขนยาว ตรารถเกษตร', QtyTon: 0, QtyBag: 300, IsGiveaway: 1 }];
  state.quotaRows = [quotaRow(250)];
  const before = db.calls.length;
  const r = await app.call('PATCH', '/api/so/123/giveaway-lines/1/approve', { body: { note: 'ok' }, user: { sub: 25, role: 'MANAGER' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'GIVEAWAY_OVER_QUOTA');
  assert.match(r.body.message, /ขอยืม/);
  assert.equal(db.calls.slice(before).filter(c => /SET GiveawayApprovalStatus='APPROVED'/.test(c.text)).length, 0);
});

test('U-7: approval within quota proceeds', async () => {
  state.quotaRows = [quotaRow(400)];
  const r = await app.call('PATCH', '/api/so/123/giveaway-lines/1/approve', { body: { note: 'ok' }, user: { sub: 25, role: 'MANAGER' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'APPROVED');
});

// ── U-6: borrow approve in one transaction ──────────────────────────────────
function pendingBorrow(extra = {}) {
  return {
    Id: 5, RequesterId: 41, LenderId: 40, Status: 'PENDING', PeriodYear: 2569, Brand: 'รถเกษตร', ItemName: 'เสื้อยืดแขนยาว',
    Qty: 100, Region: 'ภาคเหนือ', RequesterRegion: 'ภาคเหนือ', LenderRegion: 'ภาคกลาง', Reason: '', ...extra,
  };
}

test('U-6: approve moves the qty from the lender region row to the requester region row', async () => {
  state.borrow = pendingBorrow(); state.lenderBudget = { Id: 1, BudgetQty: 500 }; state.lenderWithdrawn = 100;
  state.requesterBudget = { Id: 2, BudgetQty: 50 }; state.borrowPct = null;
  const before = db.calls.length;
  const r = await app.call('PATCH', '/api/giveaway/borrow-requests/5/resolve', { body: { approve: true }, user: { sub: 25, role: 'MANAGER' } });
  assert.equal(r.status, 200);
  const upd = db.calls.slice(before).filter(c => /UPDATE wf\.GiveawayBudget/.test(c.text));
  const locks = db.calls.slice(before).filter(c => /FROM wf\.GiveawayBudget WITH \(UPDLOCK,HOLDLOCK\) WHERE Region=@rg/.test(c.text));
  assert.equal(locks.length, 2, 'both regions locked before transfer');
  assert.ok(db.calls.slice(before).some(c => /GiveawayWithdrawal WITH \(UPDLOCK,HOLDLOCK\)/.test(c.text)));
  assert.ok(db.calls.slice(before).some(c => c.kind === 'tx' && /INSERT INTO wf\.ChangeEvent/.test(c.text) && c.inputs.entityType === 'GIVEAWAY_BORROW_REQUEST' && c.inputs.action === 'APPROVE'));
  assert.equal(upd.length, 2);
  assert.match(upd[0].text, /BudgetQty - @qty/); assert.equal(upd[0].inputs.id, 1); assert.equal(Number(upd[0].inputs.qty), 100);
  assert.match(upd[1].text, /BudgetQty \+ @qty/); assert.equal(upd[1].inputs.id, 2);
});

test('U-6: insufficient lender quota → 400 and no budget row changes', async () => {
  state.borrow = pendingBorrow(); state.lenderWithdrawn = 450; // remaining 50 < 100
  const before = db.calls.length;
  const r = await app.call('PATCH', '/api/giveaway/borrow-requests/5/resolve', { body: { approve: true }, user: { sub: 25, role: 'MANAGER' } });
  assert.equal(r.status, 400);
  assert.equal(db.calls.slice(before).filter(c => /UPDATE wf\.GiveawayBudget/.test(c.text)).length, 0);
});

test('U-6: a second approve of the same request → 409', async () => {
  state.borrow = pendingBorrow({ Status: 'APPROVED' });
  const r = await app.call('PATCH', '/api/giveaway/borrow-requests/5/resolve', { body: { approve: true }, user: { sub: 25, role: 'MANAGER' } });
  assert.equal(r.status, 409);
});

test('U-6: an unrelated SALES user cannot reject someone else\'s request', async () => {
  state.borrow = pendingBorrow();
  const r = await app.call('PATCH', '/api/giveaway/borrow-requests/5/resolve', { body: { approve: false }, user: { sub: 99, role: 'SALES' } });
  assert.equal(r.status, 404);
  const own = await app.call('PATCH', '/api/giveaway/borrow-requests/5/resolve', { body: { approve: false }, user: { sub: 41, role: 'SALES' } });
  assert.equal(own.status, 200, 'the requester may withdraw their own request');
  assert.ok(db.calls.some(c => c.kind === 'tx' && /INSERT INTO wf\.ChangeEvent/.test(c.text) && c.inputs.entityType === 'GIVEAWAY_BORROW_REQUEST'));
});

test('U-6: borrowing from yourself is blocked', async () => {
  const r = await app.call('POST', '/api/giveaway/borrow-requests', { body: { lenderId: 41, brand: 'รถเกษตร', itemName: 'เสื้อยืดแขนยาว', qty: 10 }, user: { sub: 41, role: 'SALES' } });
  assert.equal(r.status, 400);
});

test('U-6: the server stores the regions from the budgets, not from the client', async () => {
  state.lenderLine = { Region: 'ภาคกลาง', RemainingQty: 1000 }; state.requesterLine = { Region: 'ภาคเหนือ' }; state.borrowPct = null;
  const before = db.calls.length;
  const r = await app.call('POST', '/api/giveaway/borrow-requests', {
    body: { lenderId: 40, region: 'ภาคใต้', requesterRegion: 'ภาคใต้', lenderRegion: 'ภาคใต้', brand: 'รถเกษตร', itemName: 'เสื้อยืดแขนยาว', qty: 100 },
    user: { sub: 41, role: 'SALES' },
  });
  assert.equal(r.status, 200);
  const ins = db.calls.slice(before).find(c => /INSERT INTO wf\.GiveawayBorrowRequest/.test(c.text));
  assert.equal(ins.inputs.reqRg, 'ภาคเหนือ');
  assert.equal(ins.inputs.lenRg, 'ภาคกลาง');
});

// ── R12 item 8: borrow cap setting ──────────────────────────────────────────
test('R12-8: GIVEAWAY_BORROW_MAX_PCT caps the request (and defaults to 100%)', async () => {
  state.lenderLine = { Region: 'ภาคกลาง', RemainingQty: 100 }; state.requesterLine = { Region: 'ภาคเหนือ' };
  state.borrowPct = 50;
  const body = { lenderId: 40, brand: 'รถเกษตร', itemName: 'เสื้อยืดแขนยาว', qty: 60 };
  const capped = await app.call('POST', '/api/giveaway/borrow-requests', { body, user: { sub: 41, role: 'SALES' } });
  assert.equal(capped.status, 400);
  assert.match(capped.body.message, /50%/);
  state.borrowPct = null;
  const full = await app.call('POST', '/api/giveaway/borrow-requests', { body: { ...body, qty: 100 }, user: { sub: 41, role: 'SALES' } });
  assert.equal(full.status, 200);
});

test('R12-8: the cap is enforced again at approval', async () => {
  state.borrow = pendingBorrow({ Qty: 100 }); state.lenderBudget = { Id: 1, BudgetQty: 500 }; state.lenderWithdrawn = 300; // remaining 200
  state.requesterBudget = { Id: 2, BudgetQty: 0 }; state.borrowPct = 40;                                                  // 40% of 200 = 80 < 100
  const r = await app.call('PATCH', '/api/giveaway/borrow-requests/5/resolve', { body: { approve: true }, user: { sub: 25, role: 'MANAGER' } });
  assert.equal(r.status, 400);
  state.borrowPct = null;
});

// ── Giveaway negative quota (overdraft) toggle ───────────────────────────────
test('GIVEAWAY_ALLOW_NEGATIVE_QUOTA allows over-quota drafts when true and blocks when false', async () => {
  const queryFn = (text, inputs) => db.stub.wfQuery(text, inputs);
  state.quotaRows = [quotaRow(50)]; state.otherDrafts = [];

  state.allowNegativeQuota = 'true';
  const overdraftOk = await checkGiveawayQuota({ queryFn, salesUserId: 34, lines: [gwLine(80)] });
  assert.equal(overdraftOk.ok, true);
  assert.equal(overdraftOk.allowNegative, true);
  assert.equal(overdraftOk.hasOverdraft, true);
  assert.equal(overdraftOk.problems[0].overdraftPieces, 30);

  state.allowNegativeQuota = 'false';
  const blocked = await checkGiveawayQuota({ queryFn, salesUserId: 34, lines: [gwLine(80)] });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.allowNegative, false);
  assert.equal(blocked.hasOverdraft, true);

  state.allowNegativeQuota = null;
});

// ── Bag giveaway (GoodGroupID = 1000) exemption at confirm ──────────────────
test('draft-confirmation skips GoodGroupID = 1000 bag giveaways when deducting wf.GiveawayWithdrawal, while still deducting GoodGroupID = 1005', async () => {
  const { deductGiveawayWithdrawalsAtConfirm } = require('../services/draft-confirmation');
  const inserted = [];
  const confirmationQuery = async (text, inputs = {}) => {
    if (/FROM dbo\.EMGood g WITH \(NOLOCK\)/.test(text) && /IsCatalogGiveaway/.test(text)) {
      const gid = String(inputs.goodId?.value ?? inputs.goodId ?? '');
      if (gid === '10001') {
        return { recordset: [{ GoodID: '10001', GoodCode: 'BAG-1000', GoodName: 'กระสอบเปล่า (แถม)', GoodGroupID: 1000, GoodGroupName: 'ภาชนะบรรจุ', IsCatalogGiveaway: 0 }] };
      }
      if (gid === '20005') {
        return { recordset: [{ GoodID: '20005', GoodCode: 'GW-1005', GoodName: 'เสื้อยืดแขนยาว รถเกษตร', GoodGroupID: 1005, GoodGroupName: 'ส่งเสริมการขาย', IsCatalogGiveaway: 1 }] };
      }
      return { recordset: [] };
    }
    if (/FROM wf\.GiveawayItemMapping/.test(text)) {
      return { recordset: [{ Brand: 'รถเกษตร', ItemName: 'เสื้อยืดแขนยาว' }] };
    }
    if (/SELECT TOP 1 Region, EmpId, EmpCode FROM wf\.GiveawayBudget/.test(text)) {
      return { recordset: [{ Region: 'ภาคกลาง', EmpId: '7034', EmpCode: 'E034' }] };
    }
    if (/SELECT \* FROM wf\.GiveawayBudget/.test(text)) {
      return { recordset: [{ SalesUserId: 34, Region: 'ภาคกลาง', Brand: 'รถเกษตร', ItemName: 'เสื้อยืดแขนยาว', GoodId: '20005', GoodCode: 'GW-1005', GoodName: 'เสื้อยืดแขนยาว รถเกษตร' }] };
    }
    if (/COL_LENGTH\('wf\.GiveawayWithdrawal', 'GoodId'\)/.test(text)) {
      return { recordset: [{ Len: 50 }] };
    }
    if (/INSERT INTO wf\.GiveawayWithdrawal/.test(text)) {
      inserted.push({ goodId: inputs.gid?.value, qty: inputs.qy?.value, brand: inputs.br?.value, item: inputs.it?.value });
      return { recordset: [], rowsAffected: [1] };
    }
    return { recordset: [] };
  };

  await deductGiveawayWithdrawalsAtConfirm({
    confirmationQuery,
    lines: [
      { GoodId: '10001', GoodCode: 'BAG-1000', GoodName: 'กระสอบเปล่า (แถม)', QtyTon: 0, QtyBag: 25, IsGiveaway: 1 },
      { GoodId: '20005', GoodCode: 'GW-1005', GoodName: 'เสื้อยืดแขนยาว รถเกษตร', QtyTon: 0, QtyBag: 3, IsGiveaway: 1 },
    ],
    so: { Id: 99, WfRef: 'I69-00099', CustId: '1078', SalesUserId: 34 },
    req: { user: { sub: 34 } },
    newSoid: 99001,
  });

  assert.equal(inserted.length, 1, 'only GoodGroupID=1005 giveaway deducts wf.GiveawayWithdrawal; GoodGroupID=1000 bag is skipped');
  assert.equal(inserted[0].goodId, '20005');
  assert.equal(inserted[0].qty, 3);
});
