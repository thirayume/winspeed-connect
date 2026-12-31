'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/route-harness.cjs');

let state = null;
let orgPositionsFixture = [];
let orgManagersFixture = [];
let activeBranchesFixture = ['QA-BRANCH', 'NORTH-BRANCH'];
let scopeBranchesFixture = ['QA-BRANCH', 'NORTH-BRANCH'];
let recordScopeFixture = 'GLOBAL';

function resetState() {
  state = {
    plans: new Map(),
    lines: new Map(),
    allocations: new Map(),
    events: [],
    nextPlanId: 100,
  };
  orgPositionsFixture = [
    { PositionCode: 'EXEC', PositionName: 'กรรมการบริหาร', ReportsTo: null, Tier: 1, OrgUnit: 'บริหาร', DefaultRole: 'C_LEVEL' },
    { PositionCode: 'EXEC-SALE', PositionName: 'กรรมการบริหาร ฝ่ายขายและการตลาด', ReportsTo: 'EXEC', Tier: 1, OrgUnit: 'บริหาร', DefaultRole: 'C_LEVEL' },
    { PositionCode: 'EXEC-FIN-HR', PositionName: 'กรรมการบริหาร ผู้ช่วย การเงิน/HR', ReportsTo: 'EXEC', Tier: 2, OrgUnit: 'บริหาร', DefaultRole: 'C_LEVEL' },
    { PositionCode: 'AMD-MKT', PositionName: 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด', ReportsTo: 'EXEC-SALE', Tier: 2, OrgUnit: 'ขาย-การตลาด', DefaultRole: 'MANAGER' },
  ];
  orgManagersFixture = [
    { Id: 8, Username: 'emp-00008', DisplayName: 'Sale Exec Mock', Role: 'C_LEVEL', PositionCode: 'EXEC-SALE', PositionName: 'กรรมการบริหาร ฝ่ายขายและการตลาด', Tier: 1, OrgUnit: 'บริหาร' },
    { Id: 16, Username: 'emp-00016', DisplayName: 'Fin Exec Mock', Role: 'C_LEVEL', PositionCode: 'EXEC-FIN-HR', PositionName: 'กรรมการบริหาร ผู้ช่วย การเงิน/HR', Tier: 2, OrgUnit: 'บริหาร' },
    { Id: 19, Username: 'emp-00019', DisplayName: 'Marketing AMD Mock', Role: 'MANAGER', PositionCode: 'AMD-MKT', PositionName: 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด', Tier: 2, OrgUnit: 'ขาย-การตลาด' },
  ];
  activeBranchesFixture = ['QA-BRANCH', 'NORTH-BRANCH'];
  scopeBranchesFixture = ['QA-BRANCH', 'NORTH-BRANCH'];
  recordScopeFixture = 'GLOBAL';
}

function handleSql({ kind, text, inputs }) {
  if (/FROM wf\.SystemSetting/i.test(text) && (inputs.k === 'GLOBAL_DATA_START_DATE' || inputs.key === 'GLOBAL_DATA_START_DATE')) {
    return [{ SettingValue: '2022-01-01' }];
  }
  if (/FROM wf\.SystemSetting/i.test(text) && inputs.key) {
    return [];
  }
  if (/SELECT Id, EmpId, PositionCode/i.test(text)) {
    return [{ Id: Number(inputs.id), EmpId: null, PositionCode: 'QA-BRANCH' }];
  }
  if (/SELECT PositionCode,ReportsTo,RecordScope,IsActive FROM wf\.OrgPosition/i.test(text)) {
    return [{ PositionCode: inputs.pos || 'QA-BRANCH', ReportsTo: null, RecordScope: recordScopeFixture, IsActive: 1 }];
  }
  if (/;WITH budgetBranches/i.test(text)) {
    return scopeBranchesFixture.map(code => ({ PositionCode: code }));
  }
  if (/SELECT PositionCode FROM wf\.OrgPosition WITH\(HOLDLOCK\) WHERE PositionCode=@branch AND IsActive=1/i.test(text)) {
    return activeBranchesFixture.includes(String(inputs.branch)) ? [{ PositionCode: inputs.branch }] : [];
  }
  if (/FROM wf\.OrgPosition WITH \(NOLOCK\) WHERE IsActive = 1 AND Tier IN \(1, 2, 3\)/i.test(text)) {
    return orgPositionsFixture;
  }
  if (/FROM wf\.AppUser u WITH \(NOLOCK\) JOIN wf\.OrgPosition p WITH \(NOLOCK\)/i.test(text)) {
    return orgManagersFixture;
  }
  if (/SELECT PlanId FROM wf\.BudgetPlan WITH\(UPDLOCK,HOLDLOCK\)/i.test(text)) {
    const targetCe = Number(inputs.year);
    const channel = String(inputs.channel);
    const branch = String(inputs.branch);
    for (const p of state.plans.values()) {
      const pCe = Number(p.PeriodYear) >= 2400 ? Number(p.PeriodYear) - 543 : Number(p.PeriodYear);
      if (pCe === targetCe && p.Channel === channel && p.BranchPositionCode === branch) {
        return [{ PlanId: p.PlanId }];
      }
    }
    return [];
  }
  if (/SELECT \* FROM wf\.BudgetPlan/i.test(text)) {
    const p = state.plans.get(Number(inputs.id));
    return p ? [{ ...p }] : [];
  }
  if (/SELECT \* FROM wf\.PromotionBudgetLine/i.test(text)) {
    return [...(state.lines.get(Number(inputs.id)) || [])];
  }
  if (/SELECT Region,Amount FROM wf\.PromotionBudgetAllocation/i.test(text)) {
    return [...(state.allocations.get(Number(inputs.id)) || [])];
  }
  if (/INSERT INTO wf\.BudgetPlan\(/i.test(text)) {
    assert.equal(kind, 'tx');
    const id = state.nextPlanId++;
    state.plans.set(id, {
      PlanId: id,
      PeriodYear: Number(inputs.periodYear),
      Channel: inputs.channel,
      BranchPositionCode: inputs.branchPositionCode,
      Title: inputs.title,
      Status: 'DRAFT',
      PreparedBy: Number(inputs.preparedBy),
      PreparedActorId: Number(inputs.preparedActorId),
      AssignedReviewerId: null,
      AssignedApproverId: null,
      ReviewedBy: null,
      ReviewedActorId: null,
      ReviewedAt: null,
      ApprovedBy: null,
      ApprovedActorId: null,
      ApprovedAt: null,
      RejectNote: null,
      Note: inputs.note || '',
      DocumentJson: '',
      EditVersion: 1,
      DeletedAt: null,
    });
    state.lines.set(id, []);
    state.allocations.set(id, []);
    return [{ PlanId: id }];
  }
  if (/UPDATE wf\.BudgetPlan SET PeriodYear=@periodYear/i.test(text)) {
    assert.equal(kind, 'tx');
    const p = state.plans.get(Number(inputs.id));
    Object.assign(p, {
      PeriodYear: Number(inputs.periodYear),
      Channel: inputs.channel,
      BranchPositionCode: inputs.branchPositionCode,
      Title: inputs.title,
      Note: inputs.note,
      DocumentJson: inputs.document,
      AssignedReviewerId: inputs.reviewer == null ? null : Number(inputs.reviewer),
      AssignedApproverId: inputs.approver == null ? null : Number(inputs.approver),
      Status: 'DRAFT',
      ReviewedBy: null,
      ReviewedActorId: null,
      ReviewedAt: null,
      ApprovedBy: null,
      ApprovedActorId: null,
      ApprovedAt: null,
      RejectNote: null,
      EditVersion: p.EditVersion + 1,
    });
    return [];
  }
  if (/INSERT INTO wf\.PromotionBudgetAllocation/i.test(text)) {
    assert.equal(kind, 'tx');
    state.allocations.get(Number(inputs.id)).push({
      Region: inputs.region,
      Amount: Number(inputs.amount),
    });
    return [];
  }
  if (/INSERT INTO wf\.PromotionBudgetLine/i.test(text)) {
    assert.equal(kind, 'tx');
    state.lines.get(Number(inputs.id)).push({
      PlanId: Number(inputs.id),
      SortOrder: Number(inputs.sortOrder),
      Region: inputs.region,
      Category: inputs.category,
      ItemName: inputs.itemName,
      Quantity: inputs.quantity == null ? null : Number(inputs.quantity),
      UnitPrice: inputs.unitPrice == null ? null : Number(inputs.unitPrice),
      Amount: Number(inputs.amount),
      Note: inputs.note || '',
      ProjectKey: inputs.projectKey || null,
    });
    return [];
  }
  if (/INSERT INTO wf\.ChangeEvent/i.test(text)) {
    assert.equal(kind, 'tx');
    state.events.push({
      entityType: inputs.entityType,
      entityId: inputs.entityId,
      action: inputs.action,
      reasonCode: inputs.reasonCode,
      reasonText: inputs.reasonText,
      beforeJson: inputs.beforeJson ? JSON.parse(inputs.beforeJson) : null,
      afterJson: inputs.afterJson ? JSON.parse(inputs.afterJson) : null,
    });
    return [];
  }
  return [];
}

const db = h.installDbStub(handleSql, { activeUserIds: [8, 12, 16, 19, ...h.TEST_USERS] });
const budgetService = require('../services/promotion-budget');

let app;
test.before(async () => {
  app = await h.startApp([['/api/budget', '../../routes/budget']]);
});
test.after(async () => { await app.close(); });

test.beforeEach(() => {
  resetState();
  db.calls.length = 0;
});

function seedAnnualPlan(overrides = {}) {
  const id = overrides.PlanId || 50;
  const doc = {
    version: 1,
    projects: [],
    annualBudget: {
      signers: {
        requester: { roleLabel: 'ผู้ขอพิจารณาอนุมัติ', name: 'Old Req', title: 'Old Req Title' },
        approver: { roleLabel: 'ผู้อนุมัติ กรรมการบริหารฝ่ายขาย', name: 'Old App', title: 'Old App Title' },
        acknowledger: { roleLabel: 'รับทราบ กรรมการบริหารบัญชีและการเงิน', name: 'Old Ack', title: 'Old Ack Title' },
      },
      sections: [
        { sectionNo: 1, key: 'promo_gifts', title: 'งบทำของแจกของแถม', supervisor: 'Sup 1', amount: 700000, note: 'n1' },
        { sectionNo: 2, key: 'central_media', title: 'งบสื่อส่วนกลาง', supervisor: 'Sup 2', amount: 150000, note: '' },
        { sectionNo: 3, key: 'inspector_coord', title: 'งบประสานงานสารวัตรเกษตร', supervisor: 'Sup 3', amount: 250000, prevYearAmount: 200000, note: '' },
        { sectionNo: 4, key: 'inspector_hospitality', title: 'งานรับรองดูแลสารวัตร', supervisor: 'Sup 4', amount: 360000, monthlyLimit: 30000, months: 12, note: '' },
        { sectionNo: 6, key: 'calendar_newyear', title: 'งบปฏิทินและของขวัญปีใหม่ (ประจำปี พ.ศ. 2570)', supervisor: 'Sup 6', amount: 500000, note: '' },
      ],
    },
    promoBreakdown: {
      bagSectionSubtitle: 'ขนาด 12x3x17',
      bagUnitPrice: 11,
      bagUnitPriceLabel: 'ราคาต่อหน่วย (11 บาท/ใบ)',
      bagAmountByRegion: { 'ภาคเหนือ': 99000, 'ภาคกลาง': 55000 },
      shirtUnitPrice: 37,
      shirtUnitPriceLabel: 'ราคาต่อหน่วย (37 บาท/ตัว)',
      shirtQtyByRegion: { 'ภาคเหนือ': 2000, 'ภาคกลาง': 1000 },
      shirtAmountByRegion: { 'ภาคเหนือ': 74000, 'ภาคกลาง': 37000 },
      bagItems: [
        { id: 'b1', goodId: 31014, goodCode: 'BG00001', brand: 'ตรารถเกษตร', label: '13-3-21', isCustom: false, qtyByRegion: { 'ภาคเหนือ': 9000, 'ภาคกลาง': 5000 } },
      ],
      salesEvents: [
        { id: 'e1', region: 'ภาคเหนือ', custId: 1001, custCode: 'C001', custName: 'ร้านทดสอบ ก', amount: 100000, note: 'งานประจำปี' },
      ],
      radioByRegion: { 'ภาคเหนือ': 10000, 'ภาคกลาง': 5000 },
      otherByRegion: { 'ภาคเหนือ': 5000, 'ภาคกลาง': 0 },
      remark: 'หมายเหตุเดิม',
    },
  };
  const plan = {
    PlanId: id,
    PeriodYear: 2569,
    Channel: 'ทั่วไป',
    BranchPositionCode: 'QA-BRANCH',
    Title: 'แผนงบประมาณประจำปี พ.ศ. 2569',
    Status: 'PENDING',
    PreparedBy: 12,
    PreparedActorId: 12,
    AssignedReviewerId: 19,
    AssignedApproverId: 8,
    ReviewedBy: 19,
    ReviewedActorId: 19,
    ReviewedAt: '2026-12-01T10:00:00Z',
    ApprovedBy: null,
    ApprovedActorId: null,
    ApprovedAt: null,
    RejectNote: 'note',
    Note: 'หมายเหตุแผน',
    DocumentJson: JSON.stringify(doc),
    EditVersion: 3,
    DeletedAt: null,
    ...overrides,
  };
  state.plans.set(id, plan);
  state.lines.set(id, []);
  state.allocations.set(id, [
    { Region: 'ภาคเหนือ', Amount: 700000 },
    { Region: 'ภาคกลาง', Amount: 300000 },
  ]);
  return plan;
}

const adminUser = {
  sub: 12,
  role: 'ADMIN',
  permissions: ['budget.plan.create', 'budget.plan.review', 'budget.plan.approve', 'settings.manage'],
};

test('pure helpers: formatResolvedPositionTitle, shiftDateYear, replaceYearInTitle, zeroPromoBreakdownStructure', () => {
  assert.equal(
    budgetService.formatResolvedPositionTitle({
      usedFallback: true,
      positionName: 'กรรมการบริหาร ผู้ช่วย การเงิน/HR',
      requestedPositionName: 'กรรมการบริหาร',
    }, 'fallback'),
    'กรรมการบริหาร ผู้ช่วย การเงิน/HR (แทนกรรมการบริหาร)',
  );
  assert.equal(
    budgetService.formatResolvedPositionTitle({
      usedFallback: false,
      positionName: 'กรรมการบริหาร ฝ่ายขายและการตลาด',
      requestedPositionName: 'กรรมการบริหาร ฝ่ายขายและการตลาด',
    }, 'fallback'),
    'กรรมการบริหาร ฝ่ายขายและการตลาด',
  );
  assert.equal(budgetService.formatResolvedPositionTitle({}, 'เดิม'), 'เดิม');

  assert.equal(budgetService.shiftDateYear('2024-02-29', 2025), '2025-02-28');
  assert.equal(budgetService.shiftDateYear('2024-02-29', 2028), '2028-02-29');
  assert.equal(budgetService.shiftDateYear('2026-06-15', 2027), '2027-06-15');

  assert.equal(
    budgetService.replaceYearInTitle('แผนงบประมาณประจำปี พ.ศ. 2569 (2569)', 2569, 2570, 'fallback'),
    'แผนงบประมาณประจำปี พ.ศ. 2570 (2570)',
  );
  assert.equal(
    budgetService.replaceYearInTitle('แผนไม่มีปี', 2569, 2570, 'แผนงบประมาณประจำปี พ.ศ. 2570'),
    'แผนงบประมาณประจำปี พ.ศ. 2570',
  );

  const zeroed = budgetService.zeroPromoBreakdownStructure({
    bagSectionSubtitle: 'ขนาด 12x3x17',
    bagUnitPrice: 11,
    bagUnitPriceLabel: 'ราคาต่อหน่วย (11 บาท/ใบ)',
    shirtUnitPrice: 37,
    shirtUnitPriceLabel: 'ราคาต่อหน่วย (37 บาท/ตัว)',
    remark: 'keep',
    bagItems: [{ id: 'b1', label: '13-3-21', qtyByRegion: { 'ภาคเหนือ': 9000 } }],
    salesEvents: [{ id: 'e1', region: 'ภาคเหนือ', custName: 'A', amount: 100000 }],
    shirtQtyByRegion: { 'ภาคเหนือ': 2000 },
    bagAmountByRegion: { 'ภาคเหนือ': 99000 },
    shirtAmountByRegion: { 'ภาคเหนือ': 74000 },
    radioByRegion: { 'ภาคเหนือ': 10000 },
    otherByRegion: { 'ภาคเหนือ': 5000 },
  }, [{ Region: 'ภาคเหนือ' }, { Region: 'ภาคอีสาน' }]);

  assert.equal(zeroed.bagUnitPrice, 11);
  assert.equal(zeroed.shirtUnitPrice, 37);
  assert.equal(zeroed.remark, 'keep');
  assert.deepEqual(zeroed.bagItems[0].qtyByRegion, { 'ภาคเหนือ': 0, 'ภาคอีสาน': 0 });
  assert.equal(zeroed.salesEvents[0].amount, 0);
  assert.deepEqual(zeroed.radioByRegion, { 'ภาคเหนือ': 0, 'ภาคอีสาน': 0 });
  assert.deepEqual(zeroed.otherByRegion, { 'ภาคเหนือ': 0, 'ภาคอีสาน': 0 });
});

test('full clone from PENDING 2569 -> 2570 resets status/approvals, updates Sec 6, prevYearAmount, signers w/ fallback, preserves promoBreakdown, and logs CLONE', async () => {
  seedAnnualPlan();

  const res = await app.call('POST', '/api/budget/plans/50/clone', {
    user: adminUser,
    body: {
      periodYear: 2570,
      copyAmounts: true,
      promoBreakdownMode: 'full',
      includeProjects: true,
    },
  });

  assert.equal(res.status, 201, JSON.stringify(res.body));
  const cloned = res.body;
  assert.equal(cloned.clonedFromPlanId, 50);
  assert.equal(cloned.PeriodYear, 2570);
  assert.equal(cloned.Status, 'DRAFT');
  assert.equal(cloned.Title, 'แผนงบประมาณประจำปี พ.ศ. 2570');
  assert.equal(cloned.ReviewedBy, null);
  assert.equal(cloned.ReviewedAt, null);
  assert.equal(cloned.ApprovedBy, null);
  assert.equal(cloned.ApprovedAt, null);
  assert.equal(cloned.RejectNote, null);
  assert.equal(cloned.AssignedReviewerId, 19);
  assert.equal(cloned.AssignedApproverId, 8);

  // Signers refreshed from org chart with EXEC fallback to EXEC-FIN-HR
  assert.equal(cloned.document.annualBudget.signers.requester.name, 'Marketing AMD Mock');
  assert.equal(cloned.document.annualBudget.signers.requester.title, 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด');
  assert.equal(cloned.document.annualBudget.signers.approver.name, 'Sale Exec Mock');
  assert.equal(cloned.document.annualBudget.signers.acknowledger.name, 'Fin Exec Mock');
  assert.equal(cloned.document.annualBudget.signers.acknowledger.title, 'กรรมการบริหาร ผู้ช่วย การเงิน/HR (แทนกรรมการบริหาร)');

  // Sec 6 title year bumped 2570 -> 2571 & prevYearAmount captured on every section
  const sec1 = cloned.document.annualBudget.sections.find(s => s.key === 'promo_gifts');
  const sec6 = cloned.document.annualBudget.sections.find(s => s.key === 'calendar_newyear');
  assert.equal(sec1.prevYearAmount, 700000);
  assert.equal(sec1.amount, 700000);
  assert.equal(sec6.title, 'งบปฏิทินและของขวัญปีใหม่ (ประจำปี พ.ศ. 2571)');
  assert.equal(sec6.prevYearAmount, 500000);
  assert.equal(sec6.amount, 500000);

  // promoBreakdown preserved
  assert.equal(cloned.document.promoBreakdown.bagItems.length, 1);
  assert.equal(cloned.document.promoBreakdown.bagItems[0].qtyByRegion['ภาคเหนือ'], 9000);
  assert.equal(cloned.document.promoBreakdown.salesEvents[0].amount, 100000);

  // ChangeEvent CLONE recorded
  assert.equal(state.events.length, 1);
  assert.equal(state.events[0].action, 'CLONE');
  assert.equal(state.events[0].reasonCode, 'BUDGET_CLONE');
  assert.equal(state.events[0].beforeJson.clonedFromPlanId, 50);
  assert.equal(state.events[0].beforeJson.clonedFromPeriodYear, 2569);
  assert.equal(state.events[0].beforeJson.clonedFromStatus, 'PENDING');
});

test('copyAmounts=false with promoBreakdownMode=structure and full coerces full->structure without over-budget error', async () => {
  seedAnnualPlan();

  const structRes = await budgetService.clonePlan(db.stub, adminUser, 50, {
    periodYear: 2570,
    copyAmounts: false,
    promoBreakdownMode: 'structure',
  }, null);
  assert.equal(structRes.allocations[0].Amount, 0);
  assert.equal(structRes.document.annualBudget.sections[0].amount, 0);
  assert.equal(structRes.document.annualBudget.sections[0].prevYearAmount, 700000);
  assert.equal(structRes.document.promoBreakdown.bagItems[0].qtyByRegion['ภาคเหนือ'], 0);
  assert.equal(structRes.document.promoBreakdown.salesEvents[0].amount, 0);
  assert.equal(structRes.document.promoBreakdown.bagAmountByRegion['ภาคเหนือ'], 0);

  // Requesting 'full' when copyAmounts=false must coerce safely to 'structure'
  const coercedRes = await budgetService.clonePlan(db.stub, adminUser, 50, {
    periodYear: 2571,
    copyAmounts: false,
    promoBreakdownMode: 'full',
  }, null);
  assert.equal(coercedRes.document.promoBreakdown.bagItems[0].qtyByRegion['ภาคเหนือ'], 0);
  assert.equal(coercedRes.document.promoBreakdown.salesEvents[0].amount, 0);
  assert.equal(state.events[1].beforeJson.options.promoBreakdownMode, 'structure');
});

test('promoBreakdownMode=none omits promoBreakdown', async () => {
  seedAnnualPlan();

  const res = await budgetService.clonePlan(db.stub, adminUser, 50, {
    periodYear: 2570,
    copyAmounts: true,
    promoBreakdownMode: 'none',
  }, null);
  assert.equal(res.document.promoBreakdown, undefined);
});

test('legacy projects shift leap-year 2028-02-29 -> 2029-02-28 and zero amounts when copyAmounts=false', async () => {
  const legacyDoc = {
    version: 1,
    projects: [
      {
        key: 'proj-1',
        title: 'โครงการปีอธิกสุรทิน',
        category: 'ส่งเสริมการขาย',
        refDoc: 'DOC-1',
        region: 'ภาคเหนือ',
        validFrom: '2028-02-29',
        validTo: '2028-12-31',
        budgetAmount: 50000,
        objective: 'obj',
        goodCodePattern: '',
        returnType: 'REBATE',
        netPrice: null,
        note: '',
        internalParticipants: [],
        externalParticipants: [],
      },
    ],
  };
  state.plans.set(60, {
    PlanId: 60,
    PeriodYear: 2571, // 2028 CE (leap)
    Channel: 'ทั่วไป',
    BranchPositionCode: 'QA-BRANCH',
    Title: 'แผนโครงการ พ.ศ. 2571',
    Status: 'APPROVED',
    PreparedBy: 12,
    PreparedActorId: 12,
    AssignedReviewerId: 19,
    AssignedApproverId: 8,
    EditVersion: 2,
    DeletedAt: null,
    DocumentJson: JSON.stringify(legacyDoc),
  });
  state.allocations.set(60, [{ Region: 'ภาคเหนือ', Amount: 50000 }]);
  state.lines.set(60, [
    { PlanId: 60, SortOrder: 1, ProjectKey: 'proj-1', Region: 'ภาคเหนือ', Category: 'จัดงาน', ItemName: 'ค่าเช่า', Quantity: 2, UnitPrice: 25000, Amount: 50000, Note: '' },
  ]);

  const cloned = await budgetService.clonePlan(db.stub, adminUser, 60, {
    periodYear: 2572, // 2029 CE (non-leap)
    copyAmounts: false,
    includeProjects: true,
  }, null);
  assert.equal(cloned.PeriodYear, 2572);
  assert.equal(cloned.document.projects.length, 1);
  assert.equal(cloned.document.projects[0].validFrom, '2029-02-28');
  assert.equal(cloned.document.projects[0].validTo, '2029-12-31');
  assert.equal(cloned.document.projects[0].budgetAmount, 0);
  assert.equal(cloned.lines.length, 1);
  assert.equal(cloned.lines[0].Amount, 0);
  assert.equal(cloned.lines[0].Quantity, 0);
  assert.equal(cloned.lines[0].UnitPrice, 0);
});

test('returns 409 BUDGET_CONFLICT on duplicate slot, 404 on missing/deleted source, and 403 on missing permission or out-of-scope branch', async () => {
  seedAnnualPlan();
  // Existing 2570 slot causes 409
  seedAnnualPlan({ PlanId: 51, PeriodYear: 2570 });
  await assert.rejects(
    budgetService.clonePlan(db.stub, adminUser, 50, { periodYear: 2570 }, null),
    e => e.status === 409 && e.code === 'BUDGET_CONFLICT',
  );

  // Missing source -> 404
  await assert.rejects(
    budgetService.clonePlan(db.stub, adminUser, 999, { periodYear: 2572 }, null),
    e => e.status === 404,
  );

  // Deleted source -> 404
  seedAnnualPlan({ PlanId: 52, PeriodYear: 2569, DeletedAt: '2026-12-02T00:00:00Z' });
  await assert.rejects(
    budgetService.clonePlan(db.stub, adminUser, 52, { periodYear: 2572 }, null),
    e => e.status === 404,
  );

  // Missing budget.plan.create permission -> 403
  await assert.rejects(
    budgetService.clonePlan(db.stub, { sub: 12, role: 'SALES', permissions: [] }, 50, { periodYear: 2572 }, null),
    e => e.status === 403,
  );

  // Out-of-scope target branch -> 403
  scopeBranchesFixture = ['QA-BRANCH'];
  recordScopeFixture = 'BRANCH';
  await assert.rejects(
    budgetService.clonePlan(db.stub, { sub: 12, role: 'MANAGER', permissions: ['budget.plan.create'] }, 50, {
      periodYear: 2572,
      branchPositionCode: 'NORTH-BRANCH',
    }, null),
    e => e.status === 403,
  );
});
