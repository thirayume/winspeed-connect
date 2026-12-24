'use strict';

/**
 * report-access.js — Configurable Per-Report Access Control (Role OR Org Position).
 *
 * Evaluation precedence:
 *   1. `ADMIN` always has access to every report.
 *   2. `costlist_sheet` (or `accessMode === 'COSTLIST_POLICY'`) delegates strictly
 *      to `costlist-access.js` (`hasCostlistAccess` — Org Position + `ADMIN`).
 *   3. `accessMode === 'RESTRICTED'`: OR (Union) of `allowedRoles` and `allowedPositions`.
 *   4. `DEFAULT` (or no persisted rule):
 *      - `SALES`-only users see ONLY `pricelist_sheet` and `sales-performance` (self-scoped).
 *      - All other active non-SEPARATION roles see all non-Costlist reports by default.
 *   5. Access As / secondary DB: every perspective via `resolveAccessPerspectives` must pass.
 */

const { sql, wfQuery, wfTransaction } = require('../db');
const { createReadCache } = require('./read-cache');
const { ROLES, hasRole, userRoles } = require('./role-capabilities');
const { logChangeEvent } = require('./policy-contract');
const {
  DEFAULT_COSTLIST_ALLOWED_POSITIONS,
  hasCostlistAccess,
  resolveAccessPerspectives,
} = require('./costlist-access');

const ACCESS_MODES = Object.freeze(['DEFAULT', 'RESTRICTED', 'COSTLIST_POLICY']);
const ACCESS_MODE_SET = new Set(ACCESS_MODES);
const COSTLIST_REPORT_KEY = 'costlist_sheet';
const PRICELIST_REPORT_KEY = 'pricelist_sheet';
const SALES_PERFORMANCE_REPORT_KEY = 'sales-performance';
const DEFAULT_SALES_ONLY_REPORT_KEYS = Object.freeze([
  PRICELIST_REPORT_KEY,
  SALES_PERFORMANCE_REPORT_KEY,
]);

const rulesCache = createReadCache(32);

function cacheKey() {
  const db = require('../db');
  return JSON.stringify([db.getTarget?.() || '', db.getDbName?.() || '']);
}

function clearReportAccessCache() {
  rulesCache.clear();
}

function parseJsonStringArray(raw, { uppercase = false } = {}) {
  if (!raw) return [];
  let arr = raw;
  if (typeof raw === 'string') {
    try { arr = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const clean = uppercase ? item.trim().toUpperCase() : item.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

async function loadRulesFromDb(queryFn) {
  try {
    const r = await queryFn(
      `IF OBJECT_ID('wf.ReportAccessRule', 'U') IS NULL
         SELECT CAST(NULL AS NVARCHAR(64)) AS ReportKey,
                CAST(NULL AS VARCHAR(20)) AS AccessMode,
                CAST(NULL AS NVARCHAR(MAX)) AS AllowedRolesJson,
                CAST(NULL AS NVARCHAR(MAX)) AS AllowedPositionsJson
         WHERE 1 = 0
       ELSE
         SELECT ReportKey, AccessMode, AllowedRolesJson, AllowedPositionsJson
         FROM wf.ReportAccessRule WITH (NOLOCK)`
    );
    const out = {};
    for (const row of r?.recordset || []) {
      const reportKey = String(row.ReportKey || '').trim();
      if (!reportKey) continue;
      const rawMode = String(row.AccessMode || 'DEFAULT').trim().toUpperCase();
      const accessMode = ACCESS_MODE_SET.has(rawMode) ? rawMode : 'DEFAULT';
      out[reportKey] = {
        reportKey,
        accessMode: reportKey === COSTLIST_REPORT_KEY ? 'COSTLIST_POLICY' : accessMode,
        allowedRoles: parseJsonStringArray(row.AllowedRolesJson, { uppercase: true }),
        allowedPositions: parseJsonStringArray(row.AllowedPositionsJson, { uppercase: false }),
      };
    }
    return out;
  } catch {
    return {};
  }
}

async function getReportAccessRules(queryFn = wfQuery) {
  if (queryFn !== wfQuery) {
    return loadRulesFromDb(queryFn);
  }
  return rulesCache.get(cacheKey(), () => loadRulesFromDb(wfQuery), { ttl: 15000 });
}

function getActiveUserRoles(user) {
  return userRoles(user)
    .map(r => String(r || '').trim().toUpperCase())
    .filter(r => r && r !== 'NONE' && r !== 'SEPARATION');
}

function isSalesOnlyUser(user) {
  if (!user) return false;
  if (userRoles(user).includes('SEPARATION')) return false;
  const active = getActiveUserRoles(user);
  return active.length > 0 && active.every(r => r === 'SALES');
}

function lookupRule(rulesMap, reportKey) {
  if (!rulesMap || !reportKey) return null;
  if (rulesMap instanceof Map) return rulesMap.get(reportKey) || null;
  return Object.prototype.hasOwnProperty.call(rulesMap, reportKey) ? rulesMap[reportKey] : null;
}

function canUserAccessReport(user, reportKey, { rulesMap = {}, costlistPositions = DEFAULT_COSTLIST_ALLOWED_POSITIONS } = {}) {
  if (!user || !reportKey) return false;
  if (userRoles(user).includes('SEPARATION')) return false;
  const activeRoles = getActiveUserRoles(user);
  if (activeRoles.length === 0) return false;

  // 1. ADMIN always accesses every report.
  if (hasRole(user, 'ADMIN')) return true;

  const rule = lookupRule(rulesMap, reportKey);

  // 2. Costlist report is strictly bound to COSTLIST_ACCESS position policy.
  if (reportKey === COSTLIST_REPORT_KEY || rule?.accessMode === 'COSTLIST_POLICY') {
    return hasCostlistAccess(user, costlistPositions);
  }

  // 3. RESTRICTED mode: OR (Union) between allowedRoles and allowedPositions.
  if (rule?.accessMode === 'RESTRICTED') {
    const allowedRoles = (rule.allowedRoles || []).map(r => String(r || '').trim().toUpperCase()).filter(Boolean);
    const allowedPositions = (rule.allowedPositions || []).map(p => String(p || '').trim()).filter(Boolean);
    const userRoleTokens = new Set([
      ...activeRoles,
      ...(Array.isArray(user.roleCodes) ? user.roleCodes : []),
      ...(user.roleCode ? [user.roleCode] : []),
    ].map(r => String(r || '').trim().toUpperCase()).filter(Boolean));
    const roleMatch = allowedRoles.some(r => userRoleTokens.has(r));
    const pos = String(user.positionCode ?? user.PositionCode ?? '').trim();
    const posMatch = Boolean(pos && allowedPositions.includes(pos));
    return roleMatch || posMatch;
  }

  // 4. DEFAULT mode (or no explicit rule).
  if (isSalesOnlyUser(user)) {
    return DEFAULT_SALES_ONLY_REPORT_KEYS.includes(reportKey);
  }
  return true;
}

function canAccessReportAcrossPerspectives(reqUser, reportKey, ctx = {}) {
  const list = resolveAccessPerspectives(reqUser);
  if (list.length === 0) return false;
  return list.every(u => canUserAccessReport(u, reportKey, ctx));
}

function hasAnyAccessibleReport(reqUser, {
  reportKeys = [],
  visibilityMap = {},
  rulesMap = {},
  costlistPositions = DEFAULT_COSTLIST_ALLOWED_POSITIONS,
} = {}) {
  const list = resolveAccessPerspectives(reqUser);
  if (list.length === 0) return false;
  if (list.every(u => hasRole(u, 'ADMIN'))) return true;
  const keys = Array.isArray(reportKeys) && reportKeys.length > 0
    ? reportKeys
    : [PRICELIST_REPORT_KEY, 'sales-performance', 'remain-delivery-as-of'];
  return keys.some(key =>
    visibilityMap[key] !== false &&
    canAccessReportAcrossPerspectives(reqUser, key, { rulesMap, costlistPositions })
  );
}

async function saveReportAccessRules(
  rulesInput,
  { knownReportKeys = [], actorUserId = null, effectiveUserId = null, ipAddress = null } = {}
) {
  const items = Array.isArray(rulesInput) ? rulesInput : (rulesInput ? [rulesInput] : []);
  if (items.length === 0) {
    throw Object.assign(new Error('ต้องระบุกฎสิทธิ์รายงานอย่างน้อย 1 รายการ'), { status: 400, code: 'EMPTY_REPORT_ACCESS_RULES' });
  }
  const knownSet = knownReportKeys instanceof Set
    ? knownReportKeys
    : new Set((Array.isArray(knownReportKeys) ? knownReportKeys : []).map(k => String(k || '').trim()).filter(Boolean));

  const deduped = new Map();
  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw Object.assign(new Error('รูปแบบกฎสิทธิ์รายงานไม่ถูกต้อง'), { status: 400, code: 'INVALID_REPORT_ACCESS_RULE' });
    }
    const reportKey = String(raw.reportKey || '').trim();
    if (!reportKey || (knownSet.size > 0 && !knownSet.has(reportKey))) {
      throw Object.assign(new Error(`ไม่พบรหัสรายงาน: ${reportKey}`), { status: 400, code: 'UNKNOWN_REPORT_KEY' });
    }
    const accessMode = String(raw.accessMode || 'DEFAULT').trim().toUpperCase();
    if (!ACCESS_MODE_SET.has(accessMode)) {
      throw Object.assign(new Error(`โหมดสิทธิ์รายงานไม่ถูกต้อง: ${accessMode}`), { status: 400, code: 'INVALID_ACCESS_MODE' });
    }
    if (reportKey === COSTLIST_REPORT_KEY && accessMode !== 'COSTLIST_POLICY') {
      throw Object.assign(new Error('รายงาน Costlist ถูกผูกสิทธิ์ตามตำแหน่ง Costlist เท่านั้น'), {
        status: 400,
        code: 'COSTLIST_POLICY_LOCKED',
      });
    }
    if (raw.allowedRoles !== undefined && raw.allowedRoles !== null && !Array.isArray(raw.allowedRoles)) {
      throw Object.assign(new Error('allowedRoles ต้องเป็นอาร์เรย์'), { status: 400, code: 'INVALID_ALLOWED_ROLES' });
    }
    if (raw.allowedPositions !== undefined && raw.allowedPositions !== null && !Array.isArray(raw.allowedPositions)) {
      throw Object.assign(new Error('allowedPositions ต้องเป็นอาร์เรย์'), { status: 400, code: 'INVALID_ALLOWED_POSITIONS' });
    }
    const allowedRoles = accessMode === 'RESTRICTED'
      ? parseJsonStringArray(raw.allowedRoles || [], { uppercase: true })
      : [];
    const allowedPositions = accessMode === 'RESTRICTED'
      ? parseJsonStringArray(raw.allowedPositions || [], { uppercase: false })
      : [];
    deduped.set(reportKey, { reportKey, accessMode, allowedRoles, allowedPositions });
  }

  const normalizedRules = [...deduped.values()].sort((a, b) => a.reportKey.localeCompare(b.reportKey));
  const allRolesToCheck = [...new Set(normalizedRules.flatMap(r => r.allowedRoles))];
  const allPositionsToCheck = [...new Set(normalizedRules.flatMap(r => r.allowedPositions))];

  const saved = await wfTransaction(async tx => {
    const tq = async (text, inputs = {}) => {
      const request = tx.request();
      for (const [k, { type, value }] of Object.entries(inputs)) request.input(k, type, value);
      return request.query(text);
    };

    if (allRolesToCheck.length > 0) {
      const validRoles = new Set(ROLES);
      try {
        const rpRes = await tq(`SELECT Code FROM wf.RoleProfile WITH (NOLOCK)`);
        for (const row of rpRes?.recordset || []) {
          const code = String(row.Code || '').trim().toUpperCase();
          if (code && code !== 'SEPARATION') validRoles.add(code);
        }
      } catch {
        // Fallback to canonical ROLES if RoleProfile unavailable in minimal schema
      }
      const badRoles = allRolesToCheck.filter(r => !validRoles.has(r));
      if (badRoles.length > 0) {
        throw Object.assign(new Error(`ไม่พบบทบาทในระบบ: ${badRoles.join(', ')}`), {
          status: 400,
          code: 'UNKNOWN_ROLE_CODE',
          missing: badRoles,
        });
      }
    }

    if (allPositionsToCheck.length > 0) {
      const posInputs = {};
      const ph = allPositionsToCheck.map((code, i) => {
        const key = `pos${i}`;
        posInputs[key] = { type: sql.VarChar(30), value: code };
        return `@${key}`;
      });
      const posRes = await tq(
        `SELECT PositionCode FROM wf.OrgPosition WITH (NOLOCK) WHERE PositionCode IN (${ph.join(',')})`,
        posInputs
      );
      const validPos = new Set((posRes?.recordset || []).map(r => String(r.PositionCode || '').trim()));
      const badPos = allPositionsToCheck.filter(p => !validPos.has(p));
      if (badPos.length > 0) {
        throw Object.assign(new Error(`ไม่พบรหัสตำแหน่งในผังองค์กร: ${badPos.join(', ')}`), {
          status: 400,
          code: 'UNKNOWN_ORG_POSITION',
          missing: badPos,
        });
      }
    }

    const beforeMap = {};
    const afterMap = {};
    const updatedBy = Number(effectiveUserId || actorUserId) || null;

    for (const rule of normalizedRules) {
      const prevRes = await tq(
        `SELECT ReportKey, AccessMode, AllowedRolesJson, AllowedPositionsJson
         FROM wf.ReportAccessRule WITH (UPDLOCK, HOLDLOCK)
         WHERE ReportKey = @reportKey`,
        { reportKey: { type: sql.NVarChar(64), value: rule.reportKey } }
      );
      const prev = prevRes?.recordset?.[0];
      if (prev) {
        beforeMap[rule.reportKey] = {
          accessMode: prev.AccessMode,
          allowedRoles: parseJsonStringArray(prev.AllowedRolesJson, { uppercase: true }),
          allowedPositions: parseJsonStringArray(prev.AllowedPositionsJson, { uppercase: false }),
        };
      }
      const rolesJson = rule.accessMode === 'RESTRICTED' ? JSON.stringify(rule.allowedRoles) : null;
      const positionsJson = rule.accessMode === 'RESTRICTED' ? JSON.stringify(rule.allowedPositions) : null;

      await tq(
        `MERGE wf.ReportAccessRule WITH (HOLDLOCK) AS t
         USING (SELECT @reportKey AS ReportKey) AS s ON t.ReportKey = s.ReportKey
         WHEN MATCHED THEN
           UPDATE SET AccessMode = @accessMode,
                      AllowedRolesJson = @rolesJson,
                      AllowedPositionsJson = @positionsJson,
                      UpdatedBy = @updatedBy,
                      UpdatedAt = GETUTCDATE()
         WHEN NOT MATCHED THEN
           INSERT (ReportKey, AccessMode, AllowedRolesJson, AllowedPositionsJson, UpdatedBy, UpdatedAt)
           VALUES (@reportKey, @accessMode, @rolesJson, @positionsJson, @updatedBy, GETUTCDATE());`,
        {
          reportKey: { type: sql.NVarChar(64), value: rule.reportKey },
          accessMode: { type: sql.VarChar(20), value: rule.accessMode },
          rolesJson: { type: sql.NVarChar(sql.MAX), value: rolesJson },
          positionsJson: { type: sql.NVarChar(sql.MAX), value: positionsJson },
          updatedBy: { type: sql.Int, value: updatedBy },
        }
      );

      afterMap[rule.reportKey] = {
        accessMode: rule.accessMode,
        allowedRoles: rule.allowedRoles,
        allowedPositions: rule.allowedPositions,
      };
    }

    await logChangeEvent(tx, {
      entityType: 'REPORT_ACCESS_RULE',
      entityId: normalizedRules.length === 1 ? normalizedRules[0].reportKey : 'BULK',
      action: 'UPDATE',
      beforeJson: beforeMap,
      afterJson: afterMap,
      reasonCode: 'REPORT_ACCESS_UPDATE',
      reasonText: `Updated ${normalizedRules.length} report access rule(s)`,
      userId: String(effectiveUserId || actorUserId || 'ADMIN'),
      ipAddress,
    });

    return afterMap;
  });

  clearReportAccessCache();
  return saved;
}

module.exports = {
  ACCESS_MODES,
  COSTLIST_REPORT_KEY,
  PRICELIST_REPORT_KEY,
  SALES_PERFORMANCE_REPORT_KEY,
  DEFAULT_SALES_ONLY_REPORT_KEYS,
  getReportAccessRules,
  saveReportAccessRules,
  isSalesOnlyUser,
  canUserAccessReport,
  canAccessReportAcrossPerspectives,
  hasAnyAccessibleReport,
  clearReportAccessCache,
};
