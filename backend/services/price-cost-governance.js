'use strict';

/**
 * price-cost-governance.js — Position-based Maker / Approver governance
 * for PriceBook (Pricelist) and CostBook (Costlist).
 *
 * Defaults (configurable in App Settings without code/migration edits):
 *   Maker    : PositionCode 'EXEC-SALE' (+ optional 1 assistant AppUser Id)
 *   Approver : PositionCode 'EXEC-PUR'  (+ optional 1 assistant AppUser Id)
 *   ADMIN (direct, not Access As) : Allowed to perform both Maker and Approver actions with full audit.
 */

const { sql, wfQuery } = require('../db');
const { approvalIdentity, bothHaveRole } = require('./approval-identity');
const { getSettingValue } = require('./policy-contract');

const DEFAULT_MAKER_POSITION = 'EXEC-SALE';
const DEFAULT_APPROVER_POSITION = 'EXEC-PUR';

function parseAssistantUserId(raw) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

async function readGovernanceSettings(queryFn = wfQuery) {
  if (queryFn === wfQuery) {
    const [makerPos, makerAst, approverPos, approverAst] = await Promise.all([
      getSettingValue('PRICING_MAKER_POSITION', { maxAgeMs: 5000 }).catch(() => DEFAULT_MAKER_POSITION),
      getSettingValue('PRICING_MAKER_ASSISTANT_USER_ID', { maxAgeMs: 5000 }).catch(() => ''),
      getSettingValue('PRICING_APPROVER_POSITION', { maxAgeMs: 5000 }).catch(() => DEFAULT_APPROVER_POSITION),
      getSettingValue('PRICING_APPROVER_ASSISTANT_USER_ID', { maxAgeMs: 5000 }).catch(() => ''),
    ]);
    return {
      makerPositionCode: String(makerPos || DEFAULT_MAKER_POSITION).trim(),
      makerAssistantUserId: parseAssistantUserId(makerAst),
      approverPositionCode: String(approverPos || DEFAULT_APPROVER_POSITION).trim(),
      approverAssistantUserId: parseAssistantUserId(approverAst),
    };
  }

  let rows = [];
  try {
    const r = await queryFn(`
      SELECT SettingKey, SettingValue
      FROM wf.SystemSetting WITH (NOLOCK)
      WHERE SettingKey IN (
        'PRICING_MAKER_POSITION',
        'PRICING_MAKER_ASSISTANT_USER_ID',
        'PRICING_APPROVER_POSITION',
        'PRICING_APPROVER_ASSISTANT_USER_ID'
      )
    `);
    rows = r?.recordset || [];
  } catch {
    rows = [];
  }
  const map = new Map(rows.map(row => [row.SettingKey, String(row.SettingValue ?? '').trim()]));
  return {
    makerPositionCode: map.get('PRICING_MAKER_POSITION') || DEFAULT_MAKER_POSITION,
    makerAssistantUserId: parseAssistantUserId(map.get('PRICING_MAKER_ASSISTANT_USER_ID')),
    approverPositionCode: map.get('PRICING_APPROVER_POSITION') || DEFAULT_APPROVER_POSITION,
    approverAssistantUserId: parseAssistantUserId(map.get('PRICING_APPROVER_ASSISTANT_USER_ID')),
  };
}

async function loadUserPositionRows(userIds, queryFn = wfQuery) {
  const uniqueIds = [...new Set((userIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  if (uniqueIds.length === 0) return new Map();

  const inputs = {};
  const ph = uniqueIds.map((id, i) => {
    const key = `uid${i}`;
    inputs[key] = { type: sql.Int, value: id };
    return `@${key}`;
  });
  const r = await queryFn(`
    SELECT u.Id, u.Username, u.DisplayName, u.Role, u.PositionCode, u.IsActive,
           p.PositionName
    FROM wf.AppUser u WITH (NOLOCK)
    LEFT JOIN wf.OrgPosition p WITH (NOLOCK) ON p.PositionCode = u.PositionCode
    WHERE u.Id IN (${ph.join(',')})
  `, inputs);
  const out = new Map();
  for (const row of r?.recordset || []) {
    out.set(Number(row.Id), row);
  }
  return out;
}

function userQualifiesFor(userRow, targetPositionCode, assistantUserId) {
  if (!userRow) return false;
  if (userRow.IsActive === false || userRow.IsActive === 0) return false;
  const posCode = String(userRow.PositionCode || '').trim();
  if (targetPositionCode && posCode && posCode === targetPositionCode) return true;
  if (assistantUserId && Number(userRow.Id) === Number(assistantUserId)) return true;
  return false;
}

async function resolveUserPricingAuthority(user, queryFn = wfQuery) {
  const identity = approvalIdentity(user);
  const actorRoles = identity.actorRoles.length > 0
    ? identity.actorRoles
    : (user?.actorRole ? [String(user.actorRole).trim().toUpperCase()] : []);
  const isAdminSession = identity.effectiveRoles.includes('ADMIN')
    && (!identity.impersonating || actorRoles.includes('ADMIN'));
  const settings = await readGovernanceSettings(queryFn);

  if (isAdminSession) {
    return {
      canMake: true,
      canApprove: true,
      isAdmin: true,
      makerReason: 'ADMIN',
      approverReason: 'ADMIN',
      settings,
    };
  }

  const idsToLoad = [identity.effectiveId];
  const actorIsAdmin = identity.impersonating && actorRoles.includes('ADMIN');
  if (identity.impersonating && !actorIsAdmin) {
    idsToLoad.push(identity.actorId);
  }

  let userMap = new Map();
  try {
    userMap = await loadUserPositionRows(idsToLoad, queryFn);
  } catch {
    userMap = new Map();
  }

  const effRow = userMap.get(identity.effectiveId) || {
    Id: identity.effectiveId,
    PositionCode: user?.positionCode || user?.PositionCode || null,
    IsActive: 1,
  };

  let canMake = userQualifiesFor(effRow, settings.makerPositionCode, settings.makerAssistantUserId);
  let canApprove = userQualifiesFor(effRow, settings.approverPositionCode, settings.approverAssistantUserId);

  if (identity.impersonating && !actorIsAdmin) {
    const actorRow = userMap.get(identity.actorId) || null;
    canMake = canMake && userQualifiesFor(actorRow, settings.makerPositionCode, settings.makerAssistantUserId);
    canApprove = canApprove && userQualifiesFor(actorRow, settings.approverPositionCode, settings.approverAssistantUserId);
  }

  return {
    canMake,
    canApprove,
    isAdmin: false,
    makerReason: canMake
      ? (Number(effRow.Id) === Number(settings.makerAssistantUserId) ? 'ASSISTANT' : 'POSITION')
      : null,
    approverReason: canApprove
      ? (Number(effRow.Id) === Number(settings.approverAssistantUserId) ? 'ASSISTANT' : 'POSITION')
      : null,
    settings,
  };
}

async function loadPricingGovernance(queryFn = wfQuery) {
  const settings = await readGovernanceSettings(queryFn);
  const posCodes = [...new Set([settings.makerPositionCode, settings.approverPositionCode].filter(Boolean))];
  let positions = [];
  let holders = [];
  let assistantRows = [];

  try {
    if (posCodes.length > 0) {
      const pInputs = {};
      const pPh = posCodes.map((code, i) => {
        const k = `pc${i}`;
        pInputs[k] = { type: sql.NVarChar(50), value: code };
        return `@${k}`;
      });
      const [pRes, hRes] = await Promise.all([
        queryFn(`
          SELECT PositionCode, PositionName, Tier, DefaultRole
          FROM wf.OrgPosition WITH (NOLOCK)
          WHERE PositionCode IN (${pPh.join(',')})
        `, pInputs),
        queryFn(`
          SELECT u.Id, u.Username, u.DisplayName, u.Role, u.PositionCode
          FROM wf.AppUser u WITH (NOLOCK)
          WHERE u.IsActive = 1 AND u.PositionCode IN (${pPh.join(',')})
          ORDER BY u.DisplayName ASC, u.Id ASC
        `, pInputs),
      ]);
      positions = pRes?.recordset || [];
      holders = hRes?.recordset || [];
    }

    const astIds = [settings.makerAssistantUserId, settings.approverAssistantUserId].filter(Boolean);
    if (astIds.length > 0) {
      const aInputs = {};
      const aPh = astIds.map((id, i) => {
        const k = `aid${i}`;
        aInputs[k] = { type: sql.Int, value: id };
        return `@${k}`;
      });
      const aRes = await queryFn(`
        SELECT u.Id, u.Username, u.DisplayName, u.Role, u.PositionCode, p.PositionName
        FROM wf.AppUser u WITH (NOLOCK)
        LEFT JOIN wf.OrgPosition p WITH (NOLOCK) ON p.PositionCode = u.PositionCode
        WHERE u.IsActive = 1 AND u.Id IN (${aPh.join(',')})
      `, aInputs);
      assistantRows = aRes?.recordset || [];
    }
  } catch {
    // Graceful fallback when metadata tables aren't present in partial test stubs
  }

  const posNameByCode = new Map(positions.map(p => [String(p.PositionCode).trim(), p.PositionName]));
  const mapHolder = u => ({
    id: Number(u.Id),
    username: u.Username,
    displayName: u.DisplayName,
    role: u.Role,
    positionCode: u.PositionCode,
    positionName: u.PositionName || posNameByCode.get(String(u.PositionCode || '').trim()) || null,
  });

  const makerAssistantRow = settings.makerAssistantUserId
    ? assistantRows.find(u => Number(u.Id) === Number(settings.makerAssistantUserId))
    : null;
  const approverAssistantRow = settings.approverAssistantUserId
    ? assistantRows.find(u => Number(u.Id) === Number(settings.approverAssistantUserId))
    : null;

  return {
    makerPositionCode: settings.makerPositionCode,
    makerPositionName: posNameByCode.get(settings.makerPositionCode) || settings.makerPositionCode,
    makerHolders: holders.filter(u => String(u.PositionCode || '').trim() === settings.makerPositionCode).map(mapHolder),
    makerAssistantUserId: settings.makerAssistantUserId,
    makerAssistant: makerAssistantRow ? mapHolder(makerAssistantRow) : null,
    approverPositionCode: settings.approverPositionCode,
    approverPositionName: posNameByCode.get(settings.approverPositionCode) || settings.approverPositionCode,
    approverHolders: holders.filter(u => String(u.PositionCode || '').trim() === settings.approverPositionCode).map(mapHolder),
    approverAssistantUserId: settings.approverAssistantUserId,
    approverAssistant: approverAssistantRow ? mapHolder(approverAssistantRow) : null,
  };
}

async function requirePricingMaker(req, res, next) {
  try {
    const auth = await resolveUserPricingAuthority(req.user);
    req.pricingAuthority = auth;
    if (!auth.canMake) {
      const code = auth.settings?.makerPositionCode || DEFAULT_MAKER_POSITION;
      return res.status(403).json({
        code: 'FORBIDDEN_PRICING_MAKER',
        message: `เฉพาะผู้ดำรงตำแหน่ง ${code} หรือผู้ช่วยที่แต่งตั้ง (หรือ ADMIN) เท่านั้นที่สามารถจัดทำ/แก้ไข/ส่งขออนุมัติ Pricelist และ Costlist ได้`,
      });
    }
    return next();
  } catch (err) {
    console.error('[pricing-governance/maker]', err);
    return res.status(403).json({ code: 'FORBIDDEN_PRICING_MAKER', message: 'ไม่สามารถตรวจสอบสิทธิ์ผู้กำหนดราคาได้' });
  }
}

async function requirePricingApprover(req, res, next) {
  try {
    const auth = await resolveUserPricingAuthority(req.user);
    req.pricingAuthority = auth;
    if (!auth.canApprove) {
      const code = auth.settings?.approverPositionCode || DEFAULT_APPROVER_POSITION;
      return res.status(403).json({
        code: 'FORBIDDEN_PRICING_APPROVER',
        message: `เฉพาะผู้อนุมัติในตำแหน่ง ${code} หรือผู้ช่วยที่แต่งตั้ง (หรือ ADMIN) เท่านั้นที่สามารถอนุมัติ/ประกาศใช้หรือเก็บเข้าคลังได้`,
      });
    }
    return next();
  } catch (err) {
    console.error('[pricing-governance/approver]', err);
    return res.status(403).json({ code: 'FORBIDDEN_PRICING_APPROVER', message: 'ไม่สามารถตรวจสอบสิทธิ์ผู้อนุมัติราคาได้' });
  }
}

module.exports = {
  DEFAULT_MAKER_POSITION,
  DEFAULT_APPROVER_POSITION,
  readGovernanceSettings,
  resolveUserPricingAuthority,
  loadPricingGovernance,
  requirePricingMaker,
  requirePricingApprover,
};
