'use strict';

const { sql, wfQuery } = require('../db');
const { isPlaceholderPlate, stripCutTicketSuffix } = require('./plate-utils');

function normalizePlateKey(plate) {
  const raw = String(plate || '').trim();
  if (isPlaceholderPlate(raw)) return '';
  const cleaned = stripCutTicketSuffix(raw);
  if (isPlaceholderPlate(cleaned)) return '';
  return cleaned.replace(/\s+/g, '').toUpperCase().slice(0, 50);
}

function mapProfileRow(row) {
  if (!row) return null;
  const maxMain = Number(row.MaxWeightMain || 0);
  const maxTrailer = Number(row.MaxWeightTrailer || 0);
  return {
    plateKey: row.PlateKey,
    truckPlate: row.TruckPlate,
    truckTypeId: row.TruckTypeId,
    truckTypeName: row.TruckTypeName || null,
    maxWeightMain: maxMain,
    maxWeightTrailer: maxTrailer,
    maxWeightTotal: Number((maxMain + maxTrailer).toFixed(3)),
    isTrailerTruck: maxTrailer > 0,
    warehouseVerifiedAt: row.WarehouseVerifiedAt || null,
    warehouseVerifiedBy: row.WarehouseVerifiedBy ?? null,
    updatedAt: row.UpdatedAt || null,
  };
}

async function hasWarehouseVerifiedCols(qFn = wfQuery) {
  try {
    const r = await qFn(`SELECT COL_LENGTH('wf.TruckPlateProfile', 'WarehouseVerifiedAt') AS colLen`);
    return Number(r?.recordset?.[0]?.colLen || 0) > 0;
  } catch {
    return false;
  }
}

async function listTruckPlateProfiles(qFn = wfQuery) {
  try {
    const hasTable = (await qFn(`SELECT OBJECT_ID('wf.TruckPlateProfile', 'U') AS oid`)).recordset?.[0]?.oid;
    if (!hasTable) return [];
    const hasVerified = await hasWarehouseVerifiedCols(qFn);
    const verifiedCols = hasVerified ? ', p.WarehouseVerifiedAt, p.WarehouseVerifiedBy' : '';
    const r = await qFn(`
      SELECT p.PlateKey, p.TruckPlate, p.TruckTypeId, p.UpdatedAt${verifiedCols},
             t.Name AS TruckTypeName, t.MaxWeightMain, t.MaxWeightTrailer
      FROM wf.TruckPlateProfile p WITH (NOLOCK)
      JOIN wf.TruckType t WITH (NOLOCK) ON t.Id = p.TruckTypeId AND t.IsActive = 1
      ORDER BY p.UpdatedAt DESC, p.PlateKey
    `);
    return (r.recordset || []).map(mapProfileRow);
  } catch {
    return [];
  }
}

async function findTruckPlateProfile(truckPlate, qFn = wfQuery) {
  const plateKey = normalizePlateKey(truckPlate);
  if (!plateKey) return null;
  try {
    const hasTable = (await qFn(`SELECT OBJECT_ID('wf.TruckPlateProfile', 'U') AS oid`)).recordset?.[0]?.oid;
    if (!hasTable) return null;
    const hasVerified = await hasWarehouseVerifiedCols(qFn);
    const verifiedCols = hasVerified ? ', p.WarehouseVerifiedAt, p.WarehouseVerifiedBy' : '';
    const r = await qFn(`
      SELECT TOP 1 p.PlateKey, p.TruckPlate, p.TruckTypeId, p.UpdatedAt${verifiedCols},
             t.Name AS TruckTypeName, t.MaxWeightMain, t.MaxWeightTrailer
      FROM wf.TruckPlateProfile p WITH (NOLOCK)
      JOIN wf.TruckType t WITH (NOLOCK) ON t.Id = p.TruckTypeId AND t.IsActive = 1
      WHERE p.PlateKey = @plateKey
    `, { plateKey: { type: sql.NVarChar(50), value: plateKey } });
    return mapProfileRow(r.recordset?.[0]);
  } catch {
    return null;
  }
}

async function findTruckPlateProfilesByPlates(plates, qFn = wfQuery) {
  const result = new Map();
  const keys = Array.from(new Set(
    (Array.isArray(plates) ? plates : [])
      .map(normalizePlateKey)
      .filter(Boolean),
  ));
  if (keys.length === 0) return result;
  try {
    const hasTable = (await qFn(`SELECT OBJECT_ID('wf.TruckPlateProfile', 'U') AS oid`)).recordset?.[0]?.oid;
    if (!hasTable) return result;
    const hasVerified = await hasWarehouseVerifiedCols(qFn);
    const verifiedCols = hasVerified ? ', p.WarehouseVerifiedAt, p.WarehouseVerifiedBy' : '';
    const params = {};
    const placeholders = keys.map((k, idx) => {
      const name = `pk${idx}`;
      params[name] = { type: sql.NVarChar(50), value: k };
      return `@${name}`;
    });
    const r = await qFn(`
      SELECT p.PlateKey, p.TruckPlate, p.TruckTypeId, p.UpdatedAt${verifiedCols},
             t.Name AS TruckTypeName, t.MaxWeightMain, t.MaxWeightTrailer
      FROM wf.TruckPlateProfile p WITH (NOLOCK)
      JOIN wf.TruckType t WITH (NOLOCK) ON t.Id = p.TruckTypeId AND t.IsActive = 1
      WHERE p.PlateKey IN (${placeholders.join(', ')})
    `, params);
    for (const row of r.recordset || []) {
      const mapped = mapProfileRow(row);
      if (mapped?.plateKey) result.set(mapped.plateKey, mapped);
    }
    return result;
  } catch {
    return result;
  }
}

async function upsertTruckPlateProfile(
  { truckPlate, truckTypeId, userId = null, warehouseVerified = false },
  qFn = wfQuery,
) {
  const plateDisplay = String(truckPlate || '').trim().slice(0, 50);
  const plateKey = normalizePlateKey(plateDisplay);
  if (!plateKey) {
    throw Object.assign(new Error('กรุณาระบุทะเบียนรถที่ถูกต้อง'), { status: 400 });
  }
  const typeIdStr = String(truckTypeId || '').trim();
  if (!typeIdStr) {
    throw Object.assign(new Error('กรุณาเลือกชนิดรถ'), { status: 400 });
  }

  const tt = (await qFn(
    `SELECT Id, Name, MaxWeightMain, MaxWeightTrailer FROM wf.TruckType WITH (NOLOCK) WHERE Id = @id AND IsActive = 1`,
    { id: { type: sql.NVarChar(50), value: typeIdStr } },
  )).recordset?.[0];
  if (!tt) {
    throw Object.assign(new Error('ไม่พบชนิดรถที่เลือกหรือถูกปิดใช้งานแล้ว'), { status: 404 });
  }

  const nowIso = new Date().toISOString();
  const numericUserId = userId != null ? Number(userId) : null;
  let verifiedAtOut = warehouseVerified ? nowIso : null;
  let verifiedByOut = warehouseVerified ? numericUserId : null;

  const hasTable = (await qFn(`SELECT OBJECT_ID('wf.TruckPlateProfile', 'U') AS oid`)).recordset?.[0]?.oid;
  if (hasTable) {
    const hasVerified = await hasWarehouseVerifiedCols(qFn);
    const params = {
      plateKey: { type: sql.NVarChar(50), value: plateKey },
      truckPlate: { type: sql.NVarChar(50), value: plateDisplay },
      truckTypeId: { type: sql.NVarChar(50), value: tt.Id },
      userId: { type: sql.Int, value: numericUserId },
    };

    if (hasVerified && warehouseVerified) {
      await qFn(`
        IF EXISTS (SELECT 1 FROM wf.TruckPlateProfile WITH (UPDLOCK, HOLDLOCK) WHERE PlateKey = @plateKey)
        BEGIN
          UPDATE wf.TruckPlateProfile
          SET TruckPlate = @truckPlate,
              TruckTypeId = @truckTypeId,
              UpdatedBy = @userId,
              UpdatedAt = GETUTCDATE(),
              WarehouseVerifiedAt = GETUTCDATE(),
              WarehouseVerifiedBy = @userId
          WHERE PlateKey = @plateKey;
        END
        ELSE
        BEGIN
          INSERT INTO wf.TruckPlateProfile (PlateKey, TruckPlate, TruckTypeId, UpdatedBy, UpdatedAt, WarehouseVerifiedAt, WarehouseVerifiedBy)
          VALUES (@plateKey, @truckPlate, @truckTypeId, @userId, GETUTCDATE(), GETUTCDATE(), @userId);
        END
      `, params);
    } else if (hasVerified) {
      await qFn(`
        IF EXISTS (SELECT 1 FROM wf.TruckPlateProfile WITH (UPDLOCK, HOLDLOCK) WHERE PlateKey = @plateKey)
        BEGIN
          UPDATE wf.TruckPlateProfile
          SET TruckPlate = @truckPlate,
              WarehouseVerifiedAt = CASE WHEN ISNULL(TruckTypeId, N'') <> @truckTypeId THEN NULL ELSE WarehouseVerifiedAt END,
              WarehouseVerifiedBy = CASE WHEN ISNULL(TruckTypeId, N'') <> @truckTypeId THEN NULL ELSE WarehouseVerifiedBy END,
              TruckTypeId = @truckTypeId,
              UpdatedBy = @userId,
              UpdatedAt = GETUTCDATE()
          WHERE PlateKey = @plateKey;
        END
        ELSE
        BEGIN
          INSERT INTO wf.TruckPlateProfile (PlateKey, TruckPlate, TruckTypeId, UpdatedBy, UpdatedAt, WarehouseVerifiedAt, WarehouseVerifiedBy)
          VALUES (@plateKey, @truckPlate, @truckTypeId, @userId, GETUTCDATE(), NULL, NULL);
        END
      `, params);
      try {
        const saved = (await qFn(
          `SELECT TOP 1 WarehouseVerifiedAt, WarehouseVerifiedBy FROM wf.TruckPlateProfile WITH (NOLOCK) WHERE PlateKey = @plateKey`,
          { plateKey: { type: sql.NVarChar(50), value: plateKey } },
        )).recordset?.[0];
        if (saved) {
          verifiedAtOut = saved.WarehouseVerifiedAt || null;
          verifiedByOut = saved.WarehouseVerifiedBy ?? null;
        }
      } catch {
        // Ignore readback error in offline stubs
      }
    } else {
      await qFn(`
        IF EXISTS (SELECT 1 FROM wf.TruckPlateProfile WITH (UPDLOCK, HOLDLOCK) WHERE PlateKey = @plateKey)
        BEGIN
          UPDATE wf.TruckPlateProfile
          SET TruckPlate = @truckPlate,
              TruckTypeId = @truckTypeId,
              UpdatedBy = @userId,
              UpdatedAt = GETUTCDATE()
          WHERE PlateKey = @plateKey;
        END
        ELSE
        BEGIN
          INSERT INTO wf.TruckPlateProfile (PlateKey, TruckPlate, TruckTypeId, UpdatedBy, UpdatedAt)
          VALUES (@plateKey, @truckPlate, @truckTypeId, @userId, GETUTCDATE());
        END
      `, params);
    }
  }

  return mapProfileRow({
    PlateKey: plateKey,
    TruckPlate: plateDisplay,
    TruckTypeId: tt.Id,
    TruckTypeName: tt.Name,
    MaxWeightMain: tt.MaxWeightMain,
    MaxWeightTrailer: tt.MaxWeightTrailer,
    WarehouseVerifiedAt: verifiedAtOut,
    WarehouseVerifiedBy: verifiedByOut,
    UpdatedAt: nowIso,
  });
}

module.exports = {
  normalizePlateKey,
  listTruckPlateProfiles,
  findTruckPlateProfile,
  findTruckPlateProfilesByPlates,
  upsertTruckPlateProfile,
};
