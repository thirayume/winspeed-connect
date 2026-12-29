'use strict';
// Unified cross-branch giveaway loan directory: any active Sale / Promo / Counter /
// Manager / Approver / C-Level / Admin user (or user owning a wf.GiveawayBudget row)
// may trade giveaway quota across ALL regions and branches (fixes asymmetric
// PROMO-STAFF vs SALE-PTHEP / SALE-GOV visibility).
// Keeps Access As dual-identity checks and requireSuperiorOverride intact.
const { businessIds, actorPerspective } = require('./business-identity');
const { inScope } = require('./visible-scope');
const { hasRole } = require('./role-capabilities');
const { sql } = require('../db');

const ELIGIBLE_LOAN_ROLES = Object.freeze([
  'SALES', 'COUNTER_SALES', 'APPROVER', 'MANAGER', 'C_LEVEL', 'ADMIN',
]);

async function one(q, user) {
  const id = businessIds(user).effective;
  if (!id) return { all: false, userIds: [], empIds: [] };

  const isRoleEligible = hasRole(user, ...ELIGIBLE_LOAN_ROLES);
  const rows = (await q(`
    SELECT DISTINCT u.Id
    FROM wf.AppUser u WITH (HOLDLOCK)
    WHERE ISNULL(u.IsActive, 1) = 1
      AND (
        u.Role IN ('SALES', 'COUNTER_SALES', 'APPROVER', 'MANAGER', 'C_LEVEL', 'ADMIN')
        OR u.PositionCode LIKE 'SALE-%'
        OR u.PositionCode LIKE 'PROMO-%'
        OR u.PositionCode IN ('COUNTER-HEAD', 'COUNTER-SALE', 'PTHEP-HEAD', 'DIR-SALE-GOV', 'SMGR-NCES', 'SMGR-ISAN', 'AMD-MKT')
        OR EXISTS (SELECT 1 FROM wf.GiveawayBudget gb WITH (HOLDLOCK) WHERE gb.SalesUserId = u.Id)
      )
    ORDER BY u.Id
  `, { loanUser: { type: sql.Int, value: id } })).recordset || [];

  const eligibleIds = rows
    .map(r => Number(r.Id))
    .filter(n => Number.isSafeInteger(n) && n > 0);

  // If the acting perspective is not an eligible role and not in the eligible DB set (e.g. WAREHOUSE without a budget),
  // deny cross-branch trading for this perspective so dual-identity Access As remains strict.
  if (!isRoleEligible && !eligibleIds.includes(Number(id))) {
    return { all: false, userIds: [], empIds: [] };
  }

  return {
    all: false,
    userIds: [...new Set([Number(id), ...eligibleIds])],
    empIds: [],
  };
}

async function counterpartyScopes(q, user) {
  const actual = actorPerspective(user);
  return [await one(q, user), ...(actual === user ? [] : [await one(q, actual)])];
}

async function requireCounterparty(q, user, owner) {
  const scopes = await counterpartyScopes(q, user);
  if (!scopes.every(s => inScope(s, { userId: Number(owner) }))) {
    throw Object.assign(Error('QUOTA_LOAN_COUNTERPARTY_OUTSIDE_BRANCH'), {
      status: 403,
      code: 'QUOTA_LOAN_COUNTERPARTY_OUTSIDE_BRANCH',
    });
  }
}

async function requireSuperiorOverride(q, user, owner, coOwner = null) {
  const ids = businessIds(user);
  for (const [id, p] of [[ids.effective, user], [ids.actor, actorPerspective(user)]]) {
    if (Number(id) === Number(owner) || hasRole(p, 'ADMIN')) continue;
    if (
      !await require('./organization-approval').isSuperior(q, id, owner) ||
      (coOwner !== null && !await require('./organization-approval').isSuperior(q, id, coOwner))
    ) {
      throw Object.assign(Error('QUOTA_LOAN_APPROVER_OUTSIDE_CHAIN'), {
        status: 403,
        code: 'QUOTA_LOAN_APPROVER_OUTSIDE_CHAIN',
      });
    }
  }
}

module.exports = { counterpartyScopes, requireCounterparty, requireSuperiorOverride, ELIGIBLE_LOAN_ROLES };
