'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { POLICY_DEFINITIONS } = require('../services/policy-contract');
const { syncWinSpeedGiveawayIssues } = require('../services/giveaway-ic-sync');
const { BASELINE_20261202, applyGiveawayBaseline20261202 } = require('../services/giveaway-baseline-20261202');

function makeFakeGiveawayDb({ icRows = [], budgets = [], withdrawals = [], emps = [], goods = [], dbName = 'dbwins_worldfert9_uat' } = {}) {
  let nextWdId = withdrawals.reduce((m, r) => Math.max(m, Number(r.Id || 0)), 0) + 1;
  let nextBudgetId = budgets.reduce((m, r) => Math.max(m, Number(r.Id || 0)), 0) + 1;
  const changeEvents = [];

  function extractParams(inputs) {
    const out = {};
    for (const [k, v] of Object.entries(inputs || {})) {
      out[k] = v && typeof v === 'object' && 'value' in v ? v.value : v;
    }
    return out;
  }

  async function runSql(sqlText, inputs = {}) {
    const p = extractParams(inputs);
    const s = String(sqlText);

    if (/SELECT\s+DB_NAME\(\)/i.test(s)) {
      return { recordset: [{ d: dbName }] };
    }
    if (/FROM\s+wf\.SystemSetting/i.test(s)) {
      return {
        recordset: [
          { SettingKey: 'GIVEAWAY_IC_SYNC_ENABLED', SettingValue: 'true' },
          { SettingKey: 'GIVEAWAY_IC_SYNC_CUTOFF_DATE', SettingValue: '2026-12-03' },
          { SettingKey: 'GIVEAWAY_IC_SYNC_CALENDAR_CUTOFF_DATE', SettingValue: '2026-11-30' },
        ],
      };
    }
    if (/FROM\s+dbo\.ICStockHD/i.test(s)) {
      const calCode = p.calCode || 'PM00015';
      const calCutoff = p.calCutoff || '2026-11-30';
      const cutoff = p.cutoff || '2026-12-03';
      const filtered = icRows.filter(r => {
        if (r.GoodCode === calCode) return r.DocuDate >= calCutoff;
        return r.DocuDate >= cutoff;
      });
      return { recordset: filtered };
    }
    if (/FROM\s+wf\.GiveawayBudget/i.test(s) && /SELECT\s+TOP\s+1\s+Region/i.test(s)) {
      const match = budgets.find(b => Number(b.SalesUserId) === Number(p.su) && Number(b.PeriodYear) === Number(p.y));
      return { recordset: match ? [{ Region: match.Region }] : [] };
    }
    if (/FROM\s+wf\.UserSaleArea/i.test(s)) {
      return { recordset: [] };
    }
    if (/FROM\s+wf\.GiveawayItemMapping/i.test(s)) {
      return { recordset: [] };
    }
    if (/FROM\s+wf\.GiveawayWithdrawal/i.test(s) && /Source\s*=\s*'WINSPEED_IC'/i.test(s) && /SELECT\s+TOP\s+1/i.test(s)) {
      const hit = withdrawals.find(
        w => w.Source === 'WINSPEED_IC' && Number(w.WinSpeedDocuId) === Number(p.docuId) && Number(w.WinSpeedListNo) === Number(p.listNo)
      );
      return { recordset: hit ? [hit] : [] };
    }
    if (/FROM\s+wf\.GiveawayWithdrawal/i.test(s) && /Source\s*=\s*'APP'/i.test(s) && /SELECT\s+TOP\s+1/i.test(s)) {
      const hit = withdrawals.find(w => {
        if (w.Source !== 'APP') return false;
        if ((w.ReconciledStatus || 'UNMATCHED') !== 'UNMATCHED') return false;
        if (Number(w.Qty) !== Number(p.qty)) return false;
        const empMatch = (p.su != null && Number(w.SalesUserId) === Number(p.su))
          || (p.ec && String(w.EmpCode || '').toUpperCase() === String(p.ec).toUpperCase());
        if (!empMatch) return false;
        if (String(w.GoodId) !== String(p.gid)) return false;
        const d1 = new Date(w.IssueDate || w.CreatedAt).getTime();
        const d2 = new Date(p.docuDate).getTime();
        const diffDays = Math.abs(d1 - d2) / 86400000;
        return diffDays <= Number(p.windowDays || 14);
      });
      return { recordset: hit ? [{ Id: hit.Id, SoId: hit.SoId, Note: hit.Note }] : [] };
    }
    if (/INSERT\s+INTO\s+wf\.GiveawayWithdrawal/i.test(s)) {
      const id = nextWdId++;
      withdrawals.push({
        Id: id,
        SalesUserId: p.su,
        EmpId: p.ei,
        EmpCode: p.ec,
        Region: p.rg,
        PeriodYear: p.y,
        IssueMonth: p.mo,
        IssueDate: p.idt,
        Brand: p.br,
        ItemName: p.it,
        GoodId: p.gid,
        GoodCode: p.gc,
        GoodName: p.gn,
        Qty: Number(p.qy),
        Source: 'WINSPEED_IC',
        WinSpeedDocuId: p.docuId,
        WinSpeedDocuNo: p.docuNo,
        WinSpeedDocuType: p.docuType,
        WinSpeedListNo: p.listNo,
        ReconciledStatus: 'UNMATCHED',
        MatchedWithdrawalId: null,
        Note: p.nt,
      });
      return { recordset: [{ Id: id }], rowsAffected: [1] };
    }
    if (/UPDATE\s+wf\.GiveawayWithdrawal/i.test(s) && /CANCELLED_IN_WS/i.test(s)) {
      const row = withdrawals.find(w => Number(w.Id) === Number(p.id));
      if (row) row.ReconciledStatus = 'CANCELLED_IN_WS';
      return { rowsAffected: [row ? 1 : 0] };
    }
    if (/UPDATE\s+wf\.GiveawayWithdrawal/i.test(s) && /SET\s+ReconciledStatus\s*=\s*N'UNMATCHED'/i.test(s)) {
      const row = withdrawals.find(w => Number(w.Id) === Number(p.mid) && w.Source === 'APP' && w.ReconciledStatus === 'SETTLED');
      if (row) { row.ReconciledStatus = 'UNMATCHED'; row.MatchedWithdrawalId = null; }
      return { rowsAffected: [row ? 1 : 0] };
    }
    if (/UPDATE\s+wf\.GiveawayWithdrawal/i.test(s) && /SET\s+ReconciledStatus\s*=\s*N'SETTLED'/i.test(s)) {
      const row = withdrawals.find(w => Number(w.Id) === Number(p.appId));
      if (row) { row.ReconciledStatus = 'SETTLED'; row.MatchedWithdrawalId = p.wsId; }
      return { rowsAffected: [row ? 1 : 0] };
    }
    if (/UPDATE\s+wf\.GiveawayWithdrawal/i.test(s) && /SET\s+ReconciledStatus\s*=\s*N'MATCHED_APP'/i.test(s)) {
      const row = withdrawals.find(w => Number(w.Id) === Number(p.wsId));
      if (row) { row.ReconciledStatus = 'MATCHED_APP'; row.MatchedWithdrawalId = p.appId; }
      return { rowsAffected: [row ? 1 : 0] };
    }
    if (/UPDATE\s+wf\.GiveawayWithdrawal/i.test(s) && /SET\s+Qty\s*=/i.test(s)) {
      const row = withdrawals.find(w => Number(w.Id) === Number(p.id));
      if (row) { row.Qty = Number(p.qty); row.ReconciledStatus = p.status; }
      return { rowsAffected: [row ? 1 : 0] };
    }
    // Baseline mocks
    if (/FROM\s+dbo\.EMEmp/i.test(s)) {
      return { recordset: emps };
    }
    if (/FROM\s+dbo\.EMGood/i.test(s)) {
      return { recordset: goods };
    }
    if (/FROM\s+wf\.GiveawayBudget/i.test(s) && /ORDER BY Id ASC/i.test(s)) {
      return { recordset: budgets.filter(b => Number(b.SalesUserId) === Number(p.su) && Number(b.PeriodYear) === Number(p.y)) };
    }
    if (/UPDATE\s+wf\.GiveawayBudget/i.test(s)) {
      const row = budgets.find(b => Number(b.Id) === Number(p.id));
      if (row) row.BudgetQty = /BudgetQty\s*=\s*0/i.test(s) ? 0 : Number(p.qty);
      return { rowsAffected: [row ? 1 : 0] };
    }
    if (/INSERT\s+INTO\s+wf\.GiveawayBudget/i.test(s)) {
      const id = nextBudgetId++;
      budgets.push({
        Id: id,
        SalesUserId: p.su,
        EmpId: p.ei,
        EmpCode: p.ec,
        Region: p.rg,
        RegionCode: p.rc,
        PeriodYear: p.y,
        Brand: p.br,
        ItemName: p.it,
        GoodId: p.gid,
        GoodCode: p.gc,
        GoodName: p.gn,
        BudgetQty: Number(p.qty),
      });
      return { recordset: [{ Id: id }], rowsAffected: [1] };
    }
    return { recordset: [], rowsAffected: [0] };
  }

  const fakeTx = {
    request() {
      const inputs = {};
      return {
        input(k, type, value) { inputs[k] = { type, value }; return this; },
        query(sqlText) { return runSql(sqlText, inputs); },
      };
    },
  };

  return {
    changeEvents,
    withdrawals,
    budgets,
    deps: {
      wfQuery: runSql,
      wfTransaction: async (fn) => fn(fakeTx),
      assertPrimaryDatabase: async () => {},
      logChangeEvent: async (_tx, evt) => { changeEvents.push(evt); },
    },
  };
}

test('POLICY_DEFINITIONS includes GIVEAWAY_IC_SYNC_* keys', () => {
  assert.equal(POLICY_DEFINITIONS.GIVEAWAY_IC_SYNC_ENABLED.default, 'true');
  assert.equal(POLICY_DEFINITIONS.GIVEAWAY_IC_SYNC_CUTOFF_DATE.default, '2026-12-03');
  assert.equal(POLICY_DEFINITIONS.GIVEAWAY_IC_SYNC_CALENDAR_CUTOFF_DATE.default, '2026-11-30');
});

test('syncWinSpeedGiveawayIssues applies split cutoffs and is idempotent on re-run', async () => {
  const db = makeFakeGiveawayDb({
    budgets: [{ Id: 1, SalesUserId: 43, EmpCode: 'EMP-00042', Region: 'ภาคอีสานล่าง', PeriodYear: 2569 }],
    icRows: [
      { DocuID: 1, DocuType: 703, DocuNo: 'SP6912-001', DocuDate: '2026-12-01', CancelFlag: 'N', DocuStatus: 'N', ListNo: 1, GoodID: 31024, GoodCode: 'BG00011', GoodName: 'กระเป๋า สูตร 15-5-20 ตรารถเกษตร', Qty: 100, SaveEmpID: 7004, EmpCode: 'EMP-00042', SalesUserId: 43, PositionCode: 'SALE-ISAN-L' },
      { DocuID: 2, DocuType: 703, DocuNo: 'SP6912-010', DocuDate: '2026-11-30', CancelFlag: 'N', DocuStatus: 'N', ListNo: 1, GoodID: 31089, GoodCode: 'PM00015', GoodName: 'ปฏิทิน World Fert ประจำปี', Qty: 200, SaveEmpID: 7004, EmpCode: 'EMP-00042', SalesUserId: 43, PositionCode: 'SALE-ISAN-L' },
      { DocuID: 3, DocuType: 703, DocuNo: 'SP6912-044', DocuDate: '2026-12-07', CancelFlag: 'N', DocuStatus: 'N', ListNo: 1, GoodID: 31038, GoodCode: 'BG00025', GoodName: 'กระเป๋า สูตร 20-5-5 ตรารถเกษตร', Qty: 100, SaveEmpID: 7004, EmpCode: 'EMP-00042', SalesUserId: 43, PositionCode: 'SALE-ISAN-L' },
    ],
  });

  const first = await syncWinSpeedGiveawayIssues({ force: true, deps: db.deps });
  assert.equal(first.inserted, 2); // SP6912-001 skipped (before 2026-12-03), PM00015 included (2026-11-30)
  assert.equal(first.settledApp, 0);

  const second = await syncWinSpeedGiveawayIssues({ force: true, deps: db.deps });
  assert.equal(second.inserted, 0);
  assert.equal(second.skippedRows, 2);
});

test('syncWinSpeedGiveawayIssues auto-settles matching APP row (Reconciled Hybrid) and ignores unrelated voucher 8 days earlier', async () => {
  const db = makeFakeGiveawayDb({
    budgets: [{ Id: 38, SalesUserId: 43, EmpCode: 'EMP-00042', Region: 'ภาคอีสานล่าง', PeriodYear: 2569 }],
    withdrawals: [
      { Id: 58, Source: 'APP', SalesUserId: 43, EmpCode: 'EMP-00042', Region: 'ภาคอีสานล่าง', PeriodYear: 2569, GoodId: '31038', Qty: 100, IssueDate: '2026-12-15', CreatedAt: '2026-12-15T07:46:16Z', ReconciledStatus: 'UNMATCHED' },
    ],
    icRows: [
      { DocuID: 46079, DocuType: 703, DocuNo: 'SP6912-044', DocuDate: '2026-12-07', CancelFlag: 'N', DocuStatus: 'N', ListNo: 1, GoodID: 31038, GoodCode: 'BG00025', GoodName: 'กระเป๋า สูตร 20-5-5 ตรารถเกษตร', Qty: 100, SaveEmpID: 7004, EmpCode: 'EMP-00042', SalesUserId: 43, PositionCode: 'SALE-ISAN-L' },
      { DocuID: 46106, DocuType: 703, DocuNo: 'SP6912-071', DocuDate: '2026-12-15', CancelFlag: 'N', DocuStatus: 'N', ListNo: 1, GoodID: 31038, GoodCode: 'BG00025', GoodName: 'กระเป๋า สูตร 20-5-5 ตรารถเกษตร', Qty: 100, SaveEmpID: 7004, EmpCode: 'EMP-00042', SalesUserId: 43, PositionCode: 'SALE-ISAN-L' },
    ],
  });

  const res = await syncWinSpeedGiveawayIssues({ force: true, deps: db.deps });
  assert.equal(res.inserted, 2);
  assert.equal(res.settledApp, 1);

  const appRow = db.withdrawals.find(w => w.Id === 58);
  const ws044 = db.withdrawals.find(w => w.WinSpeedDocuNo === 'SP6912-044');
  const ws071 = db.withdrawals.find(w => w.WinSpeedDocuNo === 'SP6912-071');
  assert.equal(ws044.ReconciledStatus, 'UNMATCHED');
  assert.equal(ws044.MatchedWithdrawalId, null);
  assert.equal(appRow.ReconciledStatus, 'SETTLED');
  assert.equal(appRow.MatchedWithdrawalId, ws071.Id);
  assert.equal(ws071.ReconciledStatus, 'MATCHED_APP');
  assert.equal(ws071.MatchedWithdrawalId, 58);

  const activeNet = db.withdrawals
    .filter(w => !['SETTLED', 'CANCELLED_IN_WS'].includes(w.ReconciledStatus || ''))
    .reduce((s, w) => s + Number(w.Qty), 0);
  assert.equal(activeNet, 200);
});

test('syncWinSpeedGiveawayIssues handles 704 return (negative qty) and CancelFlag=Y reversal', async () => {
  const icRows = [
    { DocuID: 500, DocuType: 703, DocuNo: 'SP6912-090', DocuDate: '2026-12-18', CancelFlag: 'N', DocuStatus: 'N', ListNo: 1, GoodID: 31038, GoodCode: 'BG00025', GoodName: 'กระเป๋า สูตร 20-5-5 ตรารถเกษตร', Qty: 50, SaveEmpID: 7004, EmpCode: 'EMP-00042', SalesUserId: 43, PositionCode: 'SALE-ISAN-L' },
    { DocuID: 501, DocuType: 704, DocuNo: 'SR6912-001', DocuDate: '2026-12-19', CancelFlag: 'N', DocuStatus: 'N', ListNo: 1, GoodID: 31038, GoodCode: 'BG00025', GoodName: 'กระเป๋า สูตร 20-5-5 ตรารถเกษตร', Qty: 20, SaveEmpID: 7004, EmpCode: 'EMP-00042', SalesUserId: 43, PositionCode: 'SALE-ISAN-L' },
  ];
  const db = makeFakeGiveawayDb({
    budgets: [{ Id: 38, SalesUserId: 43, EmpCode: 'EMP-00042', Region: 'ภาคอีสานล่าง', PeriodYear: 2569 }],
    withdrawals: [
      { Id: 99, Source: 'APP', SalesUserId: 43, EmpCode: 'EMP-00042', Region: 'ภาคอีสานล่าง', PeriodYear: 2569, GoodId: '31038', Qty: 50, IssueDate: '2026-12-18', CreatedAt: '2026-12-18T03:00:00Z', ReconciledStatus: 'UNMATCHED' },
    ],
    icRows,
  });

  const r1 = await syncWinSpeedGiveawayIssues({ force: true, deps: db.deps });
  assert.equal(r1.inserted, 2);
  assert.equal(r1.settledApp, 1);
  const retRow = db.withdrawals.find(w => w.WinSpeedDocuType === 704);
  assert.equal(retRow.Qty, -20);

  // Now cancel the 703 in WinSpeed
  icRows[0].CancelFlag = 'Y';
  const r2 = await syncWinSpeedGiveawayIssues({ force: true, deps: db.deps });
  assert.equal(r2.cancelled, 1);
  const issueRow = db.withdrawals.find(w => w.WinSpeedDocuType === 703);
  const appRow = db.withdrawals.find(w => w.Id === 99);
  assert.equal(issueRow.ReconciledStatus, 'CANCELLED_IN_WS');
  assert.equal(appRow.ReconciledStatus, 'UNMATCHED');
  assert.equal(appRow.MatchedWithdrawalId, null);
});

test('syncWinSpeedGiveawayIssues isolates extra non-10-region employee withdrawals by SalesUserId', async () => {
  const db = makeFakeGiveawayDb({
    budgets: [{ Id: 1, SalesUserId: 35, EmpCode: 'EMP-00035', Region: 'ภาคเหนือ', PeriodYear: 2569 }],
    icRows: [
      { DocuID: 600, DocuType: 703, DocuNo: 'SP6912-039', DocuDate: '2026-12-04', CancelFlag: 'N', DocuStatus: 'N', ListNo: 1, GoodID: 31075, GoodCode: 'PM00001', GoodName: 'เสื้อยืดแขนยาวมีปก คละสี ตรารถเกษตร', Qty: 200, SaveEmpID: 9004, EmpCode: 'EMP-00058', SalesUserId: 60, PositionCode: 'PROMO-STAFF' },
    ],
  });

  const res = await syncWinSpeedGiveawayIssues({ force: true, deps: db.deps });
  assert.equal(res.inserted, 1);
  const row = db.withdrawals[0];
  assert.equal(row.SalesUserId, 60);
  assert.equal(row.EmpCode, 'EMP-00058');
  assert.notEqual(row.Region, 'ภาคเหนือ');
});

test('applyGiveawayBaseline20261202 upserts without deleting IDs and sets South BG00011 = 1314', async () => {
  const allCodes = Array.from(new Set(BASELINE_20261202.flatMap(r => Object.keys(r.items))));
  const goods = allCodes.map((c, idx) => ({ GoodID: 31000 + idx, GoodCode: c, GoodName: `Item ${c}` }));
  const emps = BASELINE_20261202.map((r, idx) => ({ EmpID: 1000 + idx, EmpCode: r.empCode, SalesUserId: 10 + idx }));
  const southSpec = BASELINE_20261202.find(r => r.empCode === 'EMP-00037');
  const southEmp = emps[BASELINE_20261202.indexOf(southSpec)];
  const bg00011 = goods.find(g => g.GoodCode === 'BG00011');
  const budgets = [
    { Id: 777, SalesUserId: southEmp.SalesUserId, EmpCode: 'EMP-00037', Region: 'ภาคใต้', RegionCode: '05', PeriodYear: 2569, GoodId: String(bg00011.GoodID), GoodCode: 'BG00011', BudgetQty: 3000 },
    { Id: 888, SalesUserId: southEmp.SalesUserId, EmpCode: 'EMP-00037', Region: 'ภาคใต้', RegionCode: '05', PeriodYear: 2569, GoodId: '99999', GoodCode: 'BG99999', BudgetQty: 500 },
  ];

  const db = makeFakeGiveawayDb({ emps, goods, budgets });
  const dry = await applyGiveawayBaseline20261202({ dryRun: true, runSyncAfter: false, deps: db.deps });
  assert.equal(dry.dryRun, true);
  assert.equal(db.budgets.find(b => b.Id === 777).BudgetQty, 3000); // untouched in dry-run

  const app = await applyGiveawayBaseline20261202({ dryRun: false, runSyncAfter: false, deps: db.deps });
  assert.equal(app.dryRun, false);
  assert.equal(db.budgets.find(b => b.Id === 777).BudgetQty, 1314); // updated in place
  assert.equal(db.budgets.find(b => b.Id === 888).BudgetQty, 0);    // zeroed, NOT deleted
  assert.ok(db.budgets.find(b => b.Id === 888));
  assert.ok(db.changeEvents.some(e => e.reasonCode === 'GIVEAWAY_BASELINE_20261202'));
});
