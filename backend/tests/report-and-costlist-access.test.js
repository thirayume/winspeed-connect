'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

const ORG_POSITIONS = [
  { PositionCode: 'EXEC', PositionName: 'กรรมการบริหาร', Tier: 1, OrgUnit: 'บริหาร', DefaultRole: 'C_LEVEL', IsActive: 1, ActiveUserCount: 1 },
  { PositionCode: 'EXEC-PUR', PositionName: 'กรรมการบริหาร จัดซื้อ/ต่างประเทศ', Tier: 1, OrgUnit: 'จัดซื้อ', DefaultRole: 'C_LEVEL', IsActive: 1, ActiveUserCount: 1 },
  { PositionCode: 'EXEC-SALE', PositionName: 'กรรมการบริหาร ฝ่ายขายและการตลาด', Tier: 1, OrgUnit: 'ขาย-การตลาด', DefaultRole: 'C_LEVEL', IsActive: 1, ActiveUserCount: 1 },
  { PositionCode: 'EXEC-FIN-HR', PositionName: 'กรรมการบริหาร การเงิน/HR', Tier: 2, OrgUnit: 'การเงิน', DefaultRole: 'C_LEVEL', IsActive: 1, ActiveUserCount: 1 },
  { PositionCode: 'AMD-MKT', PositionName: 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด', Tier: 2, OrgUnit: 'ขาย-การตลาด', DefaultRole: 'MANAGER', IsActive: 1, ActiveUserCount: 1 },
  { PositionCode: 'MGR-ACC', PositionName: 'ผู้จัดการฝ่ายบัญชี', Tier: 3, OrgUnit: 'บัญชี', DefaultRole: 'ACCOUNTING', IsActive: 1, ActiveUserCount: 1 },
  { PositionCode: 'MGR-FIN', PositionName: 'ผู้จัดการฝ่ายการเงิน', Tier: 3, OrgUnit: 'การเงิน', DefaultRole: 'ACCOUNTING', IsActive: 1, ActiveUserCount: 1 },
  { PositionCode: 'SMGR-NCES', PositionName: 'ผู้จัดการภาค เหนือ-กลาง-ออก-ใต้', Tier: 3, OrgUnit: 'ขาย-การตลาด', DefaultRole: 'MANAGER', IsActive: 1, ActiveUserCount: 1 },
  { PositionCode: 'ACC-CHIEF', PositionName: 'หัวหน้าแผนกบัญชี', Tier: 4, OrgUnit: 'บัญชี', DefaultRole: 'ACCOUNTING', IsActive: 1, ActiveUserCount: 1 },
  { PositionCode: 'ACC-COST-MAT', PositionName: 'บัญชีต้นทุน-วัตถุดิบ', Tier: 4, OrgUnit: 'บัญชี', DefaultRole: 'ACCOUNTING', IsActive: 1, ActiveUserCount: 1 },
  { PositionCode: 'SALE-NORTH', PositionName: 'พนักงานขาย ภาคเหนือ', Tier: 4, OrgUnit: 'ขาย-การตลาด', DefaultRole: 'SALES', IsActive: 1, ActiveUserCount: 3 },
];

const USERS = {
  1:  { Id: 1,  Username: 'admin_u',     DisplayName: 'Admin',      Role: 'ADMIN',      RoleCode: 'ADMIN',      IsActive: 1, AuthVersion: 0, PositionCode: null },
  10: { Id: 10, Username: 'sales_n',     DisplayName: 'Sales N',    Role: 'SALES',      RoleCode: 'SALES',      IsActive: 1, AuthVersion: 0, PositionCode: 'SALE-NORTH' },
  11: { Id: 11, Username: 'exec_u',      DisplayName: 'Exec',       Role: 'C_LEVEL',    RoleCode: 'C_LEVEL',    IsActive: 1, AuthVersion: 0, PositionCode: 'EXEC' },
  12: { Id: 12, Username: 'exec_pur',    DisplayName: 'Exec Pur',   Role: 'C_LEVEL',    RoleCode: 'C_LEVEL',    IsActive: 1, AuthVersion: 0, PositionCode: 'EXEC-PUR' },
  13: { Id: 13, Username: 'exec_sale',   DisplayName: 'Exec Sale',  Role: 'C_LEVEL',    RoleCode: 'C_LEVEL',    IsActive: 1, AuthVersion: 0, PositionCode: 'EXEC-SALE' },
  14: { Id: 14, Username: 'exec_fin',    DisplayName: 'Exec Fin',   Role: 'C_LEVEL',    RoleCode: 'C_LEVEL',    IsActive: 1, AuthVersion: 0, PositionCode: 'EXEC-FIN-HR' },
  15: { Id: 15, Username: 'amd_mkt',     DisplayName: 'AMD Mkt',    Role: 'MANAGER',    RoleCode: 'MANAGER',    IsActive: 1, AuthVersion: 0, PositionCode: 'AMD-MKT' },
  16: { Id: 16, Username: 'mgr_acc',     DisplayName: 'Mgr Acc',    Role: 'ACCOUNTING', RoleCode: 'ACCOUNTING', IsActive: 1, AuthVersion: 0, PositionCode: 'MGR-ACC' },
  17: { Id: 17, Username: 'mgr_fin',     DisplayName: 'Mgr Fin',    Role: 'ACCOUNTING', RoleCode: 'ACCOUNTING', IsActive: 1, AuthVersion: 0, PositionCode: 'MGR-FIN' },
  18: { Id: 18, Username: 'acc_chief',   DisplayName: 'Acc Chief',  Role: 'ACCOUNTING', RoleCode: 'ACCOUNTING', IsActive: 1, AuthVersion: 0, PositionCode: 'ACC-CHIEF' },
  19: { Id: 19, Username: 'acc_cost',    DisplayName: 'Acc Cost',   Role: 'ACCOUNTING', RoleCode: 'ACCOUNTING', IsActive: 1, AuthVersion: 0, PositionCode: 'ACC-COST-MAT' },
  20: { Id: 20, Username: 'smgr_nces',   DisplayName: 'SMGR NCES',  Role: 'MANAGER',    RoleCode: 'MANAGER',    IsActive: 1, AuthVersion: 0, PositionCode: 'SMGR-NCES' },
};

let state;
function resetState() {
  state = {
    policyTableExists: true,
    costlistPositionsJson: JSON.stringify(['EXEC-PUR', 'EXEC-SALE', 'MGR-ACC', 'ACC-COST-MAT']),
    reportRules: {
      costlist_sheet: { ReportKey: 'costlist_sheet', AccessMode: 'COSTLIST_POLICY', AllowedRolesJson: null, AllowedPositionsJson: null },
    },
    changeEvents: [],
    costBooks: [
      { Id: 1, Name: 'Cost Nov', EffectiveMonth: '2026-11', EffectiveFrom: '2026-11-01', EffectiveTo: '2026-11-30', Status: 'ACTIVE', LineCount: 1, PricedLineCount: 1 },
    ],
  };
}
resetState();

const { ACTIONS } = require('../services/role-capabilities');
function permsForRole(role) {
  return Object.entries(ACTIONS).filter(([, roles]) => roles.includes(role)).map(([k]) => k);
}

const db = h.installDbStub(({ text, inputs }) => {
  if (/COL_LENGTH\('wf\.ChangeEvent',\s*'ActorUserId'\)/.test(text)) {
    return [{ HasCol: 1 }];
  }
  if (/FROM wf\.PositionAccessPolicy/.test(text)) {
    if (!state.policyTableExists) return [{ AllowedPositionsJson: null }];
    return [{ AllowedPositionsJson: state.costlistPositionsJson }];
  }
  if (/MERGE wf\.PositionAccessPolicy/.test(text)) {
    state.costlistPositionsJson = inputs.json;
    return { recordset: [], rowsAffected: [1] };
  }
  if (/FROM wf\.ReportAccessRule/.test(text)) {
    if (inputs.reportKey) {
      const row = state.reportRules[inputs.reportKey];
      return row ? [row] : [];
    }
    return Object.values(state.reportRules);
  }
  if (/MERGE wf\.ReportAccessRule/.test(text)) {
    state.reportRules[inputs.reportKey] = {
      ReportKey: inputs.reportKey,
      AccessMode: inputs.accessMode,
      AllowedRolesJson: inputs.rolesJson,
      AllowedPositionsJson: inputs.positionsJson,
    };
    return { recordset: [], rowsAffected: [1] };
  }
  if (/INSERT INTO wf\.ChangeEvent/.test(text)) {
    state.changeEvents.push({ ...inputs });
    return { recordset: [], rowsAffected: [1] };
  }
  if (/SELECT Code, Name FROM wf\.RoleProfile/.test(text) || /SELECT Code FROM wf\.RoleProfile/.test(text)) {
    return ['ADMIN', 'C_LEVEL', 'MANAGER', 'ACCOUNTING', 'APPROVER', 'COUNTER_SALES', 'WAREHOUSE', 'WEIGHBRIDGE', 'SALES', 'CUSTOM_AUDITOR'].map(Code => ({ Code, Name: Code }));
  }
  if (/FROM wf\.OrgPosition p WITH \(NOLOCK\)/.test(text) && /ActiveUserCount/.test(text)) {
    return ORG_POSITIONS;
  }
  if (/SELECT PositionCode FROM wf\.OrgPosition WITH \(NOLOCK\) WHERE PositionCode IN/.test(text)) {
    const wanted = new Set(Object.values(inputs));
    return ORG_POSITIONS.filter(p => wanted.has(p.PositionCode)).map(p => ({ PositionCode: p.PositionCode }));
  }
  if (/SELECT TOP 1 PositionName FROM wf\.OrgPosition/.test(text)) {
    const pos = ORG_POSITIONS.find(p => p.PositionCode === inputs.code);
    return pos ? [{ PositionName: pos.PositionName }] : [];
  }
  if (text.includes('AS PolicySchemaMissing')) {
    const u = USERS[Number(inputs.id)];
    if (!u) return [];
    const pos = ORG_POSITIONS.find(p => p.PositionCode === u.PositionCode);
    return [{
      Role: u.Role,
      RoleCode: u.RoleCode,
      AuthVersion: u.AuthVersion,
      MustChangePassword: 0,
      IsActive: u.IsActive,
      PositionCode: u.PositionCode,
      PositionName: pos?.PositionName ?? null,
      PositionTier: pos?.Tier ?? null,
      OrgUnit: pos?.OrgUnit ?? null,
    }];
  }
  if (/FROM wf\.vUserRole u/.test(text)) {
    const u = USERS[Number(inputs.id)];
    if (!u) return [];
    return permsForRole(u.Role).map(PermissionCode => ({
      Code: u.RoleCode,
      BaseRole: u.Role,
      PermissionCode,
    }));
  }
  if (/SELECT Id, Username, DisplayName, Role, RoleCode, AuthVersion/.test(text) && /FROM wf\.AppUser\s+WHERE Id = @id/.test(text)) {
    const u = USERS[Number(inputs.id)];
    return u ? [u] : [];
  }
  if (/SELECT IsActive FROM wf\.AppUser WHERE Id = @id/.test(text)) {
    const u = USERS[Number(inputs.id)];
    return u ? [{ IsActive: u.IsActive }] : [];
  }
  if (/FROM wf\.SystemSetting WHERE SettingKey LIKE 'MENU_SWITCH_%'/.test(text)) {
    return [];
  }
  if (/FROM wf\.SystemSetting WHERE SettingKey LIKE 'REPORT_CFG_%'/.test(text)) {
    return [];
  }
  if (/FROM wf\.CostBook\s+(?:c\b|WITH \(NOLOCK\))/i.test(text)) {
    return state.costBooks;
  }
  if (/FROM wf\.CostBookLine\s+WITH \(NOLOCK\)/i.test(text)) {
    return [{ GoodId: '1094', GoodCode: '7-12044000BB', CostPrice: 15000 }];
  }
  if (/FROM wf\.ReportTemplateAssignment a/.test(text) || /FROM wf\.ReportTemplate t/.test(text)) {
    return [{
      TemplateId: 1,
      TemplateCode: 'TPL_STANDARD_TABLE',
      TemplateName: 'Standard Table',
      ReportCategory: 'sales',
      Orientation: 'landscape',
      PaperSize: 'A4',
      ShowPageNumber: 1,
      ShowSignatures: 0,
      TemplateVersion: 1,
      HeaderId: 1,
      HeaderCode: 'HDR_DEFAULT',
      HeaderName: 'Default Header',
      CompanyNameTh: 'QA Company',
      CompanyNameEn: 'QA Company Ltd.',
      AddressTh: 'Bangkok',
      TaxId: '0000000000000',
      HeaderVersion: 1,
    }];
  }
  if (/UNIFIED_SALES_ORG_POSITIONS/.test(text)) {
    return ORG_POSITIONS;
  }
  if (/UNIFIED_SALES_APP_USERS/.test(text)) {
    return Object.values(USERS).map(u => ({
      Id: u.Id,
      Username: u.Username,
      DisplayName: u.DisplayName,
      EmpId: u.Id === 10 ? '1010' : (u.Id === 20 ? '1020' : null),
      EmpCode: u.Id === 10 ? 'E1010' : (u.Id === 20 ? 'E1020' : ''),
      PositionCode: u.PositionCode,
      Role: u.Role,
      IsActive: u.IsActive,
    }));
  }
  if (/SELECT COL_LENGTH\('wf\.CostBook', 'SubmittedBy'\)/.test(text)) {
    return [{ HasSub: 1 }];
  }
  return [];
}, { activeUserIds: Object.keys(USERS).map(Number) });

const costAccess = require('../services/costlist-access');
const reportAccess = require('../services/report-access');
const { sessionProfile } = require('../services/role-profiles');
const { clearAccountStatusCache } = require('../middleware/auth');

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/auth', '../../routes/auth'],
    ['/api/costbook', '../../routes/costbook'],
    ['/api/settings', '../../routes/settings'],
    ['/api/reports', '../../routes/reports'],
  ]);
});
test.after(async () => { await app.close(); });
test.beforeEach(() => {
  resetState();
  costAccess.clearCostlistAccessCache();
  reportAccess.clearReportAccessCache();
  clearAccountStatusCache();
});

test('sessionProfile attaches live PositionCode, PositionName, PositionTier, and OrgUnit from wf.AppUser + wf.OrgPosition', async () => {
  const mgr = await sessionProfile({ id: 16, role: 'ACCOUNTING' }, { authVersion: 0 });
  assert.equal(mgr.positionCode, 'MGR-ACC');
  assert.equal(mgr.positionName, 'ผู้จัดการฝ่ายบัญชี');
  assert.equal(mgr.positionTier, 3);
  assert.equal(mgr.orgUnit, 'บัญชี');

  const admin = await sessionProfile({ id: 1, role: 'ADMIN', positionCode: 'STALE-CLAIM' }, { authVersion: 0 });
  // Live DB NULL overwrites any stale JWT position claim
  assert.equal(admin.positionCode, null);
});

test('COSTLIST_ACCESS allows ONLY default 4 positions + ADMIN across /api/costbook and /api/costbook/active-map', async () => {
  // Allowed: ADMIN + 4 default positions
  for (const id of [1, 12, 13, 16, 19]) {
    const u = USERS[id];
    const rList = await app.call('GET', '/api/costbook', { user: { sub: u.Id, role: u.Role } });
    assert.equal(rList.status, 200, `Expected 200 GET /api/costbook for ${u.Username} (${u.PositionCode}), got ${rList.status}`);
    const rMap = await app.call('GET', '/api/costbook/active-map', { user: { sub: u.Id, role: u.Role } });
    assert.equal(rMap.status, 200, `Expected 200 GET /api/costbook/active-map for ${u.Username}`);
    assert.equal(rMap.body.items['1094'], 15000);
  }

  // Blocked: EXEC, EXEC-FIN-HR, AMD-MKT, MGR-FIN, ACC-CHIEF, SMGR-NCES, SALE-NORTH (even with C_LEVEL/ACCOUNTING/MANAGER roles!)
  for (const id of [10, 11, 14, 15, 17, 18, 20]) {
    const u = USERS[id];
    const rList = await app.call('GET', '/api/costbook', { user: { sub: u.Id, role: u.Role } });
    assert.equal(rList.status, 403, `Expected 403 GET /api/costbook for ${u.Username} (${u.PositionCode}), got ${rList.status}`);
    assert.equal(rList.body.code, 'FORBIDDEN_COST_VIEW');
    const rMap = await app.call('GET', '/api/costbook/active-map', { user: { sub: u.Id, role: u.Role } });
    assert.equal(rMap.status, 403, `Expected 403 GET /api/costbook/active-map for ${u.Username}`);
    assert.equal(rMap.body.code, 'FORBIDDEN_COST_VIEW');
  }
});

test('PUT /api/settings/costlist-access updates allowed positions, audits ChangeEvent, and immediately grants EXEC / EXEC-FIN-HR access', async () => {
  // Non-ADMIN cannot view or update settings
  const deniedGet = await app.call('GET', '/api/settings/costlist-access', { user: { sub: 12, role: 'C_LEVEL' } });
  assert.equal(deniedGet.status, 403);
  const deniedPut = await app.call('PUT', '/api/settings/costlist-access', {
    user: { sub: 16, role: 'ACCOUNTING' },
    body: { allowedPositions: ['MGR-ACC'] },
  });
  assert.equal(deniedPut.status, 403);

  // ADMIN reads directory
  const dirRes = await app.call('GET', '/api/settings/costlist-access', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(dirRes.status, 200);
  assert.deepEqual(dirRes.body.allowedPositions, ['EXEC-PUR', 'EXEC-SALE', 'MGR-ACC', 'ACC-COST-MAT']);
  assert.equal(dirRes.body.allPositions.length, ORG_POSITIONS.length);

  // Validation errors: empty list and unknown position
  const emptyRes = await app.call('PUT', '/api/settings/costlist-access', {
    user: { sub: 1, role: 'ADMIN' },
    body: { allowedPositions: [] },
  });
  assert.equal(emptyRes.status, 400);
  assert.equal(emptyRes.body.code, 'COSTLIST_POSITIONS_EMPTY');

  const badPosRes = await app.call('PUT', '/api/settings/costlist-access', {
    user: { sub: 1, role: 'ADMIN' },
    body: { allowedPositions: ['EXEC-PUR', 'NO-SUCH-POS'] },
  });
  assert.equal(badPosRes.status, 400);
  assert.equal(badPosRes.body.code, 'UNKNOWN_ORG_POSITION');

  // EXEC (11) and EXEC-FIN-HR (14) initially blocked
  assert.equal((await app.call('GET', '/api/costbook', { user: { sub: 11, role: 'C_LEVEL' } })).status, 403);
  assert.equal((await app.call('GET', '/api/costbook', { user: { sub: 14, role: 'C_LEVEL' } })).status, 403);

  // ADMIN adds EXEC and EXEC-FIN-HR
  const saveRes = await app.call('PUT', '/api/settings/costlist-access', {
    user: { sub: 1, role: 'ADMIN' },
    body: { allowedPositions: ['EXEC-PUR', 'EXEC-SALE', 'MGR-ACC', 'ACC-COST-MAT', 'EXEC', 'EXEC-FIN-HR'] },
  });
  assert.equal(saveRes.status, 200);
  assert.deepEqual(saveRes.body.allowedPositions, ['EXEC-PUR', 'EXEC-SALE', 'MGR-ACC', 'ACC-COST-MAT', 'EXEC', 'EXEC-FIN-HR']);
  assert.ok(state.changeEvents.some(e => e.entityType === 'POSITION_ACCESS_POLICY' && e.entityId === 'COSTLIST_ACCESS'));

  // Immediate effect (cache cleared)
  assert.equal((await app.call('GET', '/api/costbook', { user: { sub: 11, role: 'C_LEVEL' } })).status, 200);
  assert.equal((await app.call('GET', '/api/costbook', { user: { sub: 14, role: 'C_LEVEL' } })).status, 200);
  // ACC-CHIEF (18) still blocked
  assert.equal((await app.call('GET', '/api/costbook', { user: { sub: 18, role: 'ACCOUNTING' } })).status, 403);
});

test('Access-As perspectives prevent escalation and preserve effective user restriction for ADMIN preview', async () => {
  // ADMIN (1) impersonating ACC-CHIEF (18, unauthorized) -> blocked 403 (sees effective user's restriction)
  const adminAsAccChief = await app.call('GET', '/api/costbook', {
    user: { sub: 18, role: 'ACCOUNTING', actorSub: 1, actorRole: 'ADMIN' },
  });
  assert.equal(adminAsAccChief.status, 403);

  // ADMIN (1) impersonating MGR-ACC (16, authorized) -> allowed 200
  const adminAsMgrAcc = await app.call('GET', '/api/costbook', {
    user: { sub: 16, role: 'ACCOUNTING', actorSub: 1, actorRole: 'ADMIN' },
  });
  assert.equal(adminAsMgrAcc.status, 200);

  // Unauthorized actor ACC-CHIEF (18) impersonating authorized MGR-ACC (16) -> blocked 403 (cannot escalate!)
  const accChiefAsMgrAcc = await app.call('GET', '/api/costbook', {
    user: { sub: 16, role: 'ACCOUNTING', actorSub: 18, actorRole: 'ACCOUNTING' },
  });
  assert.equal(accChiefAsMgrAcc.status, 403);

  // Authorized actor EXEC-SALE (13) impersonating authorized MGR-ACC (16) -> allowed 200
  const execSaleAsMgrAcc = await app.call('GET', '/api/costbook', {
    user: { sub: 16, role: 'ACCOUNTING', actorSub: 13, actorRole: 'C_LEVEL' },
  });
  assert.equal(execSaleAsMgrAcc.status, 200);
});

test('GET /api/auth/me exposes positionCode/positionName, position-based cost actions, and dynamic reports menu', async () => {
  // ACC-CHIEF (18): ACCOUNTING role has cost.view in ACTIONS, but position is NOT in COSTLIST_ACCESS -> cost.view/cost.manage stripped!
  const accChiefMe = await app.call('GET', '/api/auth/me', { user: { sub: 18, role: 'ACCOUNTING' } });
  assert.equal(accChiefMe.status, 200);
  assert.equal(accChiefMe.body.positionCode, 'ACC-CHIEF');
  assert.equal(accChiefMe.body.positionName, 'หัวหน้าแผนกบัญชี');
  assert.ok(!accChiefMe.body.capabilities.actions.includes('cost.view'));
  assert.ok(!accChiefMe.body.capabilities.actions.includes('cost.manage'));
  assert.ok(accChiefMe.body.capabilities.menus.includes('reports'));

  // ACC-COST-MAT (19): position IS in COSTLIST_ACCESS -> gets cost.view + cost.manage + master + reports
  const accCostMe = await app.call('GET', '/api/auth/me', { user: { sub: 19, role: 'ACCOUNTING' } });
  assert.equal(accCostMe.status, 200);
  assert.equal(accCostMe.body.positionCode, 'ACC-COST-MAT');
  assert.ok(accCostMe.body.capabilities.actions.includes('cost.view'));
  assert.ok(accCostMe.body.capabilities.actions.includes('cost.manage'));
  assert.ok(accCostMe.body.capabilities.menus.includes('master'));

  // SALES (10): now gets 'reports' menu (for pricelist_sheet) and never gets cost.view
  const salesMe = await app.call('GET', '/api/auth/me', { user: { sub: 10, role: 'SALES' } });
  assert.equal(salesMe.status, 200);
  assert.equal(salesMe.body.positionCode, 'SALE-NORTH');
  assert.ok(salesMe.body.capabilities.menus.includes('reports'));
  assert.ok(!salesMe.body.capabilities.actions.includes('cost.view'));

  // Positioned MANAGER (20, SMGR-NCES): previously had 'reports' stripped by capabilitiesFor, now gets 'reports' menu!
  const smgrMe = await app.call('GET', '/api/auth/me', { user: { sub: 20, role: 'MANAGER' } });
  assert.equal(smgrMe.status, 200);
  assert.equal(smgrMe.body.positionCode, 'SMGR-NCES');
  assert.ok(smgrMe.body.capabilities.menus.includes('reports'));
  assert.ok(!smgrMe.body.capabilities.actions.includes('cost.view'));
});

test('report-access.js enforces default SALES-only pricelist rule, non-SALES default, RESTRICTED OR union, COSTLIST_POLICY, and ADMIN bypass', async () => {
  const costPositions = ['EXEC-PUR', 'EXEC-SALE', 'MGR-ACC', 'ACC-COST-MAT'];
  const rulesMap = {
    costlist_sheet: { reportKey: 'costlist_sheet', accessMode: 'COSTLIST_POLICY', allowedRoles: [], allowedPositions: [] },
    'sales-performance': { reportKey: 'sales-performance', accessMode: 'RESTRICTED', allowedRoles: ['ACCOUNTING'], allowedPositions: ['AMD-MKT', 'SMGR-NCES'] },
    'ar-aging': { reportKey: 'ar-aging', accessMode: 'DEFAULT', allowedRoles: [], allowedPositions: [] },
  };
  const ctx = { rulesMap, costlistPositions: costPositions };

  // 1. SALES-only user -> pricelist_sheet and sales-performance by default
  const salesOnly = { id: 10, role: 'SALES', roles: ['SALES'], positionCode: 'SALE-NORTH' };
  assert.equal(reportAccess.isSalesOnlyUser(salesOnly), true);
  assert.equal(reportAccess.canUserAccessReport(salesOnly, 'pricelist_sheet', ctx), true);
  assert.equal(reportAccess.canUserAccessReport(salesOnly, 'ar-aging', ctx), false);
  assert.equal(reportAccess.canUserAccessReport(salesOnly, 'remain-delivery-as-of', ctx), false);
  assert.equal(reportAccess.canUserAccessReport(salesOnly, 'costlist_sheet', ctx), false);
  // sales-performance has RESTRICTED override in rulesMap above -> SALES revoked!
  assert.equal(reportAccess.canUserAccessReport(salesOnly, 'sales-performance', ctx), false);
  // In DEFAULT mode (no RESTRICTED rule), SALES-only CAN access sales-performance
  assert.equal(reportAccess.canUserAccessReport(salesOnly, 'sales-performance', { rulesMap: {}, costlistPositions: costPositions }), true);
  assert.deepEqual([...reportAccess.DEFAULT_SALES_ONLY_REPORT_KEYS], ['pricelist_sheet', 'sales-performance']);

  // 2. Multi-role SALES + MANAGER is NOT sales-only -> sees all non-Costlist default reports
  const multiRole = { id: 25, role: 'SALES', roles: ['SALES', 'MANAGER'], positionCode: 'SMGR-NCES' };
  assert.equal(reportAccess.isSalesOnlyUser(multiRole), false);
  assert.equal(reportAccess.canUserAccessReport(multiRole, 'ar-aging', ctx), true);
  assert.equal(reportAccess.canUserAccessReport(multiRole, 'costlist_sheet', ctx), false);

  // 3. RESTRICTED OR (Role OR Position) logic
  const accChief = { id: 18, role: 'ACCOUNTING', roles: ['ACCOUNTING'], positionCode: 'ACC-CHIEF' };
  const smgr = { id: 20, role: 'MANAGER', roles: ['MANAGER'], positionCode: 'SMGR-NCES' };
  const warehouse = { id: 30, role: 'WAREHOUSE', roles: ['WAREHOUSE'], positionCode: 'WH-STAFF' };
  // Role matches ACCOUNTING
  assert.equal(reportAccess.canUserAccessReport(accChief, 'sales-performance', ctx), true);
  // Position matches SMGR-NCES even though MANAGER not in allowedRoles
  assert.equal(reportAccess.canUserAccessReport(smgr, 'sales-performance', ctx), true);
  // Neither role nor position matches
  assert.equal(reportAccess.canUserAccessReport(warehouse, 'sales-performance', ctx), false);
  // But warehouse still sees DEFAULT non-Costlist reports
  assert.equal(reportAccess.canUserAccessReport(warehouse, 'ar-aging', ctx), true);

  // 4. COSTLIST_POLICY strictly follows costlistPositions
  assert.equal(reportAccess.canUserAccessReport(accChief, 'costlist_sheet', ctx), false);
  assert.equal(reportAccess.canUserAccessReport({ id: 16, role: 'ACCOUNTING', roles: ['ACCOUNTING'], positionCode: 'MGR-ACC' }, 'costlist_sheet', ctx), true);

  // 5. ADMIN always allowed on every report including RESTRICTED empty & costlist_sheet
  const admin = { id: 1, role: 'ADMIN', roles: ['ADMIN'], positionCode: null };
  const strictEmptyCtx = {
    rulesMap: { 'sales-performance': { reportKey: 'sales-performance', accessMode: 'RESTRICTED', allowedRoles: [], allowedPositions: [] } },
    costlistPositions: costPositions,
  };
  assert.equal(reportAccess.canUserAccessReport(admin, 'sales-performance', strictEmptyCtx), true);
  assert.equal(reportAccess.canUserAccessReport(admin, 'costlist_sheet', strictEmptyCtx), true);

  // 6. SEPARATION always denied
  assert.equal(reportAccess.canUserAccessReport({ id: 99, role: 'SEPARATION', roles: ['SEPARATION'] }, 'pricelist_sheet', ctx), false);

  // 7. hasAnyAccessibleReport respects visibilityMap and grants menu to SALES + positioned MANAGER
  assert.equal(reportAccess.hasAnyAccessibleReport(salesOnly, {
    reportKeys: ['pricelist_sheet', 'ar-aging'],
    visibilityMap: { pricelist_sheet: true, 'ar-aging': true },
    rulesMap,
    costlistPositions: costPositions,
  }), true);
  assert.equal(reportAccess.hasAnyAccessibleReport(salesOnly, {
    reportKeys: ['pricelist_sheet', 'ar-aging'],
    visibilityMap: { pricelist_sheet: false, 'ar-aging': true },
    rulesMap,
    costlistPositions: costPositions,
  }), false);
  assert.equal(reportAccess.hasAnyAccessibleReport(smgr, {
    reportKeys: ['sales-performance', 'costlist_sheet'],
    visibilityMap: { 'sales-performance': true, costlist_sheet: true },
    rulesMap,
    costlistPositions: costPositions,
  }), true);
});

test('saveReportAccessRules validates keys/modes/roles/positions, protects costlist_sheet, persists and audits', async () => {
  const knownReportKeys = ['remain-delivery-as-of', 'sales-performance', 'pricelist_sheet', 'costlist_sheet'];

  // Cannot unlock costlist_sheet from COSTLIST_POLICY
  await assert.rejects(
    () => reportAccess.saveReportAccessRules(
      { reportKey: 'costlist_sheet', accessMode: 'DEFAULT' },
      { knownReportKeys, actorUserId: 1, effectiveUserId: 1 }
    ),
    e => e.status === 400 && e.code === 'COSTLIST_POLICY_LOCKED'
  );

  // Unknown report key rejected
  await assert.rejects(
    () => reportAccess.saveReportAccessRules(
      { reportKey: 'nonexistent_report', accessMode: 'DEFAULT' },
      { knownReportKeys, actorUserId: 1, effectiveUserId: 1 }
    ),
    e => e.status === 400 && e.code === 'UNKNOWN_REPORT_KEY'
  );

  // Unknown role or position rejected
  await assert.rejects(
    () => reportAccess.saveReportAccessRules(
      { reportKey: 'sales-performance', accessMode: 'RESTRICTED', allowedRoles: ['FAKE_ROLE'], allowedPositions: [] },
      { knownReportKeys, actorUserId: 1, effectiveUserId: 1 }
    ),
    e => e.status === 400 && e.code === 'UNKNOWN_ROLE_CODE'
  );
  await assert.rejects(
    () => reportAccess.saveReportAccessRules(
      { reportKey: 'sales-performance', accessMode: 'RESTRICTED', allowedRoles: [], allowedPositions: ['FAKE-POS'] },
      { knownReportKeys, actorUserId: 1, effectiveUserId: 1 }
    ),
    e => e.status === 400 && e.code === 'UNKNOWN_ORG_POSITION'
  );

  // Valid save persists and logs wf.ChangeEvent
  const saved = await reportAccess.saveReportAccessRules(
    [
      { reportKey: 'sales-performance', accessMode: 'RESTRICTED', allowedRoles: ['ACCOUNTING', 'C_LEVEL'], allowedPositions: ['AMD-MKT', 'SMGR-NCES'] },
      { reportKey: 'pricelist_sheet', accessMode: 'DEFAULT' },
    ],
    { knownReportKeys, actorUserId: 1, effectiveUserId: 1 }
  );
  assert.deepEqual(saved['sales-performance'], {
    accessMode: 'RESTRICTED',
    allowedRoles: ['ACCOUNTING', 'C_LEVEL'],
    allowedPositions: ['AMD-MKT', 'SMGR-NCES'],
  });
  assert.ok(state.changeEvents.some(e => e.entityType === 'REPORT_ACCESS_RULE'));

  const loaded = await reportAccess.getReportAccessRules();
  assert.equal(loaded['sales-performance'].accessMode, 'RESTRICTED');
  assert.deepEqual(loaded['sales-performance'].allowedPositions, ['AMD-MKT', 'SMGR-NCES']);
});

test('Reports routes enforce #1 remain-delivery-as-of, #2 sales-performance, SALES pricelist-only, Costlist position gate, and admin access-rules API', async () => {
  // 1. ADMIN sees all 38 visible reports in exact order (#1 remain-delivery-as-of, #2 sales-performance)
  const adminTypes = await app.call('GET', '/api/reports/types', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(adminTypes.status, 200);
  assert.equal(adminTypes.body.length, 38);
  assert.equal(adminTypes.body[0].key, 'remain-delivery-as-of');
  assert.equal(adminTypes.body[1].key, 'sales-performance');
  assert.equal(adminTypes.body[1].defaultDays, 30);
  assert.equal(adminTypes.body[1].defaultOrientation, 'landscape');
  assert.ok(!adminTypes.body.some(r => r.key === 'sales-target-comparison'));

  // 2. SALES-only sees sales-performance and pricelist_sheet, gets 200 on JSON/template/export(xlsx+csv) for sales-performance,
  //    blocked on /costlist-periods and all other reports, and RESTRICTED override still revokes SALES
  const salesTypes = await app.call('GET', '/api/reports/types', { user: { sub: 10, role: 'SALES' } });
  assert.equal(salesTypes.status, 200);
  assert.deepEqual(salesTypes.body.map(r => r.key), ['sales-performance', 'pricelist_sheet']);
  assert.equal((await app.call('GET', '/api/reports/pricelist-periods', { user: { sub: 10, role: 'SALES' } })).status, 200);
  assert.equal((await app.call('GET', '/api/reports/costlist-periods', { user: { sub: 10, role: 'SALES' } })).status, 403);
  assert.equal((await app.call('GET', '/api/reports/remain-delivery-as-of', { user: { sub: 10, role: 'SALES' } })).status, 403);
  assert.equal((await app.call('GET', '/api/reports/ar-aging-summary', { user: { sub: 10, role: 'SALES' } })).status, 403);
  assert.equal((await app.call('GET', '/api/reports/daily-invoice', { user: { sub: 10, role: 'SALES' } })).status, 403);
  const salesPerfJson = await app.call('GET', '/api/reports/sales-performance', { user: { sub: 10, role: 'SALES' } });
  assert.equal(salesPerfJson.status, 200);
  assert.equal(salesPerfJson.body.meta.scope.seesAll, false);
  assert.equal(salesPerfJson.body.meta.scope.isSelfOnly, true);
  assert.equal((await app.call('GET', '/api/reports/sales-performance/template', { user: { sub: 10, role: 'SALES' } })).status, 200);
  assert.equal((await app.call('GET', '/api/reports/sales-performance/export', { user: { sub: 10, role: 'SALES' } })).status, 200);
  assert.equal((await app.call('GET', '/api/reports/sales-performance/export?format=csv', { user: { sub: 10, role: 'SALES' } })).status, 200);

  // 3. Costlist report & /costlist-periods strictly enforce COSTLIST_ACCESS positions
  assert.equal((await app.call('GET', '/api/reports/costlist-periods', { user: { sub: 18, role: 'ACCOUNTING' } })).status, 403);
  assert.equal((await app.call('GET', '/api/reports/costlist-periods', { user: { sub: 11, role: 'C_LEVEL' } })).status, 403);
  assert.equal((await app.call('GET', '/api/reports/costlist-periods', { user: { sub: 16, role: 'ACCOUNTING' } })).status, 200);
  assert.equal((await app.call('GET', '/api/reports/costlist-periods', { user: { sub: 12, role: 'C_LEVEL' } })).status, 200);

  // 4. GET / PUT /api/reports/admin/access-rules (ADMIN only)
  assert.equal((await app.call('GET', '/api/reports/admin/access-rules', { user: { sub: 16, role: 'ACCOUNTING' } })).status, 403);
  const rulesRes = await app.call('GET', '/api/reports/admin/access-rules', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(rulesRes.status, 200);
  assert.equal(rulesRes.body.reports.length, 38);
  assert.equal(rulesRes.body.reports[0].key, 'remain-delivery-as-of');
  assert.equal(rulesRes.body.reports[1].key, 'sales-performance');
  assert.ok(rulesRes.body.availableRoles.length > 0);
  assert.equal(rulesRes.body.availablePositions.length, ORG_POSITIONS.length);
  assert.deepEqual(rulesRes.body.costlistAllowedPositions, ['EXEC-PUR', 'EXEC-SALE', 'MGR-ACC', 'ACC-COST-MAT']);

  // Restrict sales-performance to AMD-MKT & SMGR-NCES only (OR union) -> ACC-CHIEF loses access, SMGR-NCES keeps access
  const putRes = await app.call('PUT', '/api/reports/admin/access-rules', {
    user: { sub: 1, role: 'ADMIN' },
    body: {
      rules: [{ reportKey: 'sales-performance', accessMode: 'RESTRICTED', allowedRoles: [], allowedPositions: ['AMD-MKT', 'SMGR-NCES'] }],
    },
  });
  assert.equal(putRes.status, 200);
  assert.equal(putRes.body.ok, true);

  assert.equal((await app.call('GET', '/api/reports/sales-performance', { user: { sub: 18, role: 'ACCOUNTING' } })).status, 403);
  assert.equal((await app.call('GET', '/api/reports/sales-performance', { user: { sub: 10, role: 'SALES' } })).status, 403);
  const smgrRes = await app.call('GET', '/api/reports/sales-performance', { user: { sub: 20, role: 'MANAGER' } });
  assert.equal(smgrRes.status, 200);
  assert.equal(smgrRes.body.type, 'sales-performance');
});
