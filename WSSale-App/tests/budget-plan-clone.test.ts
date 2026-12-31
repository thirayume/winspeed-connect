import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findBudgetPlanSlotConflict,
  suggestClonedPlanTitle,
} from '../src/utils/budgetPlan.ts';

test('suggestClonedPlanTitle replaces BE year cleanly and falls back when absent', () => {
  assert.equal(
    suggestClonedPlanTitle('แผนงบประมาณประจำปี พ.ศ. 2569 (ฝ่ายตลาด)', 2569, 2570),
    'แผนงบประมาณประจำปี พ.ศ. 2570 (ฝ่ายตลาด)'
  );
  assert.equal(
    suggestClonedPlanTitle('แผนงบประมาณประจำปี พ.ศ. 2569', 2026, 2027),
    'แผนงบประมาณประจำปี พ.ศ. 2570'
  );
  assert.equal(
    suggestClonedPlanTitle('แผน 2569 เทียบ 2569', 2569, 2571),
    'แผน 2571 เทียบ 2571'
  );
  assert.equal(
    suggestClonedPlanTitle('แผนงบประมาณสายงานขาย', 2569, 2570),
    'แผนงบประมาณประจำปี พ.ศ. 2570'
  );
  assert.equal(
    suggestClonedPlanTitle('', 2569, 2570),
    'แผนงบประมาณประจำปี พ.ศ. 2570'
  );
});

test('findBudgetPlanSlotConflict matches year (CE or BE), branch, and channel', () => {
  const plans = [
    { planId: 10, periodYear: 2026, branchPositionCode: 'AMD-MKT', channel: 'ทั่วไป', status: 'PENDING' },
    { planId: 11, periodYear: 2570, branchPositionCode: 'AMD-MKT', channel: 'โรงงานน้ำตาล', status: 'DRAFT' },
    { PlanId: 12, PeriodYear: 2027, BranchPositionCode: 'EXEC-SALE', Channel: 'ทั่วไป', Status: 'APPROVED' },
  ];

  // Matches CE/BE conversion and default channel
  assert.equal(findBudgetPlanSlotConflict(plans, 2569, 'AMD-MKT', 'ทั่วไป')?.planId, 10);
  assert.equal(findBudgetPlanSlotConflict(plans, 2569, 'AMD-MKT', '')?.planId, 10);
  // Matches different channel
  assert.equal(findBudgetPlanSlotConflict(plans, 2570, 'AMD-MKT', 'โรงงานน้ำตาล')?.planId, 11);
  // Matches PascalCase plan object
  assert.equal(findBudgetPlanSlotConflict(plans, 2570, 'EXEC-SALE', 'ทั่วไป')?.PlanId, 12);
  // Free slot returns null
  assert.equal(findBudgetPlanSlotConflict(plans, 2570, 'AMD-MKT', 'ทั่วไป'), null);
  assert.equal(findBudgetPlanSlotConflict(plans, 2571, 'EXEC-SALE', 'ทั่วไป'), null);
});
