'use strict';

/**
 * giveaway-ic-sync.js — Reconciled Hybrid WinSpeed IC (703 Issue / 704 Return) Sync
 *
 * Reads promotional giveaway documents (dbo.EMGood.GoodGroupID = 1005) from WinSpeed
 * ICStockHD / ICStockDT (read-only on dbo.*), inserts idempotent ledger rows into
 * wf.GiveawayWithdrawal (Source = 'WINSPEED_IC'), handles cancellations/reversals,
 * and auto-settles matching unlinked SaleApp rows (Source = 'APP') to avoid double
 * deduction.
 *
 * SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* writes.
 */

const { sql, wfQuery, wfTransaction } = require('../db');
const { logChangeEvent } = require('./policy-contract');
const { matchGiveawayItem } = require('./giveaway-matcher');
const { assertPrimaryDatabase: defaultAssertPrimary } = require('./coupon-manual-window-fence');

const POSITION_REGION_MAP = Object.freeze({
  'SALE-NORTH':   { code: '04', name: 'ภาคเหนือ' },
  'SALE-CENTRAL': { code: '02', name: 'ภาคกลาง-ตะวันตก' },
  'SALE-EAST':    { code: '06', name: 'ภาคตะวันออก' },
  'SALE-SOUTH':   { code: '05', name: 'ภาคใต้' },
  'SALE-ISAN-U':  { code: '10', name: 'ภาคอีสานบน' },
  'SALE-ISAN-M':  { code: '11', name: 'ภาคอีสานกลาง' },
  'SALE-ISAN-L':  { code: '12', name: 'ภาคอีสานล่าง' },
  'SALE-PTHEP':   { code: '13', name: 'ภาคปุ๋ยเทพ 1' },
  'PTHEP-HEAD':   { code: '13', name: 'ภาคปุ๋ยเทพ 1' },
  'SALE-GOV':     { code: '15', name: 'โรงงานและหน่วยงานราชการ' },
  'DIR-SALE-GOV': { code: '15', name: 'โรงงานและหน่วยงานราชการ' },
  'COUNTER-SALE': { code: '16', name: 'เคาน์เตอร์เซลล์' },
  'COUNTER-HEAD': { code: '16', name: 'เคาน์เตอร์เซลล์' },
  'SMGR-NCES':    { code: '14', name: 'ภาคปุ๋ยเทพ 2' },
  'PROMO-ISAN-1': { code: '13', name: 'ภาคปุ๋ยเทพ 1' },
});

const DEFAULT_CUTOFF_DATE = '2026-12-03';
const DEFAULT_CALENDAR_CUTOFF_DATE = '2026-11-30';
const CALENDAR_GOOD_CODE = 'PM00015';
const MATCH_WINDOW_DAYS = 3;

function isValidIsoDate(val) {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim());
}

function buddhistYearFromIsoDate(isoDate) {
  const y = Number(String(isoDate || '').slice(0, 4));
  if (!Number.isFinite(y) || y <= 0) {
    const nowY = new Date().getFullYear();
    return nowY < 2500 ? nowY + 543 : nowY;
  }
  return y < 2500 ? y + 543 : y;
}

function monthFromIsoDate(isoDate) {
  const m = Number(String(isoDate || '').slice(5, 7));
  return Number.isInteger(m) && m >= 1 && m <= 12 ? m : (new Date().getMonth() + 1);
}

function txRun(tx, queryText, inputs = {}) {
  const req = tx.request();
  for (const [k, v] of Object.entries(inputs)) {
    req.input(k, v.type, v.value);
  }
  return req.query(queryText);
}

async function readGiveawayIcSyncConfig(queryFn = wfQuery) {
  let enabled = true;
  let cutoffDate = DEFAULT_CUTOFF_DATE;
  let calendarCutoffDate = DEFAULT_CALENDAR_CUTOFF_DATE;
  try {
    const res = await queryFn(`
      SELECT SettingKey, SettingValue
      FROM wf.SystemSetting WITH (NOLOCK)
      WHERE SettingKey IN (
        N'GIVEAWAY_IC_SYNC_ENABLED',
        N'GIVEAWAY_IC_SYNC_CUTOFF_DATE',
        N'GIVEAWAY_IC_SYNC_CALENDAR_CUTOFF_DATE'
      )
    `);
    for (const row of res?.recordset || []) {
      const k = String(row.SettingKey || '').trim();
      const v = String(row.SettingValue ?? '').trim();
      if (k === 'GIVEAWAY_IC_SYNC_ENABLED') enabled = v.toLowerCase() === 'true';
      else if (k === 'GIVEAWAY_IC_SYNC_CUTOFF_DATE' && isValidIsoDate(v)) cutoffDate = v;
      else if (k === 'GIVEAWAY_IC_SYNC_CALENDAR_CUTOFF_DATE' && isValidIsoDate(v)) calendarCutoffDate = v;
    }
  } catch {
    // Use defaults if table unavailable in partial test stubs
  }
  return { enabled, cutoffDate, calendarCutoffDate };
}

async function resolveRegionForEmp(queryFn, { salesUserId, positionCode, periodYear }) {
  if (salesUserId != null) {
    try {
      const budgetReg = (await queryFn(`
        SELECT TOP 1 Region
        FROM wf.GiveawayBudget WITH (NOLOCK)
        WHERE SalesUserId = @su AND PeriodYear = @y AND NULLIF(LTRIM(RTRIM(Region)), '') IS NOT NULL
        ORDER BY Id ASC
      `, {
        su: { type: sql.Int, value: Number(salesUserId) },
        y: { type: sql.Int, value: Number(periodYear) },
      }))?.recordset?.[0];
      if (budgetReg?.Region) return String(budgetReg.Region).trim();
    } catch { /* ignore */ }

    try {
      const uaReg = (await queryFn(`
        SELECT TOP 1 sr.RegionName
        FROM wf.UserSaleArea ua WITH (NOLOCK)
        JOIN wf.SaleRegion sr WITH (NOLOCK) ON sr.RegionCode = ua.RegionCode
        WHERE ua.UserId = @su AND NULLIF(LTRIM(RTRIM(sr.RegionName)), '') IS NOT NULL
        ORDER BY ua.IsPrimary DESC, ua.Id ASC
      `, {
        su: { type: sql.Int, value: Number(salesUserId) },
      }))?.recordset?.[0];
      if (uaReg?.RegionName) return String(uaReg.RegionName).trim();
    } catch { /* ignore */ }
  }

  const posKey = String(positionCode || '').trim().toUpperCase();
  if (posKey && POSITION_REGION_MAP[posKey]) return POSITION_REGION_MAP[posKey].name;
  return 'ส่วนกลาง / อื่นๆ';
}

async function loadMappingBrandItem(queryFn, goodId) {
  if (!goodId) return null;
  try {
    const r = (await queryFn(`
      SELECT TOP 1 Brand, ItemName
      FROM wf.GiveawayItemMapping WITH (NOLOCK)
      WHERE GoodID = @g AND ISNUMERIC(Brand) = 0 AND ItemName NOT IN (N'รถเกษตร', N'ปุ๋ยเทพ')
      ORDER BY Id ASC
    `, { g: { type: sql.VarChar(50), value: String(goodId) } }))?.recordset?.[0];
    return r || null;
  } catch {
    return null;
  }
}

async function syncWinSpeedGiveawayIssues({
  actorUserId = null,
  cutoffDate = null,
  calendarCutoffDate = null,
  force = false,
  deps = {},
} = {}) {
  const effectiveWfQuery = deps.wfQuery || wfQuery;
  const effectiveWfTransaction = deps.wfTransaction || wfTransaction;
  const effectiveAssertPrimary = deps.assertPrimaryDatabase || defaultAssertPrimary;
  const effectiveLogChangeEvent = deps.logChangeEvent || logChangeEvent;

  const cfg = await readGiveawayIcSyncConfig(effectiveWfQuery);
  if (!force && !cfg.enabled) {
    return {
      skipped: true,
      reason: 'DISABLED',
      inserted: 0,
      updated: 0,
      settledApp: 0,
      cancelled: 0,
      skippedRows: 0,
      totalScanned: 0,
      syncedAt: new Date().toISOString(),
    };
  }

  const effCutoff = isValidIsoDate(cutoffDate) ? cutoffDate.trim() : cfg.cutoffDate;
  const effCalCutoff = isValidIsoDate(calendarCutoffDate) ? calendarCutoffDate.trim() : cfg.calendarCutoffDate;
  const uid = actorUserId != null && Number.isSafeInteger(Number(actorUserId)) && Number(actorUserId) > 0
    ? Number(actorUserId)
    : null;

  const rows = (await effectiveWfQuery(`
    SELECT
      h.DocuID,
      h.DocuType,
      RTRIM(h.DocuNo) AS DocuNo,
      CONVERT(VARCHAR(10), h.DocuDate, 120) AS DocuDate,
      ISNULL(LTRIM(RTRIM(h.CancelFlag)), 'N') AS CancelFlag,
      ISNULL(LTRIM(RTRIM(h.DocuStatus)), 'N') AS DocuStatus,
      d.ListNo,
      d.GoodID,
      RTRIM(g.GoodCode) AS GoodCode,
      RTRIM(g.GoodName1) AS GoodName,
      ISNULL(d.GoodStockQty, 0) AS Qty,
      h.SaveEmpID,
      RTRIM(e.EmpCode) AS EmpCode,
      u.Id AS SalesUserId,
      u.PositionCode
    FROM dbo.ICStockHD h WITH (NOLOCK)
    JOIN dbo.ICStockDT d WITH (NOLOCK) ON d.DocuID = h.DocuID
    JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = d.GoodID
    LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = h.SaveEmpID
    LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.EmpId = e.EmpID
    WHERE h.DocuType IN (703, 704)
      AND g.GoodGroupID = 1005
      AND (
        (RTRIM(g.GoodCode) = @calCode AND h.DocuDate >= @calCutoff)
        OR (RTRIM(g.GoodCode) <> @calCode AND h.DocuDate >= @cutoff)
      )
    ORDER BY h.DocuDate ASC, h.DocuID ASC, d.ListNo ASC
  `, {
    calCode: { type: sql.VarChar(50), value: CALENDAR_GOOD_CODE },
    calCutoff: { type: sql.VarChar(10), value: effCalCutoff },
    cutoff: { type: sql.VarChar(10), value: effCutoff },
  }))?.recordset || [];

  const regionCache = new Map();
  const mappingCache = new Map();

  let inserted = 0;
  let updated = 0;
  let settledApp = 0;
  let cancelled = 0;
  let skippedRows = 0;

  for (const row of rows) {
    const docuId = Number(row.DocuID);
    const listNo = Number(row.ListNo);
    const docuType = Number(row.DocuType);
    const docuNo = String(row.DocuNo || '').trim();
    const docuDate = String(row.DocuDate || '').trim();
    const goodIdStr = row.GoodID != null ? String(row.GoodID).trim() : null;
    const goodCode = row.GoodCode ? String(row.GoodCode).trim() : null;
    const goodName = row.GoodName ? String(row.GoodName).trim() : null;
    const empIdStr = row.SaveEmpID != null ? String(row.SaveEmpID).trim() : null;
    const empCode = row.EmpCode ? String(row.EmpCode).trim() : null;
    const salesUserId = row.SalesUserId != null && Number.isInteger(Number(row.SalesUserId))
      ? Number(row.SalesUserId)
      : null;
    const rawQty = Math.abs(Number(row.Qty || 0));
    const isCancelled = String(row.CancelFlag || '').toUpperCase() === 'Y'
      || String(row.DocuStatus || '').toUpperCase() === 'C';

    if (!Number.isInteger(docuId) || docuId <= 0 || !Number.isInteger(listNo) || !goodIdStr || rawQty <= 0) {
      skippedRows++;
      continue;
    }

    const signedQty = docuType === 704 ? -rawQty : rawQty;
    const periodYear = buddhistYearFromIsoDate(docuDate);
    const issueMonth = monthFromIsoDate(docuDate);

    const regCacheKey = `${salesUserId ?? 'NULL'}|${row.PositionCode || ''}|${periodYear}`;
    if (!regionCache.has(regCacheKey)) {
      const resolvedRegion = await resolveRegionForEmp(effectiveWfQuery, {
        salesUserId,
        positionCode: row.PositionCode,
        periodYear,
      });
      regionCache.set(regCacheKey, resolvedRegion);
    }
    const region = regionCache.get(regCacheKey);

    if (!mappingCache.has(goodIdStr)) {
      mappingCache.set(goodIdStr, await loadMappingBrandItem(effectiveWfQuery, goodIdStr));
    }
    const mapInfo = mappingCache.get(goodIdStr);
    const matched = matchGiveawayItem({
      goodId: goodIdStr,
      goodName,
      brand: mapInfo?.Brand || null,
      itemName: mapInfo?.ItemName || null,
    });
    const brand = String(matched.brand || 'ทั่วไป').slice(0, 50);
    const itemName = String(matched.itemName || goodName || goodCode || goodIdStr).slice(0, 100);
    const note = (docuType === 704
      ? `รับคืน WinSpeed (704) ${docuNo}`
      : `ใบเบิก WinSpeed (703) ${docuNo}`).slice(0, 300);

    await effectiveWfTransaction(async (tx) => {
      await effectiveAssertPrimary(tx);

      const existing = (await txRun(tx, `
        SELECT TOP 1 Id, Qty, ReconciledStatus, MatchedWithdrawalId
        FROM wf.GiveawayWithdrawal WITH (UPDLOCK, HOLDLOCK)
        WHERE Source = 'WINSPEED_IC'
          AND WinSpeedDocuId = @docuId
          AND WinSpeedListNo = @listNo
      `, {
        docuId: { type: sql.Int, value: docuId },
        listNo: { type: sql.Int, value: listNo },
      }))?.recordset?.[0] || null;

      // Case 1: Existing row cancelled in WinSpeed
      if (existing && isCancelled) {
        if (existing.ReconciledStatus === 'CANCELLED_IN_WS') {
          skippedRows++;
          return;
        }
        await txRun(tx, `
          UPDATE wf.GiveawayWithdrawal
          SET ReconciledStatus = N'CANCELLED_IN_WS',
              UpdatedAt = GETUTCDATE()
          WHERE Id = @id
        `, { id: { type: sql.Int, value: Number(existing.Id) } });

        if (existing.MatchedWithdrawalId != null) {
          await txRun(tx, `
            UPDATE wf.GiveawayWithdrawal
            SET ReconciledStatus = N'UNMATCHED',
                MatchedWithdrawalId = NULL,
                UpdatedAt = GETUTCDATE()
            WHERE Id = @mid
              AND Source = 'APP'
              AND ReconciledStatus = 'SETTLED'
          `, { mid: { type: sql.Int, value: Number(existing.MatchedWithdrawalId) } });
        }

        await effectiveLogChangeEvent(tx, {
          entityType: 'GIVEAWAY_WITHDRAWAL',
          entityId: String(existing.Id),
          action: 'CANCEL_WINSPEED_IC',
          beforeJson: { reconciledStatus: existing.ReconciledStatus, matchedWithdrawalId: existing.MatchedWithdrawalId },
          afterJson: { reconciledStatus: 'CANCELLED_IN_WS', docuNo, docuType, listNo },
          reasonCode: 'GIVEAWAY_IC_SYNC',
          reasonText: `WinSpeed ${docuNo} cancelled`,
          userId: String(uid || 'SYSTEM'),
        });
        cancelled++;
        return;
      }

      // Case 2: Cancelled before ever synced
      if (!existing && isCancelled) {
        skippedRows++;
        return;
      }

      // Case 3: Existing active row — check qty/status drift
      if (existing) {
        const qtyChanged = Math.abs(Number(existing.Qty) - signedQty) > 0.0001;
        const wasCancelled = existing.ReconciledStatus === 'CANCELLED_IN_WS';
        if (!qtyChanged && !wasCancelled) {
          skippedRows++;
          return;
        }
        const restoredStatus = existing.MatchedWithdrawalId != null ? 'MATCHED_APP' : 'UNMATCHED';
        await txRun(tx, `
          UPDATE wf.GiveawayWithdrawal
          SET Qty = @qty,
              ReconciledStatus = @status,
              UpdatedAt = GETUTCDATE()
          WHERE Id = @id
        `, {
          id: { type: sql.Int, value: Number(existing.Id) },
          qty: { type: sql.Decimal(12, 2), value: signedQty },
          status: { type: sql.NVarChar(20), value: restoredStatus },
        });
        await effectiveLogChangeEvent(tx, {
          entityType: 'GIVEAWAY_WITHDRAWAL',
          entityId: String(existing.Id),
          action: 'UPDATE_WINSPEED_IC',
          beforeJson: { qty: Number(existing.Qty), reconciledStatus: existing.ReconciledStatus },
          afterJson: { qty: signedQty, reconciledStatus: restoredStatus, docuNo, docuType, listNo },
          reasonCode: 'GIVEAWAY_IC_SYNC',
          reasonText: `WinSpeed ${docuNo} updated`,
          userId: String(uid || 'SYSTEM'),
        });
        updated++;
        return;
      }

      // Case 4: Insert new WINSPEED_IC row
      const ins = await txRun(tx, `
        INSERT INTO wf.GiveawayWithdrawal (
          SalesUserId, EmpId, EmpCode, Region, PeriodYear, IssueMonth, IssueDate,
          Brand, ItemName, GoodId, GoodCode, GoodName,
          Qty, Amount, SoId, Note, Source,
          WinSpeedDocuId, WinSpeedDocuNo, WinSpeedDocuType, WinSpeedListNo,
          ReconciledStatus, CreatedAt, UpdatedAt
        )
        VALUES (
          @su, @ei, @ec, @rg, @y, @mo, @idt,
          @br, @it, @gid, @gc, @gn,
          @qy, 0, NULL, @nt, N'WINSPEED_IC',
          @docuId, @docuNo, @docuType, @listNo,
          N'UNMATCHED', GETUTCDATE(), GETUTCDATE()
        );
        SELECT CONVERT(INT, SCOPE_IDENTITY()) AS Id;
      `, {
        su: { type: sql.Int, value: salesUserId },
        ei: { type: sql.NVarChar(20), value: empIdStr },
        ec: { type: sql.NVarChar(20), value: empCode },
        rg: { type: sql.NVarChar(60), value: region },
        y: { type: sql.Int, value: periodYear },
        mo: { type: sql.Int, value: issueMonth },
        idt: { type: sql.VarChar(10), value: docuDate },
        br: { type: sql.NVarChar(50), value: brand },
        it: { type: sql.NVarChar(100), value: itemName },
        gid: { type: sql.VarChar(50), value: goodIdStr },
        gc: { type: sql.NVarChar(50), value: goodCode },
        gn: { type: sql.NVarChar(200), value: goodName },
        qy: { type: sql.Decimal(12, 2), value: signedQty },
        nt: { type: sql.NVarChar(300), value: note },
        docuId: { type: sql.Int, value: docuId },
        docuNo: { type: sql.NVarChar(50), value: docuNo },
        docuType: { type: sql.Int, value: docuType },
        listNo: { type: sql.Int, value: listNo },
      });
      const newWsId = Number(ins?.recordset?.[0]?.Id || 0);
      if (!newWsId) throw new Error('GIVEAWAY_IC_INSERT_ID_MISSING');

      // Reconciled Hybrid auto-settle for DocuType 703 issues against unmatched APP rows
      let matchedAppId = null;
      if (docuType === 703 && (salesUserId != null || empCode)) {
        const appMatch = (await txRun(tx, `
          SELECT TOP 1 w.Id, w.SoId, w.Note
          FROM wf.GiveawayWithdrawal w WITH (UPDLOCK, HOLDLOCK)
          WHERE w.Source = 'APP'
            AND ISNULL(w.ReconciledStatus, 'UNMATCHED') = 'UNMATCHED'
            AND w.Qty = @qty
            AND (
              (@su IS NOT NULL AND w.SalesUserId = @su)
              OR (@ec IS NOT NULL AND UPPER(LTRIM(RTRIM(ISNULL(w.EmpCode, '')))) = UPPER(@ec))
            )
            AND (
              w.GoodId = @gid
              OR EXISTS (
                SELECT 1 FROM wf.GiveawayGoodAlias ga WITH (NOLOCK)
                WHERE ga.OldGoodId = w.GoodId AND ga.NewGoodId = @gid
              )
            )
            AND ABS(DATEDIFF(day, ISNULL(w.IssueDate, CONVERT(DATE, DATEADD(hour, 7, w.CreatedAt))), CONVERT(DATE, @docuDate))) <= @windowDays
          ORDER BY ABS(DATEDIFF(day, ISNULL(w.IssueDate, CONVERT(DATE, DATEADD(hour, 7, w.CreatedAt))), CONVERT(DATE, @docuDate))) ASC,
                   w.Id ASC
        `, {
          qty: { type: sql.Decimal(12, 2), value: rawQty },
          su: { type: sql.Int, value: salesUserId },
          ec: { type: sql.NVarChar(20), value: empCode },
          gid: { type: sql.VarChar(50), value: goodIdStr },
          docuDate: { type: sql.VarChar(10), value: docuDate },
          windowDays: { type: sql.Int, value: MATCH_WINDOW_DAYS },
        }))?.recordset?.[0] || null;

        if (appMatch?.Id) {
          matchedAppId = Number(appMatch.Id);
          await txRun(tx, `
            UPDATE wf.GiveawayWithdrawal
            SET ReconciledStatus = N'SETTLED',
                MatchedWithdrawalId = @wsId,
                UpdatedAt = GETUTCDATE()
            WHERE Id = @appId
          `, {
            wsId: { type: sql.Int, value: newWsId },
            appId: { type: sql.Int, value: matchedAppId },
          });
          await txRun(tx, `
            UPDATE wf.GiveawayWithdrawal
            SET ReconciledStatus = N'MATCHED_APP',
                MatchedWithdrawalId = @appId,
                UpdatedAt = GETUTCDATE()
            WHERE Id = @wsId
          `, {
            appId: { type: sql.Int, value: matchedAppId },
            wsId: { type: sql.Int, value: newWsId },
          });
          settledApp++;
        }
      }

      await effectiveLogChangeEvent(tx, {
        entityType: 'GIVEAWAY_WITHDRAWAL',
        entityId: String(newWsId),
        action: 'SYNC_WINSPEED_IC',
        beforeJson: null,
        afterJson: {
          docuNo,
          docuType,
          listNo,
          docuDate,
          empCode,
          salesUserId,
          region,
          goodCode,
          qty: signedQty,
          matchedAppId,
        },
        reasonCode: 'GIVEAWAY_IC_SYNC',
        reasonText: matchedAppId
          ? `Synced ${docuNo} and settled APP withdrawal #${matchedAppId}`
          : `Synced ${docuNo}`,
        userId: String(uid || 'SYSTEM'),
      });
      inserted++;
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
  }

  return {
    skipped: false,
    inserted,
    updated,
    settledApp,
    cancelled,
    skippedRows,
    totalScanned: rows.length,
    cutoffDate: effCutoff,
    calendarCutoffDate: effCalCutoff,
    syncedAt: new Date().toISOString(),
  };
}

module.exports = {
  POSITION_REGION_MAP,
  DEFAULT_CUTOFF_DATE,
  DEFAULT_CALENDAR_CUTOFF_DATE,
  CALENDAR_GOOD_CODE,
  MATCH_WINDOW_DAYS,
  readGiveawayIcSyncConfig,
  syncWinSpeedGiveawayIssues,
};
