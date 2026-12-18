'use strict';

const { isControlTicketPlate } = require('./plate-utils');

const PLACEHOLDER_PLATES = new Set([
  'ยังไม่ระบุรถ',
  'ไม่ระบุทะเบียนรถ',
  'ตั๋วคุม',
  'ไม่ต้องระบุรถ',
]);

const WGHD_STATUS_TEXT = Object.freeze({
  1: 'รอเข้าชั่ง',
  2: 'ชั่งเข้าแล้ว',
  3: 'ชั่งออกแล้ว',
});

function wghdStatusBySoSql(dateParam = '@globalStartDate') {
  return `(
    SELECT SPID, MAX(IsOut) AS IsOut, MAX(IsIn) AS IsIn
    FROM (
      SELECT w.SPID,
             CASE WHEN w.Status = '3' THEN 1 ELSE 0 END AS IsOut,
             CASE WHEN w.Status = '2' THEN 1 ELSE 0 END AS IsIn
      FROM dbo.WGHD w WITH (NOLOCK)
      WHERE w.WGType = 'SO' AND w.DateReg >= ${dateParam} AND w.SPID IS NOT NULL
      UNION ALL
      SELECT wd.SPID,
             CASE WHEN w.Status = '3' THEN 1 ELSE 0 END AS IsOut,
             CASE WHEN w.Status = '2' THEN 1 ELSE 0 END AS IsIn
      FROM dbo.WGDT wd WITH (NOLOCK)
      JOIN dbo.WGHD w WITH (NOLOCK) ON w.Id = wd.WGHDId
      WHERE w.WGType = 'SO' AND w.DateReg >= ${dateParam} AND wd.SPID IS NOT NULL
    ) wg_u
    GROUP BY SPID
  )`;
}

function isRealPlate(value) {
  const s = String(value == null ? '' : value).trim();
  return Boolean(s && !PLACEHOLDER_PLATES.has(s) && !isControlTicketPlate(s));
}

function isControlTicket(order) {
  const prefix = String(order?.soPrefix || '').trim().toUpperCase();
  const plate = String(order?.truckPlate || '').trim();
  return Boolean(prefix === 'AI' || isControlTicketPlate(plate) || order?.isControlTicket || order?.isPromoZeroControlTicket);
}

/**
 * Enrich native WinSpeed 103/104 orders/cards (read-only) with:
 *  1) Booking (103) TransRegistration & Trip TransRegistration when the 104 copy lost it
 *  2) Actual scale (dbo.WGHD) status & plate linked strictly through the 103 booking SOID
 *
 * SQL Server 2008 R2 compatible. Fails gracefully when WGHD/BookingLinks is unavailable in tests.
 */
async function enrichNativeOrdersWithBookingPlateAndWghd(
  orders,
  { query, sql, dataWindow, allowWghdPlateFallback = false } = {}
) {
  const rows = Array.isArray(orders) ? orders : [];
  if (!rows.length || typeof query !== 'function' || !sql || !dataWindow?.businessDate) {
    return rows;
  }

  const seen = new Set();
  const requested = [];
  for (const order of rows) {
    if (!order || !order.importedDocuNo) continue;
    const soid = Number(order.id);
    const docuType = Number(order.docuType);
    if (!Number.isSafeInteger(soid) || soid <= 0 || (docuType !== 103 && docuType !== 104)) continue;
    const key = `${soid}:${docuType}`;
    if (seen.has(key)) continue;
    seen.add(key);
    requested.push({ soid, docuType });
  }

  const chunkSize = 100;
  const grouped = new Map();

  for (let start = 0; start < requested.length; start += chunkSize) {
    const chunk = requested.slice(start, start + chunkSize);
    const valuesSql = chunk
      .map((_, i) => `SELECT @soid${i} AS RequestedSOID, @type${i} AS RequestedDocuType`)
      .join('\nUNION ALL\n');
    const inputs = {
      globalStartDate: { type: sql.Date, value: dataWindow.businessDate },
    };
    chunk.forEach((item, i) => {
      inputs[`soid${i}`] = { type: sql.Int, value: item.soid };
      inputs[`type${i}`] = { type: sql.Int, value: item.docuType };
    });

    const result = await query(`
      WITH Requested AS (${valuesSql}),
      BookingLinks AS (
        SELECT r.RequestedSOID, r.RequestedDocuType, b.SOID AS BookingSOID,
               RTRIM(ISNULL(b.TransRegistration, '')) AS BookingPlate
        FROM Requested r
        JOIN dbo.SOHD b WITH (NOLOCK)
          ON b.SOID = r.RequestedSOID AND b.DocuType = 103
        WHERE r.RequestedDocuType = 103 AND b.DocuDate >= @globalStartDate

        UNION ALL

        SELECT r.RequestedSOID, r.RequestedDocuType, b.SOID AS BookingSOID,
               RTRIM(ISNULL(b.TransRegistration, '')) AS BookingPlate
        FROM Requested r
        JOIN dbo.SOHD d WITH (NOLOCK)
          ON d.SOID = r.RequestedSOID AND d.DocuType = 104
        JOIN dbo.SOHD b WITH (NOLOCK)
          ON b.DocuType = 103
         AND d.RefNo = COALESCE(NULLIF(RTRIM(b.AppvDocuNo), ''), b.DocuNo)
         AND d.CustID = b.CustID AND d.BrchID = b.BrchID
        WHERE r.RequestedDocuType = 104
          AND d.DocuDate >= @globalStartDate AND b.DocuDate >= @globalStartDate
          AND ISNULL(d.DocuStatus, '') <> 'C'
      ),
      WeighLinks AS (
        SELECT l.RequestedSOID, l.RequestedDocuType, l.BookingSOID,
               h.Id AS WeighId, h.Status AS WghdStatus,
               RTRIM(ISNULL(h.CarNo, '')) AS WghdPlate,
               RTRIM(ISNULL(h.MoveBill, '')) AS MoveBill,
               CONVERT(varchar(19), COALESCE(h.DateOut, h.DateIn, h.DateReg), 120) AS WghdLastAt
        FROM BookingLinks l
        JOIN dbo.WGHD h WITH (NOLOCK)
          ON h.WGType = 'SO'
         AND h.SPID = l.BookingSOID
         AND h.DateReg >= @globalStartDate

        UNION ALL

        SELECT l.RequestedSOID, l.RequestedDocuType, l.BookingSOID,
               h.Id AS WeighId, h.Status AS WghdStatus,
               RTRIM(ISNULL(h.CarNo, '')) AS WghdPlate,
               RTRIM(ISNULL(h.MoveBill, '')) AS MoveBill,
               CONVERT(varchar(19), COALESCE(h.DateOut, h.DateIn, h.DateReg), 120) AS WghdLastAt
        FROM BookingLinks l
        JOIN dbo.WGDT wd WITH (NOLOCK)
          ON wd.SPID = l.BookingSOID
        JOIN dbo.WGHD h WITH (NOLOCK)
          ON h.Id = wd.WGHDId
         AND h.WGType = 'SO'
         AND h.DateReg >= @globalStartDate
      )
      SELECT l.RequestedSOID, l.RequestedDocuType, l.BookingSOID, l.BookingPlate,
             w.WeighId, w.WghdStatus, w.WghdPlate, w.MoveBill, w.WghdLastAt
      FROM BookingLinks l
      LEFT JOIN WeighLinks w
        ON w.RequestedSOID = l.RequestedSOID
       AND w.RequestedDocuType = l.RequestedDocuType
       AND w.BookingSOID = l.BookingSOID
      ORDER BY l.RequestedSOID, l.RequestedDocuType, w.WeighId DESC
    `, inputs);

    const recordset = Array.isArray(result) ? result : (result?.recordset || []);
    for (const r of recordset) {
      const key = `${r.RequestedSOID}:${r.RequestedDocuType}`;
      if (!grouped.has(key)) {
        grouped.set(key, {
          bookings: new Set(),
          bookingPlates: new Set(),
          weighIds: new Set(),
          weighRows: [],
        });
      }
      const g = grouped.get(key);
      g.bookings.add(Number(r.BookingSOID));
      if (isRealPlate(r.BookingPlate)) {
        g.bookingPlates.add(String(r.BookingPlate).trim());
      }
      if (r.WeighId != null && !g.weighIds.has(Number(r.WeighId))) {
        g.weighIds.add(Number(r.WeighId));
        g.weighRows.push(r);
      }
    }
  }

  for (const order of rows) {
    if (!order || isControlTicket(order)) continue;

    const key = order.importedDocuNo && order.docuType ? `${Number(order.id)}:${Number(order.docuType)}` : null;
    const g = key ? grouped.get(key) : null;
    const linkStatus = g
      ? (g.bookings.size === 1 ? 'LINKED' : (g.bookings.size > 1 ? 'AMBIGUOUS' : 'UNLINKED'))
      : 'UNLINKED';
    const bookingPlate = linkStatus === 'LINKED' && g.bookingPlates.size === 1
      ? [...g.bookingPlates][0]
      : null;

    let actualPlate = null;
    let wghdSummary = null;
    if (linkStatus === 'LINKED' && g.weighRows.length > 0) {
      const waitingCount = g.weighRows.filter(w => Number(w.WghdStatus) === 1).length;
      const weighedInCount = g.weighRows.filter(w => Number(w.WghdStatus) === 2).length;
      const weighedOutCount = g.weighRows.filter(w => Number(w.WghdStatus) === 3).length;
      const plates = [...new Set(g.weighRows.map(w => String(w.WghdPlate || '').trim()).filter(isRealPlate))];
      actualPlate = plates.length === 1 ? plates[0] : null;
      const latest = g.weighRows[0];
      const resolvedStatus = weighedOutCount > 0
        ? 3
        : weighedInCount > 0
          ? 2
          : waitingCount > 0
            ? 1
            : (Number(latest?.WghdStatus) || null);
      wghdSummary = {
        linkStatus: 'LINKED',
        waitingCount,
        weighedInCount,
        weighedOutCount,
        status: resolvedStatus,
        statusText: resolvedStatus ? (WGHD_STATUS_TEXT[resolvedStatus] || null) : null,
        moveBill: latest?.MoveBill ? String(latest.MoveBill).trim() : null,
        actualPlate,
        lastAt: latest?.WghdLastAt ? String(latest.WghdLastAt).trim() : null,
      };
    }

    if (isRealPlate(order.truckPlate)) {
      order.truckPlate = String(order.truckPlate).trim();
      order.truckPlateSource = 'BILL';
    } else if (isRealPlate(order.tripPlate)) {
      order.truckPlate = String(order.tripPlate).trim();
      order.truckPlateSource = 'TRIP';
    } else if (bookingPlate) {
      order.truckPlate = bookingPlate;
      order.truckPlateSource = 'BOOKING_103';
    } else if (allowWghdPlateFallback && actualPlate) {
      order.truckPlate = actualPlate;
      order.truckPlateSource = 'WGHD';
    }

    if (wghdSummary) {
      order.wghd = wghdSummary;
      order.wghdStatus = wghdSummary.status;
      order.wghdStatusText = wghdSummary.statusText;
      order.wghdMoveBill = wghdSummary.moveBill;
      order.wghdActualPlate = wghdSummary.actualPlate;
      order.wghdLastAt = wghdSummary.lastAt;
    }
  }

  return rows;
}

/**
 * Reconciles document status using WinSpeed document stage + live WGHD scale status (Option 2A):
 *   - WGHD.Status = 3 (ชั่งออกแล้ว) or 116 cut -> SHIPPED
 *   - WGHD.Status = 2 (ชั่งเข้าแล้ว / กำลังโหลด) -> LOADED
 *   - INVOICED (107) stays IMPORTED
 */
function reconcileStatusWithWghd(currentStatus, docStage, wghd) {
  if (!currentStatus || currentStatus === 'DRAFT' || currentStatus === 'CANCELLED') {
    return currentStatus;
  }
  const code = docStage?.code;
  if (code === 'CANCELLED') return 'CANCELLED';
  if (code === 'INVOICED') return 'IMPORTED';
  if (
    code === 'INVOICED_PARTLY' ||
    code === 'CUT_WAITING_INVOICE' ||
    code === 'CUT_PARTLY' ||
    code === 'CUT_DONE'
  ) {
    return 'SHIPPED';
  }

  if (wghd?.linkStatus === 'LINKED') {
    if (Number(wghd.weighedOutCount || 0) > 0) return 'SHIPPED';
    if (Number(wghd.weighedInCount || 0) > 0) return 'LOADED';
  }

  if (
    code === 'BOOKING_ORDERED' ||
    code === 'ORDER_ISSUED' ||
    code === 'TICKET_ISSUED' ||
    code === 'TICKET_CLOSED_WITHOUT_CUT'
  ) {
    return currentStatus === 'LOADED' || currentStatus === 'SHIPPED' ? currentStatus : 'PICKING';
  }
  if (code === 'BOOKING_WAITING_APPROVAL' || code === 'BOOKING_APPROVED') {
    return 'CONFIRMED';
  }
  return currentStatus;
}

module.exports = {
  PLACEHOLDER_PLATES,
  WGHD_STATUS_TEXT,
  isRealPlate,
  wghdStatusBySoSql,
  enrichNativeOrdersWithBookingPlateAndWghd,
  reconcileStatusWithWghd,
};
