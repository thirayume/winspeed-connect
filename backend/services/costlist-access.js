'use strict';

/**
 * costlist-access.js — Strict Org-Position-Based Access Control for Costlist.
 *
 * Governs:
 *  - All `/api/costbook/*` endpoints (including `/active-map`)
 *  - `costlist_sheet` report in Report Center
 *  - `cost.view` / `cost.manage` capabilities exposed by `/api/auth/me`
 *
 * Does NOT affect `backend/services/cost-authority.js` (internal server-side
 * price-floor enforcement on SO / Quotation / PriceBook remains active for all users).
 */

const { sql, wfQuery, wfTransaction } = require('../db');
const { createReadCache } = require('./read-cache');
const { hasRole, userRoles } = require('./role-capabilities');
const { actorPerspective } = require('./business-identity');
const { logChangeEvent } = require('./policy-contract');

const COSTLIST_POLICY_KEY = 'COSTLIST_ACCESS';
const DEFAULT_COSTLIST_ALLOWED_POSITIONS = Object.freeze([
  'EXEC-PUR',
  'EXEC-SALE',
  'MGR-ACC',
  'ACC-COST-MAT',
]);
const POSITION_CODE_RE = /^[A-Za-z0-9_-]{1,30}$/;

const policyCache = createReadCache(32);

function cacheKey() {
  const db = require('../db');
  return JSON.stringify([db.getTarget?.() || '', db.getDbName?.() || '']);
}

function clearCostlistAccessCache() {
  policyCache.clear();
}

function normalizePositionList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const code = item.trim();
    if (!code || !POSITION_CODE_RE.test(code)) continue;
    if (!seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  return out;
}

async function loadAllowedPositionsFromDb(queryFn) {
  try {
    const r = await queryFn(
      `IF OBJECT_ID('wf.PositionAccessPolicy', 'U') IS NULL
         SELECT NULL AS AllowedPositionsJson
       ELSE
         SELECT TOP 1 AllowedPositionsJson
         FROM wf.PositionAccessPolicy WITH (NOLOCK)
         WHERE PolicyKey = @policyKey`,
      { policyKey: { type: sql.VarChar(64), value: COSTLIST_POLICY_KEY } }
    );
    const jsonText = r?.recordset?.[0]?.AllowedPositionsJson;
    if (!jsonText || typeof jsonText !== 'string') {
      return [...DEFAULT_COSTLIST_ALLOWED_POSITIONS];
    }
    const parsed = JSON.parse(jsonText);
    const list = normalizePositionList(parsed);
    return list.length > 0 ? list : [...DEFAULT_COSTLIST_ALLOWED_POSITIONS];
  } catch {
    return [...DEFAULT_COSTLIST_ALLOWED_POSITIONS];
  }
}

async function getCostlistAllowedPositions(queryFn = wfQuery) {
  if (queryFn !== wfQuery) {
    return loadAllowedPositionsFromDb(queryFn);
  }
  return policyCache.get(cacheKey(), () => loadAllowedPositionsFromDb(wfQuery), { ttl: 15000 });
}

function resolveAccessPerspectives(reqUser) {
  if (!reqUser) return [];
  if (reqUser.secondaryModuleAccess) {
    return require('./secondary-budget-report-access').perspectives(reqUser, true).map(p => p.user);
  }
  const users = [reqUser];
  const effId = reqUser.sub ?? reqUser.id;
  const actorId = reqUser.actorSub ?? reqUser.actorId;
  const isImpersonating = Boolean(
    reqUser.isImpersonating ||
    (actorId != null && effId != null && Number(actorId) !== Number(effId))
  );
  if (isImpersonating) {
    const actor = actorPerspective(reqUser);
    if (actor && actor !== reqUser) users.push(actor);
  }
  return users;
}

function hasCostlistAccess(user, allowedPositions = DEFAULT_COSTLIST_ALLOWED_POSITIONS) {
  if (!user) return false;
  if (userRoles(user).includes('SEPARATION')) return false;
  if (hasRole(user, 'ADMIN')) return true;
  const pos = String(user.positionCode ?? user.PositionCode ?? '').trim();
  if (!pos) return false;
  const allowedSet = allowedPositions instanceof Set
    ? allowedPositions
    : new Set((Array.isArray(allowedPositions) ? allowedPositions : []).map(p => String(p || '').trim()).filter(Boolean));
  return allowedSet.has(pos);
}

function canAccessCostlistAcrossPerspectives(reqUser, allowedPositions = DEFAULT_COSTLIST_ALLOWED_POSITIONS) {
  const list = resolveAccessPerspectives(reqUser);
  if (list.length === 0) return false;
  const allowedSet = allowedPositions instanceof Set
    ? allowedPositions
    : new Set((Array.isArray(allowedPositions) ? allowedPositions : []).map(p => String(p || '').trim()).filter(Boolean));
  return list.every(u => hasCostlistAccess(u, allowedSet));
}

async function getCostlistAccessDirectory(queryFn = wfQuery) {
  const allowedPositions = await getCostlistAllowedPositions(queryFn);
  let allPositions = [];
  try {
    const r = await queryFn(`
      SELECT p.PositionCode, p.PositionName, p.Tier, p.OrgUnit, p.DefaultRole, p.IsActive,
             (SELECT COUNT(*) FROM wf.AppUser u WITH (NOLOCK)
              WHERE u.PositionCode = p.PositionCode AND u.IsActive = 1) AS ActiveUserCount
      FROM wf.OrgPosition p WITH (NOLOCK)
      ORDER BY p.Tier ASC, p.OrgUnit ASC, p.PositionName ASC, p.PositionCode ASC
    `);
    allPositions = (r?.recordset || []).map(row => ({
      positionCode: String(row.PositionCode || '').trim(),
      positionName: String(row.PositionName || '').trim(),
      tier: row.Tier != null ? Number(row.Tier) : null,
      orgUnit: row.OrgUnit != null ? String(row.OrgUnit).trim() : null,
      defaultRole: row.DefaultRole != null ? String(row.DefaultRole).trim() : null,
      isActive: row.IsActive === undefined ? true : Boolean(row.IsActive),
      activeUserCount: Number(row.ActiveUserCount || 0),
    }));
  } catch {
    allPositions = [];
  }
  return {
    allowedPositions,
    defaultPositions: [...DEFAULT_COSTLIST_ALLOWED_POSITIONS],
    allPositions,
  };
}

async function saveCostlistAllowedPositions(positions, { actorUserId = null, effectiveUserId = null, ipAddress = null } = {}) {
  if (!Array.isArray(positions)) {
    throw Object.assign(new Error('กรุณาระบุรายการตำแหน่งที่อนุญาตเป็นอาร์เรย์'), { status: 400, code: 'INVALID_COSTLIST_POSITIONS' });
  }
  const normalized = [];
  const seen = new Set();
  for (const raw of positions) {
    if (typeof raw !== 'string') {
      throw Object.assign(new Error('รหัสตำแหน่งต้องเป็นข้อความ'), { status: 400, code: 'INVALID_COSTLIST_POSITIONS' });
    }
    const code = raw.trim();
    if (!code || !POSITION_CODE_RE.test(code)) {
      throw Object.assign(new Error(`รหัสตำแหน่งไม่ถูกต้อง: ${raw}`), { status: 400, code: 'INVALID_ORG_POSITION' });
    }
    if (!seen.has(code)) {
      seen.add(code);
      normalized.push(code);
    }
  }
  if (normalized.length === 0) {
    throw Object.assign(new Error('ต้องกำหนดตำแหน่งที่อนุญาตเข้าถึง Costlist อย่างน้อย 1 ตำแหน่ง'), {
      status: 400,
      code: 'COSTLIST_POSITIONS_EMPTY',
    });
  }

  const saved = await wfTransaction(async tx => {
    const tq = async (text, inputs = {}) => {
      const request = tx.request();
      for (const [k, { type, value }] of Object.entries(inputs)) request.input(k, type, value);
      return request.query(text);
    };

    const posInputs = {};
    const ph = normalized.map((code, i) => {
      const key = `p${i}`;
      posInputs[key] = { type: sql.VarChar(30), value: code };
      return `@${key}`;
    });
    const foundRes = await tq(
      `SELECT PositionCode FROM wf.OrgPosition WITH (NOLOCK) WHERE PositionCode IN (${ph.join(',')})`,
      posInputs
    );
    const foundSet = new Set((foundRes?.recordset || []).map(r => String(r.PositionCode || '').trim()));
    const missing = normalized.filter(c => !foundSet.has(c));
    if (missing.length > 0) {
      throw Object.assign(new Error(`ไม่พบรหัสตำแหน่งในผังองค์กร: ${missing.join(', ')}`), {
        status: 400,
        code: 'UNKNOWN_ORG_POSITION',
        missing,
      });
    }

    const beforeRes = await tq(
      `SELECT TOP 1 AllowedPositionsJson FROM wf.PositionAccessPolicy WITH (UPDLOCK, HOLDLOCK) WHERE PolicyKey = @policyKey`,
      { policyKey: { type: sql.VarChar(64), value: COSTLIST_POLICY_KEY } }
    );
    const beforeRaw = beforeRes?.recordset?.[0]?.AllowedPositionsJson || null;
    const jsonPayload = JSON.stringify(normalized);
    const updatedBy = Number(effectiveUserId || actorUserId) || null;

    await tq(
      `MERGE wf.PositionAccessPolicy WITH (HOLDLOCK) AS t
       USING (SELECT @policyKey AS PolicyKey) AS s ON t.PolicyKey = s.PolicyKey
       WHEN MATCHED THEN
         UPDATE SET AllowedPositionsJson = @json, UpdatedBy = @updatedBy, UpdatedAt = GETUTCDATE()
       WHEN NOT MATCHED THEN
         INSERT (PolicyKey, AllowedPositionsJson, UpdatedBy, UpdatedAt)
         VALUES (@policyKey, @json, @updatedBy, GETUTCDATE());`,
      {
        policyKey: { type: sql.VarChar(64), value: COSTLIST_POLICY_KEY },
        json: { type: sql.NVarChar(sql.MAX), value: jsonPayload },
        updatedBy: { type: sql.Int, value: updatedBy },
      }
    );

    await logChangeEvent(tx, {
      entityType: 'POSITION_ACCESS_POLICY',
      entityId: COSTLIST_POLICY_KEY,
      action: 'UPDATE',
      beforeJson: beforeRaw ? { allowedPositions: JSON.parse(beforeRaw) } : null,
      afterJson: { allowedPositions: normalized },
      reasonCode: 'COSTLIST_ACCESS_UPDATE',
      reasonText: `Updated Costlist allowed positions (${normalized.length})`,
      userId: String(effectiveUserId || actorUserId || 'ADMIN'),
      ipAddress,
    });

    return normalized;
  });

  clearCostlistAccessCache();
  return saved;
}

module.exports = {
  COSTLIST_POLICY_KEY,
  DEFAULT_COSTLIST_ALLOWED_POSITIONS,
  getCostlistAllowedPositions,
  saveCostlistAllowedPositions,
  hasCostlistAccess,
  canAccessCostlistAcrossPerspectives,
  getCostlistAccessDirectory,
  clearCostlistAccessCache,
  resolveAccessPerspectives,
};
