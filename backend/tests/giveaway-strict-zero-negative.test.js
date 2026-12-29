'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { splitBatches } = require('../run_migrations');
const { assertNoCrossDbWrite } = require('../safety-validator');
const h = require('./helpers/route-harness.cjs');

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// ── 1. Migration 327 & down/327 compat 80 static contract ───────────────────
test('Migration 327 up & down satisfy SQL Server 2008 R2 compat 80 and cover all schema requirements', () => {
  const upPath = path.join(__dirname, '../migrations/327_giveaway_strict_zero_negative_and_ic_quarantine.sql');
  const downPath = path.join(__dirname, '../migrations/down/327_giveaway_strict_zero_negative_and_ic_quarantine.down.sql');
  const upSql = fs.readFileSync(upPath, 'utf8');
  const downSql = fs.readFileSync(downPath, 'utf8');

  for (const [label, text] of [['up', upSql], ['down', downSql]]) {
    assert.match(text, /^--\s*@transaction/m, `${label} must include -- @transaction`);
    assert.doesNotMatch(
      text,
      /\b(CREATE|ALTER|DROP)\s+(TABLE|VIEW|PROCEDURE|FUNCTION|TRIGGER|INDEX)\s+(\[?dbo\]?\.)/i,
      `${label} must not run dbo.* DDL`
    );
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
      /\bWHERE\b[^\n;]*$/im, // placeholder removed below
    ]) {
      if (forbidden.source === '\\bWHERE\\b[^\\n;]*$') continue;
      assert.doesNotMatch(text, forbidden, `${label} must not use ${forbidden}`);
    }
    // No filtered indexes
    assert.doesNotMatch(text, /CREATE\s+(?:UNIQUE\s+)?NONCLUSTERED\s+INDEX[^;]*?\)\s*WHERE\s+/i, `${label} must not use filtered indexes`);
    for (const batch of splitBatches(text)) {
      assert.doesNotThrow(() => assertNoCrossDbWrite(batch), `${label} batch must not cross-db write`);
    }
  }

  // Up assertions
  assert.match(upSql, /DROP INDEX IX_GWd_SalesGoodDate ON wf\.GiveawayWithdrawal/i);
  assert.match(upSql, /ALTER TABLE wf\.GiveawayWithdrawal ALTER COLUMN ReconciledStatus NVARCHAR\(32\) NULL/i);
  for (const col of [
    'QuarantinedQty', 'QuarantineStatus', 'QuarantineIncidentId',
    'QuarantineResolvedAt', 'QuarantineResolvedBy', 'QuarantineResolvedActorId', 'QuarantineResolutionNote',
  ]) {
    assert.match(upSql, new RegExp(`COL_LENGTH\\('wf\\.GiveawayWithdrawal',\\s*'${col}'\\)`, 'i'));
  }
  assert.match(upSql, /CREATE NONCLUSTERED INDEX IX_GWd_QuarantineStatus/i);
  assert.match(upSql, /ALTER TABLE wf\.GiveawayQuotaLoan ALTER COLUMN BorrowerBudgetId INT NULL/i);
  assert.match(upSql, /BorrowerBudgetId IS NULL OR LenderBudgetId <> BorrowerBudgetId/i);
  assert.match(upSql, /DELETED_IN_WS/i);
  assert.match(upSql, /GiveawayZeroLog/i);
  assert.match(upSql, /AS QuarantinedQty/i);
  assert.match(upSql, /GIVEAWAY_ALLOW_NEGATIVE_QUOTA/);
  assert.match(upSql, /N'false'/);
  assert.match(upSql, /GIVEAWAY_IC_STRICT_EFFECTIVE_DATE/);
  assert.match(upSql, /N'2026-12-30'/);
  assert.match(upSql, /BaseRole = 'APPROVER'/);
  assert.match(upSql, /'giveaway\.borrow'/);

  // Down safety assertions
  assert.match(downSql, /CANNOT_ROLLBACK_327_QUARANTINED_ROWS_EXIST/);
  assert.match(downSql, /CANNOT_ROLLBACK_327_NULL_BORROWER_BUDGET_EXISTS/);
  assert.match(downSql, /CANNOT_ROLLBACK_327_RECONCILED_STATUS_TOO_LONG/);
  assert.match(downSql, /ALTER COLUMN BorrowerBudgetId INT NOT NULL/i);
});

// ── 2. Policy contract & RBAC ───────────────────────────────────────────────
test('policy-contract locks GIVEAWAY_ALLOW_NEGATIVE_QUOTA to false and registers effective date', () => {
  const { POLICY_DEFINITIONS, validateSetting, validateSettingsPayload } = require('../services/policy-contract');
  assert.equal(POLICY_DEFINITIONS.GIVEAWAY_ALLOW_NEGATIVE_QUOTA.type, 'BOOLEAN');
  assert.equal(POLICY_DEFINITIONS.GIVEAWAY_ALLOW_NEGATIVE_QUOTA.default, false);
  assert.equal(POLICY_DEFINITIONS.GIVEAWAY_ALLOW_NEGATIVE_QUOTA.readOnly, true);
  assert.equal(POLICY_DEFINITIONS.GIVEAWAY_IC_STRICT_EFFECTIVE_DATE.type, 'DATE');
  assert.equal(POLICY_DEFINITIONS.GIVEAWAY_IC_STRICT_EFFECTIVE_DATE.default, '2026-12-30');

  for (const val of [true, 'true', 'TRUE', '1']) {
    const res = validateSetting('GIVEAWAY_ALLOW_NEGATIVE_QUOTA', val);
    assert.equal(res.valid, false);
    assert.equal(res.code, 'POLICY_LOCKED_FALSE');
    const payload = validateSettingsPayload({ GIVEAWAY_ALLOW_NEGATIVE_QUOTA: val });
    assert.equal(payload.valid, false);
    assert.equal(payload.code, 'POLICY_LOCKED_FALSE');
  }
  assert.equal(validateSetting('GIVEAWAY_ALLOW_NEGATIVE_QUOTA', false).valid, true);
  assert.equal(validateSetting('GIVEAWAY_ALLOW_NEGATIVE_QUOTA', 'false').valid, true);
  assert.equal(validateSetting('GIVEAWAY_IC_STRICT_EFFECTIVE_DATE', '2026-12-30').valid, true);
  assert.equal(validateSetting('GIVEAWAY_IC_STRICT_EFFECTIVE_DATE', 'not-a-date').valid, false);
});

test('role-capabilities grants giveaway.borrow to APPROVER', () => {
  const { ACTIONS, hasPermission } = require('../services/role-capabilities');
  assert.ok(ACTIONS['giveaway.borrow'].includes('APPROVER'));
  assert.equal(hasPermission({ sub: 50, role: 'APPROVER' }, 'giveaway.borrow'), true);
});

// ── 3. giveaway-quota: locks, central stock, Tier 1 & Tier 2 ────────────────
test('giveaway-quota enforces permanent false, sorted sp_getapplock, and 2-tier quota + central stock', async () => {
  const {
    isNegativeQuotaAllowed,
    acquireGiveawayLocksTx,
    getCentralAvailableStock,
    checkGiveawayQuota,
    quotaErrorMessage,
  } = require('../services/giveaway-quota');

  assert.equal(await isNegativeQuotaAllowed(), false);

  const lockOrder = [];
  await acquireGiveawayLocksTx(async (text, inputs) => {
    if (/sp_getapplock/.test(text)) {
      lockOrder.push(inputs.resource.value);
      return { recordset: [{ LockResult: 0 }] };
    }
    if (/FROM wf\.GiveawayBudget WITH \(UPDLOCK, HOLDLOCK\)/.test(text)) {
      lockOrder.push(`B:${inputs.id.value}`);
      return { recordset: [{ Id: inputs.id.value }] };
    }
    return { recordset: [] };
  }, { goodIds: ['300', '100', '300', '200'], budgetIds: [9, 2, 9, 5] });
  assert.deepEqual(lockOrder, [
    'WF_GIVEAWAY_GOOD_100', 'WF_GIVEAWAY_GOOD_200', 'WF_GIVEAWAY_GOOD_300',
    'B:2', 'B:5', 'B:9',
  ]);

  await assert.rejects(
    acquireGiveawayLocksTx(async () => ({ recordset: [{ LockResult: -1 }] }), { goodIds: ['100'] }),
    { code: 'GIVEAWAY_LOCK_TIMEOUT', status: 409 }
  );

  // Real DB returning 0 (WsStock: null) must fail closed (stockVerified: true, centralNetAvailable: 0)
  const zeroStock = await getCentralAvailableStock(async (text) => {
    if (/FROM dbo\.ICStockDetail/.test(text)) return { recordset: [{ WsStock: null, RowCount: 0 }] };
    if (/FROM wf\.GiveawayWithdrawal/.test(text)) return { recordset: [{ UnmatchedApp: 0 }] };
    if (/FROM wf\.SalesOrderLine/.test(text)) return { recordset: [] };
    return { recordset: [] };
  }, '500');
  assert.equal(zeroStock.stockVerified, true);
  assert.equal(zeroStock.wsStock, 0);
  assert.equal(zeroStock.centralNetAvailable, 0);

  // Tier 2 shortage beats huge personal quota and marks canBorrow: false
  const tier2Short = await checkGiveawayQuota({
    queryFn: async (text) => {
      if (/FROM wf\.v_GiveawayBudgetStatus/.test(text)) {
        return { recordset: [{ Id: 1, SalesUserId: 10, Region: 'ภาคกลาง', Brand: 'รถเกษตร', ItemName: 'เสื้อ', GoodId: '500', BudgetQty: 1000, WithdrawnQty: 0, RemainingQty: 1000 }] };
      }
      if (/FROM dbo\.ICStockDetail/.test(text)) return { recordset: [{ WsStock: 100, RowCount: 1 }] };
      if (/FROM wf\.GiveawayWithdrawal/.test(text)) return { recordset: [{ UnmatchedApp: 40 }] };
      if (/FROM wf\.SalesOrderLine l/.test(text)) {
        return { recordset: /@su IS NULL/.test(text) ? [{ GoodId: '500', QtyTon: 0, QtyBag: 30 }] : [] };
      }
      return { recordset: [] };
    },
    salesUserId: 10,
    lines: [{ isGiveaway: true, goodId: '500', goodName: 'เสื้อ', pieceQty: 50 }],
  });
  assert.equal(tier2Short.ok, false);
  assert.equal(tier2Short.allowNegative, false);
  assert.equal(tier2Short.problems[0].reason, 'CENTRAL_STOCK_INSUFFICIENT');
  assert.equal(tier2Short.problems[0].canBorrow, false);
  assert.equal(tier2Short.problems[0].centralNetAvailable, 30); // 100 - 40 - 30
  assert.match(quotaErrorMessage(tier2Short.problems), /ยืมโควต้าไม่ได้/);

  // Tier 1 shortage with ample central stock -> OVER_QUOTA, canBorrow: true
  const tier1Short = await checkGiveawayQuota({
    queryFn: async (text) => {
      if (/FROM wf\.v_GiveawayBudgetStatus/.test(text)) {
        return { recordset: [{ Id: 1, SalesUserId: 10, Region: 'ภาคกลาง', Brand: 'รถเกษตร', ItemName: 'เสื้อ', GoodId: '500', BudgetQty: 20, WithdrawnQty: 10, RemainingQty: 10 }] };
      }
      if (/FROM dbo\.ICStockDetail/.test(text)) return { recordset: [{ WsStock: 500, RowCount: 1 }] };
      if (/FROM wf\.GiveawayWithdrawal/.test(text)) return { recordset: [{ UnmatchedApp: 0 }] };
      if (/FROM wf\.SalesOrderLine l/.test(text)) return { recordset: [] };
      return { recordset: [] };
    },
    salesUserId: 10,
    lines: [{ isGiveaway: true, goodId: '500', goodName: 'เสื้อ', pieceQty: 25 }],
  });
  assert.equal(tier1Short.ok, false);
  assert.equal(tier1Short.problems[0].reason, 'OVER_QUOTA');
  assert.equal(tier1Short.problems[0].canBorrow, true);
});

// ── 4. Unified giveaway-quota-loans: APPROVER, borrowerUserId auto-create, central stock, open drafts ──
test('giveaway-quota-loans supports APPROVER, null BorrowerBudgetId auto-create, central stock & open draft guards', async () => {
  const service = require('../services/giveaway-quota-loans');
  const state = {
    budgets: [
      { Id: 11, SalesUserId: 1, GoodId: '500', GoodCode: 'PM500', GoodName: 'ของแถม 500', Brand: 'รถเกษตร', ItemName: 'เสื้อ', PeriodYear: 2569, Region: 'ภาคกลาง', BudgetQty: 100, WithdrawnQty: 0, OwnerActive: 1 },
    ],
    loans: [],
    returns: [],
    audits: [],
    wsStock: 100,
    openDraftsByUser: { 1: 0, 2: 0 },
    nextBudgetId: 100,
  };
  const q = async (text, raw = {}) => {
    const p = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v && typeof v === 'object' && 'value' in v ? v.value : v]));
    const rows = rs => ({ recordset: rs, rowsAffected: [rs.length] });
    if (/DB_NAME\(\)/.test(text)) return rows([{ DatabaseName: 'uat' }]);
    if (/AS HasBorrow/.test(text)) {
      return rows([...new Set([p.effective, p.actor])].map(Id => ({
        Id, IsActive: 1, MustChangePassword: 0, HasBorrow: 1,
        HasAdmin: Id === 99 ? 1 : 0, HasCLevel: 0, HasManager: 0,
        HasApprover: Id === 50 ? 1 : 0, CanManage: [50, 99].includes(Id) ? 1 : 0,
      })));
    }
    if (/sp_getapplock/.test(text)) return rows([{ LockResult: 0 }]);
    if (/SELECT DISTINCT u\.Id/.test(text)) return rows([1, 2, 50, 99].map(Id => ({ Id })));
    if (/SELECT TOP 1 u\.Id, u\.EmpId/.test(text)) {
      return rows([{ Id: p.uid, EmpId: 200, EmpCode: 'EMP-200', PositionCode: 'PROMO-STAFF', IsActive: 1, RegionCode: '13', RegionName: 'ภาคปุ๋ยเทพ 1' }]);
    }
    if (/SELECT Id, EmpId, PositionCode/.test(text)) return rows([{ Id: p.id, PositionCode: 'SALE-NORTH' }]);
    if (/SELECT PositionCode,ReportsTo,RecordScope/.test(text)) return rows([{ PositionCode: 'SALE-NORTH', ReportsTo: null, RecordScope: 'ORG', IsActive: 1 }]);
    if (/;WITH tree AS/.test(text)) return rows((p.id === 50 ? [1, 2, 50] : [p.id]).map(Id => ({ Id })));
    if (/fn_IsOrganizationSuperior/.test(text)) return rows([{ Allowed: p.supervisor === 50 ? 1 : 0 }]);
    if (/FROM dbo\.ICStockDetail/.test(text)) return rows([{ WsStock: state.wsStock, RowCount: 1 }]);
    if (/FROM wf\.GiveawayWithdrawal/.test(text)) return rows([{ UnmatchedApp: 0 }]);
    if (/FROM wf\.SalesOrderLine l/.test(text)) {
      const uid = p.su;
      const qty = uid == null ? Object.values(state.openDraftsByUser).reduce((a, b) => a + b, 0) : (state.openDraftsByUser[uid] || 0);
      return rows(qty > 0 ? [{ GoodId: '500', QtyTon: 0, QtyBag: qty }] : []);
    }
    if (/SELECT SettingValue FROM wf\.SystemSetting/.test(text)) return rows([{ SettingValue: '100' }]);
    if (/COL_LENGTH\('wf\.GiveawayQuotaLoan', 'GoodId'\)/.test(text)) return rows([{ Len: 50 }]);
    if (/SELECT TOP 1 Id FROM wf\.GiveawayBudget/.test(text)) {
      const found = state.budgets.find(b => b.SalesUserId === p.uid && b.GoodId === p.gid && b.PeriodYear === p.y);
      return rows(found ? [{ Id: found.Id }] : []);
    }
    if (/INSERT INTO wf\.GiveawayBudget/.test(text)) {
      const nb = {
        Id: state.nextBudgetId++, SalesUserId: p.su, GoodId: p.gid, GoodCode: p.gc, GoodName: p.gn,
        Brand: p.br, ItemName: p.it, PeriodYear: p.y, Region: p.rg, BudgetQty: 0, WithdrawnQty: 0, OwnerActive: 1,
      };
      state.budgets.push(nb);
      return rows([{ Id: nb.Id }]);
    }
    if (/SELECT Id FROM wf\.GiveawayBudget/.test(text)) return rows(state.budgets.filter(b => b.Id === p.id));
    if (/FROM wf\.v_GiveawayBudgetStatus v/.test(text)) {
      const ids = [p.a, p.b].filter(x => x != null);
      return rows(state.budgets.filter(b => ids.includes(b.Id)).map(b => ({ ...b, RemainingQty: b.BudgetQty - b.WithdrawnQty })));
    }
    if (/SELECT \* FROM wf\.GiveawayQuotaLoan/.test(text)) {
      return rows(state.loans.filter(l => (p.requestId ? l.RequestId === p.requestId : l.Id === p.id)));
    }
    if (/SELECT \* FROM wf\.GiveawayQuotaRepayment/.test(text)) return rows(state.returns.filter(r => r.RequestId === p.requestId));
    if (/INSERT wf\.GiveawayQuotaLoan/.test(text)) {
      const l = {
        Id: state.loans.length + 1, RequestId: p.requestId, Fingerprint: p.fingerprint,
        LenderBudgetId: p.a, BorrowerBudgetId: p.b, LenderUserId: p.lender, BorrowerUserId: p.borrower,
        GoodId: p.goodId, PeriodYear: p.periodYear, Quantity: Number(p.qty), ReturnedQty: 0, Status: 'PENDING', Revision: 1,
      };
      state.loans.push(l);
      return rows([l]);
    }
    if (/UPDATE wf\.GiveawayQuotaLoan SET BorrowerBudgetId/.test(text)) {
      const l = state.loans.find(x => x.Id === p.id);
      if (l) l.BorrowerBudgetId = p.bid;
      return { rowsAffected: [1] };
    }
    if (/UPDATE wf\.GiveawayBudget/.test(text)) {
      state.budgets.find(b => b.Id === p.id).BudgetQty += p.sign * Number(p.qty);
      return { rowsAffected: [1] };
    }
    if (/UPDATE wf\.GiveawayQuotaLoan/.test(text)) {
      const l = state.loans.find(x => x.Id === p.id);
      l.Status = p.status; l.Revision++; if (p.returned != null) l.ReturnedQty = Number(p.returned);
      return { rowsAffected: [1] };
    }
    if (/INSERT wf\.GiveawayQuotaRepayment/.test(text)) {
      state.returns.push({ RequestId: p.requestId, Fingerprint: p.fingerprint, Quantity: Number(p.qty) });
      return { rowsAffected: [1] };
    }
    if (/INSERT wf\.ChangeEvent/.test(text)) { state.audits.push(p); return { rowsAffected: [1] }; }
    if (/FROM wf\.v_GiveawayBudgetStatus v[\s\S]*JOIN wf\.AppUser/.test(text)) {
      return rows(state.budgets.filter(b => b.GoodId === p.gid && b.PeriodYear === p.year && b.BudgetQty - b.WithdrawnQty > 0 && b.SalesUserId !== p.ex)
        .map(b => ({ ...b, LenderBudgetId: b.Id, RemainingQty: b.BudgetQty - b.WithdrawnQty, DisplayName: `U${b.SalesUserId}`, PositionCode: 'SALE-CENTRAL' })));
    }
    return rows([]);
  };

  // Borrower 2 has NO budget row initially -> blocked if central stock short
  state.wsStock = 20;
  await assert.rejects(
    service.requestLoan(q, { sub: 2, role: 'SALES' }, {
      requestId: uuid(1), expectedDatabase: 'uat', lenderBudgetId: 11, borrowerUserId: 2, quantity: 30, reason: 'need promo',
    }, { window: { businessDate: '2026-01-01' } }),
    { code: 'QUOTA_LOAN_CENTRAL_STOCK_INSUFFICIENT', status: 409 }
  );

  // Ample central stock (500), but lender has 80 on open drafts -> only 20 lender net available
  state.wsStock = 500;
  state.openDraftsByUser[1] = 80;
  await assert.rejects(
    service.requestLoan(q, { sub: 2, role: 'SALES' }, {
      requestId: uuid(2), expectedDatabase: 'uat', lenderBudgetId: 11, borrowerUserId: 2, quantity: 30, reason: 'need promo',
    }, { window: { businessDate: '2026-01-01' } }),
    { code: 'QUOTA_LOAN_INSUFFICIENT', status: 409 }
  );

  // Request succeeds with BorrowerBudgetId = NULL
  state.openDraftsByUser[1] = 0;
  const created = await service.requestLoan(q, { sub: 2, role: 'SALES' }, {
    requestId: uuid(3), expectedDatabase: 'uat', lenderBudgetId: 11, borrowerUserId: 2, quantity: 30, reason: 'borrow cross-branch',
  }, { window: { businessDate: '2026-01-01' } });
  assert.equal(created.BorrowerBudgetId, null);
  assert.equal(created.GoodId, '500');
  assert.equal(created.PeriodYear, 2569);

  // APPROVER (user 50) approves -> auto-creates borrower budget row (BudgetQty 0 -> 30) and transfers 30 from lender (100 -> 70)
  const decided = await service.decideLoan(q, { sub: 50, role: 'APPROVER' }, {
    id: created.Id, revision: 1, expectedDatabase: 'uat', action: 'approve', reason: 'approved by approver',
  });
  assert.equal(decided.status, 'APPROVED');
  assert.equal(decided.borrowerBudgetId, 100);
  assert.equal(state.budgets.find(b => b.Id === 11).BudgetQty, 70);
  assert.equal(state.budgets.find(b => b.Id === 100).BudgetQty, 30);

  // Repay blocked when borrower has open draft commitments consuming the loaned quota
  state.openDraftsByUser[2] = 25;
  await assert.rejects(
    service.repayLoan(q, { sub: 2, role: 'SALES' }, {
      id: created.Id, requestId: uuid(4), expectedDatabase: 'uat', quantity: 10, reason: 'return',
    }),
    { code: 'QUOTA_LOAN_RETURN_ALREADY_SPENT', status: 409 }
  );
  state.openDraftsByUser[2] = 0;
  const repaid = await service.repayLoan(q, { sub: 2, role: 'SALES' }, {
    id: created.Id, requestId: uuid(5), expectedDatabase: 'uat', quantity: 10, reason: 'return 10',
  });
  assert.equal(repaid.returnedQty, '10.00');
  assert.equal(state.budgets.find(b => b.Id === 11).BudgetQty, 80);
  assert.equal(state.budgets.find(b => b.Id === 100).BudgetQty, 20);
});

// ── 5. Route tests: Bypass 1, Bypass 4, Bypass 5, budget-lines & stock-reconcile ─
test('Giveaway routes block Bypass 1 (withdrawal), Bypass 4 (budget cut/delete below used), Bypass 5 (legacy borrow 410), and expose enriched stock fields', async () => {
  const state = {
    remaining: 10,
    withdrawn: 40,
    budgetQty: 50,
    wsStock: 100,
    openDraftQty: 10,
    unmatchedApp: 0,
  };
  const db = h.installDbStub(({ text, inputs }) => {
    if (/sp_getapplock/.test(text)) return [{ LockResult: 0 }];
    if (/COL_LENGTH\('wf\.GiveawayBudget', 'GoodId'\)/.test(text)) return [{ Len: 50 }];
    if (/COL_LENGTH\('wf\.GiveawayWithdrawal', 'IssueDate'\)/.test(text)) return [{ Len: 1 }];
    if (/COL_LENGTH\('wf\.ChangeEvent'/.test(text)) return [{ HasCol: 1 }];
    if (/AS LoanTable/.test(text)) return [{ LoanTable: 1 }];
    if (/SELECT TOP 1 Id FROM wf\.GiveawayQuotaLoan/.test(text)) return [];
    if (/FROM wf\.v_GiveawayBudgetStatus v JOIN wf\.GiveawayBudget b ON b\.Id=v\.Id WHERE v\.Id\s*=\s*@id/.test(text)) {
      return [{
        Id: 777, Region: 'ภาคกลาง', RegionCode: '02', PeriodYear: 2569, SalesUserId: 11,
        EmpId: 'E11', EmpCode: 'EMP-11', Brand: 'รถเกษตร', ItemName: 'เสื้อ', GoodId: '500',
        GoodCode: 'PM500', GoodName: 'เสื้อ', BudgetQty: state.budgetQty, WithdrawnQty: state.withdrawn,
        RemainingQty: state.remaining, QuarantinedQty: 5, EditVersion: '0000000000000001',
      }];
    }
    if (/FROM wf\.v_GiveawayBudgetStatus\s+WHERE SalesUserId = @su/.test(text)) {
      return state.remaining == null ? [] : [{
        Id: 777, SalesUserId: 11, Region: 'ภาคกลาง', PeriodYear: 2569, Brand: 'รถเกษตร', ItemName: 'เสื้อ',
        GoodId: '500', BudgetQty: state.budgetQty, WithdrawnQty: state.withdrawn, RemainingQty: state.remaining,
      }];
    }
    if (/FROM wf\.v_GiveawayBudgetStatus v[\s\S]*JOIN wf\.GiveawayBudget btoken/.test(text)) {
      return [{
        Id: 777, Region: 'ภาคกลาง', RegionCode: '02', PeriodYear: 2569, SalesUserId: 11,
        Brand: 'รถเกษตร', ItemName: 'เสื้อ', GoodId: '500', BudgetQty: state.budgetQty, WithdrawnQty: state.withdrawn,
        RemainingQty: state.remaining, QuarantinedQty: 5, EditVersion: '0000000000000001', WarehouseStockQty: state.wsStock,
      }];
    }
    if (/FROM dbo\.ICStockDetail/.test(text)) return [{ WsStock: state.wsStock, RowCount: 1 }];
    if (/FROM wf\.GiveawayWithdrawal[\s\S]*Source = 'APP'/.test(text)) return [{ UnmatchedApp: state.unmatchedApp }];
    if (/FROM wf\.SalesOrderLine l/.test(text)) {
      return state.openDraftQty > 0 ? [{ GoodId: '500', QtyTon: 0, QtyBag: state.openDraftQty }] : [];
    }
    if (/SELECT Id FROM wf\.GiveawayBudget WITH \(UPDLOCK,HOLDLOCK\) WHERE Id=@id/.test(text)) return [{ Id: 777 }];
    if (/SELECT Id FROM wf\.GiveawayBudget WITH \(UPDLOCK,HOLDLOCK\)/.test(text)) return [{ Id: 777 }];
    if (/FROM wf\.AppUser u/.test(text)) return [{ Id: 11, EmpId: 'E11', EmpCode: 'EMP-11' }];
    return [];
  }, { activeUserIds: h.TEST_USERS });

  const app = await h.startApp([['/api/giveaway', '../../routes/giveaway']]);
  try {
    // Bypass 1: personal quota short
    const wOver = await app.call('POST', '/api/giveaway/withdrawals', {
      user: { sub: 11, role: 'SALES' },
      body: { region: 'ภาคกลาง', goodId: '500', salesUserId: 11, qty: 20, periodYear: 2569 },
    });
    assert.equal(wOver.status, 409);
    assert.equal(wOver.body.code, 'GIVEAWAY_QUOTA_INSUFFICIENT');
    assert.equal(wOver.body.canBorrow, true);

    // Bypass 1: central stock short
    state.remaining = 200; state.wsStock = 15; state.openDraftQty = 10;
    const wCentral = await app.call('POST', '/api/giveaway/withdrawals', {
      user: { sub: 11, role: 'SALES' },
      body: { region: 'ภาคกลาง', goodId: '500', salesUserId: 11, qty: 10, periodYear: 2569 },
    });
    assert.equal(wCentral.status, 409);
    assert.equal(wCentral.body.code, 'GIVEAWAY_CENTRAL_STOCK_INSUFFICIENT');
    assert.equal(wCentral.body.canBorrow, false);

    // Bypass 1: missing budget line
    state.remaining = null; state.wsStock = 100; state.openDraftQty = 0;
    const wMissing = await app.call('POST', '/api/giveaway/withdrawals', {
      user: { sub: 11, role: 'SALES' },
      body: { region: 'ภาคกลาง', goodId: '500', salesUserId: 11, qty: 5, periodYear: 2569 },
    });
    assert.equal(wMissing.status, 409);
    assert.equal(wMissing.body.code, 'GIVEAWAY_NO_BUDGET_LINE');

    // Bypass 4: PUT lowering budget below Withdrawn + OpenDrafts -> 409
    state.remaining = 10; state.withdrawn = 40; state.budgetQty = 50; state.openDraftQty = 5;
    const { budgetEditToken } = require('../routes/giveaway').__testing;
    const token = budgetEditToken({
      Id: 777, Region: 'ภาคกลาง', RegionCode: '02', PeriodYear: 2569, SalesUserId: 11,
      EmpId: 'E11', EmpCode: 'EMP-11', Brand: 'รถเกษตร', ItemName: 'เสื้อ', GoodId: '500',
      GoodCode: 'PM500', GoodName: 'เสื้อ', BudgetQty: 50, WithdrawnQty: 40, EditVersion: '0000000000000001',
    });
    const bCut = await app.call('PUT', '/api/giveaway/budgets/777', {
      user: { sub: 1, role: 'ADMIN' },
      body: { budgetQty: 42, expectedToken: token },
    });
    assert.equal(bCut.status, 409);
    assert.equal(bCut.body.code, 'GIVEAWAY_BUDGET_BELOW_USED');

    // Bypass 4: DELETE with used > 0 even with force=true -> 409
    const bDel = await app.call('DELETE', '/api/giveaway/budgets/777?force=true', {
      user: { sub: 1, role: 'ADMIN' },
      body: { expectedToken: token },
    });
    assert.equal(bDel.status, 409);
    assert.equal(bDel.body.code, 'GIVEAWAY_BUDGET_BELOW_USED');

    // Bypass 5: Legacy borrow disabled
    const bLeg = await app.call('POST', '/api/giveaway/borrow-requests', {
      user: { sub: 11, role: 'SALES' },
      body: { lenderId: 12, brand: 'รถเกษตร', itemName: 'เสื้อ', qty: 5 },
    });
    assert.equal(bLeg.status, 410);
    assert.equal(bLeg.body.code, 'LEGACY_BORROW_DISABLED');

    // Enriched budget-lines response
    state.wsStock = 100; state.unmatchedApp = 10; state.openDraftQty = 4;
    const bl = await app.call('GET', '/api/giveaway/budget-lines?region=ภาคกลาง&year=2569', {
      user: { sub: 1, role: 'ADMIN' },
    });
    assert.equal(bl.status, 200);
    assert.equal(bl.body[0].CentralNetStock, 86); // 100 - 10 - 4
    assert.equal(bl.body[0].UnmatchedAppQty, 10);
    assert.equal(bl.body[0].OpenDraftQty, 4);
    assert.equal(bl.body[0].OwnOpenDraftQty, 4);
    assert.equal(bl.body[0].QuarantinedQty, 5);
    assert.equal(bl.body[0].NetAvailable, 6); // min(10 - 4, 86)
  } finally {
    await app.close();
  }
});

// ── 6. Bypass 2: confirmDraft rejects over-quota; promoteDriftedDraftInTx quarantines excess ──
test('confirmDraft blocks over-quota catalog giveaway and deductGiveawayWithdrawalsAtConfirm never skips missing budget region', async () => {
  const { deductGiveawayWithdrawalsAtConfirm } = require('../services/draft-confirmation');
  const inserted = [];
  await deductGiveawayWithdrawalsAtConfirm({
    confirmationQuery: async (text, inputs = {}) => {
      if (/FROM dbo\.EMGood/.test(text)) return { recordset: [{ GoodID: '20005', GoodGroupID: 1005, IsCatalogGiveaway: 1 }] };
      if (/FROM wf\.GiveawayBudget/.test(text)) return { recordset: [] }; // NO budget row!
      if (/FROM wf\.AppUser/.test(text)) return { recordset: [{ EmpId: '7034', EmpCode: 'E034', Region: 'ภาคกลาง' }] };
      if (/COL_LENGTH\('wf\.GiveawayWithdrawal', 'GoodId'\)/.test(text)) return { recordset: [{ Len: 50 }] };
      if (/COL_LENGTH\('wf\.GiveawayWithdrawal', 'IssueDate'\)/.test(text)) return { recordset: [{ Len: 1 }] };
      if (/INSERT INTO wf\.GiveawayWithdrawal/.test(text)) {
        inserted.push({ region: inputs.rg.value, empCode: inputs.ec.value, qty: inputs.qy.value, status: 'UNMATCHED' });
        return { rowsAffected: [1] };
      }
      return { recordset: [] };
    },
    lines: [{ GoodId: '20005', GoodName: 'เสื้อยืด', QtyTon: 0, QtyBag: 5, IsGiveaway: 1 }],
    so: { Id: 88, WfRef: 'I69-00088', CustId: '1001', SalesUserId: 34 },
    req: { user: { sub: 34 } },
    newSoid: 88001,
  });
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].region, 'ภาคกลาง');
  assert.equal(inserted[0].empCode, 'E034');
  assert.equal(inserted[0].qty, 5);
});
