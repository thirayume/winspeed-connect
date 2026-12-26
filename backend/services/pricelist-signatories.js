'use strict';

/**
 * pricelist-signatories.js — Resolves the 2 configurable signatories for the Pricelist report.
 *
 * Precedence per side (left / right):
 *   1. Manual name override (if non-empty after trim)  -> source: 'OVERRIDE'
 *   2. Active incumbent(s) in wf.AppUser for Position  -> source: 'POSITION' (first active holder ordered by Id ASC)
 *   3. Empty fallback                                  -> source: 'EMPTY'
 *
 * SQL Server 2008 R2 compatibility level 80 safe (no CONCAT/IIF/TRY_CAST/STRING_AGG/THROW).
 */

const { sql, wfQuery } = require('../db');
const { getSettingValue } = require('./policy-contract');

const PRICELIST_SIGNATORY_KEYS = Object.freeze({
  LEFT_POSITION: 'PRICELIST_SIGNER_LEFT_POSITION',
  LEFT_OVERRIDE: 'PRICELIST_SIGNER_LEFT_NAME_OVERRIDE',
  RIGHT_POSITION: 'PRICELIST_SIGNER_RIGHT_POSITION',
  RIGHT_OVERRIDE: 'PRICELIST_SIGNER_RIGHT_NAME_OVERRIDE',
});

const DEFAULT_LEFT_POSITION = 'AMD-MKT';
const DEFAULT_RIGHT_POSITION = 'EXEC-SALE';

const DEFAULT_POSITION_NAMES = Object.freeze({
  'AMD-MKT': 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด',
  'EXEC-SALE': 'กรรมการบริหาร ฝ่ายขายและการตลาด',
});

function defaultSettingForKey(key) {
  if (key === PRICELIST_SIGNATORY_KEYS.LEFT_POSITION) return DEFAULT_LEFT_POSITION;
  if (key === PRICELIST_SIGNATORY_KEYS.RIGHT_POSITION) return DEFAULT_RIGHT_POSITION;
  return '';
}

function buildInParams(prefix, values) {
  const inputs = {};
  const placeholders = values.map((val, idx) => {
    const name = `${prefix}${idx}`;
    inputs[name] = { type: sql.NVarChar(100), value: String(val) };
    return `@${name}`;
  });
  return { inputs, placeholders: placeholders.join(', ') };
}

async function readSignatorySettings(queryFn) {
  const keys = [
    PRICELIST_SIGNATORY_KEYS.LEFT_POSITION,
    PRICELIST_SIGNATORY_KEYS.LEFT_OVERRIDE,
    PRICELIST_SIGNATORY_KEYS.RIGHT_POSITION,
    PRICELIST_SIGNATORY_KEYS.RIGHT_OVERRIDE,
  ];
  const values = {};

  if (queryFn === wfQuery) {
    for (const key of keys) {
      const fallback = defaultSettingForKey(key);
      const raw = await getSettingValue(key, { maxAgeMs: 5000 }).catch(() => fallback);
      values[key] = raw == null ? fallback : String(raw).trim();
    }
    return values;
  }

  for (const key of keys) {
    values[key] = defaultSettingForKey(key);
  }
  try {
    const { inputs, placeholders } = buildInParams('psk', keys);
    const res = await queryFn(`
      SELECT SettingKey, SettingValue
      FROM wf.SystemSetting WITH (NOLOCK)
      WHERE SettingKey IN (${placeholders})
    `, inputs);
    for (const row of res?.recordset || []) {
      const k = String(row?.SettingKey || '').trim();
      if (Object.prototype.hasOwnProperty.call(values, k) && row?.SettingValue != null) {
        values[k] = String(row.SettingValue).trim();
      }
    }
  } catch {
    // Graceful fallback to defaults when custom stub omits SystemSetting
  }
  return values;
}

function resolveSide({ side, positionCode, overrideName, posNameMap, holdersByPos }) {
  const cleanPos = String(positionCode || '').trim();
  const cleanOverride = String(overrideName || '').trim();
  const positionName = cleanPos
    ? (posNameMap.get(cleanPos) || DEFAULT_POSITION_NAMES[cleanPos] || cleanPos)
    : '';
  const holders = cleanPos ? (holdersByPos.get(cleanPos) || []) : [];

  let source = 'EMPTY';
  let resolvedName = '';
  if (cleanOverride) {
    source = 'OVERRIDE';
    resolvedName = cleanOverride;
  } else if (holders.length > 0 && holders[0].displayName) {
    source = 'POSITION';
    resolvedName = holders[0].displayName;
  }

  return {
    side,
    positionCode: cleanPos,
    positionName,
    overrideName: cleanOverride,
    resolvedName,
    source,
    holders,
  };
}

/**
 * Resolves left and right Pricelist signatories from SystemSetting, OrgPosition, and active AppUser rows.
 */
async function resolvePricelistSignatories(queryFn = wfQuery) {
  const settings = await readSignatorySettings(queryFn);
  const leftPositionCode = settings[PRICELIST_SIGNATORY_KEYS.LEFT_POSITION];
  const leftOverride = settings[PRICELIST_SIGNATORY_KEYS.LEFT_OVERRIDE];
  const rightPositionCode = settings[PRICELIST_SIGNATORY_KEYS.RIGHT_POSITION];
  const rightOverride = settings[PRICELIST_SIGNATORY_KEYS.RIGHT_OVERRIDE];

  const posCodes = [...new Set([leftPositionCode, rightPositionCode].filter(Boolean))];
  const posNameMap = new Map();
  const holdersByPos = new Map();

  if (posCodes.length > 0) {
    const { inputs: posInputs, placeholders: posPlaceholders } = buildInParams('pos', posCodes);
    try {
      const posRes = await queryFn(`
        SELECT PositionCode, PositionName
        FROM wf.OrgPosition WITH (NOLOCK)
        WHERE PositionCode IN (${posPlaceholders})
      `, posInputs);
      for (const row of posRes?.recordset || []) {
        const code = String(row?.PositionCode || '').trim();
        const name = String(row?.PositionName || '').trim();
        if (code && name) posNameMap.set(code, name);
      }
    } catch {
      // Partial stubs fall back to DEFAULT_POSITION_NAMES
    }

    const { inputs: userInputs, placeholders: userPlaceholders } = buildInParams('upos', posCodes);
    try {
      const userRes = await queryFn(`
        SELECT u.Id, u.Username, u.DisplayName, u.PositionCode
        FROM wf.AppUser u WITH (NOLOCK)
        WHERE u.IsActive = 1
          AND u.PositionCode IN (${userPlaceholders})
        ORDER BY u.Id ASC
      `, userInputs);
      for (const row of userRes?.recordset || []) {
        const code = String(row?.PositionCode || '').trim();
        if (!code) continue;
        if (!holdersByPos.has(code)) holdersByPos.set(code, []);
        const username = String(row?.Username || '').trim();
        const displayName = String(row?.DisplayName || username || '').trim();
        holdersByPos.get(code).push({
          id: Number(row?.Id),
          username,
          displayName,
          positionCode: code,
        });
      }
    } catch {
      // Partial stubs fall back to empty holder lists
    }
  }

  return {
    showPositionTitle: false,
    left: resolveSide({
      side: 'left',
      positionCode: leftPositionCode,
      overrideName: leftOverride,
      posNameMap,
      holdersByPos,
    }),
    right: resolveSide({
      side: 'right',
      positionCode: rightPositionCode,
      overrideName: rightOverride,
      posNameMap,
      holdersByPos,
    }),
  };
}

/**
 * Lists active OrgPosition rows ordered by Tier ASC, PositionCode ASC.
 */
async function listActiveOrgPositions(queryFn = wfQuery) {
  const res = await queryFn(`
    SELECT PositionCode, PositionName, Tier, DefaultRole
    FROM wf.OrgPosition WITH (NOLOCK)
    WHERE IsActive = 1
    ORDER BY Tier ASC, PositionCode ASC
  `);
  return res?.recordset || [];
}

module.exports = {
  PRICELIST_SIGNATORY_KEYS,
  DEFAULT_LEFT_POSITION,
  DEFAULT_RIGHT_POSITION,
  resolvePricelistSignatories,
  listActiveOrgPositions,
};
