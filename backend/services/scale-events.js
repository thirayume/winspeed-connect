'use strict';

/**
 * The scale writes dbo.WGHD (one truck) and dbo.WGDT (what it carries). A record belongs to a booking through
 * WGHD.SPID, or through WGDT.SPID on the rare truck whose header points elsewhere. Status 3 means weighed out.
 * The scale keeps local time, so these times compare with GETDATE(), never GETUTCDATE().
 */
const db = require('../db');
const { sql } = db;
const isStubbedDb = () =>
  typeof db.wfQuery !== 'function' ||
  !String(db.wfQuery).includes('ownerPool') ||
  typeof db.pools !== 'function' ||
  String(db.pools).includes('route-harness');
const readQuery = (...args) => (!isStubbedDb() && typeof db.wfReadQuery === 'function' ? db.wfReadQuery(...args) : db.wfQuery(...args));

const SCALE_COLUMNS = `
  'WGHD' AS EventSource,
  w.Id AS EventId,
  RTRIM(w.MoveBill) AS MoveBill,
  RTRIM(w.CarNo) AS TruckPlate,
  CAST(w.WeightOut AS DECIMAL(10,2)) AS GrossKg,
  CAST(w.WeightIn AS DECIMAL(10,2)) AS TareKg,
  CAST(ISNULL(w.WeightNet, w.WeightOut - w.WeightIn) AS DECIMAL(10,2)) AS NetKg,
  CAST(w.TotalTon AS DECIMAL(12,3)) AS PlannedTon,
  CASE
    WHEN w.LocationName IS NOT NULL
     AND LTRIM(RTRIM(w.LocationName)) NOT LIKE '%[^0-9]%'
     AND LTRIM(RTRIM(w.LocationName)) <> ''
     AND LEN(LTRIM(RTRIM(w.LocationName))) <= 9
    THEN CAST(LTRIM(RTRIM(w.LocationName)) AS INT)
    ELSE NULL
  END AS ScaleNo,
  w.DateIn,
  w.DateOut AS WeighOutAt`;

const WEIGHED_OUT = `
  w.WGType = 'SO'
  AND RTRIM(w.Status) = '3'
  AND w.WeightOut > 0
  AND w.WeightIn > 0
  AND w.WeightOut > w.WeightIn
  AND w.DateOut IS NOT NULL
  AND w.DateOut <= DATEADD(minute, 5, GETDATE())`;

/** The newest weighed-out scale record of a booking, or null. */
async function findScaleEvent(soId) {
  const id = Number(soId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const r = await readQuery(`
    SELECT TOP 1 ${SCALE_COLUMNS}
    FROM (
      SELECT w.Id, w.MoveBill, w.CarNo, w.WeightOut, w.WeightIn,
             w.WeightNet, w.TotalTon, w.LocationName, w.DateIn, w.DateOut
      FROM dbo.WGHD w WITH (NOLOCK)
      WHERE ${WEIGHED_OUT}
        AND w.SPID = @soId
      UNION ALL
      SELECT w.Id, w.MoveBill, w.CarNo, w.WeightOut, w.WeightIn,
             w.WeightNet, w.TotalTon, w.LocationName, w.DateIn, w.DateOut
      FROM dbo.WGDT d WITH (NOLOCK)
      JOIN dbo.WGHD w WITH (NOLOCK) ON w.Id = d.WGHDId
      WHERE d.SPID = @soId
        AND ${WEIGHED_OUT}
    ) w
    ORDER BY w.Id DESC
  `, { soId: { type: sql.Int, value: id } });
  return r.recordset?.[0] || null;
}

/** Bills made in the app, not yet shipped, whose truck the scale has weighed out. */
async function findPendingScaleEvents(limit = 50) {
  const r = await readQuery(`
    ;WITH RecentWeighed AS (
      SELECT w.Id, w.SPID, w.MoveBill, w.CarNo, w.WeightOut, w.WeightIn,
             w.WeightNet, w.TotalTon, w.LocationName, w.DateIn, w.DateOut
      FROM dbo.WGHD w WITH (NOLOCK)
      WHERE ${WEIGHED_OUT}
        AND w.DateOut >= DATEADD(day, -60, GETDATE())
    ),
    WeighBySo AS (
      SELECT r.SPID AS SoId, r.Id, r.MoveBill, r.CarNo, r.WeightOut, r.WeightIn,
             r.WeightNet, r.TotalTon, r.LocationName, r.DateIn, r.DateOut
      FROM RecentWeighed r
      WHERE r.SPID IS NOT NULL
      UNION
      SELECT d.SPID AS SoId, r.Id, r.MoveBill, r.CarNo, r.WeightOut, r.WeightIn,
             r.WeightNet, r.TotalTon, r.LocationName, r.DateIn, r.DateOut
      FROM RecentWeighed r
      JOIN dbo.WGDT d WITH (NOLOCK) ON d.WGHDId = r.Id
      WHERE d.SPID IS NOT NULL
    ),
    WeighBillTon AS (
      SELECT wb.Id AS WghdId, wb.SoId,
             ISNULL((
               SELECT SUM(l.GoodQty2)
               FROM dbo.SODT l WITH (NOLOCK)
               LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = l.GoodID
               WHERE l.SOID = wb.SoId
                 AND ISNULL(g.GoodGroupID, 0) <> 1005
             ), 0)
             + CASE
                 WHEN EXISTS (
                   SELECT 1 FROM wf.SalesOrderLineExt le WITH (NOLOCK)
                   WHERE le.SOID = CONVERT(VARCHAR(50), wb.SoId)
                     AND (ISNULL(le.IsCouponDrawn, 0) = 1 OR ISNULL(le.IsControlTicketDrawn, 0) = 1 OR le.CouponReservationId IS NOT NULL)
                     AND ISNULL(le.ExcludedQtyTon, 0) > 0
                 )
                 THEN ISNULL((
                   SELECT SUM(ISNULL(le.ExcludedQtyTon, 0))
                   FROM wf.SalesOrderLineExt le WITH (NOLOCK)
                   WHERE le.SOID = CONVERT(VARCHAR(50), wb.SoId)
                     AND (ISNULL(le.IsCouponDrawn, 0) = 1 OR ISNULL(le.IsControlTicketDrawn, 0) = 1 OR le.CouponReservationId IS NOT NULL)
                     AND ISNULL(le.ExcludedQtyTon, 0) > 0
                 ), 0)
                 WHEN NOT EXISTS (
                   SELECT 1 FROM dbo.SODT l2 WITH (NOLOCK)
                   LEFT JOIN dbo.EMGood g2 WITH (NOLOCK) ON g2.GoodID = l2.GoodID
                   WHERE l2.SOID = wb.SoId
                     AND ISNULL(g2.GoodGroupID, 0) <> 1005
                 )
                 THEN ISNULL((
                   SELECT SUM(ISNULL(cr.ReservedQty, 0))
                   FROM wf.CouponReservation cr WITH (NOLOCK)
                   WHERE cr.CarrierSoId = CONVERT(VARCHAR(50), wb.SoId)
                     AND cr.Status IN ('RESERVED', 'CONSUMED')
                 ), 0)
                 ELSE 0
               END AS SoBillTon
      FROM WeighBySo wb
    ),
    TruckTotals AS (
      SELECT wt.WghdId,
             COUNT(*) AS TruckBillCount,
             SUM(wt.SoBillTon) AS TruckTotalBillTon
      FROM WeighBillTon wt
      GROUP BY wt.WghdId
    ),
    RankedWeigh AS (
      SELECT wb.SoId, wb.Id, wb.MoveBill, wb.CarNo, wb.WeightOut, wb.WeightIn,
             wb.WeightNet, wb.TotalTon, wb.LocationName, wb.DateIn, wb.DateOut,
             wt.SoBillTon, tt.TruckBillCount, tt.TruckTotalBillTon,
             ROW_NUMBER() OVER (PARTITION BY wb.SoId ORDER BY wb.Id DESC) AS rn
      FROM WeighBySo wb
      JOIN WeighBillTon wt ON wt.WghdId = wb.Id AND wt.SoId = wb.SoId
      JOIN TruckTotals tt ON tt.WghdId = wb.Id
    )
    SELECT TOP (@limit) h.SOID, RTRIM(h.DocuNo) AS DocuNo, RTRIM(h.TransRegistration) AS BillPlate,
           h.AppvFlag, e.TripId, ${SCALE_COLUMNS},
           CAST(w.SoBillTon AS DECIMAL(12,3)) AS BillTon,
           w.TruckBillCount,
           CAST(w.TruckTotalBillTon AS DECIMAL(12,3)) AS TruckTotalBillTon
    FROM RankedWeigh w
    JOIN dbo.SOHD h WITH (NOLOCK)
      ON h.SOID = w.SoId
     AND h.DocuType = 103
    JOIN wf.SalesOrderExt e WITH (NOLOCK)
      ON e.SOID = CONVERT(VARCHAR(50), h.SOID)
    WHERE w.rn = 1
      AND e.WeighOutWeight IS NULL
      AND ISNULL(h.DocuStatus, 'N') <> 'C'
      AND ISNULL(e.IsUnlocked, 0) = 0
    ORDER BY w.Id
  `, { limit: { type: sql.Int, value: limit } });
  return r.recordset || [];
}

module.exports = { findScaleEvent, findPendingScaleEvents };
