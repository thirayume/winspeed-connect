'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');

const h = require('./helpers/route-harness.cjs');

let mockSettings = {
  POS_GIVEAWAY_TAB_LABEL: 'ของแถมปุ๋ย',
  POS_BAG_TAB_ENABLED: 'true',
  POS_BAG_TAB_LABEL: 'กระสอบ (แถม)',
  EXECUTIVE_APPROVER_POSITIONS: 'EXEC-SALE,EXEC',
  CREDIT_MANAGER_MAX_OVER_LIMIT_AMT: '200000',
  TRIP_MANAGER_MAX_CUSTOMERS: '4',
};
let capturedSql = [];

h.installDbStub((call) => {
  const text = String(call?.text || '');
  const params = call?.inputs || {};
  const val = (p) => (p && typeof p === 'object' && 'value' in p ? p.value : p);
  capturedSql.push(text);
  if (/COL_LENGTH\('wf\.AppUser'/.test(text) && !/FROM wf\.AppUser/.test(text)) {
    return [{ HasAuthVersion: 4, HasPositionCode: 40, HasOrgPosition: 100 }];
  }
  if (/FROM wf\.AppUser/.test(text) && /AuthVersion/.test(text)) {
    const uid = Number(val(params.id) || 0);
    const map = {
      1:  { Id: 1,  Role: 'ADMIN',      RoleCode: 'ADMIN',      IsActive: 1, AuthVersion: 0, MustChangePassword: 0, PositionCode: null,        PositionName: null, PositionTier: null, OrgUnit: null },
      2:  { Id: 2,  Role: 'MANAGER',    RoleCode: 'MANAGER',    IsActive: 1, AuthVersion: 0, MustChangePassword: 0, PositionCode: 'SMGR-N',    PositionName: 'Sales Manager', PositionTier: 2, OrgUnit: 'NORTH' },
      3:  { Id: 3,  Role: 'MANAGER',    RoleCode: 'MANAGER',    IsActive: 1, AuthVersion: 0, MustChangePassword: 0, PositionCode: 'EXEC-SALE', PositionName: 'Exec Sales',    PositionTier: 1, OrgUnit: 'HQ' },
      4:  { Id: 4,  Role: 'ACCOUNTING', RoleCode: 'ACCOUNTING', IsActive: 1, AuthVersion: 0, MustChangePassword: 0, PositionCode: null,        PositionName: null, PositionTier: null, OrgUnit: null },
      5:  { Id: 5,  Role: 'APPROVER',   RoleCode: 'APPROVER',   IsActive: 1, AuthVersion: 0, MustChangePassword: 0, PositionCode: null,        PositionName: null, PositionTier: null, OrgUnit: null },
      6:  { Id: 6,  Role: 'APPROVER',   RoleCode: 'APPROVER',   IsActive: 1, AuthVersion: 0, MustChangePassword: 0, PositionCode: 'SMGR-S',    PositionName: 'Sales Manager', PositionTier: 2, OrgUnit: 'SOUTH' },
      7:  { Id: 7,  Role: 'SALES',      RoleCode: 'SALES',      IsActive: 1, AuthVersion: 0, MustChangePassword: 0, PositionCode: 'SALES-1',   PositionName: 'Sales',         PositionTier: 3, OrgUnit: 'NORTH' },
      8:  { Id: 8,  Role: 'C_LEVEL',    RoleCode: 'C_LEVEL',    IsActive: 1, AuthVersion: 0, MustChangePassword: 0, PositionCode: 'EXEC',      PositionName: 'Executive',     PositionTier: 1, OrgUnit: 'HQ' },
    };
    return map[uid] ? [map[uid]] : [];
  }
  if (/FROM wf\.vUserRole/.test(text)) {
    const uid = Number(val(params.id) || 0);
    const roleMap = {
      1: [{ Code: 'ADMIN', BaseRole: 'ADMIN', PermissionCode: 'credit.approve-native' }],
      2: [{ Code: 'MANAGER', BaseRole: 'MANAGER', PermissionCode: 'credit.approve-native' }],
      3: [{ Code: 'MANAGER', BaseRole: 'MANAGER', PermissionCode: 'credit.approve-native' }],
      4: [{ Code: 'ACCOUNTING', BaseRole: 'ACCOUNTING', PermissionCode: 'invoice.post-native' }],
      5: [{ Code: 'APPROVER', BaseRole: 'APPROVER', PermissionCode: 'so.giveaway-fertilizer' }],
      6: [
        { Code: 'APPROVER', BaseRole: 'APPROVER', PermissionCode: 'so.giveaway-fertilizer' },
        { Code: 'MANAGER', BaseRole: 'MANAGER', PermissionCode: 'credit.approve-native' },
      ],
      7: [{ Code: 'SALES', BaseRole: 'SALES', PermissionCode: 'so.create' }],
      8: [{ Code: 'C_LEVEL', BaseRole: 'C_LEVEL', PermissionCode: 'credit.approve-native' }],
    };
    return roleMap[uid] || [];
  }
  if (/FROM wf\.SystemSetting/.test(text)) {
    const k = val(params.k);
    if (k && Object.prototype.hasOwnProperty.call(mockSettings, k)) {
      return [{ SettingValue: mockSettings[k] }];
    }
    return Object.entries(mockSettings).map(([SettingKey, SettingValue]) => ({ SettingKey, SettingValue }));
  }
  if (/FROM wf\.OrgPosition/.test(text)) return [];
  if (/FROM wf\.UnlockRequest/.test(text)) return [{ Cnt: 2 }];
  if (/FROM wf\.SalesOrderLine/.test(text)) return [{ Cnt: 3 }];
  if (/FROM wf\.EditRequest/.test(text)) return [{ Cnt: 4 }];
  if (/FROM wf\.PriceApproval/.test(text)) return [{ Cnt: 5 }];
  if (/FROM wf\.TripMultiCustomerApproval/.test(text)) return [{ Cnt: 6 }];
  if (/FROM wf\.NativeDocumentRequest/.test(text)) return [{ Cnt: 7 }];
  if (/FROM dbo\.EMGood g WITH \(NOLOCK\)/.test(text) && /g\.GoodGroupID = 1000/.test(text)) {
    return [
      {
        GoodID: 9001,
        GoodCode: 'BAG-50KG',
        GoodName: 'กระสอบเปล่า 50 กก.',
        GoodGroupID: 1000,
        GoodGroupName: 'กระสอบ (แถม)',
        UnitName: 'ใบ',
        BagPerTon: 20,
        WeightKgPerBag: 50,
        ImageUrl: '/api/master/goods/9001/image',
        IsBagGiveaway: true,
      },
    ];
  }
  if (/FROM dbo\.EMGood g WITH \(NOLOCK\)/.test(text)) {
    return [{ GoodID: 101, GoodCode: 'FERT-15', GoodName: 'ปุ๋ยสูตร 15-15-15', GoodGroupID: 1003 }];
  }
  return [];
}, { activeUserIds: [1, 2, 3, 4, 5, 6, 7, 8] });

const windowPath = require.resolve('../services/global-data-window-store');
require.cache[windowPath].exports.readGlobalDataWindow = async () =>
  require('../services/data-window').boundaries('2026-01-01');

const {
  MANAGER_PLUS_ROLES,
  parseExecutivePositions,
  hasAnyRoleSingle,
  isManagerOrAbove,
  isExecutiveApprover,
  readApprovalEscalationSettings,
  canApproveTier,
} = require('../services/approval-authority');
const { ROLES, ACTIONS, hasPermission, capabilitiesFor } = require('../services/role-capabilities');
const { validateSetting, POLICY_DEFINITIONS, clearSettingCache } = require('../services/policy-contract');
const { approveAllowed } = require('../services/native-document-service');

// ── 1. approval-authority.js ───────────────────────────────────────────────

test('approval-authority: parseExecutivePositions normalizes CSV/arrays and falls back to EXEC-SALE,EXEC', () => {
  assert.deepEqual(MANAGER_PLUS_ROLES, ['MANAGER', 'C_LEVEL', 'ADMIN']);
  assert.deepEqual(parseExecutivePositions(null), ['EXEC-SALE', 'EXEC']);
  assert.deepEqual(parseExecutivePositions(''), ['EXEC-SALE', 'EXEC']);
  assert.deepEqual(parseExecutivePositions('  ,  '), ['EXEC-SALE', 'EXEC']);
  assert.deepEqual(parseExecutivePositions(' exec-sale , EXEC , exec-sale , vp-ops '), ['EXEC-SALE', 'EXEC', 'VP-OPS']);
  assert.deepEqual(parseExecutivePositions(['exec-1', 'EXEC-2', '']), ['EXEC-1', 'EXEC-2']);
});

test('approval-authority: isManagerOrAbove enforces MANAGER+ strictly across multi-role and Access-As', () => {
  assert.equal(isManagerOrAbove({ role: 'MANAGER' }), true);
  assert.equal(isManagerOrAbove({ role: 'C_LEVEL' }), true);
  assert.equal(isManagerOrAbove({ role: 'ADMIN' }), true);

  // Strictly denied: ACCOUNTING, standalone APPROVER, SALES, COUNTER_SALES, WAREHOUSE, WEIGHBRIDGE
  for (const r of ['ACCOUNTING', 'APPROVER', 'SALES', 'COUNTER_SALES', 'WAREHOUSE', 'WEIGHBRIDGE', 'SEPARATION']) {
    assert.equal(isManagerOrAbove({ role: r }), false, `${r} must not be manager-or-above`);
  }

  // Multi-role Tier 3: APPROVER + MANAGER allowed; ACCOUNTING + APPROVER denied; MANAGER + SEPARATION denied
  assert.equal(isManagerOrAbove({ role: 'APPROVER', roles: ['APPROVER', 'MANAGER'] }), true);
  assert.equal(isManagerOrAbove({ role: 'ACCOUNTING', roles: ['ACCOUNTING', 'APPROVER'] }), false);
  assert.equal(isManagerOrAbove({ role: 'MANAGER', roles: ['MANAGER', 'SEPARATION'] }), false);
  assert.equal(hasAnyRoleSingle({ roles: ['APPROVER', 'MANAGER'] }, ['MANAGER']), true);
  assert.equal(hasAnyRoleSingle({ roles: ['MANAGER', 'SEPARATION'] }, ['MANAGER']), false);

  // Access-As: BOTH effective user AND real actor must be MANAGER+
  assert.equal(isManagerOrAbove({
    role: 'ACCOUNTING', roles: ['ACCOUNTING'],
    isImpersonating: true, actorRole: 'ADMIN', actorRoles: ['ADMIN'],
  }), false);
  assert.equal(isManagerOrAbove({
    role: 'MANAGER', roles: ['MANAGER'],
    isImpersonating: true, actorRole: 'ACCOUNTING', actorRoles: ['ACCOUNTING'],
  }), false);
  assert.equal(isManagerOrAbove({
    role: 'APPROVER', roles: ['APPROVER', 'MANAGER'],
    isImpersonating: true, actorRole: 'ADMIN', actorRoles: ['ADMIN'],
  }), true);
});

test('approval-authority: isExecutiveApprover & canApproveTier enforce Tier-2 executive positions and ADMIN bypass', () => {
  const execPositions = ['EXEC-SALE', 'EXEC'];

  // ADMIN always qualifies for both MANAGER and EXECUTIVE tiers even without positionCode
  assert.equal(isExecutiveApprover({ role: 'ADMIN', positionCode: null }, execPositions), true);
  assert.equal(canApproveTier({ role: 'ADMIN' }, 'EXECUTIVE', execPositions), true);

  // MANAGER / C_LEVEL with executive position qualifies
  assert.equal(isExecutiveApprover({ role: 'MANAGER', positionCode: 'EXEC-SALE' }, execPositions), true);
  assert.equal(isExecutiveApprover({ role: 'C_LEVEL', positionCode: 'exec' }, execPositions), true);
  assert.equal(canApproveTier({ role: 'MANAGER', positionCode: 'EXEC-SALE' }, 'EXECUTIVE', execPositions), true);

  // Regular MANAGER and APPROVER+MANAGER without executive position: MANAGER tier YES, EXECUTIVE tier NO
  const approverMgr = { role: 'APPROVER', roles: ['APPROVER', 'MANAGER'], positionCode: 'SMGR-N' };
  assert.equal(canApproveTier(approverMgr, 'MANAGER', execPositions), true);
  assert.equal(canApproveTier(approverMgr, 'EXECUTIVE', execPositions), false);
  assert.equal(isExecutiveApprover({ role: 'MANAGER', positionCode: null }, execPositions), false);

  // Non-manager with EXEC-SALE positionCode still fails closed
  assert.equal(isExecutiveApprover({ role: 'ACCOUNTING', positionCode: 'EXEC-SALE' }, execPositions), false);
  assert.equal(isExecutiveApprover({ role: 'APPROVER', positionCode: 'EXEC-SALE' }, execPositions), false);

  // Access-As cannot escalate a non-executive actor into executive tier
  assert.equal(isExecutiveApprover({
    role: 'MANAGER', positionCode: 'EXEC-SALE',
    isImpersonating: true, actorRole: 'MANAGER', actorRoles: ['MANAGER'], actorPositionCode: 'SMGR-N',
  }, execPositions), false);
  assert.equal(isExecutiveApprover({
    role: 'MANAGER', positionCode: 'SMGR-N',
    isImpersonating: true, actorRole: 'ADMIN', actorRoles: ['ADMIN'], actorPositionCode: null,
  }, execPositions), false);
  assert.equal(isExecutiveApprover({
    role: 'MANAGER', positionCode: 'EXEC-SALE',
    isImpersonating: true, actorRole: 'ADMIN', actorRoles: ['ADMIN'], actorPositionCode: null,
  }, execPositions), true);
});

test('approval-authority: readApprovalEscalationSettings parses DB settings and falls back safely on errors', async () => {
  const fromQuery = await readApprovalEscalationSettings(async () => ({
    recordset: [
      { SettingKey: 'EXECUTIVE_APPROVER_POSITIONS', SettingValue: 'EXEC-SALE, VP-SALE' },
      { SettingKey: 'CREDIT_MANAGER_MAX_OVER_LIMIT_AMT', SettingValue: '350000.5' },
      { SettingKey: 'TRIP_MANAGER_MAX_CUSTOMERS', SettingValue: '5' },
    ],
  }));
  assert.deepEqual(fromQuery, {
    executivePositions: ['EXEC-SALE', 'VP-SALE'],
    creditManagerMaxOverLimitAmt: 350000.5,
    tripManagerMaxCustomers: 5,
  });

  const fallback = await readApprovalEscalationSettings(async () => { throw new Error('DB down'); });
  assert.deepEqual(fallback, {
    executivePositions: ['EXEC-SALE', 'EXEC'],
    creditManagerMaxOverLimitAmt: 0,
    tripManagerMaxCustomers: 0,
  });
});

// ── 2. Roles & Capabilities ────────────────────────────────────────────────

test('role-capabilities: so.giveaway-fertilizer enabled for all 9 operational roles; credit.approve-native restricted to MANAGER/C_LEVEL/ADMIN', () => {
  for (const role of ROLES) {
    assert.equal(ACTIONS['so.giveaway-fertilizer'].includes(role), true, `${role} should have so.giveaway-fertilizer`);
    assert.equal(hasPermission({ role }, 'so.giveaway-fertilizer'), true);
  }
  assert.equal(hasPermission({ role: 'SEPARATION' }, 'so.giveaway-fertilizer'), false);

  assert.deepEqual(ACTIONS['credit.approve-native'], ['MANAGER', 'C_LEVEL', 'ADMIN']);
  assert.equal(hasPermission({ role: 'ACCOUNTING' }, 'credit.approve-native'), false);
  assert.equal(hasPermission({ role: 'APPROVER' }, 'credit.approve-native'), false);
  assert.equal(hasPermission({ role: 'MANAGER' }, 'credit.approve-native'), true);
  assert.equal(hasPermission({ role: 'C_LEVEL' }, 'credit.approve-native'), true);
  assert.equal(hasPermission({ role: 'ADMIN' }, 'credit.approve-native'), true);

  const prevFlag = process.env.NATIVE_DELIVERY_104_ENABLED;
  process.env.NATIVE_DELIVERY_104_ENABLED = 'true';
  try {
    assert.equal(capabilitiesFor('ACCOUNTING').actions.includes('credit.approve-native'), false);
    assert.equal(capabilitiesFor('MANAGER').actions.includes('credit.approve-native'), true);
    assert.equal(capabilitiesFor('SALES').actions.includes('so.giveaway-fertilizer'), true);
  } finally {
    if (prevFlag === undefined) delete process.env.NATIVE_DELIVERY_104_ENABLED;
    else process.env.NATIVE_DELIVERY_104_ENABLED = prevFlag;
  }
});

// ── 3. Policy Settings & GET /api/settings/pos-tabs ────────────────────────

test('policy-contract: validates all 6 Migration 322 settings strictly', () => {
  for (const key of [
    'POS_GIVEAWAY_TAB_LABEL',
    'POS_BAG_TAB_ENABLED',
    'POS_BAG_TAB_LABEL',
    'EXECUTIVE_APPROVER_POSITIONS',
    'CREDIT_MANAGER_MAX_OVER_LIMIT_AMT',
    'TRIP_MANAGER_MAX_CUSTOMERS',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(POLICY_DEFINITIONS, key), `${key} must be registered`);
  }

  assert.equal(validateSetting('POS_GIVEAWAY_TAB_LABEL', 'ของแถมพิเศษ').valid, true);
  assert.equal(validateSetting('POS_GIVEAWAY_TAB_LABEL', '').valid, false);
  assert.equal(validateSetting('POS_GIVEAWAY_TAB_LABEL', 'x'.repeat(41)).valid, false);

  assert.equal(validateSetting('POS_BAG_TAB_ENABLED', 'true').formattedValue, 'true');
  assert.equal(validateSetting('POS_BAG_TAB_ENABLED', false).formattedValue, 'false');
  assert.equal(validateSetting('POS_BAG_TAB_ENABLED', 'maybe').valid, false);

  assert.equal(validateSetting('POS_BAG_TAB_LABEL', 'กระสอบ (แถม)').valid, true);
  assert.equal(validateSetting('POS_BAG_TAB_LABEL', 'x'.repeat(41)).valid, false);

  assert.equal(validateSetting('EXECUTIVE_APPROVER_POSITIONS', 'EXEC-SALE,EXEC').valid, true);
  assert.equal(validateSetting('EXECUTIVE_APPROVER_POSITIONS', 'EXEC-SALE, ').valid, false);
  assert.equal(validateSetting('EXECUTIVE_APPROVER_POSITIONS', 'BAD CODE!').valid, false);

  assert.equal(validateSetting('CREDIT_MANAGER_MAX_OVER_LIMIT_AMT', 0).valid, true);
  assert.equal(validateSetting('CREDIT_MANAGER_MAX_OVER_LIMIT_AMT', 250000.5).valid, true);
  assert.equal(validateSetting('CREDIT_MANAGER_MAX_OVER_LIMIT_AMT', -1).valid, false);

  assert.equal(validateSetting('TRIP_MANAGER_MAX_CUSTOMERS', 0).valid, true);
  assert.equal(validateSetting('TRIP_MANAGER_MAX_CUSTOMERS', 5).valid, true);
  assert.equal(validateSetting('TRIP_MANAGER_MAX_CUSTOMERS', 51).valid, false);
  assert.equal(validateSetting('TRIP_MANAGER_MAX_CUSTOMERS', 2.5).valid, false);
});

test('GET /api/settings/pos-tabs returns POS tab labels to any authenticated user (incl. SALES)', async () => {
  clearSettingCache();
  const app = await h.startApp([['/api/settings', '../../routes/settings']]);
  try {
    const res = await app.call('GET', '/api/settings/pos-tabs', { user: { sub: 7, role: 'SALES' } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      giveawayTabLabel: 'ของแถมปุ๋ย',
      bagTabEnabled: true,
      bagTabLabel: 'กระสอบ (แถม)',
    });

    const unauth = await app.call('GET', '/api/settings/pos-tabs');
    assert.equal(unauth.status, 401);
  } finally {
    await app.close();
  }
});

// ── 4. Master Bag Giveaway Goods ───────────────────────────────────────────

test('GET /api/master/bag-giveaway-goods queries GoodGroupID=1000 and /goods excludes 1000+1005 by default', async () => {
  const app = await h.startApp([['/api/master', '../../routes/master']]);
  try {
    capturedSql = [];
    const bagRes = await app.call('GET', '/api/master/bag-giveaway-goods?q=BAG', { user: { sub: 7, role: 'SALES' } });
    assert.equal(bagRes.status, 200);
    assert.equal(bagRes.body.length, 1);
    assert.equal(bagRes.body[0].GoodGroupID, 1000);
    assert.equal(bagRes.body[0].IsBagGiveaway, true);
    assert.equal(bagRes.body[0].ImageUrl, '/api/master/goods/9001/image');
    const bagSql = capturedSql.find(s => /GoodGroupID = 1000/.test(s)) || '';
    assert.match(bagSql, /FROM dbo\.EMGood g WITH \(NOLOCK\)/);
    assert.match(bagSql, /CASE WHEN gx\.ImageUrl LIKE N'data:%'/);
    assert.match(bagSql, /CAST\(1 AS BIT\) AS IsBagGiveaway/);

    capturedSql = [];
    const goodsRes = await app.call('GET', '/api/master/goods', { user: { sub: 7, role: 'SALES' } });
    assert.equal(goodsRes.status, 200);
    const goodsSql = capturedSql.find(s => /FROM dbo\.EMGood g WITH \(NOLOCK\)/.test(s)) || '';
    assert.match(goodsSql, /ISNULL\(g\.GoodGroupID, 0\) NOT IN \(1000, 1005\)/);
  } finally {
    await app.close();
  }
});

// ── 5. Unified Approval Counts RBAC & TripMultiCustomerApproval Fix ────────

test('GET /api/approvals/counts enforces MANAGER+ on 5 strict categories and queries wf.TripMultiCustomerApproval', async () => {
  const opsRoutes = require('../routes/ops');
  const ex = express();
  ex.use(express.json());
  ex.use('/api/approvals', opsRoutes.approvalsRouter);
  const srv = http.createServer(ex);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const callCounts = async (user) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/approvals/counts`, {
      headers: { Authorization: `Bearer ${h.token(user)}` },
    });
    return { status: res.status, body: await res.json() };
  };

  try {
    // 1) ACCOUNTING -> 0 for all 5 strict MANAGER+ categories (no queries fired for them)
    capturedSql = [];
    const acc = await callCounts({ sub: 4, role: 'ACCOUNTING' });
    assert.equal(acc.status, 200);
    assert.equal(acc.body.priceApprovals, 0);
    assert.equal(acc.body.tripApprovals, 0);
    assert.equal(acc.body.nativeCreditRequests, 0);
    assert.equal(acc.body.pendingGiveaways, 0);
    assert.equal(acc.body.rebateBookingPricing, 0);
    assert.equal(capturedSql.some(s => /wf\.PriceApproval|wf\.TripMultiCustomerApproval|wf\.NativeDocumentRequest|wf\.SalesOrderLine/i.test(s)), false);

    // 2) Standalone APPROVER -> 0 for all 5 strict MANAGER+ categories
    capturedSql = [];
    const approver = await callCounts({ sub: 5, role: 'APPROVER' });
    assert.equal(approver.status, 200);
    assert.equal(approver.body.priceApprovals, 0);
    assert.equal(approver.body.tripApprovals, 0);
    assert.equal(approver.body.nativeCreditRequests, 0);
    assert.equal(approver.body.pendingGiveaways, 0);
    assert.equal(approver.body.rebateBookingPricing, 0);

    // 3) Multi-role APPROVER + MANAGER -> receives counts and queries wf.TripMultiCustomerApproval
    capturedSql = [];
    const multiMgr = await callCounts({ sub: 6, role: 'APPROVER', roles: ['APPROVER', 'MANAGER'] });
    assert.equal(multiMgr.status, 200);
    assert.equal(multiMgr.body.pendingGiveaways, 3);
    assert.equal(multiMgr.body.priceApprovals, 5);
    assert.equal(multiMgr.body.tripApprovals, 6);
    assert.equal(multiMgr.body.nativeCreditRequests, 7);
    assert.equal(capturedSql.some(s => /FROM wf\.TripMultiCustomerApproval/i.test(s)), true);
    assert.equal(capturedSql.some(s => /FROM wf\.TripMultiCustApproval/i.test(s)), false);
  } finally {
    await new Promise(r => srv.close(r));
  }
});

// ── 6. Native Credit Over-Limit RBAC & Escalation ──────────────────────────

test('GET /api/native-documents/credit-requests blocks ACCOUNTING/APPROVER and attaches tier metadata for MANAGER+', async () => {
  const ctxPath = require.resolve('../services/native-document-context');
  const origList = require(ctxPath).listCreditRequests;
  require(ctxPath).listCreditRequests = async () => [
    { soid: 501, requestId: 'req-small', status: 'PENDING', docuNo: 'I69-00501', amount: '150000.0000', overLimitAmount: 100000 },
    { soid: 502, requestId: 'req-large', status: 'PENDING', docuNo: 'I69-00502', amount: '500000.0000', overLimitAmount: 350000 },
  ];

  const app = await h.startApp([['/api/native-documents', '../../routes/native-documents']]);
  try {
    // ACCOUNTING -> 403
    const accRes = await app.call('GET', '/api/native-documents/credit-requests', { user: { sub: 4, role: 'ACCOUNTING' } });
    assert.equal(accRes.status, 403);

    // Standalone APPROVER -> 403
    const appRes = await app.call('GET', '/api/native-documents/credit-requests', { user: { sub: 5, role: 'APPROVER' } });
    assert.equal(appRes.status, 403);

    // Regular MANAGER (SMGR-N): can approve <= 200,000; blocked on > 200,000
    const mgrRes = await app.call('GET', '/api/native-documents/credit-requests', { user: { sub: 2, role: 'MANAGER' } });
    assert.equal(mgrRes.status, 200);
    assert.equal(mgrRes.body.length, 2);
    assert.equal(mgrRes.body[0].approvalTier, 'MANAGER');
    assert.equal(mgrRes.body[0].canApprove, true);
    assert.equal(mgrRes.body[0].blockReason, null);
    assert.equal(mgrRes.body[1].approvalTier, 'EXECUTIVE');
    assert.equal(mgrRes.body[1].requiredPositions, 'EXEC-SALE,EXEC');
    assert.equal(mgrRes.body[1].canApprove, false);
    assert.match(mgrRes.body[1].blockReason, /EXEC-SALE, EXEC/);

    // Executive MANAGER (EXEC-SALE): can approve BOTH tiers
    const execRes = await app.call('GET', '/api/native-documents/credit-requests', { user: { sub: 3, role: 'MANAGER' } });
    assert.equal(execRes.status, 200);
    assert.equal(execRes.body[1].approvalTier, 'EXECUTIVE');
    assert.equal(execRes.body[1].canApprove, true);
    assert.equal(execRes.body[1].blockReason, null);

    // ADMIN: can approve BOTH tiers
    const adminRes = await app.call('GET', '/api/native-documents/credit-requests', { user: { sub: 1, role: 'ADMIN' } });
    assert.equal(adminRes.status, 200);
    assert.equal(adminRes.body[1].canApprove, true);
  } finally {
    require(ctxPath).listCreditRequests = origList;
    await app.close();
  }
});

test('native-document-service approveAllowed enforces MANAGER+ and CREDIT_MANAGER_MAX_OVER_LIMIT_AMT escalation', async () => {
  const makeQ = (threshold = 200000) => async (text) => {
    if (/fn_UserHasPermission/.test(text)) return { recordset: [{ Allowed: 1 }] };
    if (/FROM wf\.SystemSetting/.test(text)) {
      return {
        recordset: [
          { SettingKey: 'EXECUTIVE_APPROVER_POSITIONS', SettingValue: 'EXEC-SALE,EXEC' },
          { SettingKey: 'CREDIT_MANAGER_MAX_OVER_LIMIT_AMT', SettingValue: String(threshold) },
          { SettingKey: 'TRIP_MANAGER_MAX_CUSTOMERS', SettingValue: '0' },
        ],
      };
    }
    return { recordset: [] };
  };

  // ACCOUNTING rejected even if fn_UserHasPermission returns 1
  await assert.rejects(
    approveAllowed(
      makeQ(200000),
      { effective: 4, actor: 4, user: { role: 'ACCOUNTING', roles: ['ACCOUNTING'] } },
      { DocuType: 104, SourceId: 501, OverLimitAmt: 50000 }
    ),
    (err) => err.status === 403 && err.code === 'ND_ACTOR_FORBIDDEN'
  );

  // Standalone APPROVER rejected
  await assert.rejects(
    approveAllowed(
      makeQ(200000),
      { effective: 5, actor: 5, user: { role: 'APPROVER', roles: ['APPROVER'] } },
      { DocuType: 104, SourceId: 501, OverLimitAmt: 50000 }
    ),
    (err) => err.status === 403 && err.code === 'ND_ACTOR_FORBIDDEN'
  );

  // Regular MANAGER allowed when OverLimitAmt <= 200,000
  await assert.doesNotReject(
    approveAllowed(
      makeQ(200000),
      { effective: 2, actor: 2, user: { role: 'MANAGER', roles: ['MANAGER'], positionCode: 'SMGR-N' } },
      { DocuType: 104, SourceId: 501, OverLimitAmt: 200000 }
    )
  );

  // Regular MANAGER blocked with 403 + Thai message when OverLimitAmt > 200,000
  await assert.rejects(
    approveAllowed(
      makeQ(200000),
      { effective: 2, actor: 2, user: { role: 'MANAGER', roles: ['MANAGER'], positionCode: 'SMGR-N' } },
      { DocuType: 104, SourceId: 502, OverLimitAmt: 350000 }
    ),
    (err) => err.status === 403 && err.code === 'ND_CREDIT_EXECUTIVE_REQUIRED' && /EXEC-SALE, EXEC/.test(err.publicMessage)
  );

  // EXEC-SALE MANAGER allowed when OverLimitAmt > 200,000
  await assert.doesNotReject(
    approveAllowed(
      makeQ(200000),
      { effective: 3, actor: 3, user: { role: 'MANAGER', roles: ['MANAGER'], positionCode: 'EXEC-SALE' } },
      { DocuType: 104, SourceId: 502, OverLimitAmt: 350000 }
    )
  );

  // ADMIN allowed when OverLimitAmt > 200,000 even with no positionCode
  await assert.doesNotReject(
    approveAllowed(
      makeQ(200000),
      { effective: 1, actor: 1, user: { role: 'ADMIN', roles: ['ADMIN'], positionCode: null } },
      { DocuType: 104, SourceId: 502, OverLimitAmt: 350000 }
    )
  );

  // Regular MANAGER allowed for any over-limit amount when threshold = 0 (escalation disabled)
  await assert.doesNotReject(
    approveAllowed(
      makeQ(0),
      { effective: 2, actor: 2, user: { role: 'MANAGER', roles: ['MANAGER'], positionCode: 'SMGR-N' } },
      { DocuType: 104, SourceId: 502, OverLimitAmt: 9999999 }
    )
  );
});
