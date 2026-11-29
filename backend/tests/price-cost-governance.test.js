'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let testUser = { sub: 1, role: 'ADMIN' };
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
    requireAuth: (req, _res, next) => { req.user = testUser; next(); },
    requireRole: () => (_req, _res, next) => next(),
    requireCapability: () => (_req, _res, next) => next(),
  },
};

let settingsMap;
let appUsers;
let orgPositions;
let priceBooks;
let priceBookLines;
let priceAudits;
let costBooks;
let costBookLines;
let costAudits;
let winSpeedSets;
let winSpeedLines;
let syncHeaderCalls;
let nextPbId;
let nextCbId;

const db = h.installDbStub(({ kind, text, inputs }) => {
  if (/COL_LENGTH\('wf\.PriceBook',\s*'SourceSetPriceIds'\)/.test(text)) {
    return [{ HasPb: 1, HasLine: 1, HasSp: 1, HasSpProc: 1 }];
  }
  if (/COL_LENGTH\('wf\.PriceBook',\s*'SubmittedBy'\)/.test(text) || /COL_LENGTH\('wf\.CostBook',\s*'SubmittedBy'\)/.test(text)) {
    return [{ HasSub: 1 }];
  }
  if (/FROM wf\.SystemSetting\s+WHERE SettingKey = @k/.test(text)) {
    return settingsMap.has(inputs.k) ? [{ SettingValue: settingsMap.get(inputs.k) }] : [];
  }
  if (/FROM wf\.SystemSetting/.test(text)) {
    return [...settingsMap.entries()].map(([SettingKey, SettingValue]) => ({ SettingKey, SettingValue }));
  }
  if (/FROM wf\.OrgPosition\b/i.test(text)) {
    return orgPositions;
  }
  if (/FROM wf\.AppUser u/i.test(text)) {
    return appUsers;
  }
  if (/FROM wf\.PriceBook\s+ORDER BY Id ASC/i.test(text)) {
    return [];
  }
  if (/FROM wf\.PriceBook b\b/i.test(text)) {
    return priceBooks.map(b => ({
      ...b,
      LineCount: priceBookLines.filter(l => l.PriceBookId === b.Id).length,
      CreatedByName: 'Maker',
      SubmittedByName: b.SubmittedBy ? 'Maker' : null,
      ApprovedByName: b.ApprovedBy ? 'Approver' : null,
      ActivatedByName: b.ActivatedBy ? 'Approver' : null,
    }));
  }
  if (/FROM dbo\.EMSetPriceHD hd/i.test(text)) {
    const start = inputs.globalStartDate || '2026-01-01';
    return winSpeedSets.filter(s => s.DocuDate >= start);
  }
  if (/FROM dbo\.EMSetPriceDT dt/i.test(text)) {
    return winSpeedLines;
  }
  if (/FROM wf\.PriceBook WITH \(UPDLOCK,\s*HOLDLOCK\)\s+WHERE Status = 'ACTIVE'/i.test(text)) {
    return priceBooks
      .filter(b => b.Status === 'ACTIVE' && b.Id !== inputs.exId && b.EffectiveFrom <= inputs.to && b.EffectiveTo >= inputs.from)
      .map(b => ({ ...b, StartDate: b.EffectiveFrom, EndDate: b.EffectiveTo }));
  }
  if (/FROM wf\.PriceBook WITH \(UPDLOCK,HOLDLOCK\) WHERE Id=@id/i.test(text) || /FROM wf\.PriceBook WITH \(UPDLOCK, HOLDLOCK\) WHERE Id=@id/i.test(text)) {
    const b = priceBooks.find(x => x.Id === inputs.id);
    return b ? [{ ...b }] : [];
  }
  if (/FROM wf\.PriceBook WHERE Id = @id/i.test(text)) {
    const b = priceBooks.find(x => x.Id === inputs.id);
    return b ? [{ ...b }] : [];
  }
  if (/SELECT GoodId, GoodCode, GoodName, Price, LineStatus\s+FROM wf\.PriceBookLine/i.test(text)
    || /SELECT GoodId, GoodName, Price, LineStatus FROM wf\.PriceBookLine/i.test(text)
    || /FROM wf\.PriceBookLine\s+WHERE PriceBookId = @id/i.test(text)) {
    return priceBookLines.filter(l => l.PriceBookId === inputs.id);
  }
  if (/SELECT Top 1 Id\s+FROM wf\.PriceBook/i.test(text)) {
    const active = priceBooks.find(b => b.Status === 'ACTIVE');
    return active ? [{ Id: active.Id }] : [];
  }
  if (/FROM wf\.PriceBookLine\s+WHERE PriceBookId = @src/i.test(text)) {
    return priceBookLines.filter(l => l.PriceBookId === inputs.src);
  }
  if (/INSERT INTO wf\.PriceBook \(Name/i.test(text)) {
    assert.equal(kind, 'tx');
    const row = {
      Id: nextPbId++,
      Name: inputs.n,
      EffectiveMonth: inputs.m,
      EffectiveFrom: inputs.ef,
      EffectiveTo: inputs.et,
      Status: inputs.st,
      Note: inputs.note,
      CreatedBy: inputs.u,
      SubmittedBy: null,
      ApprovedBy: inputs.appBy,
      ActivatedBy: inputs.actBy,
      SourceSetPriceIds: null,
    };
    priceBooks.push(row);
    return [{ Id: row.Id }];
  }
  if (/INSERT INTO wf\.PriceBookLine/i.test(text)) {
    priceBookLines.push({
      Id: priceBookLines.length + 1,
      PriceBookId: inputs.newId || inputs.b,
      GoodId: inputs.g,
      GoodName: inputs.gn || 'Urea',
      Price: inputs.p,
      LineStatus: inputs.ls || 'ACTIVE',
    });
    return { rowsAffected: [1] };
  }
  if (/UPDATE wf\.PriceBook\s+SET EffectiveFrom/i.test(text)) {
    const b = priceBooks.find(x => x.Id === inputs.oldId);
    if (b) b.EffectiveTo = inputs.prevDay;
    return { rowsAffected: [1] };
  }
  if (/UPDATE wf\.PriceBook\s+SET Status = 'ARCHIVED'/i.test(text)) {
    const b = priceBooks.find(x => x.Id === inputs.oldId);
    if (b) b.Status = 'ARCHIVED';
    return { rowsAffected: [1] };
  }
  if (/UPDATE wf\.PriceBook SET Status='PENDING_APPROVAL'/i.test(text)) {
    const b = priceBooks.find(x => x.Id === inputs.id);
    if (b) { b.Status = 'PENDING_APPROVAL'; b.SubmittedBy = inputs.uid; }
    return { rowsAffected: [1] };
  }
  if (/UPDATE wf\.PriceBook SET Status='DRAFT'/i.test(text)) {
    const b = priceBooks.find(x => x.Id === inputs.id);
    if (b) b.Status = 'DRAFT';
    return { rowsAffected: [1] };
  }
  if (/UPDATE wf\.PriceBook SET Status=@s/i.test(text)) {
    const b = priceBooks.find(x => x.Id === inputs.id);
    if (b) {
      b.Status = inputs.s;
      if (inputs.s === 'ACTIVE') {
        b.ActivatedBy = inputs.uid;
        if (!b.ApprovedBy) b.ApprovedBy = inputs.uid;
      }
    }
    return { rowsAffected: [1] };
  }
  if (/UPDATE wf\.PriceBook\s+SET WinSpeedSyncAt/i.test(text)) return { rowsAffected: [1] };
  if (/UPDATE wf\.PriceBookLine/i.test(text)) return { rowsAffected: [1] };
  if (/INSERT INTO wf\.PriceBookAudit/i.test(text)) {
    priceAudits.push({ ...inputs });
    return { rowsAffected: [1] };
  }
  if (/FROM wf\.CostBook c/i.test(text)) {
    return costBooks.map(c => ({
      ...c,
      LineCount: costBookLines.filter(l => l.CostBookId === c.Id).length,
      PricedCount: costBookLines.filter(l => l.CostBookId === c.Id && l.CostPrice > 0).length,
    }));
  }
  if (/SELECT Id, Status, EffectiveMonth FROM wf\.CostBook/i.test(text)) {
    const c = costBooks.find(x => x.Id === inputs.id);
    return c ? [{ ...c }] : [];
  }
  if (/COUNT\(\*\) AS cnt FROM wf\.CostBookLine/i.test(text)) {
    const cnt = costBookLines.filter(l => l.CostBookId === inputs.id && l.CostPrice > 0).length;
    return [{ cnt }];
  }
  if (/SELECT Id FROM wf\.CostBook WITH/i.test(text)) {
    return costBooks.filter(c => c.Status === 'ACTIVE' && c.EffectiveMonth === inputs.em && c.Id !== inputs.id).map(c => ({ Id: c.Id }));
  }
  if (/UPDATE wf\.CostBook SET Status = 'PENDING_APPROVAL'/i.test(text)) {
    const c = costBooks.find(x => x.Id === inputs.id);
    if (c) { c.Status = 'PENDING_APPROVAL'; c.SubmittedBy = inputs.uid; }
    return { rowsAffected: [1] };
  }
  if (/UPDATE wf\.CostBook SET Status = 'DRAFT'/i.test(text)) {
    const c = costBooks.find(x => x.Id === inputs.id);
    if (c) c.Status = 'DRAFT';
    return { rowsAffected: [1] };
  }
  if (/UPDATE wf\.CostBook SET Status = 'ARCHIVED'/i.test(text)) {
    const c = costBooks.find(x => x.Id === inputs.oldId);
    if (c) c.Status = 'ARCHIVED';
    return { rowsAffected: [1] };
  }
  if (/UPDATE wf\.CostBook SET Status = @s/i.test(text)) {
    const c = costBooks.find(x => x.Id === inputs.id);
    if (c) c.Status = inputs.s;
    return { rowsAffected: [1] };
  }
  if (/INSERT INTO wf\.CostBook \(Name/i.test(text)) {
    const row = { Id: nextCbId++, Name: inputs.n, EffectiveMonth: inputs.m, EffectiveFrom: inputs.ef, EffectiveTo: inputs.et, Status: 'DRAFT', CreatedBy: inputs.u };
    costBooks.push(row);
    return [{ Id: row.Id }];
  }
  if (/INSERT INTO wf\.CostBookAudit/i.test(text)) {
    costAudits.push({ ...inputs });
    return { rowsAffected: [1] };
  }
  if (/INSERT INTO wf\.ChangeEvent/i.test(text)) return { rowsAffected: [1] };
  return [];
});

db.stub.wfTransaction = async fn => {
  const tx = {
    request() {
      const params = {};
      return {
        input(name, _type, value) { params[name] = value; return this; },
        output(name, _type, value) { params[name] = value; return this; },
        async query(text) { return db.tx.request().query(text, params); },
        async execute(proc) {
          if (/SyncHeaderDates/i.test(proc)) {
            syncHeaderCalls.push({ ...params });
            return { output: {} };
          }
          if (/UpsertWinSpeedLine/i.test(proc)) {
            return { output: { ListNo: 1 } };
          }
          if (/CreateWinSpeedSet|CreateWinSpeedHeader/i.test(proc)) {
            return { output: { NewSetPriceID: 3999, DocuNo: 'SPL6911-00099' } };
          }
          return { output: {} };
        },
      };
    },
  };
  // Use standard db.tx.request wiring so stub callback captures params cleanly
  const wrappedTx = {
    request() {
      const inputs = {};
      return {
        input(name, _type, value) { inputs[name] = value; return this; },
        output(name, _type, value) { inputs[name] = value; return this; },
        async query(text) {
          const req = db.tx.request();
          for (const [k, v] of Object.entries(inputs)) req.input(k, null, v);
          return req.query(text);
        },
        async execute(proc) {
          if (/SyncHeaderDates/i.test(proc)) {
            syncHeaderCalls.push({ ...inputs });
            return { output: {} };
          }
          if (/UpsertWinSpeedLine/i.test(proc)) return { output: { ListNo: 1 } };
          if (/CreateWinSpeedSet|CreateWinSpeedHeader/i.test(proc)) return { output: { NewSetPriceID: 3999, DocuNo: 'SPL6911-00099' } };
          return { output: {} };
        },
      };
    },
  };
  return fn(wrappedTx);
};

// Stub cost-authority & policy cache clear cleanly
const costAuthPath = require.resolve('../services/cost-authority');
const realCostAuth = require(costAuthPath);
require.cache[costAuthPath].exports = {
  ...realCostAuth,
  assertPricesAboveCost: async () => ({ ok: true }),
};

const { clearSettingCache } = require('../services/policy-contract');
const { invalidateReconcileCache } = require('../services/pricebook-winspeed-sync');

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/pricebook', '../../routes/pricebook'],
    ['/api/costbook', '../../routes/costbook'],
  ]);
});
test.after(async () => app.close());

test.beforeEach(() => {
  clearSettingCache();
  invalidateReconcileCache();
  testUser = { sub: 1, role: 'ADMIN' };
  settingsMap = new Map([
    ['PRICING_MAKER_POSITION', 'EXEC-SALE'],
    ['PRICING_MAKER_ASSISTANT_USER_ID', '20'],
    ['PRICING_APPROVER_POSITION', 'EXEC-PUR'],
    ['PRICING_APPROVER_ASSISTANT_USER_ID', '30'],
    ['GLOBAL_DATA_START_DATE', '2026-01-01'],
  ]);
  orgPositions = [
    { PositionCode: 'EXEC-SALE', PositionName: 'กรรมการบริหาร ฝ่ายขายและการตลาด', Tier: 1, DefaultRole: 'C_LEVEL' },
    { PositionCode: 'EXEC-PUR', PositionName: 'กรรมการบริหาร จัดซื้อ/ต่างประเทศ', Tier: 1, DefaultRole: 'C_LEVEL' },
  ];
  appUsers = [
    { Id: 8, Username: 'exec-sale-test', DisplayName: 'Executive Sale', Role: 'C_LEVEL', PositionCode: 'EXEC-SALE', IsActive: 1 },
    { Id: 17, Username: 'exec-pur-test', DisplayName: 'Executive Pur', Role: 'C_LEVEL', PositionCode: 'EXEC-PUR', IsActive: 1 },
    { Id: 20, Username: 'maker-asst-test', DisplayName: 'Maker Assistant', Role: 'MANAGER', PositionCode: 'AMD-MKT', IsActive: 1 },
    { Id: 30, Username: 'approver-asst-test', DisplayName: 'Approver Assistant', Role: 'MANAGER', PositionCode: 'MGR-FIN', IsActive: 1 },
    { Id: 99, Username: 'mgr-test', DisplayName: 'Regular Manager', Role: 'MANAGER', PositionCode: 'MGR-ACC', IsActive: 1 },
  ];
  priceBooks = [
    {
      Id: 1,
      Name: 'รอบปัจจุบัน พ.ย. 69',
      EffectiveMonth: '2026-11',
      EffectiveFrom: '2026-11-01',
      EffectiveTo: '2026-11-30',
      Status: 'ACTIVE',
      SourceSetPriceIds: '3000',
      CreatedBy: 8,
      ApprovedBy: 17,
      ActivatedBy: 17,
    },
    {
      Id: 2,
      Name: 'รอบใหม่กลางเดือน พ.ย.',
      EffectiveMonth: '2026-11',
      EffectiveFrom: '2026-11-16',
      EffectiveTo: '2026-11-30',
      Status: 'DRAFT',
      SourceSetPriceIds: null,
      CreatedBy: 8,
      ApprovedBy: null,
      ActivatedBy: null,
    },
  ];
  priceBookLines = [
    { Id: 101, PriceBookId: 1, GoodId: '501', GoodCode: 'F1', GoodName: '46-0-0', Price: 14000, LineStatus: 'ACTIVE' },
    { Id: 201, PriceBookId: 2, GoodId: '501', GoodCode: 'F1', GoodName: '46-0-0', Price: 14500, LineStatus: 'ACTIVE' },
  ];
  priceAudits = [];
  costBooks = [
    { Id: 1, Name: 'ต้นทุน พ.ย. 69 (ใช้งาน)', EffectiveMonth: '2026-11', EffectiveFrom: '2026-11-01', EffectiveTo: '2026-11-30', Status: 'ACTIVE' },
    { Id: 2, Name: 'ต้นทุนรอบถัดไป', EffectiveMonth: '2026-12', EffectiveFrom: '2026-12-01', EffectiveTo: '2026-12-31', Status: 'DRAFT' },
  ];
  costBookLines = [
    { Id: 1, CostBookId: 1, GoodId: '501', CostPrice: 11000 },
    { Id: 2, CostBookId: 2, GoodId: '501', CostPrice: 11200 },
  ];
  costAudits = [];
  winSpeedSets = [
    { SetPriceID: 3000, DocuNo: 'SPL6911-00001', DocuDate: '2026-11-01', BeginDate: '2026-11-01', EndDate: '2026-11-30', Remark1: 'Current' },
    { SetPriceID: 2010, DocuNo: 'SPL6901-00001', DocuDate: '2026-01-10', BeginDate: '2026-01-10', EndDate: '2026-01-31', Remark1: 'Jan Go-Live' },
    { SetPriceID: 1999, DocuNo: 'SPL6812-00003', DocuDate: '2025-12-15', BeginDate: '2026-12-15', EndDate: '2026-12-16', Remark1: 'Pre-GoLive typo' },
  ];
  winSpeedLines = [
    { SetPriceID: 3000, ListID: 501 },
    { SetPriceID: 2010, ListID: 501 },
    { SetPriceID: 2010, ListID: 502 },
  ];
  syncHeaderCalls = [];
  nextPbId = 10;
  nextCbId = 10;
});

test('governance enforces Maker (EXEC-SALE + assistant) vs Approver (EXEC-PUR + assistant) and ADMIN override', async () => {
  // Regular manager blocked from both make and approve
  testUser = { sub: 99, role: 'MANAGER' };
  let r = await app.call('POST', '/api/pricebook', { body: { name: 'X', effectiveFrom: '2026-12-01', effectiveTo: '2026-12-10', seedFromCurrent: false } });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'FORBIDDEN_PRICING_MAKER');

  r = await app.call('POST', '/api/pricebook/2/activate', { body: {} });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'FORBIDDEN_PRICING_APPROVER');

  // Maker (EXEC-SALE) can create DRAFT and submit, cannot self-activate or publish directly
  testUser = { sub: 8, role: 'C_LEVEL' };
  r = await app.call('POST', '/api/pricebook', { body: { name: 'Direct Active Attempt', effectiveFrom: '2026-12-01', effectiveTo: '2026-12-10', status: 'ACTIVE', seedFromCurrent: false } });
  assert.equal(r.status, 403);

  r = await app.call('POST', '/api/pricebook/2/submit', { body: {} });
  assert.equal(r.status, 200);
  assert.equal(priceBooks.find(b => b.Id === 2).Status, 'PENDING_APPROVAL');

  // While PENDING_APPROVAL, Maker cannot edit unless returned to DRAFT
  r = await app.call('POST', '/api/pricebook/2/lines', { body: { lines: [{ goodId: '501', price: 15000 }] } });
  assert.equal(r.status, 409);

  // Maker cannot activate own submission
  r = await app.call('POST', '/api/pricebook/2/activate', { body: {} });
  assert.equal(r.status, 403);

  // Approver Assistant (user 30) can reject back to DRAFT
  testUser = { sub: 30, role: 'MANAGER' };
  r = await app.call('POST', '/api/pricebook/2/reject', { body: { note: 'ปรับราคาอีก 100' } });
  assert.equal(r.status, 200);
  assert.equal(priceBooks.find(b => b.Id === 2).Status, 'DRAFT');

  // Maker Assistant (user 20) can re-submit DRAFT -> PENDING_APPROVAL
  testUser = { sub: 20, role: 'MANAGER' };
  r = await app.call('POST', '/api/pricebook/2/submit', { body: {} });
  assert.equal(r.status, 200);
  assert.equal(priceBooks.find(b => b.Id === 2).Status, 'PENDING_APPROVAL');

  // Approver (EXEC-PUR, user 17) activates book 2 mid-cycle -> clamps book 1 EffectiveTo to 2026-11-15 & syncs WinSpeed header!
  testUser = { sub: 17, role: 'C_LEVEL' };
  r = await app.call('POST', '/api/pricebook/2/activate', { body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(priceBooks.find(b => b.Id === 2).Status, 'ACTIVE');
  assert.equal(priceBooks.find(b => b.Id === 1).EffectiveTo, '2026-11-15');
  assert.ok(syncHeaderCalls.some(c => c.SetPriceID === 3000 && c.EndDate === '2026-11-15'));

  // ADMIN direct session can perform both maker and approver actions
  testUser = { sub: 1, role: 'ADMIN' };
  r = await app.call('POST', '/api/costbook/2/submit', { body: {} });
  assert.equal(r.status, 200);
  assert.equal(costBooks.find(c => c.Id === 2).Status, 'PENDING_APPROVAL');
  r = await app.call('POST', '/api/costbook/2/activate', { body: {} });
  assert.equal(r.status, 200);
  assert.equal(costBooks.find(c => c.Id === 2).Status, 'ACTIVE');
});

test('GET /api/pricebook?includeWinSpeedHistory=1 includes historical Go-Live sets, excludes pre-Go-Live typos, sorts newest-first, and highlights active', async () => {
  const r = await app.call('GET', '/api/pricebook?includeWinSpeedHistory=1');
  assert.equal(r.status, 200);
  const items = r.body;
  assert.ok(items.some(b => b.Id === 1 && b.IsCurrentActive === true), 'Current active book must be highlighted');
  const hist = items.find(b => b.Status === 'WINSPEED_HISTORY');
  assert.ok(hist, 'Historical Jan 2026 WinSpeed period should be surfaced');
  assert.equal(hist.LineCount, 2);
  assert.equal(hist.ReadOnly, true);
  assert.ok(!items.some(b => String(b.Name || '').includes('SPL6812-00003')), 'Pre-Go-Live 2025 DocuDate must be excluded');
  // Verify descending chronological order by EffectiveFrom
  for (let i = 1; i < items.length; i++) {
    assert.ok(String(items[i - 1].EffectiveFrom) >= String(items[i].EffectiveFrom), 'Must be sorted newest -> oldest');
  }
});
