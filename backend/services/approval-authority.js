/**
 * approval-authority.js — Shared RBAC & Two-Tier Approval Authority Service
 *
 * Owner Policy (Migration 322):
 * - All operational/commercial/credit/trip/giveaway approvals strictly require
 *   MANAGER, C_LEVEL, or ADMIN (multi-role safe; ACCOUNTING and standalone
 *   APPROVER are excluded; APPROVER + MANAGER qualifies as MANAGER tier).
 * - Tier-2 EXECUTIVE escalation (large discounts > REBATE_MAX_LIMIT_PER_TON up
 *   to daily Costlist floor, missing Costlist items, credit over-limit above
 *   CREDIT_MANAGER_MAX_OVER_LIMIT_AMT, multi-customer trips above
 *   TRIP_MANAGER_MAX_CUSTOMERS) requires ADMIN or MANAGER+ holding an
 *   executive position code in EXECUTIVE_APPROVER_POSITIONS (default EXEC-SALE,EXEC).
 * - Under Access-As impersonation, BOTH the effective user AND the real actor
 *   must satisfy the required tier (fail-closed, no privilege escalation).
 */

const { userRoles } = require('./role-capabilities');

const MANAGER_PLUS_ROLES = Object.freeze(['MANAGER', 'C_LEVEL', 'ADMIN']);
const DEFAULT_EXECUTIVE_POSITIONS = Object.freeze(['EXEC-SALE', 'EXEC']);

function isTestRuntime() {
  return process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || (Array.isArray(process.execArgv) && process.execArgv.includes('--test'));
}

/**
 * Parse comma-separated executive position codes (or array of strings) into a
 * deduplicated list of uppercase codes. Falls back to ['EXEC-SALE', 'EXEC']
 * when empty or missing.
 */
function parseExecutivePositions(raw) {
  const parts = Array.isArray(raw)
    ? raw.map(v => String(v ?? '').trim().toUpperCase())
    : String(raw ?? '').split(',').map(v => v.trim().toUpperCase());
  const cleaned = [...new Set(parts.filter(Boolean))];
  return cleaned.length > 0 ? cleaned : [...DEFAULT_EXECUTIVE_POSITIONS];
}

function normalizedRoles(user) {
  if (!user || typeof user !== 'object') return [];
  return userRoles(user).map(r => String(r || '').trim().toUpperCase()).filter(Boolean);
}

/**
 * Multi-role safe role check for a single user perspective (fail-closed on SEPARATION).
 */
function hasAnyRoleSingle(user, allowedRoles = []) {
  const roles = normalizedRoles(user);
  if (!roles.length || roles.includes('SEPARATION')) return false;
  const allowed = new Set((allowedRoles || []).map(r => String(r || '').trim().toUpperCase()).filter(Boolean));
  if (!allowed.size) return false;
  return roles.some(r => allowed.has(r));
}

function actorPerspective(user) {
  if (!user || typeof user !== 'object') return null;
  if (!user.isImpersonating) return user;
  return {
    role: user.actorRole,
    roles: Array.isArray(user.actorRoles) ? user.actorRoles : [user.actorRole].filter(Boolean),
    positionCode: user.actorPositionCode ?? null,
  };
}

/**
 * Returns true ONLY if both the effective user and (when impersonating) the
 * real actor hold MANAGER, C_LEVEL, or ADMIN.
 * Strictly rejects ACCOUNTING and standalone APPROVER; allows multi-role
 * users such as APPROVER + MANAGER.
 */
function isManagerOrAbove(user) {
  if (!user || typeof user !== 'object') return false;
  if (!hasAnyRoleSingle(user, MANAGER_PLUS_ROLES)) return false;
  if (user.isImpersonating) {
    const actor = actorPerspective(user);
    if (!hasAnyRoleSingle(actor, MANAGER_PLUS_ROLES)) return false;
  }
  return true;
}

function qualifiesExecutiveSingle(u, allowedSet) {
  if (!u || typeof u !== 'object') return false;
  const roles = normalizedRoles(u);
  if (!roles.length || roles.includes('SEPARATION')) return false;
  if (roles.includes('ADMIN')) return true;
  if (!hasAnyRoleSingle(u, MANAGER_PLUS_ROLES)) return false;
  const pos = String(u.positionCode || '').trim().toUpperCase();
  return Boolean(pos) && allowedSet.has(pos);
}

/**
 * Returns true if both the effective user and (when impersonating) the real
 * actor qualify for Tier-2 EXECUTIVE approvals:
 *   ADMIN, OR (MANAGER/C_LEVEL with positionCode in allowedPositions).
 */
function isExecutiveApprover(user, allowedPositions = DEFAULT_EXECUTIVE_POSITIONS) {
  if (!user || typeof user !== 'object') return false;
  const allowedSet = new Set(parseExecutivePositions(allowedPositions));
  if (!qualifiesExecutiveSingle(user, allowedSet)) return false;
  if (user.isImpersonating) {
    const actor = actorPerspective(user);
    if (!qualifiesExecutiveSingle(actor, allowedSet)) return false;
  }
  return true;
}

function parseNonNegativeNumber(raw, fallback = 0) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseNonNegativeInt(raw, fallback = 0) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = parseInt(String(raw).trim(), 10);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * Read approval escalation settings from wf.SystemSetting with fail-safe defaults.
 * Accepts either no arguments, `{ maxAgeMs, queryFn }`, or a custom `queryFn` function.
 */
async function readApprovalEscalationSettings(optionsOrQueryFn = {}) {
  const opts = typeof optionsOrQueryFn === 'function'
    ? { queryFn: optionsOrQueryFn }
    : (optionsOrQueryFn || {});

  if (typeof opts.queryFn === 'function') {
    const map = {};
    try {
      const res = await opts.queryFn(`
        SELECT SettingKey, SettingValue
        FROM wf.SystemSetting WITH (NOLOCK)
        WHERE SettingKey IN (
          'EXECUTIVE_APPROVER_POSITIONS',
          'CREDIT_MANAGER_MAX_OVER_LIMIT_AMT',
          'TRIP_MANAGER_MAX_CUSTOMERS'
        )
      `);
      for (const row of (res?.recordset || [])) {
        map[row.SettingKey] = row.SettingValue;
      }
    } catch (_) {
      // Fail-safe defaults below
    }
    return {
      executivePositions: parseExecutivePositions(map.EXECUTIVE_APPROVER_POSITIONS),
      creditManagerMaxOverLimitAmt: parseNonNegativeNumber(map.CREDIT_MANAGER_MAX_OVER_LIMIT_AMT, 0),
      tripManagerMaxCustomers: parseNonNegativeInt(map.TRIP_MANAGER_MAX_CUSTOMERS, 0),
    };
  }

  const { getSettingValue } = require('./policy-contract');
  const maxAgeMs = opts.maxAgeMs !== undefined ? opts.maxAgeMs : (isTestRuntime() ? 0 : 30000);

  let rawPositions = null;
  let rawCreditMax = 0;
  let rawTripMax = 0;

  try {
    rawPositions = await getSettingValue('EXECUTIVE_APPROVER_POSITIONS', { maxAgeMs });
  } catch (_) {
    rawPositions = null;
  }
  try {
    rawCreditMax = await getSettingValue('CREDIT_MANAGER_MAX_OVER_LIMIT_AMT', { maxAgeMs });
  } catch (_) {
    rawCreditMax = 0;
  }
  try {
    rawTripMax = await getSettingValue('TRIP_MANAGER_MAX_CUSTOMERS', { maxAgeMs });
  } catch (_) {
    rawTripMax = 0;
  }

  return {
    executivePositions: parseExecutivePositions(rawPositions),
    creditManagerMaxOverLimitAmt: parseNonNegativeNumber(rawCreditMax, 0),
    tripManagerMaxCustomers: parseNonNegativeInt(rawTripMax, 0),
  };
}

/**
 * Evaluate whether `user` can approve an item requiring `tier` ('MANAGER' | 'EXECUTIVE').
 */
function canApproveTier(user, tier, executivePositions = DEFAULT_EXECUTIVE_POSITIONS) {
  const normalizedTier = String(tier || 'MANAGER').trim().toUpperCase();
  if (normalizedTier === 'EXECUTIVE') {
    return isExecutiveApprover(user, executivePositions);
  }
  return isManagerOrAbove(user);
}

module.exports = {
  MANAGER_PLUS_ROLES,
  DEFAULT_EXECUTIVE_POSITIONS,
  parseExecutivePositions,
  hasAnyRoleSingle,
  actorPerspective,
  isManagerOrAbove,
  isExecutiveApprover,
  readApprovalEscalationSettings,
  canApproveTier,
};
