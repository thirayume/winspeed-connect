'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let state = {};
function resetState() {
  state = {
    users: {
      1: { Id: 1, Username: 'admin_u', DisplayName: 'Admin User', Role: 'ADMIN', EmpId: null, DeptId: null, InEMSales: false },
      20: { Id: 20, Username: 'acc_u', DisplayName: 'Accounting User', Role: 'ACCOUNTING', EmpId: null, DeptId: null, InEMSales: false },
      21: { Id: 21, Username: 'sales_a', DisplayName: 'Sales User A', Role: 'SALES', EmpId: 9021, DeptId: 101, EmpCode: 'S9021', InEMSales: true },
      22: { Id: 22, Username: 'sales_b', DisplayName: 'Sales User B', Role: 'SALES', EmpId: 9022, DeptId: 102, EmpCode: 'S9022', InEMSales: true },
      23: { Id: 23, Username: 'sales_unreg', DisplayName: 'Sales Unreg C', Role: 'SALES', EmpId: 9023, DeptId: 103, EmpCode: 'S9023', InEMSales: false },
    },
    customers: {
      5001: {
        CustID: 5001,
        CustName: 'QA Customer One',
        BillEmp: 9021,
        ExtSalesUserId: null,
        MultiEmp: [{ EmpID: 9022, IsDefault: 'Y', ListNo: 1 }, { EmpID: 9021, IsDefault: 'N', ListNo: 2 }],
      },
      5002: {
        CustID: 5002,
        CustName: 'QA Customer Two',
        BillEmp: 9022,
        ExtSalesUserId: 21,
        MultiEmp: [],
      },
      5003: {
        CustID: 5003,
        CustName: 'QA Customer Three',
        BillEmp: 9022,
        ExtSalesUserId: null,
        MultiEmp: [],
      },
      5004: {
        CustID: 5004,
        CustName: 'QA Customer Unassigned',
        BillEmp: 9023, // not in EMSales
        ExtSalesUserId: null,
        MultiEmp: [],
      },
    },
    customerVisible: true,
    hasAttrCols: true,
    hasLogTable: true,
    draftRow: {
      Id: 801,
      WfRef: 'I69-00801',
      SoPrefix: 'I',
      CustId: '5003',
      SalesUserId: 22,
      EnteredByUserId: 20,
      EnteredActorUserId: null,
      DocumentRevision: 1,
      PricingFingerprint: 'prev',
      RequiresPriceApproval: 0,
      PriceApprovalStatus: 'NONE',
      TripId: null,
      RebateDiscountAmt: 0,
      Status: 'DRAFT',
      ImportedDocuNo: null,
    },
    draftSoWrites: [],
    quoteWrites: [],
    quoteHeaderCalls: [],
    attributionLogs: [],
  };
}
resetState();

function findEmpMeta(empId) {
  const num = Number(empId);
  const u = Object.values(state.users).find(x => Number(x.EmpId) === num);
  return {
    EmpID: num,
    DeptID: u?.DeptId ?? 109,
    EmpCode: u?.EmpCode ?? `S${num}`,
    EmpName: u?.DisplayName ?? `Emp ${num}`,
    InEMSales: u ? u.InEMSales : true,
  };
}

const db = h.installDbStub(({ text, inputs, proc }) => {
  if (/COL_LENGTH\(@tbl,\s*'CustomerPrimaryEmpId'\)/.test(text)) {
    return [{ HasCols: state.hasAttrCols ? 1 : 0 }];
  }
  if (/OBJECT_ID\('wf\.SalesAttributionLog',\s*'U'\)/.test(text)) {
    return [{ HasTbl: state.hasLogTable ? 1 : 0 }];
  }
  if (/OBJECT_ID\('wf\.ChangeEvent',\s*'U'\)/.test(text) || /COL_LENGTH\('wf\.ChangeEvent',\s*'ActorUserId'\)/.test(text)) {
    return [{ HasCol: 1, HasTbl: 1 }];
  }
  if (/FROM \(\s*SELECT TOP 1 EmpID, Source/i.test(text)) {
    const cid = Number(inputs.cid);
    const cust = state.customers[cid];
    if (!cust) return [];
    const candidates = [];
    for (const m of cust.MultiEmp || []) {
      const meta = findEmpMeta(m.EmpID);
      if (meta.InEMSales && m.IsDefault === 'Y') candidates.push({ pr: 1, so: m.ListNo, empId: m.EmpID, src: 'EMCustMultiEmp_DEFAULT' });
    }
    for (const m of cust.MultiEmp || []) {
      const meta = findEmpMeta(m.EmpID);
      if (meta.InEMSales) candidates.push({ pr: 2, so: m.ListNo, empId: m.EmpID, src: 'EMCustMultiEmp' });
    }
    if (cust.ExtSalesUserId) {
      const u = state.users[cust.ExtSalesUserId];
      if (u?.EmpId && u.InEMSales) candidates.push({ pr: 3, so: 0, empId: Number(u.EmpId), src: 'CustomerExt' });
    }
    if (cust.BillEmp) {
      const meta = findEmpMeta(cust.BillEmp);
      if (meta.InEMSales) candidates.push({ pr: 4, so: 0, empId: Number(cust.BillEmp), src: 'EMCust_BillEmp' });
    }
    candidates.sort((a, b) => a.pr - b.pr || a.so - b.so || a.empId - b.empId);
    if (!candidates.length) return [];
    const pick = candidates[0];
    const meta = findEmpMeta(pick.empId);
    const mappedUser = Object.values(state.users).find(u => Number(u.EmpId) === pick.empId) || null;
    return [{
      EmpId: pick.empId,
      PrimarySource: pick.src,
      DeptId: meta.DeptID,
      EmpCode: meta.EmpCode,
      EmpName: meta.EmpName,
      UserId: mappedUser?.Id ?? null,
      DisplayName: mappedUser?.DisplayName ?? meta.EmpName,
    }];
  }
  if (/FROM wf\.AppUser u WITH \(NOLOCK\)\s+LEFT JOIN dbo\.EMSales s WITH \(NOLOCK\)/i.test(text)) {
    const u = state.users[Number(inputs.uid)];
    if (!u) return [];
    return [{
      UserId: u.Id,
      DisplayName: u.DisplayName,
      Username: u.Username,
      Role: u.Role,
      RawEmpId: u.EmpId,
      ValidEmpId: u.InEMSales ? u.EmpId : null,
      DeptId: u.InEMSales ? u.DeptId : null,
      EmpCode: u.InEMSales ? u.EmpCode : null,
      EmpName: u.InEMSales ? u.DisplayName : null,
    }];
  }
  if (/INSERT INTO wf\.SalesAttributionLog/i.test(text)) {
    state.attributionLogs.push({ ...inputs });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/SELECT c\.CustID,c\.CustCode FROM dbo\.EMCust/.test(text)) {
    return [{ CustID: Number(inputs.scopeCustomerId || 5001), CustCode: 'C5001' }];
  }
  if (/WHERE c\.CustID=@visibilityCustId/.test(text)) {
    return state.customerVisible ? [{ ok: 1 }] : [];
  }
  if (/SELECT Id, EmpId, PositionCode FROM wf\.AppUser/.test(text)) {
    const u = state.users[Number(inputs.id)];
    return [{ Id: Number(inputs.id), EmpId: u?.EmpId ?? null, PositionCode: null }];
  }
  if (/FROM dbo\.EMSales WITH \(NOLOCK\)\s+WHERE EmpID = @id/i.test(text) || /SELECT TOP 1 EmpID AS Id FROM dbo\.EMSales/i.test(text)) {
    const meta = findEmpMeta(inputs.id);
    return meta.InEMSales ? [{ Id: meta.EmpID }] : [];
  }
  if (/SELECT TOP 1 DeptID FROM dbo\.EMEmp/i.test(text)) {
    const meta = findEmpMeta(inputs.eid);
    return [{ DeptID: meta.DeptID }];
  }
  if (/FROM wf\.v_AllSalesOrders WHERE/.test(text)) {
    return Number(inputs.id) === state.draftRow.Id ? [state.draftRow] : [];
  }
  if (/FROM wf\.SalesOrder WITH \(UPDLOCK, HOLDLOCK\)\s+WHERE Id = @id/i.test(text)) {
    return Number(inputs.id) === state.draftRow.Id ? [state.draftRow] : [];
  }
  if (/INSERT INTO wf\.SalesOrder\b/i.test(text)) {
    state.draftSoWrites.push({ op: 'INSERT', text, inputs: { ...inputs } });
    return [{ Id: 9901 }];
  }
  if (/UPDATE wf\.SalesOrder SET/i.test(text)) {
    state.draftSoWrites.push({ op: 'UPDATE', text, inputs: { ...inputs } });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/INSERT INTO wf\.Quotation\b/i.test(text)) {
    state.quoteWrites.push({ op: 'INSERT', text, inputs: { ...inputs } });
    state.lastQuoteRow = {
      Id: 7701,
      QuoteNo: inputs.no,
      CustId: inputs.cid,
      CustName: inputs.cnm,
      SalesUserId: inputs.su,
      SalesEmpId: state.users[Number(inputs.su)]?.EmpId ?? null,
      ResolvedEmpId: inputs.rei ?? null,
      EmpIdSource: inputs.eis ?? null,
      EnteredByUserId: inputs.eb,
      EnteredActorUserId: inputs.ea,
      WinspeedQuoteSOID: null,
    };
    return [{ Id: 7701 }];
  }
  if (proc === 'wf.sp_QuotationInsertNativeHeader') {
    state.quoteHeaderCalls.push({ ...inputs });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/SELECT q\.\*, u\.EmpId AS SalesEmpId\s+FROM wf\.Quotation q/i.test(text)) {
    return [state.lastQuoteRow || {
      Id: 7701,
      QuoteNo: 'QU6912-00001',
      CustId: '5001',
      CustName: 'QA Customer One',
      SalesUserId: 22,
      SalesEmpId: 9022,
      EnteredByUserId: 20,
      EnteredActorUserId: null,
      WinspeedQuoteSOID: null,
    }];
  }
  if (/SELECT LineNum, GoodId, GoodCode, GoodName/i.test(text)) {
    return [{ LineNum: 1, GoodId: '1114', GoodCode: 'G1114', GoodName: 'QA Good', QtyTon: 2, PricePerTon: 10000, NetPricePerTon: 10000, IsGiveaway: 0 }];
  }
  if (/SELECT TOP 1 GoodID, GoodName1, MainGoodUnitID, VatType FROM dbo\.EMGood/i.test(text)) {
    return [{ GoodID: 1114, GoodName1: 'QA Good', MainGoodUnitID: 1002, VatType: '3' }];
  }
  if (/FROM wf\.QuotationLine l/i.test(text)) {
    return [];
  }
  if (/FROM dbo\.EMCust c WITH \(NOLOCK\)\s+WHERE c\.CustID=@custId/i.test(text)) {
    return [{ CustID: Number(inputs.custId || 5001), CustName: 'QA Customer', SaleAreaID: 1, CreditDays: 30, VATGroupID: 1, VatType: '3' }];
  }
  if (/AS BrchID,/.test(text)) {
    return [{ BrchID: 1, VATGroupID: 1, InveID: 1, LocaID: 1 }];
  }
  if (/SELECT TOP 1 EmpID AS Id FROM dbo\.EMEmp/i.test(text) || /SELECT TOP 1 \w+ AS Id FROM dbo\.EM/i.test(text)) {
    return inputs.id ? [{ Id: Number(inputs.id) }] : [];
  }
  if (/FROM wf\.SystemSetting/i.test(text)) {
    return [];
  }
  if (/HasNativeTables/.test(text)) {
    return [{ HasNativeTables: 1, HasLinkColumns: 1, HasConfirmColumns: 1 }];
  }
  if (/AS HasProcs/.test(text)) {
    return [{ HasProcs: 1 }];
  }
  if (/AS HasColumn/.test(text)) {
    return [{ HasColumn: 1 }];
  }
  if (/FROM sys\.columns c WITH \(NOLOCK\)/.test(text)) {
    return ['SOID', 'SaleAreaID', 'DeptID', 'DocuNo', 'CustID', 'CustName', 'EmpID', 'BrchID', 'DocuType', 'CustID', 'SaleAreaID', 'CreditDays', 'VATGroupID', 'VatType', 'BillAddr1'].map(name => ({ name }));
  }
  if (/AS NextId/.test(text)) {
    return [{ NextId: 290001 }];
  }
  if (/AS IdValue FROM dbo\.EMSales/i.test(text)) {
    const meta = findEmpMeta(inputs.id);
    return meta.InEMSales ? [{ IdValue: meta.EmpID }] : [];
  }
  if (/AS IdValue FROM/i.test(text)) {
    return inputs.id != null ? [{ IdValue: inputs.id }] : [];
  }
  if (/UPDATE wf\.SalesOrderExt SET SourceDraftId/i.test(text) || /UPDATE wf\.SalesOrderExt[\s\S]*SourceDraftId = @sourceDraftId/i.test(text)) {
    state.draftSoWrites.push({ op: 'EXT_UPDATE', text, inputs: { ...inputs } });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/OBJECT_ID\('wf\.sp_SyncDraftNative103'/.test(text) || /OBJECT_ID\('wf\.sp_QuotationInsertNativeHeader'/.test(text)) {
    return [{ HasProcs: 1, HasHeaderProc: 1, HasLineProc: 1, HasRemarkProc: 1, HasLines: 1, HasQuoteIdCol: 1, HasEstimateIdCol: 1, HasConfirmIdCol: 1, HasSource: 1, HasGiveaway: 1, HasSoPrefix: 1 }];
  }
  if (/SELECT TOP 1 WfRef FROM wf\.SalesOrder WHERE/i.test(text)) {
    return [];
  }
  if (/SELECT MAX\(SuffixNum\)/i.test(text) || /SELECT ISNULL\(MAX\(SOID\), 0\)/i.test(text)) {
    return [{ MaxSoid: 300000, MaxNum: 10 }];
  }
  return [];
}, { activeUserIds: h.TEST_USERS });

// Mock secondary modules irrelevant to sales attribution unit behavior
const creditPath = require.resolve('../services/credit-service');
const realCredit = require(creditPath);
require.cache[creditPath].exports = {
  ...realCredit,
  checkCustomerCreditAndAging: async () => ({ ok: true, blocked: false, warnings: [] }),
  parseNullableAgingInput: v => (v == null || v === '' ? null : Number(v)),
};
const pricePath = require.resolve('../services/price-authority');
const realPrice = require(pricePath);
require.cache[pricePath].exports = {
  ...realPrice,
  evaluateLinePrice: async l => ({
    requiresApproval: false,
    announcedPrice: Number(l.pricePerTon || 0),
    requestedPrice: Number(l.pricePerTon || 0),
    deviationPerTon: 0,
    totalDeviation: 0,
    priceSource: 'BOOK',
  }),
  readDiscountLimits: async () => ({ maxDiscountPerTon: 5000, step: 100 }),
  priceRuleError: () => null,
  calculatePricingFingerprint: () => 'fp-qa',
};
const costPath = require.resolve('../services/cost-authority');
const realCost = require(costPath);
require.cache[costPath].exports = {
  ...realCost,
  assertPriceBookLinesSellable: async () => {},
  assertPricesAboveCost: async () => ({ missingCost: [] }),
};
const counterPath = require.resolve('../services/winspeed-counter');
const realCounter = require(counterPath);
require.cache[counterPath].exports = {
  ...realCounter,
  advanceRunCounter: async () => 'QU6912-00001',
};

const { wfQuery } = require('../db');
const {
  hasAttributionColumns,
  hasSalesAttributionLogTable,
  clearSalesAttributionSchemaCache,
  resolveCustomerPrimarySalesperson,
  resolveSalesAttribution,
  logSalesAttribution,
} = require('../services/sales-attribution');
const { extractTraceFields } = require('../services/record-trace');

let currentUser = { sub: 21, role: 'SALES' };
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
    requireAuth: (req, _res, next) => { req.user = currentUser; next(); },
    requireRole: () => (_req, _res, next) => next(),
    requireCapability: () => (_req, _res, next) => next(),
    requireRebateAmountAccess: (_req, _res, next) => next(),
    canViewAllRebateAmounts: () => true,
  },
};

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/so', '../../routes/so'],
    ['/api/quotation', '../../routes/quotation'],
  ]);
});
test.after(async () => { await app.close(); });
test.beforeEach(() => {
  resetState();
  clearSalesAttributionSchemaCache();
});

test('resolveCustomerPrimarySalesperson follows 4-step priority and skips non-EMSales candidates', async () => {
  const c1 = await resolveCustomerPrimarySalesperson(wfQuery, 5001);
  assert.equal(c1.empId, 9022);
  assert.equal(c1.userId, 22);
  assert.equal(c1.source, 'EMCustMultiEmp_DEFAULT');

  const c2 = await resolveCustomerPrimarySalesperson(wfQuery, 5002);
  assert.equal(c2.empId, 9021);
  assert.equal(c2.source, 'CustomerExt');

  const c3 = await resolveCustomerPrimarySalesperson(wfQuery, 5003);
  assert.equal(c3.empId, 9022);
  assert.equal(c3.source, 'EMCust_BillEmp');

  const c4 = await resolveCustomerPrimarySalesperson(wfQuery, 5004);
  assert.equal(c4, null);
});

test('resolveSalesAttribution handles SELF_SALES, CUSTOMER_PRIMARY_FALLBACK, CUSTOMER_PRIMARY_OVER_ACCESS_AS, and UNRESOLVED', async () => {
  // 1. Direct SALES user 21 (in EMSales) -> SELF_SALES
  const selfAttr = await resolveSalesAttribution(wfQuery, {
    custId: 5003,
    req: { user: { sub: 21, role: 'SALES' } },
  });
  assert.equal(selfAttr.empIdSource, 'SELF_SALES');
  assert.equal(selfAttr.resolvedEmpId, 9021);
  assert.equal(selfAttr.salesUserId, 21);
  assert.equal(selfAttr.isFallback, false);
  assert.equal(selfAttr.isOverAccessAs, false);
  assert.equal(selfAttr.warningMessage, null);

  // 2. Non-sales ACCOUNTING user 20 -> CUSTOMER_PRIMARY_FALLBACK (uses customer 5001 primary = Sales B / 9022)
  const fallbackAttr = await resolveSalesAttribution(wfQuery, {
    custId: 5001,
    req: { user: { sub: 20, role: 'ACCOUNTING' } },
  });
  assert.equal(fallbackAttr.empIdSource, 'CUSTOMER_PRIMARY_FALLBACK');
  assert.equal(fallbackAttr.resolvedEmpId, 9022);
  assert.equal(fallbackAttr.salesUserId, 22);
  assert.equal(fallbackAttr.isFallback, true);
  assert.match(fallbackAttr.warningMessage, /Sales User B/);

  // 3. Access-As: Admin (1) acting as Sales A (21) on customer 5001 whose primary is Sales B (9022) -> CUSTOMER_PRIMARY_OVER_ACCESS_AS
  const overAttr = await resolveSalesAttribution(wfQuery, {
    custId: 5001,
    req: { user: { sub: 21, actorSub: 1, role: 'SALES', actorRole: 'ADMIN', isImpersonating: true } },
  });
  assert.equal(overAttr.empIdSource, 'CUSTOMER_PRIMARY_OVER_ACCESS_AS');
  assert.equal(overAttr.resolvedEmpId, 9022);
  assert.equal(overAttr.salesUserId, 22);
  assert.equal(overAttr.effectiveUserId, 21);
  assert.equal(overAttr.actorUserId, 1);
  assert.equal(overAttr.isOverAccessAs, true);
  assert.match(overAttr.warningMessage, /Sales User B/);

  // 4. Access-As with Sales A (21) on customer 5004 (no primary in EMSales) -> ACCESS_AS_SALES_FALLBACK
  const accFallback = await resolveSalesAttribution(wfQuery, {
    custId: 5004,
    req: { user: { sub: 21, actorSub: 1, role: 'SALES', actorRole: 'ADMIN', isImpersonating: true } },
  });
  assert.equal(accFallback.empIdSource, 'ACCESS_AS_SALES_FALLBACK');
  assert.equal(accFallback.resolvedEmpId, 9021);
  assert.equal(accFallback.isFallback, true);

  // 5. Access-As: Accounting (20) acting as Sales B (22) on Sale B's own customer 5001 (EMCustMultiEmp = 9022) -> ACCESS_AS_SALES with no false EMSales warning
  const accMatch = await resolveSalesAttribution(wfQuery, {
    custId: 5001,
    req: { user: { sub: 22, actorSub: 20, role: 'SALES', actorRole: 'ACCOUNTING', isImpersonating: true } },
  });
  assert.equal(accMatch.empIdSource, 'ACCESS_AS_SALES');
  assert.equal(accMatch.resolvedEmpId, 9022);
  assert.equal(accMatch.salesUserId, 22);
  assert.equal(accMatch.isFallback, false);
  assert.equal(accMatch.isOverAccessAs, false);
  assert.equal(accMatch.warningMessage, null);

  // 6. On-behalf explicit Sales B (22) on Sale B's own customer 5001 -> ON_BEHALF_SALES with no warning
  const onBehalfMatch = await resolveSalesAttribution(wfQuery, {
    custId: 5001,
    req: { user: { sub: 1, role: 'ADMIN' } },
    explicitSalesUserId: 22,
  });
  assert.equal(onBehalfMatch.empIdSource, 'ON_BEHALF_SALES');
  assert.equal(onBehalfMatch.resolvedEmpId, 9022);
  assert.equal(onBehalfMatch.salesUserId, 22);
  assert.equal(onBehalfMatch.isFallback, false);
  assert.equal(onBehalfMatch.isOverAccessAs, false);
  assert.equal(onBehalfMatch.warningMessage, null);

  // 7. Neither user (20) nor customer (5004) in EMSales -> UNRESOLVED
  const unresolved = await resolveSalesAttribution(wfQuery, {
    custId: 5004,
    req: { user: { sub: 20, role: 'ACCOUNTING' } },
  });
  assert.equal(unresolved.empIdSource, 'UNRESOLVED');
  assert.equal(unresolved.resolvedEmpId, null);
  assert.equal(unresolved.isUnresolved, true);
  assert.ok(unresolved.warningMessage);
});

test('GET /api/so/sales-attribution-preview validates inputs, checks scope, and returns 3-party preview', async () => {
  currentUser = { sub: 20, role: 'ACCOUNTING' };
  const bad = await app.call('GET', '/api/so/sales-attribution-preview');
  assert.equal(bad.status, 400);

  const ok = await app.call('GET', '/api/so/sales-attribution-preview?custId=5001');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.empIdSource, 'CUSTOMER_PRIMARY_FALLBACK');
  assert.equal(ok.body.resolvedEmpId, 9022);
  assert.equal(ok.body.customerPrimarySalesName, 'Sales User B');

  currentUser = { sub: 21, role: 'SALES' };
  const denied = await app.call('GET', '/api/so/sales-attribution-preview?custId=5001&salesUserId=22');
  assert.equal(denied.status, 403);
});

test('POST /api/so and PUT /api/so/:id persist 3-party attribution snapshot and log into wf.SalesAttributionLog', async () => {
  currentUser = { sub: 20, role: 'ACCOUNTING' };
  const postRes = await app.call('POST', '/api/so', {
    body: {
      soPrefix: 'I',
      custId: '5001',
      custName: 'QA Customer One',
      lines: [{ goodId: '1114', goodCode: 'G1114', goodName: 'QA Good', qtyTon: 2, pricePerTon: 10000 }],
    },
  });
  assert.equal(postRes.status, 200, JSON.stringify(postRes.body));
  assert.equal(state.draftSoWrites.length, 1);
  assert.equal(state.draftSoWrites[0].inputs.salesUserId, 22);
  assert.equal(state.draftSoWrites[0].inputs.customerPrimaryEmpId, 9022);
  assert.equal(state.draftSoWrites[0].inputs.resolvedEmpId, 9022);
  assert.equal(state.draftSoWrites[0].inputs.empIdSource, 'CUSTOMER_PRIMARY_FALLBACK');

  const createLog = state.attributionLogs.find(l => l.entityType === 'SO_DRAFT' && l.eventType === 'CREATE');
  assert.ok(createLog);
  assert.equal(createLog.resolvedSalesUserId, 22);
  assert.equal(createLog.resolvedEmpId, 9022);
  assert.equal(createLog.effectiveUserId, 20);

  const putRes = await app.call('PUT', '/api/so/801', {
    body: {
      soPrefix: 'I',
      custId: '5002', // CustomerExt points to Sales User A (21 / 9021)
      custName: 'QA Customer Two',
      lines: [{ goodId: '1114', goodCode: 'G1114', goodName: 'QA Good', qtyTon: 2, pricePerTon: 10000 }],
    },
  });
  assert.equal(putRes.status, 200, JSON.stringify(putRes.body));
  const updWrite = state.draftSoWrites.find(w => w.op === 'UPDATE');
  assert.ok(updWrite);
  assert.equal(updWrite.inputs.salesUserId, 21);
  assert.equal(updWrite.inputs.resolvedEmpId, 9021);
  assert.equal(updWrite.inputs.empIdSource, 'CUSTOMER_PRIMARY_FALLBACK');
  const updLog = state.attributionLogs.find(l => l.entityType === 'SO_DRAFT' && l.eventType === 'UPDATE');
  assert.ok(updLog);
  assert.equal(updLog.salesOrderId, 801);
});

test('POST /api/quotation resolves EMSales EmpID and DeptID without hardcoded 1000 EmpID and logs CREATE + NATIVE_QUOTATION', async () => {
  currentUser = { sub: 20, role: 'ACCOUNTING' };
  const qRes = await app.call('POST', '/api/quotation', {
    body: {
      custId: '5001',
      custName: 'QA Customer One',
      validDays: 15,
      lines: [{ goodId: '1114', goodCode: 'G1114', goodName: 'QA Good', qtyTon: 2, pricePerTon: 10000, netPricePerTon: 10000 }],
    },
  });
  assert.equal(qRes.status, 200, JSON.stringify(qRes.body));
  assert.equal(state.quoteWrites.length, 1);
  assert.equal(state.quoteWrites[0].inputs.su, 22);
  assert.equal(state.quoteWrites[0].inputs.rei, 9022);
  assert.equal(state.quoteWrites[0].inputs.eis, 'CUSTOMER_PRIMARY_FALLBACK');

  assert.equal(state.quoteHeaderCalls.length, 1);
  assert.equal(state.quoteHeaderCalls[0].EmpID, 9022);
  assert.equal(state.quoteHeaderCalls[0].DeptID, 102);

  assert.ok(state.attributionLogs.some(l => l.entityType === 'QUOTATION' && l.eventType === 'CREATE'));
  assert.ok(state.attributionLogs.some(l => l.entityType === 'QUOTATION' && l.eventType === 'NATIVE_QUOTATION' && l.resolvedEmpId === 9022));

  // Unresolved salesperson (cust 5004 has BillEmp 9023 not in EMSales, ACCOUNTING has no EMSales): EmpID must be null, never 1000
  resetState();
  currentUser = { sub: 20, role: 'ACCOUNTING' };
  const unresolvedQ = await app.call('POST', '/api/quotation', {
    body: {
      custId: '5004',
      custName: 'QA Customer Unassigned',
      validDays: 15,
      lines: [{ goodId: '1114', goodCode: 'G1114', goodName: 'QA Good', qtyTon: 1, pricePerTon: 10000, netPricePerTon: 10000 }],
    },
  });
  assert.equal(unresolvedQ.status, 200, JSON.stringify(unresolvedQ.body));
  const lastWrite = state.quoteWrites[state.quoteWrites.length - 1];
  assert.equal(lastWrite.inputs.rei, null);
  assert.equal(lastWrite.inputs.eis, 'UNRESOLVED');
  const lastHeader = state.quoteHeaderCalls[state.quoteHeaderCalls.length - 1];
  assert.equal(lastHeader.DeptID, 1000);
  assert.equal(lastHeader.EmpID, null);
});

test('extractTraceFields projects 3-party attribution fields when present while preserving legacy shape when absent', () => {
  const traced = extractTraceFields({
    SalesUserId: 22,
    SalesName: 'Sales User B',
    CustomerPrimaryEmpId: 9022,
    CustomerPrimarySalesUserId: 22,
    CustomerPrimarySalesName: 'Sales User B',
    ResolvedEmpId: 9022,
    EmpIdSource: 'CUSTOMER_PRIMARY_OVER_ACCESS_AS',
    EnteredByUserId: 21,
    CreatedByName: 'Sales User A',
    EnteredActorUserId: 1,
    CreatedByActorName: 'Admin User',
  });
  assert.equal(traced.customerPrimaryEmpId, 9022);
  assert.equal(traced.customerPrimarySalesUserId, 22);
  assert.equal(traced.customerPrimarySalesName, 'Sales User B');
  assert.equal(traced.resolvedEmpId, 9022);
  assert.equal(traced.empIdSource, 'CUSTOMER_PRIMARY_OVER_ACCESS_AS');
});

function createSingleFlightTxQuery(delegate) {
  let inFlight = 0;
  let totalCalls = 0;
  let maxConcurrent = 0;
  const queryFn = async (text, inputs = {}) => {
    if (inFlight > 0) {
      const err = new Error("Can't acquire connection for the request. There is another request in progress.");
      err.name = 'TransactionError';
      err.code = 'EREQINPROG';
      throw err;
    }
    inFlight++;
    totalCalls++;
    if (inFlight > maxConcurrent) maxConcurrent = inFlight;
    try {
      // Yield across a macrotask boundary just like tedious/node-mssql so any
      // concurrent Promise.all on the same Transaction deterministically triggers EREQINPROG.
      await new Promise(resolve => setImmediate(resolve));
      return await delegate(text, inputs);
    } finally {
      inFlight--;
    }
  };
  queryFn.stats = () => ({ totalCalls, maxConcurrent, inFlight });
  return queryFn;
}

test('resolveSalesAttribution and logSalesAttribution are strictly single-flight safe on a sql.Transaction (never EREQINPROG)', async () => {
  const txQuery = createSingleFlightTxQuery(wfQuery);

  // 1. Direct SALES user (SELF_SALES)
  const direct = await resolveSalesAttribution(txQuery, {
    custId: 5003,
    req: { user: { sub: 21, role: 'SALES' } },
  });
  assert.equal(direct.empIdSource, 'SELF_SALES');
  assert.equal(direct.resolvedEmpId, 9021);
  assert.equal(txQuery.stats().maxConcurrent, 1);

  // 2. Access-As with distinct effective, actor, and explicit salesUserId (exercises all 4 lookups sequentially)
  const accessAsOver = await resolveSalesAttribution(txQuery, {
    custId: 5001,
    req: { user: { sub: 20, actorSub: 1, role: 'ACCOUNTING', actorRole: 'ADMIN', isImpersonating: true } },
    explicitSalesUserId: 21,
  });
  assert.equal(accessAsOver.empIdSource, 'CUSTOMER_PRIMARY_OVER_ACCESS_AS');
  assert.equal(accessAsOver.resolvedEmpId, 9022);
  assert.equal(accessAsOver.effectiveUserId, 20);
  assert.equal(accessAsOver.actorUserId, 1);
  assert.equal(accessAsOver.requestedSalesUserId, 21);
  assert.equal(txQuery.stats().maxConcurrent, 1);

  // 3. Access-As matching customer's primary salesperson (ACCESS_AS_SALES)
  const accessAsMatch = await resolveSalesAttribution(txQuery, {
    custId: 5001,
    req: { user: { sub: 22, actorSub: 20, role: 'SALES', actorRole: 'ACCOUNTING', isImpersonating: true } },
  });
  assert.equal(accessAsMatch.empIdSource, 'ACCESS_AS_SALES');
  assert.equal(accessAsMatch.resolvedEmpId, 9022);
  assert.equal(txQuery.stats().maxConcurrent, 1);

  // 4. On-behalf explicit sales user (ON_BEHALF_SALES)
  const onBehalf = await resolveSalesAttribution(txQuery, {
    custId: 5001,
    req: { user: { sub: 1, role: 'ADMIN' } },
    explicitSalesUserId: 22,
  });
  assert.equal(onBehalf.empIdSource, 'ON_BEHALF_SALES');
  assert.equal(onBehalf.resolvedEmpId, 9022);
  assert.equal(txQuery.stats().maxConcurrent, 1);

  // 5. Non-sales user -> customer-primary fallback (CUSTOMER_PRIMARY_FALLBACK)
  const fallback = await resolveSalesAttribution(txQuery, {
    custId: 5001,
    req: { user: { sub: 20, role: 'ACCOUNTING' } },
  });
  assert.equal(fallback.empIdSource, 'CUSTOMER_PRIMARY_FALLBACK');
  assert.equal(fallback.resolvedEmpId, 9022);
  assert.equal(txQuery.stats().maxConcurrent, 1);

  // 6. logSalesAttribution on same single-flight transaction
  const logged = await logSalesAttribution(txQuery, {
    entityType: 'SO_DRAFT',
    eventType: 'CREATE',
    salesOrderId: 9901,
    custId: 5001,
    resolvedEmpId: fallback.resolvedEmpId,
    empIdSource: fallback.empIdSource,
  });
  assert.equal(logged, true);
  assert.equal(txQuery.stats().maxConcurrent, 1);
  assert.ok(txQuery.stats().totalCalls >= 10);
});

test('hasAttributionColumns and hasSalesAttributionLogTable cache positive results per target/database and never cache false or errors', async () => {
  const origTarget = db.stub.getTarget;
  const origDbName = db.stub.getDbName;
  let currentTarget = 'onprem';
  let currentDb = 'db_prod';
  db.stub.getTarget = () => currentTarget;
  db.stub.getDbName = () => currentDb;
  try {
    clearSalesAttributionSchemaCache();
    let colCalls = 0;
    let tblCalls = 0;
    let shouldFail = false;
    let present = false;

    const countingQuery = async (text) => {
      if (/COL_LENGTH\(@tbl,\s*'CustomerPrimaryEmpId'\)/.test(text)) {
        colCalls++;
        if (shouldFail) throw new Error('transient db error');
        return { recordset: [{ HasCols: present ? 1 : 0 }] };
      }
      if (/OBJECT_ID\('wf\.SalesAttributionLog',\s*'U'\)/.test(text)) {
        tblCalls++;
        if (shouldFail) throw new Error('transient db error');
        return { recordset: [{ HasTbl: present ? 1 : 0 }] };
      }
      return { recordset: [] };
    };

    // Transient error is NOT cached
    shouldFail = true;
    assert.equal(await hasAttributionColumns(countingQuery, 'wf.SalesOrder'), false);
    assert.equal(await hasSalesAttributionLogTable(countingQuery), false);
    assert.equal(colCalls, 1);
    assert.equal(tblCalls, 1);

    // Negative `false` is NOT cached (so applying Migration 318 takes effect without restart)
    shouldFail = false;
    present = false;
    assert.equal(await hasAttributionColumns(countingQuery, 'wf.SalesOrder'), false);
    assert.equal(await hasSalesAttributionLogTable(countingQuery), false);
    assert.equal(colCalls, 2);
    assert.equal(tblCalls, 2);

    // Positive `true` IS cached for the same (target, dbName, table)
    present = true;
    assert.equal(await hasAttributionColumns(countingQuery, 'wf.SalesOrder'), true);
    assert.equal(await hasAttributionColumns(countingQuery, 'wf.SalesOrder'), true);
    assert.equal(await hasSalesAttributionLogTable(countingQuery), true);
    assert.equal(await hasSalesAttributionLogTable(countingQuery), true);
    assert.equal(colCalls, 3);
    assert.equal(tblCalls, 3);

    // Different table in same DB queries independently and caches
    assert.equal(await hasAttributionColumns(countingQuery, 'wf.SalesOrderExt'), true);
    assert.equal(await hasAttributionColumns(countingQuery, 'wf.SalesOrderExt'), true);
    assert.equal(colCalls, 4);

    // Different database name is isolated (not poisoned by db_prod cache)
    currentDb = 'db_secondary';
    present = false;
    assert.equal(await hasAttributionColumns(countingQuery, 'wf.SalesOrder'), false);
    assert.equal(await hasSalesAttributionLogTable(countingQuery), false);
    assert.equal(colCalls, 5);
    assert.equal(tblCalls, 4);

    // Switching back to db_prod still hits cache with 0 extra queries
    currentDb = 'db_prod';
    assert.equal(await hasAttributionColumns(countingQuery, 'wf.SalesOrder'), true);
    assert.equal(await hasSalesAttributionLogTable(countingQuery), true);
    assert.equal(colCalls, 5);
    assert.equal(tblCalls, 4);
  } finally {
    db.stub.getTarget = origTarget;
    db.stub.getDbName = origDbName;
    clearSalesAttributionSchemaCache();
  }
});
