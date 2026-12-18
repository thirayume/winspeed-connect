import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  getUserRoles,
  hasAnyRole,
  isManagerOrAbove,
  canViewRebateAmounts,
  canViewRebateSummary,
  canManageDocHeaderSettings,
} from '../src/utils/permissions.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '..', 'src');

test('getUserRoles deduplicates primary role and roles[] array cleanly', () => {
  assert.deepEqual(getUserRoles(null), []);
  assert.deepEqual(getUserRoles(undefined), []);
  assert.deepEqual(getUserRoles('MANAGER'), ['MANAGER']);
  assert.deepEqual(
    getUserRoles({ role: 'APPROVER', roles: ['APPROVER', 'MANAGER'] }),
    ['APPROVER', 'MANAGER'],
  );
  assert.deepEqual(
    getUserRoles({ role: 'SALES', roles: ['COUNTER_SALES', 'SALES'] }),
    ['COUNTER_SALES', 'SALES'],
  );
});

test('isManagerOrAbove enforces strict MANAGER / C_LEVEL / ADMIN RBAC (multi-role safe)', () => {
  // Allowed single roles
  assert.equal(isManagerOrAbove('MANAGER'), true);
  assert.equal(isManagerOrAbove('C_LEVEL'), true);
  assert.equal(isManagerOrAbove('ADMIN'), true);
  assert.equal(isManagerOrAbove({ role: 'MANAGER' }), true);
  assert.equal(isManagerOrAbove({ role: 'C_LEVEL' }), true);
  assert.equal(isManagerOrAbove({ role: 'ADMIN' }), true);

  // Strictly denied single roles (ACCOUNTING and standalone APPROVER must NEVER pass)
  for (const denied of ['ACCOUNTING', 'APPROVER', 'SALES', 'COUNTER_SALES', 'WAREHOUSE', 'WEIGHBRIDGE', 'SEPARATION']) {
    assert.equal(isManagerOrAbove(denied), false, `single role ${denied} must be denied`);
    assert.equal(isManagerOrAbove({ role: denied }), false, `user with role ${denied} must be denied`);
  }

  // Multi-role users
  assert.equal(
    isManagerOrAbove({ role: 'APPROVER', roles: ['APPROVER', 'MANAGER'] }),
    true,
    'multi-role APPROVER+MANAGER must be allowed',
  );
  assert.equal(
    isManagerOrAbove({ role: 'SALES', roles: ['SALES', 'C_LEVEL'] }),
    true,
    'multi-role SALES+C_LEVEL must be allowed',
  );
  assert.equal(
    isManagerOrAbove({ role: 'ACCOUNTING', roles: ['ACCOUNTING', 'COUNTER_SALES', 'SALES'] }),
    false,
    'multi-role ACCOUNTING+COUNTER_SALES+SALES must be denied',
  );
  assert.equal(
    isManagerOrAbove({ role: 'ACCOUNTING', roles: ['ACCOUNTING', 'APPROVER', 'COUNTER_SALES', 'SALES'] }),
    false,
    'multi-role ACCOUNTING+APPROVER+COUNTER_SALES+SALES must be denied',
  );
  assert.equal(
    isManagerOrAbove({ role: 'MANAGER', roles: ['MANAGER', 'SEPARATION'] }),
    false,
    'SEPARATION role must block approval access even if MANAGER is present',
  );
  assert.equal(isManagerOrAbove(null), false);
  assert.equal(isManagerOrAbove({}), false);
});

test('hasAnyRole and rebate/doc-header helpers respect multi-role and SEPARATION', () => {
  assert.equal(hasAnyRole({ role: 'SALES', roles: ['SALES', 'ACCOUNTING'] }, ['ACCOUNTING']), true);
  assert.equal(hasAnyRole({ role: 'ACCOUNTING', roles: ['ACCOUNTING', 'SEPARATION'] }, ['ACCOUNTING']), false);

  assert.equal(canViewRebateAmounts({ role: 'SALES', roles: ['SALES', 'MANAGER'] }), true);
  assert.equal(canViewRebateAmounts({ role: 'SALES', roles: ['SALES'] }), false);
  assert.equal(canViewRebateSummary({ role: 'SALES', roles: ['SALES', 'ACCOUNTING'] }), true);
  assert.equal(canManageDocHeaderSettings({ role: 'COUNTER_SALES', roles: ['COUNTER_SALES', 'MANAGER'] }), true);
  assert.equal(canManageDocHeaderSettings({ role: 'COUNTER_SALES', roles: ['COUNTER_SALES'] }), false);
});

test('CreateSODialog getPriceBand supports EXEC_APPROVAL and never leaks Costlist wording to sales', () => {
  const src = fs.readFileSync(path.join(SRC_DIR, 'components', 'sales', 'CreateSODialog.tsx'), 'utf8');
  const fnStart = src.indexOf('function getPriceBand(');
  assert.ok(fnStart >= 0, 'getPriceBand must exist');
  const fnEnd = src.indexOf('\n}', fnStart);
  const fnBody = src.slice(fnStart, fnEnd + 2);

  assert.match(fnBody, /case\s+'EXEC_APPROVAL':/, 'getPriceBand must handle EXEC_APPROVAL');
  assert.match(fnBody, /รออนุมัติผู้บริหาร/, 'EXEC_APPROVAL must show executive approval badge');
  assert.doesNotMatch(fnBody, /ราคาทุน|Costlist/i, 'Sales-facing getPriceBand must NEVER leak Costlist/ราคาทุน wording');
  assert.doesNotMatch(
    src,
    /userRole\s*===\s*'ACCOUNTING'\s*\|\|\s*userRole\s*===\s*'WAREHOUSE'/,
    'CreateSODialog must not hardcode ACCOUNTING/WAREHOUSE giveaway blocks (use so.giveaway-fertilizer capability)',
  );
});

test('Approval Center modal & EditRequestsPage enforce strict RBAC without legacy APPROVER_ROLES/GIVEAWAY_ROLES', () => {
  for (const rel of [
    path.join('components', 'papertrail', 'UnlockReviewModal.tsx'),
    path.join('components', 'sales', 'EditRequestsPage.tsx'),
  ]) {
    const src = fs.readFileSync(path.join(SRC_DIR, rel), 'utf8');
    assert.doesNotMatch(src, /\bconst\s+APPROVER_ROLES\b/, `${rel} must not define legacy APPROVER_ROLES`);
    assert.doesNotMatch(src, /\bconst\s+GIVEAWAY_ROLES\b/, `${rel} must not define legacy GIVEAWAY_ROLES`);
    assert.match(src, /\bisManagerOrAbove\(/, `${rel} must use isManagerOrAbove for strict approval checks`);
    assert.match(src, /missingCostForApprover/, `${rel} must display approver-only missing Costlist warning`);
    assert.match(src, /belowCostForApprover/, `${rel} must display approver-only below Costlist warning`);
    assert.doesNotMatch(
      src,
      /hasMissingCost\s*=\s*Boolean\([^)]*missingCostFlag/,
      `${rel} must rely only on live approver-gated pa.missingCostForApprover (never historical pa.missingCostFlag)`,
    );
  }
});
