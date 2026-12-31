'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let prevPlansFixture = [];
let prevAllocsFixture = [];
let orgPositionsFixture = [];
let orgManagersFixture = [];
let annualWorkflowState = null;

const db = h.installDbStub(({ kind, text, inputs }) => {
  if (annualWorkflowState) {
    if (/FROM wf\.SystemSetting/i.test(text) && (inputs.k === 'GLOBAL_DATA_START_DATE' || inputs.key === 'GLOBAL_DATA_START_DATE')) {
      return [{ SettingValue: '2022-01-01' }];
    }
    if (/FROM wf\.SystemSetting/i.test(text) && inputs.key) {
      return [];
    }
    if (/SELECT Id, EmpId, PositionCode/i.test(text)) {
      return [{ Id: Number(inputs.id), EmpId: null, PositionCode: { 12: 'QA-BRANCH', 19: 'AMD-MKT', 8: 'EXEC-SALE' }[Number(inputs.id)] || 'EXEC' }];
    }
    if (/SELECT PositionCode,ReportsTo,RecordScope,IsActive FROM wf\.OrgPosition/i.test(text)) {
      return [{ PositionCode: inputs.pos || 'EXEC', ReportsTo: null, RecordScope: 'GLOBAL', IsActive: 1 }];
    }
    if (/FROM wf\.OrgPosition WITH \(NOLOCK\) WHERE IsActive = 1 AND Tier IN \(1, 2, 3\)/i.test(text)) {
      return orgPositionsFixture;
    }
    if (/FROM wf\.AppUser u WITH \(NOLOCK\)\s+JOIN wf\.OrgPosition p WITH \(NOLOCK\)/i.test(text)) {
      return orgManagersFixture;
    }
    if (/wf\.fn_UserHasPermission/i.test(text)) {
      return annualWorkflowState.permittedUsers.includes(Number(inputs.uid)) ? [{ Id: Number(inputs.uid) }] : [];
    }
    if (/wf\.fn_IsOrganizationSuperior/i.test(text)) {
      const allowed = annualWorkflowState.superiorPairs.some(([sup, emp]) => sup === Number(inputs.supervisor) && emp === Number(inputs.employee));
      return [{ Allowed: allowed ? 1 : 0 }];
    }
    if (/SELECT \* FROM wf\.BudgetPlan/i.test(text)) {
      return annualWorkflowState.plan ? [annualWorkflowState.plan] : [];
    }
    if (/SELECT \* FROM wf\.PromotionBudgetLine/i.test(text)) {
      return annualWorkflowState.lines;
    }
    if (/SELECT Region,Amount FROM wf\.PromotionBudgetAllocation/i.test(text)) {
      return annualWorkflowState.allocations;
    }
    if (/UPDATE wf\.BudgetPlan/i.test(text)) {
      assert.equal(kind, 'tx');
      const b = annualWorkflowState.plan;
      b.EditVersion += 1;
      if (inputs.document) b.DocumentJson = inputs.document;
      if (text.includes("Status='PENDING'")) {
        Object.assign(b, {
          Status: 'PENDING',
          AssignedReviewerId: inputs.reviewer,
          AssignedApproverId: inputs.approver,
          ReviewedBy: null,
          ReviewedAt: null,
          ApprovedBy: null,
          ApprovedAt: null,
        });
      } else if (text.includes('ReviewedBy=@uid')) {
        Object.assign(b, { ReviewedBy: inputs.uid, ReviewedActorId: inputs.actor, ReviewedAt: '2026-11-28T13:00:00Z' });
      } else if (text.includes("Status='APPROVED'")) {
        Object.assign(b, { Status: 'APPROVED', ApprovedBy: inputs.uid, ApprovedActorId: inputs.actor, ApprovedAt: '2026-11-28T13:05:00Z' });
      }
      return [];
    }
    if (/INSERT INTO wf\.ChangeEvent/i.test(text)) {
      annualWorkflowState.events.push({ action: inputs.action });
      return [];
    }
  }
  if (/FROM wf\.SystemSetting/i.test(text) && (inputs.k === 'GLOBAL_DATA_START_DATE' || inputs.key === 'GLOBAL_DATA_START_DATE')) {
    return [{ SettingValue: '2022-01-01' }];
  }
  if (/SELECT Id, EmpId, PositionCode/i.test(text)) {
    return [{ Id: 12, EmpId: null, PositionCode: 'QA-BRANCH' }];
  }
  if (/SELECT PositionCode,ReportsTo,RecordScope,IsActive FROM wf\.OrgPosition/i.test(text)) {
    return [{ PositionCode: 'QA-BRANCH', ReportsTo: null, RecordScope: 'GLOBAL', IsActive: 1 }];
  }
  if (/FROM wf\.OrgPosition WITH \(NOLOCK\) WHERE IsActive = 1 AND Tier IN \(1, 2, 3\)/i.test(text)) {
    return orgPositionsFixture;
  }
  if (/FROM wf\.AppUser u WITH \(NOLOCK\)\s+JOIN wf\.OrgPosition p WITH \(NOLOCK\)/i.test(text)) {
    return orgManagersFixture;
  }
  if (/;WITH budgetBranches/i.test(text)) {
    return [{ PositionCode: 'QA-BRANCH' }];
  }
  if (/FROM wf\.BudgetPlan p/i.test(text)) {
    return prevPlansFixture;
  }
  if (/SELECT Region,Amount FROM wf\.PromotionBudgetAllocation/i.test(text)) {
    return prevAllocsFixture;
  }
  return [];
}, { activeUserIds: [8, ...h.TEST_USERS] });

const docService = require('../services/promotion-budget-document');
const budgetService = require('../services/promotion-budget');
const policyContract = require('../services/policy-contract');

let app;
test.before(async () => {
  app = await h.startApp([['/api/budget', '../../routes/budget']]);
});
test.after(async () => { await app.close(); });

test.beforeEach(() => {
  prevPlansFixture = [];
  prevAllocsFixture = [];
  annualWorkflowState = null;
  db.calls.length = 0;
});

function sampleAnnualBudget() {
  return {
    signers: {
      requester: { roleLabel: 'ผู้ขอพิจารณาอนุมัติ', name: 'Requester A', title: '' },
      approver: { roleLabel: 'ผู้อนุมัติ กรรมการบริหารฝ่ายขาย', name: 'Approver B', title: 'กรรมการบริหารฝ่ายขาย' },
      acknowledger: { roleLabel: 'รับทราบ กรรมการบริหารบัญชีและการเงิน', name: 'Acknowledger C', title: 'กรรมการบริหารบัญชีและการเงิน' },
    },
    sections: [
      { sectionNo: 1, key: 'promo_gifts', title: 'งบทำของแจกของแถม', supervisor: '', amount: 700000, note: '' },
      { sectionNo: 2, key: 'central_media', title: 'งบสื่อส่วนกลาง', supervisor: 'Sup 2', amount: 150000.5, note: '' },
      { sectionNo: 3, key: 'inspector_coord', title: 'งบประสานงานสารวัตรเกษตร', supervisor: 'Sup 3', amount: 250000, prevYearAmount: 250000, note: '' },
      { sectionNo: 4, key: 'inspector_hospitality', title: 'งานรับรองดูแลสารวัตร', supervisor: 'Sup 4', amount: 360000, monthlyLimit: 30000, months: 12, note: '' },
      { sectionNo: 5, key: 'local_police', title: 'เงินดูแลตำรวจในท้องที่ **', supervisor: 'Sup 5', amount: 120000, note: '' },
      { sectionNo: 6, key: 'calendar_newyear', title: 'งบปฏิทินและของขวัญปีใหม่ (ประจำปี พ.ศ. 2570)', supervisor: 'Sup 6', amount: 500000, note: '' },
      { sectionNo: 7, key: 'factory_visit', title: 'งบสนับสนุนการเยี่ยมชมโรงงาน', supervisor: 'Sup 7', amount: 200000, note: '' },
      { sectionNo: 8, key: 'urgent_entertain', title: 'งบอื่นๆ กรณีเร่งด่วน', supervisor: 'Sup 8', amount: 100000, note: '' },
    ],
  };
}

test('promotion-budget-document validates 8-section annualBudget and 3 signers with empty projects', () => {
  const validated = docService.validate({ version: 1, projects: [], annualBudget: sampleAnnualBudget() }, 2026);
  assert.equal(validated.projects.length, 0);
  assert.equal(validated.annualBudget.sections.length, 8);
  assert.equal(validated.annualBudget.sections[1].amount, 150000.5);
  assert.equal(validated.annualBudget.signers.approver.name, 'Approver B');

  const badAmount = sampleAnnualBudget();
  badAmount.sections[0].amount = -10;
  assert.throws(() => docService.validate({ version: 1, projects: [], annualBudget: badAmount }, 2026));

  const dupKey = sampleAnnualBudget();
  dupKey.sections[1].key = 'promo_gifts';
  assert.throws(() => docService.validate({ version: 1, projects: [], annualBudget: dupKey }, 2026), /ซ้ำ/);
});

test('promotion-budget.validate enforces >= 1 regional allocation row when annualBudget is present', () => {
  const payload = {
    periodYear: 2569,
    channel: 'ทั่วไป',
    branchPositionCode: 'QA-BRANCH',
    title: 'แผนงบประมาณประจำปี พ.ศ. 2569',
    note: '',
    allocations: [],
    document: { version: 1, projects: [], annualBudget: sampleAnnualBudget() },
    lines: [],
  };
  assert.throws(() => budgetService.validate(payload), /อย่างน้อย 1 แถว/);

  const valid = budgetService.validate({ ...payload, allocations: [{ region: 'ภาคเหนือ', amount: 700000 }] });
  assert.equal(valid.allocations.length, 1);
  assert.equal(valid.document.annualBudget.sections.length, 8);
});

test('GET /api/budget/plans/previous-year returns prior year Section 3 amount when found and found=false when missing', async () => {
  prevPlansFixture = [{
    PlanId: 42,
    PeriodYear: 2569,
    Status: 'APPROVED',
    BranchPositionCode: 'QA-BRANCH',
    DocumentJson: JSON.stringify({ version: 1, projects: [], annualBudget: sampleAnnualBudget() }),
  }];
  prevAllocsFixture = [{ Region: 'ภาคเหนือ', Amount: 700000 }];

  const hit = await app.call('GET', '/api/budget/plans/previous-year?year=2570', {
    user: { sub: 12, role: 'MANAGER' },
  });
  assert.equal(hit.status, 200, JSON.stringify(hit.body));
  assert.equal(hit.body.found, true);
  assert.equal(hit.body.periodYear, 2569);
  assert.equal(hit.body.inspectorCoordAmount, 250000);
  assert.equal(hit.body.sections.local_police, 120000);

  prevPlansFixture = [];
  const miss = await app.call('GET', '/api/budget/plans/previous-year?year=2570', {
    user: { sub: 12, role: 'MANAGER' },
  });
  assert.equal(miss.status, 200);
  assert.equal(miss.body.found, false);
  assert.equal(miss.body.inspectorCoordAmount, null);
});

test('policy-contract validates all 6 BUDGET_* system setting keys', () => {
  assert.equal(policyContract.validateSetting('BUDGET_INSPECTOR_MONTHLY_LIMIT', '30000.00').valid, true);
  assert.equal(policyContract.validateSetting('BUDGET_INSPECTOR_MONTHLY_LIMIT', '-1').valid, false);
  assert.equal(policyContract.validateSetting('BUDGET_LOCAL_POLICE_DEFAULT', '50000').valid, true);
  assert.equal(policyContract.validateSetting('BUDGET_DEFAULT_SIGNER_REQUESTER', '').valid, true);
  assert.equal(policyContract.validateSetting('BUDGET_DEFAULT_SIGNER_APPROVER', 'Exec 1').valid, true);
  assert.equal(policyContract.validateSetting('BUDGET_DEFAULT_SIGNER_ACKNOWLEDGER', 'Exec 2').valid, true);
  assert.equal(policyContract.validateSetting('BUDGET_SECTION_SUPERVISORS_JSON', '{"central_media":"Lead 1"}').valid, true);
  assert.equal(policyContract.validateSetting('BUDGET_SIGNER_REQUESTER_POSITION', 'AMD-MKT').valid, true);
  assert.equal(policyContract.validateSetting('BUDGET_SIGNER_REQUESTER_FALLBACK_POSITION', 'MKT-MGR').valid, true);
  assert.equal(policyContract.validateSetting('BUDGET_SIGNER_REQUESTER_FALLBACK_POSITION', '').valid, true);
  assert.equal(policyContract.validateSetting('BUDGET_SIGNER_APPROVER_POSITION', 'EXEC-SALE').valid, true);
  assert.equal(policyContract.validateSetting('BUDGET_SIGNER_APPROVER_FALLBACK_POSITION', 'AMD-MKT').valid, true);
  assert.equal(policyContract.validateSetting('BUDGET_SIGNER_ACKNOWLEDGER_POSITION', 'EXEC').valid, true);
  assert.equal(policyContract.validateSetting('BUDGET_SIGNER_ACKNOWLEDGER_FALLBACK_POSITION', 'EXEC-FIN-HR').valid, true);
});

test('org-position-resolver walks down hierarchy when primary position is vacant and avoids cycles', () => {
  const { findOccupiedDescendants, resolvePositionWithFallback } = require('../services/org-position-resolver');
  const positions = [
    { PositionCode: 'EXEC', PositionName: 'กรรมการบริหาร', ReportsTo: null, Tier: 1 },
    { PositionCode: 'EXEC-SALE', PositionName: 'กรรมการบริหาร ฝ่ายขายและการตลาด', ReportsTo: 'EXEC', Tier: 1 },
    { PositionCode: 'EXEC-FIN-HR', PositionName: 'กรรมการบริหาร ผู้ช่วย การเงิน/HR', ReportsTo: 'EXEC', Tier: 2 },
    { PositionCode: 'AMD-MKT', PositionName: 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด', ReportsTo: 'EXEC-SALE', Tier: 2 },
    { PositionCode: 'MKT-MGR', PositionName: 'ผู้จัดการฝ่ายการตลาด', ReportsTo: 'AMD-MKT', Tier: 3 },
    { PositionCode: 'CYC-A', PositionName: 'ตำแหน่งวน A', ReportsTo: 'CYC-B', Tier: 2 },
    { PositionCode: 'CYC-B', PositionName: 'ตำแหน่งวน B', ReportsTo: 'CYC-A', Tier: 2 },
  ];
  const users = [
    { Id: 16, Username: 'emp-00016', DisplayName: 'Fin Exec Mock', PositionCode: 'EXEC-FIN-HR' },
    { Id: 19, Username: 'emp-00019', DisplayName: 'Marketing AMD Mock', PositionCode: 'AMD-MKT' },
    { Id: 25, Username: 'emp-00025', DisplayName: 'Marketing Mgr Mock', PositionCode: 'MKT-MGR' },
  ];

  // Primary vacant, auto-descendant skips vacant EXEC-SALE to find AMD-MKT (and also finds Tier-2 EXEC-FIN-HR)
  const descendants = findOccupiedDescendants('EXEC', positions, users);
  assert.deepEqual(descendants.map(d => d.positionCode), ['EXEC-FIN-HR', 'AMD-MKT', 'MKT-MGR']);

  // Configured occupied fallback takes precedence over auto-descendant
  const configured = resolvePositionWithFallback('EXEC', 'EXEC-FIN-HR', positions, users);
  assert.equal(configured.positionCode, 'EXEC-FIN-HR');
  assert.equal(configured.usedFallback, true);
  assert.equal(configured.resolvedReason, 'configured_fallback');

  // When primary AND configured fallback are both vacant, auto-descendant finds nearest occupied child
  const autoDesc = resolvePositionWithFallback('EXEC-SALE', '', positions, users);
  assert.equal(autoDesc.positionCode, 'AMD-MKT');
  assert.equal(autoDesc.holderName, 'Marketing AMD Mock');
  assert.equal(autoDesc.usedFallback, true);
  assert.equal(autoDesc.resolvedReason, 'auto_descendant');

  // Cycle protection when all nodes in a cycle are vacant
  const cyc = resolvePositionWithFallback('CYC-A', '', positions, users);
  assert.equal(cyc.holderUserId, null);
  assert.equal(cyc.usedFallback, false);
  assert.equal(cyc.resolvedReason, 'vacant');
});

test('GET /api/budget/org-directory returns Tier 1-3 managers and resolves position signatories with fallback when EXEC is vacant', async () => {
  orgPositionsFixture = [
    { PositionCode: 'EXEC', PositionName: 'กรรมการบริหาร', ReportsTo: null, Tier: 1, OrgUnit: 'บริหาร', DefaultRole: 'C_LEVEL' },
    { PositionCode: 'EXEC-SALE', PositionName: 'กรรมการบริหาร ฝ่ายขายและการตลาด', ReportsTo: null, Tier: 1, OrgUnit: 'บริหาร', DefaultRole: 'C_LEVEL' },
    { PositionCode: 'EXEC-FIN-HR', PositionName: 'กรรมการบริหาร ผู้ช่วย การเงิน/HR', ReportsTo: 'EXEC', Tier: 2, OrgUnit: 'บริหาร', DefaultRole: 'C_LEVEL' },
    { PositionCode: 'AMD-MKT', PositionName: 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด', ReportsTo: 'EXEC-SALE', Tier: 2, OrgUnit: 'ขาย-การตลาด', DefaultRole: 'MANAGER' },
  ];
  orgManagersFixture = [
    { Id: 8, Username: 'emp-00008', DisplayName: 'Sale Exec Mock', Role: 'C_LEVEL', PositionCode: 'EXEC-SALE', PositionName: 'กรรมการบริหาร ฝ่ายขายและการตลาด', Tier: 1, OrgUnit: 'บริหาร' },
    { Id: 16, Username: 'emp-00016', DisplayName: 'Fin Exec Mock', Role: 'C_LEVEL', PositionCode: 'EXEC-FIN-HR', PositionName: 'กรรมการบริหาร ผู้ช่วย การเงิน/HR', Tier: 2, OrgUnit: 'บริหาร' },
    { Id: 19, Username: 'emp-00019', DisplayName: 'Marketing AMD Mock', Role: 'MANAGER', PositionCode: 'AMD-MKT', PositionName: 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด', Tier: 2, OrgUnit: 'ขาย-การตลาด' },
  ];

  const r = await app.call('GET', '/api/budget/org-directory', {
    user: { sub: 12, role: 'MANAGER' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.managers.length, 3);
  assert.equal(r.body.resolvedSigners.requester.positionCode, 'AMD-MKT');
  assert.equal(r.body.resolvedSigners.requester.holderName, 'Marketing AMD Mock');
  assert.equal(r.body.resolvedSigners.approver.positionCode, 'EXEC-SALE');
  assert.equal(r.body.resolvedSigners.approver.holderName, 'Sale Exec Mock');
  assert.equal(r.body.resolvedSigners.acknowledger.requestedPositionCode, 'EXEC');
  assert.equal(r.body.resolvedSigners.acknowledger.positionCode, 'EXEC-FIN-HR');
  assert.equal(r.body.resolvedSigners.acknowledger.holderName, 'Fin Exec Mock');
  assert.equal(r.body.resolvedSigners.acknowledger.usedFallback, true);
});

test('annual budget plan with zero project lines can submit, auto-resolve org signers, and complete review/approve', async () => {
  orgPositionsFixture = [
    { PositionCode: 'EXEC', PositionName: 'Executive Board', ReportsTo: null, Tier: 1, OrgUnit: 'EXEC', DefaultRole: 'C_LEVEL' },
    { PositionCode: 'EXEC-SALE', PositionName: 'Sales Exec Board', ReportsTo: 'EXEC', Tier: 1, OrgUnit: 'EXEC', DefaultRole: 'C_LEVEL' },
    { PositionCode: 'AMD-MKT', PositionName: 'Asst MD Marketing', ReportsTo: 'EXEC-SALE', Tier: 2, OrgUnit: 'MKT', DefaultRole: 'MANAGER' },
  ];
  orgManagersFixture = [
    { Id: 8, Username: 'emp-00008', DisplayName: 'Sale Exec Mock', Role: 'C_LEVEL', PositionCode: 'EXEC-SALE', PositionName: 'Sales Exec Board', Tier: 1, OrgUnit: 'EXEC' },
    { Id: 19, Username: 'emp-00019', DisplayName: 'Marketing AMD Mock', Role: 'MANAGER', PositionCode: 'AMD-MKT', PositionName: 'Asst MD Marketing', Tier: 2, OrgUnit: 'MKT' },
  ];
  annualWorkflowState = {
    plan: {
      PlanId: 1,
      PeriodYear: 2569,
      Channel: 'ทั่วไป',
      BranchPositionCode: 'EXEC',
      Title: 'แผนงบประมาณประจำปี พ.ศ. 2569',
      Status: 'DRAFT',
      PreparedBy: 12,
      PreparedActorId: 12,
      AssignedReviewerId: null,
      AssignedApproverId: null,
      EditVersion: 2,
      DeletedAt: null,
      DocumentJson: JSON.stringify({ version: 1, projects: [], annualBudget: sampleAnnualBudget() }),
    },
    lines: [],
    allocations: [{ Region: 'ภาคเหนือ', Amount: 700000 }],
    permittedUsers: [19, 8],
    superiorPairs: [[8, 19]],
    events: [],
  };

  const submitter = { sub: 12, role: 'ADMIN', permissions: ['budget.plan.create', 'settings.manage'] };
  const reviewer = { sub: 19, role: 'MANAGER', permissions: ['budget.plan.review'] };
  const approver = { sub: 8, role: 'C_LEVEL', permissions: ['budget.plan.approve'] };

  const submitted = await budgetService.write(db.stub, submitter, { expectedVersion: 2 }, 1, 'submit', 'ยื่นตรวจสอบแผนรายปี', null);
  assert.equal(submitted.Status, 'PENDING');
  assert.equal(Number(submitted.AssignedReviewerId), 19);
  assert.equal(Number(submitted.AssignedApproverId), 8);

  const reviewed = await budgetService.write(db.stub, reviewer, { expectedVersion: submitted.EditVersion }, 1, 'review', 'ตรวจสอบเรียบร้อย', null);
  assert.ok(reviewed.ReviewedAt);

  const approved = await budgetService.write(db.stub, approver, { expectedVersion: reviewed.EditVersion }, 1, 'approve', 'อนุมัติแผน', null);
  assert.equal(approved.Status, 'APPROVED');
});

test('annual budget submit rejects closed when signers are vacant or not superior; legacy plans still require lines', async () => {
  orgPositionsFixture = [];
  orgManagersFixture = [];
  annualWorkflowState = {
    plan: {
      PlanId: 2,
      PeriodYear: 2569,
      Channel: 'ทั่วไป',
      BranchPositionCode: 'EXEC',
      Title: 'แผนงบประมาณประจำปี พ.ศ. 2569',
      Status: 'DRAFT',
      PreparedBy: 12,
      PreparedActorId: 12,
      AssignedReviewerId: null,
      AssignedApproverId: null,
      EditVersion: 1,
      DeletedAt: null,
      DocumentJson: JSON.stringify({ version: 1, projects: [], annualBudget: sampleAnnualBudget() }),
    },
    lines: [],
    allocations: [{ Region: 'ภาคเหนือ', Amount: 700000 }],
    permittedUsers: [19, 8],
    superiorPairs: [],
    events: [],
  };

  const submitter = { sub: 12, role: 'ADMIN', permissions: ['budget.plan.create', 'settings.manage'] };
  await assert.rejects(
    budgetService.write(db.stub, submitter, { expectedVersion: 1 }, 2, 'submit', 'test vacant signers', null),
    /ไม่พบผู้ดำรงตำแหน่ง/,
  );

  // Legacy plan without annualBudget must still reject with 409 แผนยังไม่พร้อมยื่น when lines is empty
  annualWorkflowState.plan.DocumentJson = JSON.stringify({ version: 1, projects: [] });
  await assert.rejects(
    budgetService.write(db.stub, submitter, { expectedVersion: 1 }, 2, 'submit', 'test legacy missing lines', null),
    e => e.status === 409 && /แผนยังไม่พร้อมยื่น/.test(e.message),
  );
});

test('promoBreakdown validation enforces single numeric unit prices, auto-calculates bag/shirt amounts, enforces regional caps, and exports Excel', async () => {
  const docSvc = require('../services/promotion-budget-document');
  const pbWorkbook = require('../services/promo-breakdown-workbook');
  const allocations = [
    { Region: 'ภาคเหนือ', Amount: 700000 },
    { Region: 'ภาคกลาง', Amount: 350000 },
  ];

  // Valid breakdown: single unit prices auto-compute bagAmountByRegion and shirtAmountByRegion even if tampered
  const validPb = docSvc.validatePromoBreakdown({
    bagSectionSubtitle: 'ขนาด 12x3x17',
    bagUnitPrice: 11,
    bagAmountByRegion: { 'ภาคเหนือ': 1, 'ภาคกลาง': 1 },
    shirtUnitPrice: 37,
    shirtQtyByRegion: { 'ภาคเหนือ': 4000, 'ภาคกลาง': 5000 },
    shirtAmountByRegion: { 'ภาคเหนือ': 1, 'ภาคกลาง': 1 },
    bagItems: [
      { id: 'b1', goodId: 31014, goodCode: 'BG00001', brand: 'ตรารถเกษตร', label: '13-3-21', isCustom: false, qtyByRegion: { 'ภาคเหนือ': 9000, 'ภาคกลาง': 15000 } },
    ],
    salesEvents: [
      { id: 'e1', region: 'ภาคเหนือ', custId: 1001, custCode: 'C001', custName: 'ร้านทดสอบ ก', amount: 427000, note: '' },
    ],
    radioByRegion: { 'ภาคเหนือ': 0, 'ภาคกลาง': 0 },
    otherByRegion: { 'ภาคเหนือ': 26000, 'ภาคกลาง': 0 },
    remark: 'กระเป๋าที่ใช้คิดทั้งใบ ราคา 11 บาท',
  }, allocations);
  assert.equal(validPb.bagItems.length, 1);
  assert.equal(validPb.salesEvents.length, 1);
  assert.equal(validPb.bagUnitPrice, 11);
  assert.equal(validPb.bagUnitPriceLabel, 'ราคาต่อหน่วย (11 บาท/ใบ)');
  assert.equal(validPb.bagAmountByRegion['ภาคเหนือ'], 99000);
  assert.equal(validPb.bagAmountByRegion['ภาคกลาง'], 165000);
  assert.equal(validPb.shirtUnitPrice, 37);
  assert.equal(validPb.shirtUnitPriceLabel, 'ราคาต่อหน่วย (37 บาท/ตัว)');
  assert.equal(validPb.shirtAmountByRegion['ภาคเหนือ'], 148000);
  assert.equal(validPb.shirtAmountByRegion['ภาคกลาง'], 185000);

  // Legacy payload without numeric unit prices migrates first number from label cleanly
  const legacyPb = docSvc.validatePromoBreakdown({
    bagUnitPriceLabel: 'หน่วย (11-11.5/ใบ)',
    shirtUnitPriceLabel: 'หน่วย (37/ตัว)',
    bagItems: [
      { id: 'b1', goodId: null, goodCode: '', brand: '', label: '16-8-8', isCustom: true, qtyByRegion: { 'ภาคเหนือ': 9000 } },
    ],
    shirtQtyByRegion: { 'ภาคเหนือ': 4000 },
  }, allocations);
  assert.equal(legacyPb.bagUnitPrice, 11);
  assert.equal(legacyPb.bagAmountByRegion['ภาคเหนือ'], 99000);
  assert.equal(legacyPb.shirtUnitPrice, 37);
  assert.equal(legacyPb.shirtAmountByRegion['ภาคเหนือ'], 148000);

  // Reject range string or negative price when explicitly passed in numeric fields
  assert.throws(
    () => docSvc.validatePromoBreakdown({ bagUnitPrice: '11-11.5', bagItems: [], salesEvents: [] }, allocations),
    e => e.status === 400,
  );
  assert.throws(
    () => docSvc.validatePromoBreakdown({ shirtUnitPrice: -5, bagItems: [], salesEvents: [] }, allocations),
    e => e.status === 400,
  );

  // Empty 0 bags and 0 events also passes
  const emptyPb = docSvc.validatePromoBreakdown({
    bagItems: [],
    salesEvents: [],
    bagAmountByRegion: {},
    shirtQtyByRegion: {},
    shirtAmountByRegion: {},
    radioByRegion: {},
    otherByRegion: {},
  }, allocations);
  assert.equal(emptyPb.bagItems.length, 0);
  assert.equal(emptyPb.bagUnitPrice, 11);
  assert.equal(emptyPb.shirtUnitPrice, 37);

  // Over-cap on ภาคกลาง (15,000*11 = 165,000 + 5,000*37 = 185,000 + 1 > 350,000) must reject with 400 BUDGET_INVALID
  assert.throws(
    () => docSvc.validatePromoBreakdown({
      bagUnitPrice: 11,
      shirtUnitPrice: 37,
      bagItems: [
        { id: 'b1', goodId: null, goodCode: '', brand: '', label: '30-0-0', isCustom: true, qtyByRegion: { 'ภาคกลาง': 15000 } },
      ],
      shirtQtyByRegion: { 'ภาคกลาง': 5000 },
      salesEvents: [],
      otherByRegion: { 'ภาคกลาง': 1 },
    }, allocations),
    e => e.status === 400 && /ภาคกลาง/.test(e.message),
  );

  // savePromoBreakdown works on APPROVED annual plan without altering annual sections & creates xlsx
  annualWorkflowState = {
    plan: {
      PlanId: 10,
      PeriodYear: 2569,
      Channel: 'ทั่วไป',
      BranchPositionCode: 'EXEC',
      Title: 'แผนงบประมาณประจำปี พ.ศ. 2569',
      Status: 'APPROVED',
      PreparedBy: 12,
      PreparedActorId: 12,
      AssignedReviewerId: 19,
      AssignedApproverId: 8,
      EditVersion: 4,
      DeletedAt: null,
      DocumentJson: JSON.stringify({ version: 1, projects: [], annualBudget: sampleAnnualBudget() }),
    },
    lines: [],
    allocations,
    permittedUsers: [19, 8],
    superiorPairs: [[8, 19]],
    events: [],
  };

  const editor = { sub: 12, role: 'ADMIN', permissions: ['budget.plan.create'] };
  const saved = await budgetService.savePromoBreakdown(db.stub, editor, 10, {
    expectedVersion: 4,
    promoBreakdown: validPb,
    reason: 'บันทึกแตกยอดหมวด 1',
  }, null);
  assert.equal(saved.EditVersion, 5);
  assert.equal(saved.document.promoBreakdown.bagItems.length, 1);
  assert.equal(saved.document.annualBudget.sections.length, 8);
  assert.equal(annualWorkflowState.events.some(ev => ev.action === 'PROMO_BREAKDOWN_SAVE'), true);

  // Stale version returns 409
  await assert.rejects(
    budgetService.savePromoBreakdown(db.stub, editor, 10, { expectedVersion: 4, promoBreakdown: validPb }, null),
    e => e.status === 409,
  );

  const wb = pbWorkbook.workbook(saved);
  assert.ok(wb.SheetNames.includes('งบส่งเสริม_2569'));
});

test('budget-promo-templates supports BAG_SET and CUSTOMER_SET CRUD, reordering, and graceful missing-table fallback', async () => {
  const tplSvc = require('../services/budget-promo-templates');
  const creator = { sub: 12, role: 'ADMIN', permissions: ['budget.plan.create'] };

  // Missing Migration 296 returns empty tableReady=false instead of 500
  const absentRes = await tplSvc.listTemplates(async () => ({ recordset: [{ oid: null }] }), 'BAG_SET');
  assert.equal(absentRes.tableReady, false);
  assert.deepEqual(absentRes.data, []);

  // Validate both template types cleanly
  const bagValid = tplSvc.validateTemplatePayload({
    templateType: 'BAG_SET',
    name: 'ชุดกระเป๋ามาตรฐาน',
    meta: { bagSectionSubtitle: 'ขนาด 12x3x17', bagUnitPrice: 11.5 },
    items: [
      { goodId: 31014, goodCode: 'BG00001', brand: 'ตรารถเกษตร', label: '13-3-21', isCustom: false },
      { goodId: null, goodCode: '', brand: '', label: '13-3-23 เทพ', isCustom: true },
    ],
  });
  assert.equal(bagValid.items.length, 2);
  assert.equal(bagValid.meta.bagUnitPrice, 11.5);
  assert.equal(bagValid.meta.bagUnitPriceLabel, 'ราคาต่อหน่วย (11.5 บาท/ใบ)');

  assert.throws(
    () =>
      tplSvc.validateTemplatePayload({
        templateType: 'BAG_SET',
        name: 'ชุดกระเป๋าช่วงราคา',
        meta: { bagUnitPrice: '11-11.5' },
        items: [],
      }),
    e => e.status === 400,
  );

  const custValid = tplSvc.validateTemplatePayload({
    templateType: 'CUSTOMER_SET',
    name: 'ชุดลูกค้าภาคเหนือ',
    items: [
      { custId: 1001, custCode: 'C001', custName: 'ร้านทดสอบ ก', region: 'ภาคเหนือ', defaultAmount: 50000 },
      { custId: 1002, custCode: 'C002', custName: 'ร้านทดสอบ ข', region: 'ภาคเหนือ', defaultAmount: 30000 },
    ],
  });
  assert.equal(custValid.items.length, 2);

  // Stateful mock for wf.BudgetPromoTemplate CRUD
  const rows = [];
  let nextTplId = 1;
  const mockDb = {
    sql: require('../db').sql,
    async wfTransaction(fn) {
      const tx = {
        request() {
          const bound = {};
          return {
            input(k, _t, v) { bound[k] = v; return this; },
            async query(sqlText) {
              if (/OBJECT_ID\('wf\.BudgetPromoTemplate', 'U'\)/i.test(sqlText)) {
                return { recordset: [{ oid: 999 }] };
              }
              if (/INSERT INTO wf\.BudgetPromoTemplate/i.test(sqlText)) {
                const row = {
                  TemplateId: nextTplId++,
                  TemplateType: bound.type,
                  Name: bound.name,
                  Region: bound.region,
                  ItemsJson: bound.itemsJson,
                  Note: bound.note,
                  SortOrder: bound.sortOrder,
                  IsActive: 1,
                  CreatedAt: '2026-11-28T15:00:00Z',
                  UpdatedAt: '2026-11-28T15:00:00Z',
                };
                rows.push(row);
                return { recordset: [row] };
              }
              if (/SELECT TOP 1 \* FROM wf\.BudgetPromoTemplate/i.test(sqlText)) {
                const hit = rows.find(r => r.TemplateId === Number(bound.id) && r.IsActive === 1);
                return { recordset: hit ? [hit] : [] };
              }
              if (/UPDATE wf\.BudgetPromoTemplate\s+SET Name = @name/i.test(sqlText)) {
                const hit = rows.find(r => r.TemplateId === Number(bound.id) && r.IsActive === 1);
                Object.assign(hit, {
                  Name: bound.name,
                  Region: bound.region,
                  ItemsJson: bound.itemsJson,
                  Note: bound.note,
                  SortOrder: bound.sortOrder,
                  UpdatedAt: '2026-11-28T15:05:00Z',
                });
                return { recordset: [hit] };
              }
              if (/UPDATE wf\.BudgetPromoTemplate SET IsActive = 0/i.test(sqlText)) {
                const hit = rows.find(r => r.TemplateId === Number(bound.id));
                if (hit) hit.IsActive = 0;
                return { recordset: [] };
              }
              return { recordset: [] };
            },
          };
        },
      };
      return fn(tx);
    },
  };

  const created = await tplSvc.createTemplate(mockDb, creator, {
    templateType: 'CUSTOMER_SET',
    name: 'ชุดลูกค้างานขายภาคเหนือ',
    items: custValid.items,
  }, null);
  assert.equal(created.templateId, 1);
  assert.equal(created.items.length, 2);

  // Reorder items in update
  const updated = await tplSvc.updateTemplate(mockDb, creator, 1, {
    templateType: 'CUSTOMER_SET',
    name: 'ชุดลูกค้างานขายภาคเหนือ (จัดเรียงใหม่)',
    items: [custValid.items[1], custValid.items[0]],
  }, null);
  assert.equal(updated.items[0].custName, 'ร้านทดสอบ ข');

  const listed = await tplSvc.listTemplates(async (sqlText, inputs = {}) => {
    if (/OBJECT_ID\('wf\.BudgetPromoTemplate', 'U'\)/i.test(sqlText)) return { recordset: [{ oid: 999 }] };
    const type = inputs?.type?.value || '';
    return { recordset: rows.filter(r => r.IsActive === 1 && (!type || r.TemplateType === type)) };
  }, 'CUSTOMER_SET');
  assert.equal(listed.tableReady, true);
  assert.equal(listed.data.length, 1);
  assert.equal(listed.data[0].name, 'ชุดลูกค้างานขายภาคเหนือ (จัดเรียงใหม่)');

  const deleted = await tplSvc.deleteTemplate(mockDb, creator, 1, null);
  assert.equal(deleted.ok, true);
});


test('budget-disbursements validates multi-item PV vouchers, supports CRUD/void, handles missing table, and exports matrix workbook', async () => {
  const disbSvc = require('../services/budget-disbursements');
  const disbWb = require('../services/budget-disbursement-workbook');
  const XLSX = require('xlsx');
  const creator = {
    sub: 12,
    role: 'ADMIN',
    permissions: ['budget.plan.create'],
    budgetRecordScopes: [{ all: true, userIds: [12], empIds: [], positionCodes: ['EXEC'] }],
  };

  // Validate valid payload with multi-customer PV and optional empty PV
  const vMulti = disbSvc.validateDisbursementPayload({
    disburseMonth: 3,
    pvNumber: 'PV6902-079',
    scopeType: 'PROMO_CUSTOMER',
    region: 'ภาคเหนือ',
    description: 'จัดงานขาย',
    items: [
      { targetKey: 'ev1', targetLabel: 'ร้าน ก', region: 'ภาคเหนือ', amount: 50000 },
      { targetKey: 'ev2', targetLabel: 'ร้าน ข', region: 'ภาคเหนือ', amount: 100000 },
      { targetKey: 'ev3', targetLabel: 'ร้าน ค', region: 'ภาคเหนือ', amount: 15000 },
    ],
  });
  assert.equal(vMulti.totalAmount, 165000);
  assert.equal(vMulti.items.length, 3);

  const vNoPv = disbSvc.validateDisbursementPayload({
    disburseMonth: 9,
    pvNumber: '',
    scopeType: 'PROMO_CUSTOMER',
    region: 'ภาคเหนือ',
    description: 'ตัดงบจัดทำเสื้อและกระเป๋า',
    items: [{ targetKey: 'OTHER', targetLabel: 'อื่นๆ', region: 'ภาคเหนือ', amount: 26000 }],
  });
  assert.equal(vNoPv.pvNumber, null);
  assert.equal(vNoPv.totalAmount, 26000);

  assert.throws(
    () => disbSvc.validateDisbursementPayload({ disburseMonth: 13, scopeType: 'ANNUAL_SECTION', description: 'x', items: [{ targetKey: 'central_media', targetLabel: 'สื่อ', amount: 100 }] }),
    e => e.status === 400,
  );
  assert.throws(
    () => disbSvc.validateDisbursementPayload({ disburseMonth: 1, scopeType: 'BAD', description: 'x', items: [{ targetKey: 'a', targetLabel: 'b', amount: 100 }] }),
    e => e.status === 400,
  );
  assert.throws(
    () => disbSvc.validateDisbursementPayload({ disburseMonth: 1, scopeType: 'ANNUAL_SECTION', description: 'x', items: [{ targetKey: 'central_media', targetLabel: 'สื่อ', amount: 0 }] }),
    e => e.status === 400,
  );

  // Mock plan & stateful disbursement store
  const planRow = {
    PlanId: 10,
    PeriodYear: 2569,
    Channel: 'ทั่วไป',
    BranchPositionCode: 'EXEC',
    Title: 'แผนงบประมาณประจำปี พ.ศ. 2569',
    Status: 'APPROVED',
    PreparedBy: 12,
    PreparedActorId: 12,
    AssignedReviewerId: 19,
    AssignedApproverId: 8,
    EditVersion: 5,
    DeletedAt: null,
    DocumentJson: JSON.stringify({
      version: 1,
      projects: [],
      annualBudget: sampleAnnualBudget(),
      promoBreakdown: {
        bagSectionSubtitle: 'ขนาด 12x3x17',
        bagUnitPriceLabel: 'หน่วย (11-11.5/ใบ)',
        bagAmountByRegion: { 'ภาคเหนือ': 99000 },
        shirtUnitPriceLabel: 'หน่วย (37/ตัว)',
        shirtQtyByRegion: { 'ภาคเหนือ': 4000 },
        shirtAmountByRegion: { 'ภาคเหนือ': 148000 },
        bagItems: [],
        salesEvents: [
          { id: 'ev1', region: 'ภาคเหนือ', custId: 101, custCode: 'C101', custName: 'ร้าน ก', amount: 50000, note: '' },
          { id: 'ev2', region: 'ภาคเหนือ', custId: 102, custCode: 'C102', custName: 'ร้าน ข', amount: 100000, note: '' },
          { id: 'ev3', region: 'ภาคเหนือ', custId: 103, custCode: 'C103', custName: 'ร้าน ค', amount: 15000, note: '' },
          { id: 'ev_other', region: 'ภาคเหนือ', custId: null, custCode: '', custName: 'อื่นๆ', amount: 26000, note: '' },
        ],
        radioByRegion: {},
        otherByRegion: {},
        remark: '',
      },
    }),
  };
  const planAllocs = [{ Region: 'ภาคเหนือ', Amount: 700000 }];

  const headers = [];
  const itemRows = [];
  let nextDisbId = 1;
  let nextItemId = 1;
  let tablesExist = false;

  const execSql = async (sqlText, bound = {}) => {
    if (/OBJECT_ID\('wf\.BudgetDisbursement'/i.test(sqlText)) {
      return { recordset: [{ hdrOid: tablesExist ? 1001 : null, itemOid: tablesExist ? 1002 : null }] };
    }
    if (/FROM wf\.BudgetPlan/i.test(sqlText)) {
      return { recordset: Number(bound.id) === 10 ? [planRow] : [] };
    }
    if (/FROM wf\.PromotionBudgetLine/i.test(sqlText)) {
      return { recordset: [] };
    }
    if (/FROM wf\.PromotionBudgetAllocation/i.test(sqlText)) {
      return { recordset: planAllocs };
    }
    if (/INSERT INTO wf\.BudgetDisbursement\s/i.test(sqlText)) {
      const hdr = {
        DisbursementId: nextDisbId++,
        PlanId: bound.planId,
        DisburseMonth: bound.disburseMonth,
        DisburseDate: bound.disburseDate,
        PvNumber: bound.pvNumber,
        ScopeType: bound.scopeType,
        SectionKey: bound.sectionKey,
        Region: bound.region,
        Description: bound.description,
        Remark: bound.remark,
        TotalAmount: bound.totalAmount,
        IsVoided: 0,
        CreatedBy: bound.uid,
        CreatedAt: '2026-11-28T16:00:00Z',
        UpdatedAt: '2026-11-28T16:00:00Z',
      };
      headers.push(hdr);
      return { recordset: [{ DisbursementId: hdr.DisbursementId }] };
    }
    if (/INSERT INTO wf\.BudgetDisbursementItem\s/i.test(sqlText)) {
      const row = {
        ItemId: nextItemId++,
        DisbursementId: bound.disbursementId,
        SortOrder: bound.sortOrder,
        TargetKey: bound.targetKey,
        TargetLabel: bound.targetLabel,
        Region: bound.region,
        CustId: bound.custId,
        CustCode: bound.custCode,
        GoodId: bound.goodId,
        Quantity: bound.quantity,
        Amount: bound.amount,
        Note: bound.note,
      };
      itemRows.push(row);
      return { recordset: [] };
    }
    if (/UPDATE wf\.BudgetDisbursement\s+SET DisburseMonth = @disburseMonth/i.test(sqlText)) {
      const hdr = headers.find(h => h.DisbursementId === Number(bound.did));
      if (hdr) {
        Object.assign(hdr, {
          DisburseMonth: bound.disburseMonth,
          DisburseDate: bound.disburseDate,
          PvNumber: bound.pvNumber,
          ScopeType: bound.scopeType,
          SectionKey: bound.sectionKey,
          Region: bound.region,
          Description: bound.description,
          Remark: bound.remark,
          TotalAmount: bound.totalAmount,
        });
      }
      return { recordset: [] };
    }
    if (/DELETE FROM wf\.BudgetDisbursementItem WHERE DisbursementId = @did/i.test(sqlText)) {
      for (let i = itemRows.length - 1; i >= 0; i--) {
        if (itemRows[i].DisbursementId === Number(bound.did)) itemRows.splice(i, 1);
      }
      return { recordset: [] };
    }
    if (/UPDATE wf\.BudgetDisbursement\s+SET IsVoided = 1/i.test(sqlText)) {
      const hdr = headers.find(h => h.DisbursementId === Number(bound.did));
      if (hdr) hdr.IsVoided = 1;
      return { recordset: [] };
    }
    if (/SELECT IsVoided FROM wf\.BudgetDisbursement WHERE DisbursementId = @did/i.test(sqlText)) {
      const hdr = headers.find(h => h.DisbursementId === Number(bound.did));
      return { recordset: hdr ? [{ IsVoided: hdr.IsVoided }] : [] };
    }
    if (/SELECT \* FROM wf\.BudgetDisbursement WHERE DisbursementId = @disbursementId/i.test(sqlText)) {
      const hdr = headers.find(h => h.DisbursementId === Number(bound.disbursementId));
      return { recordset: hdr ? [hdr] : [] };
    }
    if (/SELECT \* FROM wf\.BudgetDisbursementItem WHERE DisbursementId = @disbursementId/i.test(sqlText)) {
      return {
        recordset: itemRows
          .filter(r => r.DisbursementId === Number(bound.disbursementId))
          .sort((a, b) => a.SortOrder - b.SortOrder),
      };
    }
    if (/FROM wf\.BudgetDisbursement WITH \(NOLOCK\)/i.test(sqlText)) {
      return {
        recordset: headers
          .filter(h => h.PlanId === Number(bound.planId) && h.IsVoided === 0)
          .sort((a, b) => a.DisburseMonth - b.DisburseMonth || a.DisbursementId - b.DisbursementId),
      };
    }
    if (/FROM wf\.BudgetDisbursementItem i WITH \(NOLOCK\)/i.test(sqlText)) {
      const activeIds = new Set(headers.filter(h => h.PlanId === Number(bound.planId) && h.IsVoided === 0).map(h => h.DisbursementId));
      return {
        recordset: itemRows
          .filter(i => activeIds.has(i.DisbursementId))
          .sort((a, b) => a.DisbursementId - b.DisbursementId || a.SortOrder - b.SortOrder),
      };
    }
    return { recordset: [] };
  };

  const mockQuery = (sqlText, values = {}) => {
    const bound = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v?.value]));
    return execSql(sqlText, bound);
  };

  const mockDb = {
    sql: require('../db').sql,
    wfQuery: mockQuery,
    async wfTransaction(fn) {
      const tx = {
        request() {
          const bound = {};
          return {
            input(k, _t, v) { bound[k] = v; return this; },
            query(sqlText) { return execSql(sqlText, bound); },
          };
        },
      };
      return fn(tx);
    },
  };

  // Graceful missing-table fallback before Migration 297
  const beforeMig = await disbSvc.listDisbursements(mockQuery, creator, 10, {});
  assert.equal(beforeMig.tableReady, false);
  assert.deepEqual(beforeMig.data, []);

  // Turn on tables (Migration 297 applied)
  tablesExist = true;
  const created1 = await disbSvc.createDisbursement(mockDb, creator, 10, vMulti, null);
  assert.equal(created1.disbursementId, 1);
  assert.equal(created1.totalAmount, 165000);
  assert.equal(created1.pvNumber, 'PV6902-079');

  const created2 = await disbSvc.createDisbursement(mockDb, creator, 10, vNoPv, null);
  assert.equal(created2.disbursementId, 2);

  await disbSvc.createDisbursement(mockDb, creator, 10, {
    disburseMonth: 4,
    pvNumber: 'PV6904-200',
    scopeType: 'ANNUAL_SECTION',
    sectionKey: 'central_media',
    description: 'ผลิตป้ายไวนิลส่วนกลาง',
    items: [{ targetKey: 'central_media', targetLabel: '2. งบส่วนกลางจัดทำสื่อส่วนกลางต่างๆ', amount: 30000 }],
  }, null);

  // Update disbursement 2
  const updated2 = await disbSvc.updateDisbursement(mockDb, creator, 10, 2, {
    disburseMonth: 9,
    pvNumber: 'PV6909-001',
    scopeType: 'PROMO_CUSTOMER',
    region: 'ภาคเหนือ',
    description: 'ตัดงบจัดทำเสื้อและกระเป๋า',
    items: [{ targetKey: 'OTHER', targetLabel: 'อื่นๆ', region: 'ภาคเหนือ', amount: 26000 }],
  }, null);
  assert.equal(updated2.pvNumber, 'PV6909-001');

  const listed = await disbSvc.listDisbursements(mockQuery, creator, 10, {});
  assert.equal(listed.tableReady, true);
  assert.equal(listed.data.length, 3);

  // Excel Workbook Export (Customer matrix first + summary sheets + register)
  const planObj = { ...planRow, document: JSON.parse(planRow.DocumentJson), allocations: planAllocs };
  const wb = disbWb.workbook(planObj, listed.data, { mode: 'customer', region: 'ภาคเหนือ' });
  assert.deepEqual(wb.SheetNames, ['ตัดงบ_ภาคเหนือ', 'สรุปคุมงบ_1-8', 'สรุปงบส่งเสริม_1-3', 'ทะเบียน_PV']);
  const firstSheetAoA = XLSX.utils.sheet_to_json(wb.Sheets['ตัดงบ_ภาคเหนือ'], { header: 1 });
  const flatText = firstSheetAoA.flat().join(' | ');
  assert.ok(flatText.includes('PV6902-079'));
  assert.ok(flatText.includes('รวมค่าใช้จ่าย'));
  assert.ok(flatText.includes('สุทธิคงเหลืองบประมาณ = งบ - รวมค่าใช้จ่าย'));

  // Void disbursement 2 and ensure it is excluded from active list
  const voidRes = await disbSvc.voidDisbursement(mockDb, creator, 10, 2, { reason: 'ทดสอบยกเลิก' }, null);
  assert.equal(voidRes.voided, true);
  const afterVoid = await disbSvc.listDisbursements(mockQuery, creator, 10, {});
  assert.equal(afterVoid.data.length, 2);
});
