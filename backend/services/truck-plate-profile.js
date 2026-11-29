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
    updatedAt: row.UpdatedAt || null,
  };
}

async function listTruckPlateProfiles(qFn = wfQuery) {
  try {
    const hasTable = (await qFn(`SELECT OBJECT_ID('wf.TruckPlateProfile', 'U') AS oid`)).recordset?.[0]?.oid;
    if (!hasTable) return [];
    const r = await qFn(`
      SELECT p.PlateKey, p.TruckPlate, p.TruckTypeId, p.UpdatedAt,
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
    const r = await qFn(`
      SELECT TOP 1 p.PlateKey, p.TruckPlate, p.TruckTypeId, p.UpdatedAt,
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

async function upsertTruckPlateProfile({ truckPlate, truckTypeId, userId = null }, qFn = wfQuery) {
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

  const hasTable = (await qFn(`SELECT OBJECT_ID('wf.TruckPlateProfile', 'U') AS oid`)).recordset?.[0]?.oid;
  if (hasTable) {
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
    `, {
      plateKey: { type: sql.NVarChar(50), value: plateKey },
      truckPlate: { type: sql.NVarChar(50), value: plateDisplay },
      truckTypeId: { type: sql.NVarChar(50), value: tt.Id },
      userId: { type: sql.Int, value: userId != null ? Number(userId) : null },
    });
  }

  return mapProfileRow({
    PlateKey: plateKey,
    TruckPlate: plateDisplay,
    TruckTypeId: tt.Id,
    TruckTypeName: tt.Name,
    MaxWeightMain: tt.MaxWeightMain,
    MaxWeightTrailer: tt.MaxWeightTrailer,
    UpdatedAt: new Date().toISOString(),
  });
}

module.exports = {
  normalizePlateKey,
  listTruckPlateProfiles,
  findTruckPlateProfile,
  upsertTruckPlateProfile,
};
