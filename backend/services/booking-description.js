'use strict';

const { sql } = require('../db');

/**
 * Refresh dbo.SOHDRemark for a confirmed 103 or draft-reserved 103 using
 * .query('EXEC ...') so both mssql pools/transactions and .query()-only test mocks work cleanly.
 */
async function refreshBookingDescription(txOrPool, soid, draftId = null) {
  if (!txOrPool || soid == null || String(soid).trim() === '') return false;
  const soidStr = String(soid).trim();
  const parsedDraftId = draftId != null && Number.isInteger(Number(draftId)) && Number(draftId) > 0
    ? Number(draftId)
    : null;

  await txOrPool.request()
    .input('soid', sql.VarChar(50), soidStr)
    .input('draftId', sql.Int, parsedDraftId)
    .query('EXEC wf.usp_WriteBookingDescription @soid, @draftId');

  return true;
}

/**
 * Refresh dbo.SOHDRemark for all unlocked confirmed 103s (no 104 issued, not cancelled)
 * and reserved drafts (ReservedSOID IS NOT NULL AND Status NOT IN ('CANCELLED', 'DELETED'))
 * belonging to tripId. SQL Server 2008 R2 compat 80 (no TRY_CAST).
 */
async function refreshUnlockedTripDescriptions(txOrPool, tripId, options = {}) {
  const tid = Number(tripId);
  if (!txOrPool || !Number.isInteger(tid) || tid <= 0) {
    return { refreshed: [] };
  }

  const skipDraftIds = options.skipDraftIds instanceof Set
    ? options.skipDraftIds
    : new Set(Array.isArray(options.skipDraftIds) ? options.skipDraftIds.map(Number) : []);

  const confirmedRes = await txOrPool.request()
    .input('tripId', sql.Int, tid)
    .query(`
      SELECT e.SOID
      FROM wf.SalesOrderExt e WITH (NOLOCK)
      JOIN dbo.SOHD h WITH (NOLOCK) ON CONVERT(VARCHAR(50), h.SOID) = e.SOID
      WHERE e.TripId = @tripId
        AND ISNULL(e.IsDeleted, 0) = 0
        AND h.DocuType = 103
        AND ISNULL(h.DocuStatus, 'N') <> 'C'
        AND NOT EXISTS (
          SELECT 1
          FROM dbo.SOHD s104 WITH (NOLOCK)
          WHERE s104.DocuType = 104
            AND ISNULL(s104.DocuStatus, '') <> 'C'
            AND s104.CustID = h.CustID
            AND s104.BrchID = h.BrchID
            AND s104.RefNo = COALESCE(NULLIF(RTRIM(h.AppvDocuNo), ''), h.DocuNo)
        )
      ORDER BY e.SOID
    `);

  const draftRes = await txOrPool.request()
    .input('tripId', sql.Int, tid)
    .query(`
      SELECT Id AS DraftId, ReservedSOID
      FROM wf.SalesOrder WITH (NOLOCK)
      WHERE TripId = @tripId
        AND ReservedSOID IS NOT NULL
        AND Status NOT IN ('CANCELLED', 'DELETED')
      ORDER BY Id
    `);

  const refreshed = [];
  const seenSoids = new Set();

  for (const row of (confirmedRes?.recordset || [])) {
    const soidStr = row?.SOID != null ? String(row.SOID).trim() : '';
    if (!soidStr || seenSoids.has(soidStr)) continue;
    seenSoids.add(soidStr);
    await refreshBookingDescription(txOrPool, soidStr, null);
    refreshed.push({ soid: soidStr, draftId: null });
  }

  for (const row of (draftRes?.recordset || [])) {
    const draftId = row?.DraftId != null ? Number(row.DraftId) : null;
    const reservedSoid = row?.ReservedSOID != null ? String(row.ReservedSOID).trim() : '';
    if (!reservedSoid || !draftId || skipDraftIds.has(draftId) || seenSoids.has(reservedSoid)) continue;
    seenSoids.add(reservedSoid);
    await refreshBookingDescription(txOrPool, reservedSoid, draftId);
    refreshed.push({ soid: reservedSoid, draftId });
  }

  return { refreshed };
}

module.exports = {
  refreshBookingDescription,
  refreshUnlockedTripDescriptions,
};
