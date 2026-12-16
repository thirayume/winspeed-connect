'use strict';

/**
 * record-trace.js — Pure helpers for Sale Owner, Creator, Last Editor, and Access As Actor trace.
 *
 * Timezone contract:
 * - `wf.SalesOrder.CreatedAt/UpdatedAt`, `wf.SalesOrderExt.CreatedAt/UpdatedAt`,
 *   `wf.Quotation.CreatedAt/UpdatedAt`, and `wf.SalesTrip.UpdatedAt` are stored in UTC (`GETUTCDATE()`).
 * - `wf.SalesTrip.CreatedAt` is stored in Bangkok local time (`DEFAULT GETDATE()`, UTC+7) and read
 *   under tedious `useUTC: true`, which tags that wall-clock timestamp with `Z`.
 * - SQL queries for `wf.SalesTrip` project `DATEADD(hour, -7, t.CreatedAt) AS CreatedAtUtc` (true UTC).
 *   When `CreatedAtUtc` is present, `extractTraceFields` uses it directly as UTC without re-subtracting.
 *   `normalizeLocalBangkokTimestampToUtcIso()` is ONLY for raw unnormalized Bangkok wall-clock values.
 */

const { businessIds } = require('./business-identity');
const { currentIdentity } = require('./request-context');

const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;

function positiveInt(val) {
  if (val == null || val === '') return null;
  const n = Number(val);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function cleanStr(val) {
  if (val == null) return null;
  const s = String(val).trim();
  return s ? s : null;
}

function toUtcIso(val) {
  if (val == null || val === '') return null;
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString();
  }
  const s = String(val).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    return s;
  }
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) {
    const d = new Date(s.replace(' ', 'T') + 'Z');
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
}

/**
 * Returns `Number(actorId)` only when non-null/positive and different from `effectiveId`, else `null`.
 */
function resolveActorIfDifferent(effectiveId, actorId) {
  const act = positiveInt(actorId);
  if (!act) return null;
  const eff = positiveInt(effectiveId);
  if (eff !== null && act === eff) return null;
  return act;
}

/**
 * Resolves `{ userId, actorUserId }` for stamping `CreatedBy`/`EnteredByUserId`/`UpdatedBy`
 * and their companion `*ActorUserId` column (null when not impersonating).
 * Accepts `req.user` (preferred in routes) or falls back to `request-context` AsyncLocalStorage.
 */
function resolveTraceStamp(user = null) {
  let effectiveId = null;
  let actorId = null;
  if (user) {
    try {
      const ids = businessIds(user);
      effectiveId = positiveInt(ids.effective);
      actorId = positiveInt(ids.actor);
    } catch {
      effectiveId = positiveInt(user.sub ?? user.id);
      actorId = positiveInt(user.actorSub ?? user.actorId ?? effectiveId);
    }
  } else {
    const ctx = currentIdentity();
    effectiveId = positiveInt(ctx.effectiveId);
    actorId = positiveInt(ctx.actorId);
  }
  return {
    userId: effectiveId,
    actorUserId: resolveActorIfDifferent(effectiveId, actorId),
  };
}

/**
 * Converts a raw Bangkok wall-clock timestamp (e.g. `wf.SalesTrip.CreatedAt` from SQL Server
 * `DEFAULT GETDATE()` read under tedious `useUTC: true`) into a true UTC ISO string.
 *
 * WARNING: Never pass a value that was ALREADY normalized in SQL via
 * `DATEADD(hour, -7, t.CreatedAt) AS CreatedAtUtc`, or it will be double-shifted by -7h!
 */
function normalizeLocalBangkokTimestampToUtcIso(val) {
  if (val == null || val === '') return null;
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    return new Date(val.getTime() - BANGKOK_OFFSET_MS).toISOString();
  }
  const s = String(val).trim();
  if (!s) return null;

  // Explicit numeric TZ offset (e.g. +07:00 or -05:00): already timezone-aware, convert directly to UTC.
  if (/[+-]\d{2}:?\d{2}$/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  // Naive SQL datetime string ("YYYY-MM-DD HH:mm:ss[.fff]") representing Bangkok local wall clock.
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) {
    const d = new Date(s.replace(' ', 'T') + '+07:00');
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  // ISO ending in Z produced by tedious `useUTC: true` from a Bangkok local `DATETIME` column.
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() - BANGKOK_OFFSET_MS).toISOString();
}

/**
 * Deduplicates sale owner entries preserving first-seen order.
 * Skips entries with empty displayName; uses `fallbackOwner` only when `items` yields 0 owners.
 */
function dedupeSaleOwners(items, fallbackOwner = null) {
  const result = [];
  const seenUserIds = new Set();
  const seenEmpIds = new Set();
  const seenNames = new Set();

  const tryAdd = (raw) => {
    if (!raw || typeof raw !== 'object') return;
    const displayName = cleanStr(raw.displayName ?? raw.salesName ?? raw.SalesName ?? raw.name);
    if (!displayName) return;
    const userId = positiveInt(raw.userId ?? raw.salesUserId ?? raw.SalesUserId);
    const empId = positiveInt(raw.empId ?? raw.salesEmpId ?? raw.EmpID ?? raw.EmpId);
    const empCode = cleanStr(raw.empCode ?? raw.salesEmpCode ?? raw.EmpCode);
    const nameKey = displayName.toLowerCase();

    if (userId !== null && seenUserIds.has(userId)) return;
    if (empId !== null && seenEmpIds.has(empId)) return;
    if (seenNames.has(nameKey)) return;

    if (userId !== null) seenUserIds.add(userId);
    if (empId !== null) seenEmpIds.add(empId);
    seenNames.add(nameKey);

    result.push({
      userId,
      empId,
      empCode,
      displayName,
    });
  };

  if (Array.isArray(items)) {
    for (const item of items) tryAdd(item);
  }
  if (result.length === 0 && fallbackOwner) {
    tryAdd(fallbackOwner);
  }
  return result;
}

/**
 * Maps SQL row columns (PascalCase or camelCase) into the canonical camelCase trace contract
 * used by SO, Trip, Booking, and Warehouse Queue API responses.
 */
function extractTraceFields(row, { isTrip = false } = {}) {
  if (!row || typeof row !== 'object') {
    return {
      salesUserId: null,
      salesName: null,
      salesEmpCode: null,
      enteredByUserId: null,
      createdByUserId: null,
      createdByName: null,
      createdByActorUserId: null,
      createdByActorName: null,
      createdAt: null,
      updatedByUserId: null,
      updatedByName: null,
      updatedByActorUserId: null,
      updatedByActorName: null,
      updatedAt: null,
    };
  }

  const salesUserId = positiveInt(row.SalesUserId ?? row.salesUserId);
  const salesName = cleanStr(row.SalesName ?? row.salesName);
  const salesEmpCode = cleanStr(row.SalesEmpCode ?? row.salesEmpCode);

  const enteredByUserId = isTrip
    ? null
    : positiveInt(row.EnteredByUserId ?? row.enteredByUserId);

  const createdByUserId = isTrip
    ? positiveInt(row.CreatedBy ?? row.createdBy ?? row.CreatedByUserId ?? row.createdByUserId)
    : positiveInt(row.EnteredByUserId ?? row.enteredByUserId ?? row.CreatedByUserId ?? row.createdByUserId);

  const createdByName = cleanStr(row.CreatedByName ?? row.createdByName);

  const rawCreatedActorId = isTrip
    ? (row.CreatedActorUserId ?? row.createdActorUserId ?? row.CreatedByActorUserId ?? row.createdByActorUserId)
    : (row.EnteredActorUserId ?? row.enteredActorUserId ?? row.CreatedByActorUserId ?? row.createdByActorUserId ?? row.CreatedActorUserId ?? row.createdActorUserId);
  const createdByActorUserId = resolveActorIfDifferent(createdByUserId, rawCreatedActorId);
  const createdByActorName = createdByActorUserId
    ? cleanStr(row.CreatedByActorName ?? row.createdByActorName)
    : null;

  let createdAt = null;
  if (isTrip) {
    const utcVal = row.CreatedAtUtc ?? row.createdAtUtc;
    if (utcVal != null && utcVal !== '') {
      createdAt = toUtcIso(utcVal);
    } else {
      createdAt = normalizeLocalBangkokTimestampToUtcIso(row.CreatedAt ?? row.createdAt);
    }
  } else {
    createdAt = toUtcIso(row.CreatedAt ?? row.createdAt);
  }

  const updatedByUserId = positiveInt(
    row.UpdatedBy ?? row.updatedBy ?? row.UpdatedByUserId ?? row.updatedByUserId
  );
  const updatedByName = cleanStr(row.UpdatedByName ?? row.updatedByName);
  const rawUpdatedActorId =
    row.UpdatedActorUserId ?? row.updatedActorUserId ?? row.UpdatedByActorUserId ?? row.updatedByActorUserId;
  const updatedByActorUserId = resolveActorIfDifferent(updatedByUserId, rawUpdatedActorId);
  const updatedByActorName = updatedByActorUserId
    ? cleanStr(row.UpdatedByActorName ?? row.updatedByActorName)
    : null;
  const updatedAt = toUtcIso(row.UpdatedAt ?? row.updatedAt);

  const hasAttribution =
    'CustomerPrimaryEmpId' in row ||
    'customerPrimaryEmpId' in row ||
    'CustomerPrimarySalesUserId' in row ||
    'customerPrimarySalesUserId' in row ||
    'CustomerPrimarySalesName' in row ||
    'customerPrimarySalesName' in row ||
    'ResolvedEmpId' in row ||
    'resolvedEmpId' in row ||
    'EmpIdSource' in row ||
    'empIdSource' in row;

  const attributionFields = hasAttribution
    ? {
        customerPrimaryEmpId: positiveInt(row.CustomerPrimaryEmpId ?? row.customerPrimaryEmpId),
        customerPrimarySalesUserId: positiveInt(row.CustomerPrimarySalesUserId ?? row.customerPrimarySalesUserId),
        customerPrimarySalesName: cleanStr(row.CustomerPrimarySalesName ?? row.customerPrimarySalesName),
        resolvedEmpId: positiveInt(row.ResolvedEmpId ?? row.resolvedEmpId),
        empIdSource: cleanStr(row.EmpIdSource ?? row.empIdSource),
      }
    : {};

  return {
    salesUserId,
    salesName,
    salesEmpCode,
    enteredByUserId,
    createdByUserId,
    createdByName,
    createdByActorUserId,
    createdByActorName,
    createdAt,
    updatedByUserId,
    updatedByName,
    updatedByActorUserId,
    updatedByActorName,
    updatedAt,
    ...attributionFields,
  };
}

module.exports = {
  resolveActorIfDifferent,
  resolveTraceStamp,
  normalizeLocalBangkokTimestampToUtcIso,
  dedupeSaleOwners,
  extractTraceFields,
};
