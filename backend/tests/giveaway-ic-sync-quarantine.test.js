'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { INCIDENT_TYPES, TRIAGE_TIERS } = require('../services/rule-incidents');
const { syncWinSpeedGiveawayIssues, scanWrongGroupSpGiveawayDocs } = require('../services/giveaway-ic-sync');
const {
  listQuarantinedWithdrawals,
  resolveQuarantinedWithdrawal,
  getOrphanIcWithdrawals,
  getPendingQuarantineSummary,
} = require('../services/giveaway-ic-quarantine');

function makeQuarantineFakeDb({
  icRows = [],
  wrongGroupRows = [],
  budgets = [],
  withdrawals = [],
  users = [],
  emps = [],
  incidents = [],
  openDraftLines = [],
  settings = null,
  throwOnIcQuery = false,
} = {}) {
  let nextWdId = withdrawals.reduce((m, r) => Math.max(m, Number(r.Id || 0)), 0) + 1;
  let nextIncId = incidents.reduce((m, r) => Math.max(m, Number(r.Id || 0)), 0) + 1;
  const changeEvents = [];
  const broadcasts = [];
  const effectiveSettings = settings || [
    { SettingKey: 'GIVEAWAY_IC_SYNC_ENABLED', SettingValue: 'true' },
    { SettingKey: 'GIVEAWAY_IC_SYNC_CUTOFF_DATE', SettingValue: '2026-12-03' },
    { SettingKey: 'GIVEAWAY_IC_SYNC_CALENDAR_CUTOFF_DATE', SettingValue: '2026-11-30' },
    { SettingKey: 'GIVEAWAY_IC_STRICT_EFFECTIVE_DATE', SettingValue: '2026-12-30' },
  ];

  function extractParams(inputs) {
    const out = {};
    for (const [k, v] of Object.entries(inputs || {})) {
      out[k] = v && typeof v === 'object' && 'value' in v ? v.value : v;
    }
    return out;
  }

  function effectiveDeducted(w) {
    const q = Number(w.Qty || 0);
    if (q > 0) {
      return Math.max(0, q - Number(w.QuarantinedQty || 0));
    }
    return q;
  }

  function activeForCalc(w) {
    return !['SETTLED', 'CANCELLED_IN_WS', 'DELETED_IN_WS'].includes(String(w.ReconciledStatus || '').toUpperCase());
  }

  async function runSql(sqlText, inputs = {}) {
    const p = extractParams(inputs);
    const s = String(sqlText);

    if (/sp_getapplock/i.test(s)) {
      return { recordset: [{ LockResult: 0 }] };
    }
    if (/COL_LENGTH\('wf\.GiveawayWithdrawal',\s*'QuarantinedQty'\)/i.test(s)) {
      return { recordset: [{ HasCol: 1 }] };
    }
    if (/COL_LENGTH\('wf\.RuleIncident',\s*'ResolutionCode'\)/i.test(s)) {
      return { recordset: [{ HasCol: 1 }] };
    }
    if (/SELECT\s+DB_NAME\(\)/i.test(s)) {
      return { recordset: [{ d: 'dbwins_worldfert9_uat' }] };
    }
    if (/FROM\s+wf\.SystemSetting/i.test(s)) {
      return { recordset: effectiveSettings };
    }
    if (/FROM\s+dbo\.ICStockHD/i.test(s) && /GoodGroupID\s*<>\s*1005/i.test(s)) {
      const eff = p.strictEffectiveDate || '2026-12-30';
      return {
        recordset: wrongGroupRows.filter(r => {
          if (Number(r.GoodGroupID) === 1005) return false;
          const dd = String(r.DocuDate || '').slice(0, 10);
          const st = String(r.SaveTime || '').slice(0, 10);
          return dd >= eff || st >= eff;
        }),
      };
    }
    if (/FROM\s+dbo\.ICStockHD/i.test(s)) {
      if (throwOnIcQuery) throw new Error('WINSPEED_QUERY_FAILED');
      const calCode = p.calCode || 'PM00015';
      const calCutoff = p.calCutoff || '2026-11-30';
      const cutoff = p.cutoff || '2026-12-03';
      return {
        recordset: icRows.filter(r => (r.GoodCode === calCode ? r.DocuDate >= calCutoff : r.DocuDate >= cutoff)),
      };
    }
    if (/FROM\s+wf\.GiveawayBudget/i.test(s) && /SELECT\s+TOP\s+1\s+Region/i.test(s)) {
      const m = budgets.find(b => Number(b.SalesUserId) === Number(p.su) && Number(b.PeriodYear) === Number(p.y));
      return { recordset: m ? [{ Region: m.Region }] : [] };
    }
    if (/FROM\s+wf\.UserSaleArea/i.test(s) || /FROM\s+wf\.GiveawayItemMapping/i.test(s)) {
      return { recordset: [] };
    }
    if (/FROM\s+wf\.AppUser/i.test(s) && /WHERE\s+Id\s*=\s*@tid/i.test(s)) {
      const u = users.find(x => Number(x.Id) === Number(p.tid));
      return { recordset: u ? [u] : [] };
    }
    if (/FROM\s+dbo\.EMEmp/i.test(s) && /WHERE\s+EmpID\s*=\s*@empId/i.test(s)) {
      const e = emps.find(x => Number(x.EmpID) === Number(p.empId));
      return { recordset: e ? [e] : [] };
    }
    if (/FROM\s+wf\.GiveawayBudget/i.test(s) && /WHERE\s+SalesUserId\s*=\s*@su/i.test(s)) {
      const m = budgets.find(
        b => Number(b.SalesUserId) === Number(p.su)
          && Number(b.PeriodYear) === Number(p.y)
          && String(b.GoodId) === String(p.gid)
      );
      return { recordset: m ? [{ ...m }] : [] };
    }
    if (/FROM\s+wf\.SalesOrderLine\s+l/i.test(s)) {
      return {
        recordset: openDraftLines.filter(
          l => Number(l.SalesUserId) === Number(p.su) && (!p.ex || String(l.SoId) !== String(p.ex))
        ),
      };
    }

    // Withdrawal sum for quarantine calc (sync)
    if (/AS\s+OtherWithdrawn/i.test(s)) {
      const sum = withdrawals
        .filter(w => {
          if (Number(w.PeriodYear) !== Number(p.y)) return false;
          if (!activeForCalc(w)) return false;
          if (Number(w.Id) === Number(p.excludeWsId)) return false;
          if (p.excludeAppId != null && Number(w.Id) === Number(p.excludeAppId)) return false;
          const userMatch = Number(w.SalesUserId) === Number(p.su)
            || (w.SalesUserId == null && w.Region === p.rg);
          return userMatch && String(w.GoodId) === String(p.budgetGoodId);
        })
        .reduce((acc, w) => acc + effectiveDeducted(w), 0);
      return { recordset: [{ OtherWithdrawn: sum }] };
    }

    // Withdrawal sum for quarantine resolve
    if (/AS\s+Withdrawn\s+FROM\s+wf\.GiveawayWithdrawal/i.test(s)) {
      const sum = withdrawals
        .filter(w => {
          if (Number(w.PeriodYear) !== Number(p.y)) return false;
          if (!activeForCalc(w)) return false;
          if (p.exId != null && Number(w.Id) === Number(p.exId)) return false;
          const userMatch = Number(w.SalesUserId) === Number(p.su)
            || (w.SalesUserId == null && w.Region === p.rg);
          return userMatch && String(w.GoodId) === String(p.budgetGoodId);
        })
        .reduce((acc, w) => acc + effectiveDeducted(w), 0);
      return { recordset: [{ Withdrawn: sum }] };
    }

    // Summary queries
    if (/AS\s+PendingCount/i.test(s)) {
      const filtered = withdrawals.filter(w => {
        if (Number(w.PeriodYear) !== Number(p.y)) return false;
        if (w.QuarantineStatus == null) return false;
        if (p.ownUserId != null && Number(w.SalesUserId) !== Number(p.ownUserId)) return false;
        return true;
      });
      return {
        recordset: [{
          PendingCount: filtered.filter(w => w.QuarantineStatus === 'PENDING').length,
          PendingQty: filtered.filter(w => w.QuarantineStatus === 'PENDING').reduce((a, w) => a + Number(w.QuarantinedQty || 0), 0),
          SourceCancelledCount: filtered.filter(w => w.QuarantineStatus === 'SOURCE_CANCELLED').length,
          ClearedCount: filtered.filter(w => w.QuarantineStatus === 'CLEARED').length,
        }],
      };
    }

    // Orphan IC withdrawals query
    if (/NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+wf\.GiveawayBudget/i.test(s)) {
      const orphans = withdrawals.filter(w => {
        if (w.Source !== 'WINSPEED_IC') return false;
        if (Number(w.PeriodYear) !== Number(p.y)) return false;
        if (!activeForCalc(w)) return false;
        const hasBudget = budgets.some(b =>
          Number(b.PeriodYear) === Number(w.PeriodYear)
          && ((b.SalesUserId != null && Number(w.SalesUserId) === Number(b.SalesUserId))
            || (b.SalesUserId == null && w.Region === b.Region))
          && String(b.GoodId) === String(w.GoodId)
        );
        return !hasBudget;
      });
      return { recordset: orphans.map(w => ({ ...w })) };
    }

    // listQuarantinedWithdrawals items query
    if (/LEFT\s+JOIN\s+wf\.RuleIncident\s+i/i.test(s) && /QuarantineStatus\s+IS\s+NOT\s+NULL/i.test(s)) {
      const filtered = withdrawals.filter(w => {
        if (Number(w.PeriodYear) !== Number(p.y)) return false;
        if (w.QuarantineStatus == null) return false;
        if (p.ownUserId != null && Number(w.SalesUserId) !== Number(p.ownUserId)) return false;
        if (p.status && String(w.QuarantineStatus) !== String(p.status)) return false;
        return true;
      });
      return { recordset: filtered.map(w => ({ ...w })) };
    }

    // Existing WINSPEED_IC / APP_NATIVE_IC row lookup (sync)
    if (/FROM\s+wf\.GiveawayWithdrawal/i.test(s) && /APP_NATIVE_IC/i.test(s) && /SELECT\s+TOP\s+1/i.test(s)) {
      const hit = withdrawals.find(
        w => ['WINSPEED_IC', 'APP_NATIVE_IC'].includes(w.Source)
          && Number(w.WinSpeedDocuId) === Number(p.docuId)
          && Number(w.WinSpeedListNo) === Number(p.listNo)
      );
      return { recordset: hit ? [{ ...hit }] : [] };
    }

    // Active existing WINSPEED_IC / APP_NATIVE_IC rows (deletion sweep)
    if (/FROM\s+wf\.GiveawayWithdrawal/i.test(s) && /APP_NATIVE_IC/i.test(s) && /NOT\s+IN\s*\('CANCELLED_IN_WS',\s*'DELETED_IN_WS'/i.test(s)) {
      const list = withdrawals.filter(
        w => ['WINSPEED_IC', 'APP_NATIVE_IC'].includes(w.Source)
          && w.WinSpeedDocuId != null
          && w.WinSpeedListNo != null
          && !['CANCELLED_IN_WS', 'DELETED_IN_WS', 'VOIDED_IN_APP'].includes(String(w.ReconciledStatus || '').toUpperCase())
      );
      return { recordset: list.map(w => ({ ...w })) };
    }

    // Locked row by Id
    if (/FROM\s+wf\.GiveawayWithdrawal/i.test(s) && /SELECT\s+TOP\s+1/i.test(s) && /WHERE\s+Id\s*=\s*@id/i.test(s)) {
      const hit = withdrawals.find(w => Number(w.Id) === Number(p.id));
      return { recordset: hit ? [{ ...hit }] : [] };
    }

    // APP match lookup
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
        return Math.abs(d1 - d2) / 86400000 <= Number(p.windowDays || 3);
      });
      return { recordset: hit ? [{ Id: hit.Id, SoId: hit.SoId, Note: hit.Note }] : [] };
    }

    // INSERT withdrawal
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
        QuarantinedQty: 0,
        QuarantineStatus: null,
        QuarantineIncidentId: null,
        QuarantineResolvedAt: null,
        QuarantineResolvedBy: null,
        QuarantineResolvedActorId: null,
        QuarantineResolutionNote: null,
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

    // UPDATE withdrawal: CANCELLED_IN_WS / DELETED_IN_WS
    if (/UPDATE\s+wf\.GiveawayWithdrawal/i.test(s) && /SET\s+ReconciledStatus\s*=\s*N'CANCELLED_IN_WS'/i.test(s)) {
      const row = withdrawals.find(w => Number(w.Id) === Number(p.id));
      if (row) {
        row.ReconciledStatus = 'CANCELLED_IN_WS';
        if (row.QuarantineStatus === 'PENDING') row.QuarantineStatus = 'SOURCE_CANCELLED';
      }
      return { rowsAffected: [row ? 1 : 0] };
    }
    if (/UPDATE\s+wf\.GiveawayWithdrawal/i.test(s) && /SET\s+ReconciledStatus\s*=\s*N'DELETED_IN_WS'/i.test(s)) {
      const row = withdrawals.find(w => Number(w.Id) === Number(p.id));
      if (row) {
        row.ReconciledStatus = 'DELETED_IN_WS';
        if (row.QuarantineStatus === 'PENDING') row.QuarantineStatus = 'SOURCE_CANCELLED';
      }
      return { rowsAffected: [row ? 1 : 0] };
    }
    if (/UPDATE\s+wf\.GiveawayWithdrawal/i.test(s) && /SET\s+QuarantineStatus\s*=\s*N'SOURCE_CANCELLED'/i.test(s)) {
      const row = withdrawals.find(w => Number(w.Id) === Number(p.id));
      if (row) row.QuarantineStatus = 'SOURCE_CANCELLED';
      return { rowsAffected: [row ? 1 : 0] };
    }

    // UPDATE withdrawal: unsettle APP
    if (/UPDATE\s+wf\.GiveawayWithdrawal/i.test(s) && /SET\s+ReconciledStatus\s*=\s*N'UNMATCHED'/i.test(s)) {
      const row = withdrawals.find(w => Number(w.Id) === Number(p.mid) && w.Source === 'APP' && w.ReconciledStatus === 'SETTLED');
      if (row) { row.ReconciledStatus = 'UNMATCHED'; row.MatchedWithdrawalId = null; }
      return { rowsAffected: [row ? 1 : 0] };
    }
    // UPDATE withdrawal: settle APP / MATCHED_APP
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

    // UPDATE withdrawal: Bug 1 full field update
    if (/UPDATE\s+wf\.GiveawayWithdrawal/i.test(s) && /SET\s+Qty\s*=/i.test(s)) {
      const row = withdrawals.find(w => Number(w.Id) === Number(p.id));
      if (row) {
        row.Qty = Number(p.qty);
        row.SalesUserId = p.su;
        row.EmpId = p.ei;
        row.EmpCode = p.ec;
        row.Region = p.rg;
        row.GoodId = p.gid;
        row.GoodCode = p.gc;
        row.GoodName = p.gn;
        row.Brand = p.br;
        row.ItemName = p.it;
        row.IssueDate = p.idt;
        row.PeriodYear = p.y;
        row.IssueMonth = p.mo;
        row.WinSpeedDocuNo = p.docuNo;
        row.WinSpeedDocuType = p.docuType;
        row.Note = p.nt;
        row.ReconciledStatus = p.status;
        row.MatchedWithdrawalId = p.mid;
      }
      return { rowsAffected: [row ? 1 : 0] };
    }

    // UPDATE withdrawal: set quarantine (sync)
    if (/UPDATE\s+wf\.GiveawayWithdrawal/i.test(s) && /SET\s+QuarantinedQty\s*=\s*@qq/i.test(s)) {
      const row = withdrawals.find(w => Number(w.Id) === Number(p.wsId));
      if (row) {
        row.QuarantinedQty = Number(p.qq);
        row.QuarantineStatus = 'PENDING';
        row.QuarantineIncidentId = p.incId;
      }
      return { rowsAffected: [row ? 1 : 0] };
    }

    // UPDATE withdrawal: clear quarantine on sync edit
    if (/UPDATE\s+wf\.GiveawayWithdrawal/i.test(s) && /WHERE\s+Id\s*=\s*@wsId/i.test(s) && /QuarantineStatus\s*=\s*N'CLEARED'/i.test(s)) {
      const row = withdrawals.find(w => Number(w.Id) === Number(p.wsId));
      if (row) {
        row.QuarantinedQty = 0;
        row.QuarantineStatus = 'CLEARED';
      }
      return { rowsAffected: [row ? 1 : 0] };
    }

    // UPDATE withdrawal: resolve REASSIGN_USER
    if (/UPDATE\s+wf\.GiveawayWithdrawal/i.test(s) && /SET\s+SalesUserId\s*=\s*@targetUserId/i.test(s)) {
      const row = withdrawals.find(w => Number(w.Id) === Number(p.id));
      if (row) {
        row.SalesUserId = p.targetUserId;
        row.EmpId = p.targetEmpId;
        row.EmpCode = p.targetEmpCode;
        row.Region = p.targetRegion;
        row.QuarantinedQty = 0;
        row.QuarantineStatus = 'CLEARED';
        row.QuarantineResolvedBy = p.resolvedBy;
        row.QuarantineResolvedActorId = p.actorId;
        row.QuarantineResolutionNote = p.note;
        row.QuarantineResolvedAt = new Date().toISOString();
      }
      return { rowsAffected: [row ? 1 : 0] };
    }

    // UPDATE withdrawal: resolve APPLY_TO_QUOTA / ACK_SOURCE_CANCELLED
    if (/UPDATE\s+wf\.GiveawayWithdrawal/i.test(s) && /QuarantineResolvedBy\s*=\s*@resolvedBy/i.test(s)) {
      const row = withdrawals.find(w => Number(w.Id) === Number(p.id));
      if (row) {
        row.QuarantinedQty = 0;
        row.QuarantineStatus = 'CLEARED';
        row.QuarantineResolvedBy = p.resolvedBy;
        row.QuarantineResolvedActorId = p.actorId;
        row.QuarantineResolutionNote = p.note;
        row.QuarantineResolvedAt = new Date().toISOString();
      }
      return { rowsAffected: [row ? 1 : 0] };
    }

    // RuleIncident lookup by IncidentKey
    if (/FROM\s+wf\.RuleIncident/i.test(s) && /WHERE\s+IncidentKey\s*=\s*@key/i.test(s)) {
      const hit = incidents.find(i => i.IncidentKey === p.key);
      return { recordset: hit ? [{ Id: hit.Id }] : [] };
    }

    // RuleIncident ACK update
    if (/UPDATE\s+wf\.RuleIncident/i.test(s) && /SET\s+Status\s*=\s*'ACK'/i.test(s)) {
      const inc = incidents.find(i => Number(i.Id) === Number(p.incId) && i.Status === 'OPEN');
      if (inc) {
        inc.Status = 'ACK';
        inc.AckBy = p.ackBy;
        inc.AckAt = new Date().toISOString();
        inc.AckNote = p.ackNote;
        inc.ResolutionCode = 'MANUAL_ACK';
      }
      return { rowsAffected: [inc ? 1 : 0] };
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

  async function recordIncidentTx(_tx, inc) {
    let existing = incidents.find(i => i.IncidentKey === inc.key);
    if (!existing) {
      const spec = INCIDENT_TYPES[inc.type];
      existing = {
        Id: nextIncId++,
        IncidentKey: inc.key,
        IncidentType: inc.type,
        Severity: spec.severity,
        TriageTier: spec.triageTier,
        SOID: inc.soid,
        DocuNo: inc.docuNo,
        WghdId: inc.wghdId,
        Detail: inc.detail,
        OccurredAt: inc.occurredAt,
        OriginSource: inc.originSource,
        Status: 'OPEN',
        ResolutionCode: null,
        AckBy: null,
        AckAt: null,
        AckNote: null,
      };
      incidents.push(existing);
    }
  }

  return {
    changeEvents,
    broadcasts,
    withdrawals,
    budgets,
    incidents,
    deps: {
      wfQuery: runSql,
      wfTransaction: async (fn) => fn(fakeTx),
      assertPrimaryDatabase: async () => {},
      logChangeEvent: async (_tx, evt) => { changeEvents.push(evt); },
      recordIncidentTx,
      broadcast: (evt, data) => { broadcasts.push({ evt, data }); },
    },
  };
}

test('GIVEAWAY_IC_OVER_QUOTA is registered as HIGH + MANUAL_REVIEW', () => {
  const spec = INCIDENT_TYPES.GIVEAWAY_IC_OVER_QUOTA;
  assert.ok(spec);
  assert.equal(spec.severity, 'HIGH');
  assert.equal(spec.triageTier, TRIAGE_TIERS.MANUAL_REVIEW);
});

test('Bug 1: WinSpeed edit to SaveEmpID / EmpCode / SalesUserId / Region propagates and un-settles stale APP match', async () => {
  const db = makeQuarantineFakeDb({
    budgets: [
      { Id: 1, SalesUserId: 35, EmpCode: 'EMP-00035', Region: 'ภาคเหนือ', PeriodYear: 2569, GoodId: '31075', BudgetQty: 500 },
      { Id: 2, SalesUserId: 34, EmpCode: 'EMP-00034', Region: 'ภาคกลาง-ตะวันตก', PeriodYear: 2569, GoodId: '31075', BudgetQty: 500 },
    ],
    withdrawals: [
      {
        Id: 10, Source: 'APP', SalesUserId: 35, EmpCode: 'EMP-00035', Region: 'ภาคเหนือ',
        PeriodYear: 2569, GoodId: '31075', Qty: 100, IssueDate: '2026-12-21',
        ReconciledStatus: 'SETTLED', MatchedWithdrawalId: 153,
      },
      {
        Id: 153, Source: 'WINSPEED_IC', WinSpeedDocuId: 46113, WinSpeedListNo: 1,
        WinSpeedDocuNo: 'SP6912-087', WinSpeedDocuType: 703,
        SalesUserId: 35, EmpId: '7001', EmpCode: 'EMP-00035', Region: 'ภาคเหนือ',
        PeriodYear: 2569, IssueMonth: 12, IssueDate: '2026-12-21',
        GoodId: '31075', GoodCode: 'BG00063', GoodName: 'กระเป๋า สูตรทดสอบ',
        Brand: 'รถเกษตร', ItemName: 'กระเป๋า', Qty: 100,
        ReconciledStatus: 'MATCHED_APP', MatchedWithdrawalId: 10,
      },
    ],
    icRows: [
      {
        DocuID: 46113, DocuType: 703, DocuNo: 'SP6912-087', DocuDate: '2026-12-21',
        CancelFlag: 'N', DocuStatus: 'N', ListNo: 1,
        GoodID: 31075, GoodCode: 'BG00063', GoodName: 'กระเป๋า สูตรทดสอบ', Qty: 100,
        SaveEmpID: 7002, EmpCode: 'EMP-00034', SalesUserId: 34, PositionCode: 'SALE-CENTRAL',
      },
    ],
  });

  const res = await syncWinSpeedGiveawayIssues({ force: true, deps: db.deps });
  assert.equal(res.updated, 1);
  assert.equal(res.inserted, 0);

  const ws = db.withdrawals.find(w => w.Id === 153);
  const app = db.withdrawals.find(w => w.Id === 10);
  assert.equal(ws.SalesUserId, 34);
  assert.equal(ws.EmpId, '7002');
  assert.equal(ws.EmpCode, 'EMP-00034');
  assert.equal(ws.Region, 'ภาคกลาง-ตะวันตก');
  assert.equal(ws.ReconciledStatus, 'UNMATCHED');
  assert.equal(ws.MatchedWithdrawalId, null);
  assert.equal(app.ReconciledStatus, 'UNMATCHED');
  assert.equal(app.MatchedWithdrawalId, null);

  const evt = db.changeEvents.find(e => e.action === 'UPDATE_WINSPEED_IC');
  assert.ok(evt);
  assert.equal(evt.beforeJson.empCode, 'EMP-00035');
  assert.equal(evt.afterJson.empCode, 'EMP-00034');
  assert.equal(evt.beforeJson.region, 'ภาคเหนือ');
  assert.equal(evt.afterJson.region, 'ภาคกลาง-ตะวันตก');
  // Pre-effective-date (2026-12-21 < 2026-12-30): zero incidents created
  assert.equal(db.incidents.length, 0);
});

test('Bug 2: Deleted ListNo on active 703 doc marks DELETED_IN_WS, flips PENDING to SOURCE_CANCELLED, and keeps incident OPEN', async () => {
  const db = makeQuarantineFakeDb({
    incidents: [
      { Id: 77, IncidentKey: 'GIVEAWAY_IC_OVER_QUOTA:46076:2', IncidentType: 'GIVEAWAY_IC_OVER_QUOTA', Status: 'OPEN' },
    ],
    withdrawals: [
      {
        Id: 90, Source: 'APP', SalesUserId: 36, EmpCode: 'EMP-00036', Region: 'ภาคอีสานกลาง',
        PeriodYear: 2569, GoodId: '31010', Qty: 100, IssueDate: '2026-12-04',
        ReconciledStatus: 'SETTLED', MatchedWithdrawalId: 94,
      },
      {
        Id: 93, Source: 'WINSPEED_IC', WinSpeedDocuId: 46076, WinSpeedListNo: 1,
        WinSpeedDocuNo: 'SP6912-041', WinSpeedDocuType: 703,
        SalesUserId: 36, EmpId: '7003', EmpCode: 'EMP-00036', Region: 'ภาคอีสานกลาง',
        PeriodYear: 2569, IssueMonth: 12, IssueDate: '2026-12-04',
        GoodId: '31001', GoodCode: 'PM00001', GoodName: 'เสื้อ',
        Brand: 'รถเกษตร', ItemName: 'เสื้อ', Qty: 30,
        ReconciledStatus: 'UNMATCHED', MatchedWithdrawalId: null,
      },
      {
        Id: 94, Source: 'WINSPEED_IC', WinSpeedDocuId: 46076, WinSpeedListNo: 2,
        WinSpeedDocuNo: 'SP6912-041', WinSpeedDocuType: 703,
        SalesUserId: 36, EmpId: '7003', EmpCode: 'EMP-00036', Region: 'ภาคอีสานกลาง',
        PeriodYear: 2569, IssueMonth: 12, IssueDate: '2026-12-04',
        GoodId: '31010', GoodCode: 'BG00010', GoodName: 'กระเป๋า',
        Brand: 'รถเกษตร', ItemName: 'กระเป๋า', Qty: 100,
        QuarantinedQty: 40, QuarantineStatus: 'PENDING', QuarantineIncidentId: 77,
        ReconciledStatus: 'MATCHED_APP', MatchedWithdrawalId: 90,
      },
    ],
    // WinSpeed now only has ListNo 1 (ListNo 2 was deleted)
    icRows: [
      {
        DocuID: 46076, DocuType: 703, DocuNo: 'SP6912-041', DocuDate: '2026-12-04',
        CancelFlag: 'N', DocuStatus: 'N', ListNo: 1,
        GoodID: 31001, GoodCode: 'PM00001', GoodName: 'เสื้อ', Qty: 30,
        SaveEmpID: 7003, EmpCode: 'EMP-00036', SalesUserId: 36, PositionCode: 'SALE-ISAN-M',
      },
    ],
  });

  const res = await syncWinSpeedGiveawayIssues({ force: true, deps: db.deps });
  assert.equal(res.deleted, 1);

  const line2 = db.withdrawals.find(w => w.Id === 94);
  const app = db.withdrawals.find(w => w.Id === 90);
  const inc = db.incidents.find(i => i.Id === 77);
  assert.equal(line2.ReconciledStatus, 'DELETED_IN_WS');
  assert.equal(line2.QuarantineStatus, 'SOURCE_CANCELLED');
  assert.equal(app.ReconciledStatus, 'UNMATCHED');
  assert.equal(app.MatchedWithdrawalId, null);
  assert.equal(inc.Status, 'OPEN'); // NEVER auto-ACK
  assert.ok(db.changeEvents.some(e => e.action === 'DELETE_LINE_WINSPEED_IC' && e.entityId === '94'));
});

test('Bug 2 safety: deletion sweep does not run when WinSpeed IC query fails', async () => {
  const db = makeQuarantineFakeDb({
    throwOnIcQuery: true,
    withdrawals: [
      {
        Id: 94, Source: 'WINSPEED_IC', WinSpeedDocuId: 46076, WinSpeedListNo: 2,
        WinSpeedDocuNo: 'SP6912-041', WinSpeedDocuType: 703, IssueDate: '2026-12-04',
        GoodCode: 'BG00010', ReconciledStatus: 'UNMATCHED',
      },
    ],
  });

  await assert.rejects(() => syncWinSpeedGiveawayIssues({ force: true, deps: db.deps }), /WINSPEED_QUERY_FAILED/);
  assert.equal(db.withdrawals[0].ReconciledStatus, 'UNMATCHED');
});

test('Pre-effective-date over-quota / zero-budget docs do NOT quarantine or create incidents', async () => {
  const db = makeQuarantineFakeDb({
    budgets: [], // zero budget!
    icRows: [
      {
        DocuID: 70001, DocuType: 703, DocuNo: 'SP6912-099', DocuDate: '2026-12-29',
        CancelFlag: 'N', DocuStatus: 'N', ListNo: 1,
        GoodID: 31015, GoodCode: 'PM00015', GoodName: 'ปฏิทิน', Qty: 500,
        SaveEmpID: 7051, EmpCode: 'EMP-00051', SalesUserId: 51, PositionCode: 'PROMO-STAFF',
      },
    ],
  });

  const res = await syncWinSpeedGiveawayIssues({ force: true, deps: db.deps });
  assert.equal(res.inserted, 1);
  assert.equal(res.quarantined, 0);
  assert.equal(db.withdrawals[0].QuarantinedQty, 0);
  assert.equal(db.withdrawals[0].QuarantineStatus, null);
  assert.equal(db.incidents.length, 0);
});

test('Post-effective-date: partial over-quota, zero-budget, and settled APP (no double-deduction)', async () => {
  const db = makeQuarantineFakeDb({
    budgets: [
      { Id: 1, SalesUserId: 10, EmpCode: 'EMP-00034', Region: 'ภาคกลาง-ตะวันตก', PeriodYear: 2569, GoodId: '31001', BudgetQty: 100 },
      { Id: 2, SalesUserId: 20, EmpCode: 'EMP-00035', Region: 'ภาคเหนือ', PeriodYear: 2569, GoodId: '31001', BudgetQty: 100 },
    ],
    withdrawals: [
      // Rep 10 already withdrew 80 -> remaining 20
      {
        Id: 1, Source: 'APP', SalesUserId: 10, EmpCode: 'EMP-00034', Region: 'ภาคกลาง-ตะวันตก',
        PeriodYear: 2569, GoodId: '31001', Qty: 80, IssueDate: '2026-12-20', ReconciledStatus: 'UNMATCHED', QuarantinedQty: 0,
      },
      // Rep 20 has APP row for 100 that will be settled by the 703 below -> must NOT double-deduct!
      {
        Id: 2, Source: 'APP', SalesUserId: 20, EmpCode: 'EMP-00035', Region: 'ภาคเหนือ',
        PeriodYear: 2569, GoodId: '31001', Qty: 100, IssueDate: '2026-12-30', ReconciledStatus: 'UNMATCHED', QuarantinedQty: 0,
      },
    ],
    icRows: [
      // Partial over-quota: Rep 10 has 20 left, issues 50 -> deduct 20, quarantine 30
      {
        DocuID: 80001, DocuType: 703, DocuNo: 'SP6912-101', DocuDate: '2026-12-30',
        CancelFlag: 'N', DocuStatus: 'N', ListNo: 1,
        GoodID: 31001, GoodCode: 'PM00001', GoodName: 'เสื้อแขนยาว', Qty: 50,
        SaveEmpID: 100, EmpCode: 'EMP-00034', SalesUserId: 10, PositionCode: 'SALE-CENTRAL',
      },
      // Zero-budget: Rep 30 has NO budget row, issues 40 -> deduct 0, quarantine 40
      {
        DocuID: 80002, DocuType: 703, DocuNo: 'SP6912-102', DocuDate: '2026-12-30',
        CancelFlag: 'N', DocuStatus: 'N', ListNo: 1,
        GoodID: 31001, GoodCode: 'PM00001', GoodName: 'เสื้อแขนยาว', Qty: 40,
        SaveEmpID: 300, EmpCode: 'EMP-00058', SalesUserId: 30, PositionCode: 'PROMO-STAFF',
      },
      // Exact APP match: Rep 20 has 100 budget & 100 APP row settled by this 703 -> quarantine 0
      {
        DocuID: 80003, DocuType: 703, DocuNo: 'SP6912-103', DocuDate: '2026-12-30',
        CancelFlag: 'N', DocuStatus: 'N', ListNo: 1,
        GoodID: 31001, GoodCode: 'PM00001', GoodName: 'เสื้อแขนยาว', Qty: 100,
        SaveEmpID: 200, EmpCode: 'EMP-00035', SalesUserId: 20, PositionCode: 'SALE-NORTH',
      },
    ],
  });

  const res = await syncWinSpeedGiveawayIssues({ force: true, deps: db.deps });
  assert.equal(res.inserted, 3);
  assert.equal(res.settledApp, 1);
  assert.equal(res.quarantined, 2);

  const ws101 = db.withdrawals.find(w => w.WinSpeedDocuNo === 'SP6912-101');
  const ws102 = db.withdrawals.find(w => w.WinSpeedDocuNo === 'SP6912-102');
  const ws103 = db.withdrawals.find(w => w.WinSpeedDocuNo === 'SP6912-103');

  assert.equal(ws101.QuarantinedQty, 30);
  assert.equal(ws101.QuarantineStatus, 'PENDING');
  assert.ok(ws101.QuarantineIncidentId > 0);

  assert.equal(ws102.QuarantinedQty, 40);
  assert.equal(ws102.QuarantineStatus, 'PENDING');
  assert.ok(ws102.QuarantineIncidentId > 0);

  assert.equal(ws103.QuarantinedQty, 0);
  assert.equal(ws103.QuarantineStatus, null);
  assert.equal(ws103.ReconciledStatus, 'MATCHED_APP');

  assert.equal(db.incidents.length, 2);
  const inc101 = db.incidents.find(i => i.Id === ws101.QuarantineIncidentId);
  assert.equal(inc101.IncidentKey, 'GIVEAWAY_IC_OVER_QUOTA:80001:1');
  assert.equal(inc101.IncidentType, 'GIVEAWAY_IC_OVER_QUOTA');
  assert.equal(inc101.Severity, 'HIGH');
  assert.equal(inc101.TriageTier, 'MANUAL_REVIEW');
  assert.equal(inc101.OriginSource, 'WINSPEED_DIRECT');
  assert.equal(inc101.Status, 'OPEN');
  assert.match(inc101.Detail, /SP6912-101/);
  assert.match(inc101.Detail, /พักยอดรอตรวจ 30/);
  assert.ok(db.broadcasts.some(b => b.evt === 'incidents:updated'));
  assert.ok(db.broadcasts.some(b => b.evt === 'giveaway:updated'));

  // Cancel SP6912-101 in WinSpeed -> SOURCE_CANCELLED, incident stays OPEN
  db.deps.wfQuery = db.deps.wfQuery; // unchanged reference
  const icRow101 = {
    DocuID: 80001, DocuType: 703, DocuNo: 'SP6912-101', DocuDate: '2026-12-30',
    CancelFlag: 'Y', DocuStatus: 'C', ListNo: 1,
    GoodID: 31001, GoodCode: 'PM00001', GoodName: 'เสื้อแขนยาว', Qty: 50,
    SaveEmpID: 100, EmpCode: 'EMP-00034', SalesUserId: 10, PositionCode: 'SALE-CENTRAL',
  };
  const db2 = makeQuarantineFakeDb({
    budgets: db.budgets,
    withdrawals: db.withdrawals,
    incidents: db.incidents,
    icRows: [icRow101, ...[
      {
        DocuID: 80002, DocuType: 703, DocuNo: 'SP6912-102', DocuDate: '2026-12-30',
        CancelFlag: 'N', DocuStatus: 'N', ListNo: 1,
        GoodID: 31001, GoodCode: 'PM00001', GoodName: 'เสื้อแขนยาว', Qty: 40,
        SaveEmpID: 300, EmpCode: 'EMP-00058', SalesUserId: 30, PositionCode: 'PROMO-STAFF',
      },
      {
        DocuID: 80003, DocuType: 703, DocuNo: 'SP6912-103', DocuDate: '2026-12-30',
        CancelFlag: 'N', DocuStatus: 'N', ListNo: 1,
        GoodID: 31001, GoodCode: 'PM00001', GoodName: 'เสื้อแขนยาว', Qty: 100,
        SaveEmpID: 200, EmpCode: 'EMP-00035', SalesUserId: 20, PositionCode: 'SALE-NORTH',
      },
    ]],
  });
  const r2 = await syncWinSpeedGiveawayIssues({ force: true, deps: db2.deps });
  assert.equal(r2.cancelled, 1);
  assert.equal(ws101.ReconciledStatus, 'CANCELLED_IN_WS');
  assert.equal(ws101.QuarantineStatus, 'SOURCE_CANCELLED');
  assert.equal(inc101.Status, 'OPEN');
});

test('Quarantine resolutions: APPLY_TO_QUOTA, REASSIGN_USER, ACK_SOURCE_CANCELLED + validation + scoping', async () => {
  const manager = { sub: 1, id: 1, role: 'MANAGER', roles: ['MANAGER'] };
  const sales10 = { sub: 10, id: 10, role: 'SALES', roles: ['SALES'] };
  const db = makeQuarantineFakeDb({
    users: [
      { Id: 10, EmpId: 100, PositionCode: 'SALE-CENTRAL', IsActive: true, DisplayName: 'Rep A' },
      { Id: 20, EmpId: 200, PositionCode: 'SALE-NORTH', IsActive: true, DisplayName: 'Rep B' },
      { Id: 99, EmpId: 999, PositionCode: 'SALE-EAST', IsActive: false, DisplayName: 'Inactive' },
    ],
    emps: [
      { EmpID: 200, EmpCode: 'EMP-00035' },
    ],
    budgets: [
      { Id: 1, SalesUserId: 10, Region: 'ภาคกลาง-ตะวันตก', PeriodYear: 2569, GoodId: '31001', Brand: 'รถเกษตร', ItemName: 'เสื้อ', BudgetQty: 100 },
      { Id: 2, SalesUserId: 20, Region: 'ภาคเหนือ', PeriodYear: 2569, GoodId: '31001', Brand: 'รถเกษตร', ItemName: 'เสื้อ', BudgetQty: 80 },
    ],
    openDraftLines: [
      // Rep 10 has 20 committed on open draft -> if remaining is 30, net available = 10 (< 30)
      { SoId: 'D1', SalesUserId: 10, GoodId: '31001', GoodName: 'เสื้อแขนยาว', QtyTon: 0, QtyBag: 20 },
    ],
    incidents: [
      { Id: 1, IncidentKey: 'GIVEAWAY_IC_OVER_QUOTA:1001:1', Status: 'OPEN' },
      { Id: 2, IncidentKey: 'GIVEAWAY_IC_OVER_QUOTA:1002:1', Status: 'OPEN' },
      { Id: 3, IncidentKey: 'GIVEAWAY_IC_OVER_QUOTA:1003:1', Status: 'OPEN' },
    ],
    withdrawals: [
      // #201: APPLY_TO_QUOTA candidate (Qty 100, Quarantined 30 -> effective 70, remaining 30, openDraft 20 -> avail 10 < 30!)
      {
        Id: 201, Source: 'WINSPEED_IC', SalesUserId: 10, EmpCode: 'EMP-00034', Region: 'ภาคกลาง-ตะวันตก',
        PeriodYear: 2569, GoodId: '31001', GoodCode: 'PM00001', Qty: 100,
        QuarantinedQty: 30, QuarantineStatus: 'PENDING', QuarantineIncidentId: 1, ReconciledStatus: 'UNMATCHED',
      },
      // #202: REASSIGN_USER candidate (Qty 50, Quarantined 50 -> transfer to Rep 20 who has 80)
      {
        Id: 202, Source: 'WINSPEED_IC', SalesUserId: 30, EmpCode: 'EMP-00058', Region: 'ส่วนกลาง / อื่นๆ',
        PeriodYear: 2569, GoodId: '31001', GoodCode: 'PM00001', Qty: 50,
        QuarantinedQty: 50, QuarantineStatus: 'PENDING', QuarantineIncidentId: 2, ReconciledStatus: 'UNMATCHED',
      },
      // #203: ACK_SOURCE_CANCELLED candidate
      {
        Id: 203, Source: 'WINSPEED_IC', SalesUserId: 10, EmpCode: 'EMP-00034', Region: 'ภาคกลาง-ตะวันตก',
        PeriodYear: 2569, GoodId: '31001', GoodCode: 'PM00001', Qty: 40,
        QuarantinedQty: 40, QuarantineStatus: 'SOURCE_CANCELLED', QuarantineIncidentId: 3, ReconciledStatus: 'DELETED_IN_WS',
      },
    ],
  });

  // Scoping: sales10 sees only own rows; manager sees all
  const repView = await listQuarantinedWithdrawals({ queryFn: db.deps.wfQuery, user: sales10, year: 2569, status: 'ALL' });
  assert.equal(repView.items.length, 2);
  const mgrView = await listQuarantinedWithdrawals({ queryFn: db.deps.wfQuery, user: manager, year: 2569, status: 'ALL' });
  assert.equal(mgrView.items.length, 3);
  assert.deepEqual(mgrView.summary, { pendingCount: 2, pendingQty: 80, sourceCancelledCount: 1, clearedCount: 0 });

  // Validation: empty note rejected
  await assert.rejects(
    () => resolveQuarantinedWithdrawal({ withdrawalId: 201, action: 'APPLY_TO_QUOTA', note: '   ', user: manager, deps: db.deps }),
    (err) => err.status === 400 && err.code === 'NOTE_REQUIRED'
  );

  // APPLY_TO_QUOTA fails 409 because openDrafts (20) reduces available from 30 to 10 (< 30)
  await assert.rejects(
    () => resolveQuarantinedWithdrawal({ withdrawalId: 201, action: 'APPLY_TO_QUOTA', note: 'ลองตัดยอด', user: manager, deps: db.deps }),
    (err) => err.status === 409 && err.code === 'QUARANTINE_QUOTA_INSUFFICIENT'
  );

  // Raise budget for Rep 10 to 120 -> remaining 50, openDraft 20 -> avail 30 >= 30 -> succeeds!
  db.budgets[0].BudgetQty = 120;
  const rApply = await resolveQuarantinedWithdrawal({
    withdrawalId: 201, action: 'APPLY_TO_QUOTA', note: 'เพิ่มโควต้าแล้วอนุมัติตัดยอด', user: manager, deps: db.deps,
  });
  assert.equal(rApply.quarantineStatus, 'CLEARED');
  assert.equal(db.withdrawals.find(w => w.Id === 201).QuarantinedQty, 0);
  assert.equal(db.incidents.find(i => i.Id === 1).Status, 'ACK');
  assert.equal(db.incidents.find(i => i.Id === 1).ResolutionCode, 'MANUAL_ACK');

  // REASSIGN_USER rejects inactive user
  await assert.rejects(
    () => resolveQuarantinedWithdrawal({ withdrawalId: 202, action: 'REASSIGN_USER', targetUserId: 99, note: 'โอน', user: manager, deps: db.deps }),
    (err) => err.status === 400 && err.code === 'TARGET_USER_INVALID'
  );

  // REASSIGN_USER to Rep 20 succeeds (80 >= 50)
  const rReassign = await resolveQuarantinedWithdrawal({
    withdrawalId: 202, action: 'REASSIGN_USER', targetUserId: 20, note: 'โอนให้ภาคเหนือ', user: manager, deps: db.deps,
  });
  assert.equal(rReassign.quarantineStatus, 'CLEARED');
  const w202 = db.withdrawals.find(w => w.Id === 202);
  assert.equal(w202.SalesUserId, 20);
  assert.equal(w202.EmpCode, 'EMP-00035');
  assert.equal(w202.Region, 'ภาคเหนือ');
  assert.equal(w202.QuarantinedQty, 0);
  assert.equal(db.incidents.find(i => i.Id === 2).Status, 'ACK');

  // ACK_SOURCE_CANCELLED fails on already-cleared row, succeeds on SOURCE_CANCELLED row #203
  await assert.rejects(
    () => resolveQuarantinedWithdrawal({ withdrawalId: 201, action: 'ACK_SOURCE_CANCELLED', note: 'test', user: manager, deps: db.deps }),
    (err) => err.status === 409 && err.code === 'QUARANTINE_NOT_SOURCE_CANCELLED'
  );
  const rAck = await resolveQuarantinedWithdrawal({
    withdrawalId: 203, action: 'ACK_SOURCE_CANCELLED', note: 'รับทราบเอกสารลบใน WinSpeed', user: manager, deps: db.deps,
  });
  assert.equal(rAck.quarantineStatus, 'CLEARED');
  assert.equal(db.incidents.find(i => i.Id === 3).Status, 'ACK');
  assert.match(db.incidents.find(i => i.Id === 3).AckNote, /ยกเลิก\/ลบใน WinSpeed/);

  // Summary updated
  const sum = await getPendingQuarantineSummary(db.deps.wfQuery, 2569);
  assert.deepEqual(sum, { pendingCount: 0, pendingQty: 0, sourceCancelledCount: 0, clearedCount: 3 });
});

test('getOrphanIcWithdrawals groups WINSPEED_IC rows without matching GiveawayBudget', async () => {
  const db = makeQuarantineFakeDb({
    budgets: [
      { Id: 1, SalesUserId: 10, Region: 'ภาคกลาง-ตะวันตก', PeriodYear: 2569, GoodId: '31001' },
    ],
    withdrawals: [
      { Id: 1, Source: 'WINSPEED_IC', SalesUserId: 10, EmpCode: 'EMP-00034', Region: 'ภาคกลาง-ตะวันตก', PeriodYear: 2569, GoodId: '31001', GoodCode: 'PM00001', GoodName: 'เสื้อ', Qty: 10, WinSpeedDocuNo: 'SP6912-001', ReconciledStatus: 'UNMATCHED' },
      { Id: 2, Source: 'WINSPEED_IC', SalesUserId: 30, EmpCode: 'EMP-00058', Region: 'ส่วนกลาง / อื่นๆ', PeriodYear: 2569, GoodId: '31015', GoodCode: 'PM00015', GoodName: 'ปฏิทิน', Qty: 200, WinSpeedDocuNo: 'SP6912-011', ReconciledStatus: 'UNMATCHED' },
      { Id: 3, Source: 'WINSPEED_IC', SalesUserId: 30, EmpCode: 'EMP-00058', Region: 'ส่วนกลาง / อื่นๆ', PeriodYear: 2569, GoodId: '31015', GoodCode: 'PM00015', GoodName: 'ปฏิทิน', Qty: 300, WinSpeedDocuNo: 'SP6912-088', ReconciledStatus: 'UNMATCHED' },
      { Id: 4, Source: 'WINSPEED_IC', SalesUserId: 30, EmpCode: 'EMP-00058', Region: 'ส่วนกลาง / อื่นๆ', PeriodYear: 2569, GoodId: '31015', GoodCode: 'PM00015', GoodName: 'ปฏิทิน', Qty: 50, WinSpeedDocuNo: 'SP6912-099', ReconciledStatus: 'DELETED_IN_WS' },
    ],
  });

  const orphans = await getOrphanIcWithdrawals(db.deps.wfQuery, 2569);
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].GoodCode, 'PM00015');
  assert.equal(orphans[0].EmpCode, 'EMP-00058');
  assert.equal(orphans[0].Qty, 500);
  assert.equal(orphans[0].Count, 2);
  assert.deepEqual(orphans[0].DocuNos, ['SP6912-011', 'SP6912-088']);
});

test('Phase 2: APP_NATIVE_IC is recognized (zero double-deduction), preserves Source, and VOIDED_IN_APP is never overwritten', async () => {
  const db = makeQuarantineFakeDb({
    budgets: [
      { Id: 1, SalesUserId: 10, EmpCode: 'EMP-00034', Region: 'ภาคกลาง-ตะวันตก', PeriodYear: 2569, GoodId: '31001', BudgetQty: 200 },
    ],
    withdrawals: [
      // Issued natively by Sale-App (DocuID 90001, ListNo 1)
      {
        Id: 301, Source: 'APP_NATIVE_IC', WinSpeedDocuId: 90001, WinSpeedListNo: 1,
        WinSpeedDocuNo: 'SP6912-200', WinSpeedDocuType: 703,
        SalesUserId: 10, EmpId: '100', EmpCode: 'EMP-00034', Region: 'ภาคกลาง-ตะวันตก',
        PeriodYear: 2569, IssueMonth: 12, IssueDate: '2026-12-30',
        GoodId: '31001', GoodCode: 'PM00001', GoodName: 'เสื้อแขนยาว',
        Brand: 'ทั่วไป', ItemName: 'เสื้อแขนยาว', Qty: 50,
        ReconciledStatus: 'UNMATCHED', MatchedWithdrawalId: null, QuarantinedQty: 0,
      },
      // Voided natively by Sale-App (CancelFlag=Y in WinSpeed) -> must stay VOIDED_IN_APP
      {
        Id: 302, Source: 'APP_NATIVE_IC', WinSpeedDocuId: 90002, WinSpeedListNo: 1,
        WinSpeedDocuNo: 'SP6912-201', WinSpeedDocuType: 703,
        SalesUserId: 10, EmpId: '100', EmpCode: 'EMP-00034', Region: 'ภาคกลาง-ตะวันตก',
        PeriodYear: 2569, IssueMonth: 12, IssueDate: '2026-12-30',
        GoodId: '31001', GoodCode: 'PM00001', GoodName: 'เสื้อแขนยาว',
        Brand: 'ทั่วไป', ItemName: 'เสื้อแขนยาว', Qty: 20,
        ReconciledStatus: 'VOIDED_IN_APP', MatchedWithdrawalId: null, QuarantinedQty: 0,
      },
    ],
    icRows: [
      {
        DocuID: 90001, DocuType: 703, DocuNo: 'SP6912-200', DocuDate: '2026-12-30',
        CancelFlag: 'N', DocuStatus: 'N', ListNo: 1,
        GoodID: 31001, GoodCode: 'PM00001', GoodName: 'เสื้อแขนยาว', Qty: 50,
        SaveEmpID: 100, EmpCode: 'EMP-00034', SalesUserId: 10, PositionCode: 'SALE-CENTRAL',
      },
      {
        DocuID: 90002, DocuType: 703, DocuNo: 'SP6912-201', DocuDate: '2026-12-30',
        CancelFlag: 'Y', DocuStatus: 'C', ListNo: 1,
        GoodID: 31001, GoodCode: 'PM00001', GoodName: 'เสื้อแขนยาว', Qty: 20,
        SaveEmpID: 100, EmpCode: 'EMP-00034', SalesUserId: 10, PositionCode: 'SALE-CENTRAL',
      },
    ],
  });

  const res = await syncWinSpeedGiveawayIssues({ force: true, deps: db.deps });
  assert.equal(res.inserted, 0);
  assert.equal(res.updated, 0);
  assert.equal(res.cancelled, 0);
  assert.equal(res.deleted, 0);
  assert.equal(db.withdrawals.length, 2);
  assert.equal(db.withdrawals.find(w => w.Id === 301).Source, 'APP_NATIVE_IC');
  assert.equal(db.withdrawals.find(w => w.Id === 302).ReconciledStatus, 'VOIDED_IN_APP');
});

test('Phase 2: Editing or deleting an APP_NATIVE_IC line in WinSpeed Desktop reconciles cleanly', async () => {
  const db = makeQuarantineFakeDb({
    budgets: [
      { Id: 1, SalesUserId: 10, EmpCode: 'EMP-00034', Region: 'ภาคกลาง-ตะวันตก', PeriodYear: 2569, GoodId: '31001', BudgetQty: 200 },
    ],
    withdrawals: [
      {
        Id: 311, Source: 'APP_NATIVE_IC', WinSpeedDocuId: 90010, WinSpeedListNo: 1,
        WinSpeedDocuNo: 'SP6912-210', WinSpeedDocuType: 703,
        SalesUserId: 10, EmpId: '100', EmpCode: 'EMP-00034', Region: 'ภาคกลาง-ตะวันตก',
        PeriodYear: 2569, IssueMonth: 12, IssueDate: '2026-12-30',
        GoodId: '31001', GoodCode: 'PM00001', GoodName: 'เสื้อแขนยาว',
        Brand: 'รถเกษตร', ItemName: 'เสื้อแขนยาว', Qty: 50,
        ReconciledStatus: 'UNMATCHED', MatchedWithdrawalId: null, QuarantinedQty: 0,
      },
      {
        Id: 312, Source: 'APP_NATIVE_IC', WinSpeedDocuId: 90010, WinSpeedListNo: 2,
        WinSpeedDocuNo: 'SP6912-210', WinSpeedDocuType: 703,
        SalesUserId: 10, EmpId: '100', EmpCode: 'EMP-00034', Region: 'ภาคกลาง-ตะวันตก',
        PeriodYear: 2569, IssueMonth: 12, IssueDate: '2026-12-30',
        GoodId: '31001', GoodCode: 'PM00001', GoodName: 'เสื้อแขนยาว',
        Brand: 'รถเกษตร', ItemName: 'เสื้อแขนยาว', Qty: 30,
        ReconciledStatus: 'UNMATCHED', MatchedWithdrawalId: null, QuarantinedQty: 0,
      },
    ],
    // WinSpeed Desktop edited ListNo 1 qty 50->40 and deleted ListNo 2
    icRows: [
      {
        DocuID: 90010, DocuType: 703, DocuNo: 'SP6912-210', DocuDate: '2026-12-30',
        CancelFlag: 'N', DocuStatus: 'N', ListNo: 1,
        GoodID: 31001, GoodCode: 'PM00001', GoodName: 'เสื้อแขนยาว', Qty: 40,
        SaveEmpID: 100, EmpCode: 'EMP-00034', SalesUserId: 10, PositionCode: 'SALE-CENTRAL',
      },
    ],
  });

  const res = await syncWinSpeedGiveawayIssues({ force: true, deps: db.deps });
  assert.equal(res.inserted, 0);
  assert.equal(res.updated, 1);
  assert.equal(res.deleted, 1);
  assert.equal(db.withdrawals.find(w => w.Id === 311).Qty, 40);
  assert.equal(db.withdrawals.find(w => w.Id === 311).Source, 'APP_NATIVE_IC');
  assert.equal(db.withdrawals.find(w => w.Id === 312).ReconciledStatus, 'DELETED_IN_WS');
  assert.ok(db.changeEvents.some(e => e.action === 'DELETE_LINE_WINSPEED_IC' && e.afterJson.source === 'APP_NATIVE_IC'));
});

test('Phase 2: scanWrongGroupSpGiveawayDocs flags SP* non-1005 CRITICAL/MANUAL_REVIEW and respects strictEffectiveDate', async () => {
  assert.equal(INCIDENT_TYPES.GIVEAWAY_IC_WRONG_GROUP_CRITICAL.severity, 'CRITICAL');
  assert.equal(INCIDENT_TYPES.GIVEAWAY_IC_WRONG_GROUP_CRITICAL.triageTier, TRIAGE_TIERS.MANUAL_REVIEW);

  const db = makeQuarantineFakeDb({
    wrongGroupRows: [
      // Historical doc BEFORE strictEffectiveDate (both DocuDate and SaveTime) -> ignored
      {
        DocuID: 48001, DocuNo: 'SP6912-041/1', DocuDate: '2026-12-04', ListNo: 1,
        GoodID: 25065, GoodCode: '7-40000000BBCAR', GoodName: '40-0-0 เชิงผสม ตรารถเกษตร',
        GoodGroupID: 1003, GoodGroupName: 'ปุ๋ยเคมีสำเร็จรูป', Qty: 100, UnitName: 'ตัน',
        SaveTime: '2026-12-25 14:14:07',
      },
      // Backdated DocuDate BUT saved on/after strictEffectiveDate -> FLAGGED!
      {
        DocuID: 49999, DocuNo: 'SP6912-099/1', DocuDate: '2026-12-28', ListNo: 1,
        GoodID: 25065, GoodCode: '7-40000000BBCAR', GoodName: '40-0-0 เชิงผสม ตรารถเกษตร',
        GoodGroupID: 1003, GoodGroupName: 'ปุ๋ยเคมีสำเร็จรูป', Qty: 100, UnitName: 'ตัน',
        SaveTime: '2026-12-30 10:15:00',
      },
      // Normal Group 1005 row -> never flagged
      {
        DocuID: 50000, DocuNo: 'SP6912-300', DocuDate: '2026-12-30', ListNo: 1,
        GoodID: 31001, GoodCode: 'PM00001', GoodName: 'เสื้อแขนยาว',
        GoodGroupID: 1005, GoodGroupName: 'ส่งเสริมการขาย', Qty: 10, UnitName: 'ตัว',
        SaveTime: '2026-12-30 10:20:00',
      },
    ],
  });

  const direct = await scanWrongGroupSpGiveawayDocs({ strictEffectiveDate: '2026-12-30', deps: db.deps });
  assert.equal(direct.recorded, 1);
  assert.equal(db.incidents.length, 1);
  const inc = db.incidents[0];
  assert.equal(inc.IncidentKey, 'GIVEAWAY_IC_WRONG_GROUP:49999:1');
  assert.equal(inc.IncidentType, 'GIVEAWAY_IC_WRONG_GROUP_CRITICAL');
  assert.equal(inc.Severity, 'CRITICAL');
  assert.equal(inc.TriageTier, 'MANUAL_REVIEW');
  assert.equal(inc.OriginSource, 'WINSPEED_DIRECT');
  assert.equal(inc.DocuNo, 'SP6912-099/1');
  assert.match(inc.Detail, /7-40000000BBCAR/);
  assert.match(inc.Detail, /1003/);
  assert.match(inc.Detail, /100 ตัน/);
  assert.match(inc.Detail, /ไม่ใช่หมวดของแถม/);

  // Through syncWinSpeedGiveawayIssues: returns wrongGroupIncidents and emits incidents:updated
  const syncRes = await syncWinSpeedGiveawayIssues({ force: true, deps: db.deps });
  assert.equal(syncRes.wrongGroupIncidents, 1);
  assert.ok(db.broadcasts.some(b => b.evt === 'incidents:updated' && b.data.wrongGroupIncidents === 1));
});
