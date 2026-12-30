'use strict';

/**
 * giveaway-ic-sync.js — Reconciled Hybrid WinSpeed IC (703 Issue / 704 Return) Sync
 *
 * Reads promotional giveaway documents (dbo.EMGood.GoodGroupID = 1005) from WinSpeed
 * ICStockHD / ICStockDT (read-only on dbo.*), inserts idempotent ledger rows into
 * wf.GiveawayWithdrawal (Source = 'WINSPEED_IC'), propagates edits (Bug 1 fix),
 * detects deleted ListNo lines on active 703/704 docs (Bug 2 fix), enforces strict
 * over-quota quarantine with manual-review RuleIncident for docs on/after
 * GIVEAWAY_IC_STRICT_EFFECTIVE_DATE, and auto-settles matching SaleApp rows.
 *
 * SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* writes.
 */

const { sql, wfQuery, wfTransaction } = require('../db');
const { logChangeEvent } = require('./policy-contract');
const { matchGiveawayItem } = require('./giveaway-matcher');
const { assertPrimaryDatabase: defaultAssertPrimary } = require('./coupon-manual-window-fence');
const { recordIncidentTx: defaultRecordIncidentTx } = require('./rule-incidents');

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
  'PROMO-STAFF':  { code: '13', name: 'ภาคปุ๋ยเทพ 1' },
});

const DEFAULT_CUTOFF_DATE = '2026-12-03';
const DEFAULT_CALENDAR_CUTOFF_DATE = '2026-11-30';
const DEFAULT_STRICT_EFFECTIVE_DATE = '2026-12-30';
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

function normInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function normStr(val) {
  if (val === null || val === undefined) return '';
  return String(val).trim();
}

function normDate(val) {
  if (!val) return '';
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return '';
    return val.toISOString().slice(0, 10);
  }
  const s = String(val).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : s;
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function txRun(tx, queryText, inputs = {}) {
  const req = tx.request();
  for (const [k, v] of Object.entries(inputs)) {
    req.input(k, v.type, v.value);
  }
  return req.query(queryText);
}

function tryBroadcast(eventName, payload, injectedBroadcast) {
  try {
    if (typeof injectedBroadcast === 'function') {
      injectedBroadcast(eventName, payload);
      return;
    }
    const { broadcast } = require('./socket');
    if (typeof broadcast === 'function') broadcast(eventName, payload);
  } catch { /* socket optional */ }
}

async function detectQuarantineColumns(queryFn) {
  try {
    const res = await queryFn(`
      SELECT CASE WHEN COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantinedQty') IS NULL THEN 0 ELSE 1 END AS HasCol
    `);
    const v = res?.recordset?.[0]?.HasCol;
    if (v !== undefined && v !== null) return Number(v) === 1;
  } catch { /* ignore */ }
  return false;
}

async function acquireGoodLockIfAvailable(tx, goodId, deps = {}) {
  if (!goodId) return;
  const txQuery = (statement, inputs = {}) => txRun(tx, statement, inputs);
  if (typeof deps.acquireGiveawayLocksTx === 'function') {
    await deps.acquireGiveawayLocksTx(txQuery, { goodIds: [goodId] });
    return;
  }
  // Skip real sp_getapplock when running against injected mock transaction
  if (deps.wfTransaction) return;
  try {
    const gq = require('./giveaway-quota');
    if (typeof gq.acquireGiveawayLocksTx === 'function') {
      await gq.acquireGiveawayLocksTx(txQuery, { goodIds: [goodId] });
      return;
    }
  } catch (err) {
    if (err?.code === 'GIVEAWAY_LOCK_TIMEOUT') throw err;
  }
  try {
    const resName = `WF_GIVEAWAY_GOOD_${String(goodId).trim()}`.slice(0, 255);
    const r = await txRun(tx, `
      DECLARE @rc INT;
      EXEC @rc = sp_getapplock @Resource = @res, @LockMode = N'Exclusive', @LockOwner = N'Transaction', @LockTimeout = 5000;
      SELECT @rc AS LockResult;
    `, { res: { type: sql.NVarChar(255), value: resName } });
    const rc = r?.recordset?.[0]?.LockResult;
    if (rc !== undefined && Number(rc) < 0) {
      throw Object.assign(new Error('GIVEAWAY_LOCK_TIMEOUT'), { status: 409, code: 'GIVEAWAY_LOCK_TIMEOUT' });
    }
  } catch (err) {
    if (err?.code === 'GIVEAWAY_LOCK_TIMEOUT') throw err;
  }
}

async function readGiveawayIcSyncConfig(queryFn = wfQuery) {
  let enabled = true;
  let cutoffDate = DEFAULT_CUTOFF_DATE;
  let calendarCutoffDate = DEFAULT_CALENDAR_CUTOFF_DATE;
  let strictEffectiveDate = DEFAULT_STRICT_EFFECTIVE_DATE;
  try {
    const res = await queryFn(`
      SELECT SettingKey, SettingValue
      FROM wf.SystemSetting WITH (NOLOCK)
      WHERE SettingKey IN (
        N'GIVEAWAY_IC_SYNC_ENABLED',
        N'GIVEAWAY_IC_SYNC_CUTOFF_DATE',
        N'GIVEAWAY_IC_SYNC_CALENDAR_CUTOFF_DATE',
        N'GIVEAWAY_IC_STRICT_EFFECTIVE_DATE'
      )
    `);
    for (const row of res?.recordset || []) {
      const k = String(row.SettingKey || '').trim();
      const v = String(row.SettingValue ?? '').trim();
      if (k === 'GIVEAWAY_IC_SYNC_ENABLED') enabled = v.toLowerCase() === 'true';
      else if (k === 'GIVEAWAY_IC_SYNC_CUTOFF_DATE' && isValidIsoDate(v)) cutoffDate = v;
      else if (k === 'GIVEAWAY_IC_SYNC_CALENDAR_CUTOFF_DATE' && isValidIsoDate(v)) calendarCutoffDate = v;
      else if (k === 'GIVEAWAY_IC_STRICT_EFFECTIVE_DATE' && isValidIsoDate(v)) strictEffectiveDate = v;
    }
  } catch {
    // Use defaults if table unavailable in partial test stubs
  }
  return { enabled, cutoffDate, calendarCutoffDate, strictEffectiveDate };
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

async function findMatchingAppRowTx(tx, { rawQty, salesUserId, empCode, goodIdStr, docuDate }) {
  if (salesUserId == null && !empCode) return null;
  return (await txRun(tx, `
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
}

async function unsettleLinkedAppTx(tx, matchedWithdrawalId) {
  if (matchedWithdrawalId == null) return;
  await txRun(tx, `
    UPDATE wf.GiveawayWithdrawal
    SET ReconciledStatus = N'UNMATCHED',
        MatchedWithdrawalId = NULL,
        UpdatedAt = GETUTCDATE()
    WHERE Id = @mid
      AND Source = 'APP'
      AND ReconciledStatus = 'SETTLED'
  `, { mid: { type: sql.Int, value: Number(matchedWithdrawalId) } });
}

async function evaluateAndApplyQuarantineTx(tx, {
  wsId,
  docuId,
  listNo,
  docuNo,
  docuDate,
  periodYear,
  salesUserId,
  empCode,
  region,
  goodIdStr,
  goodCode,
  goodName,
  rawQty,
  excludeAppId,
  existingQuarantinedQty = 0,
  existingQuarantineStatus = null,
  existingQuarantineIncidentId = null,
  recordIncidentTxFn,
}) {
  let budgetRow = null;
  if (salesUserId != null) {
    budgetRow = (await txRun(tx, `
      SELECT TOP 1 Id, BudgetQty, Region, Brand, ItemName, GoodId, GoodCode, GoodName
      FROM wf.GiveawayBudget WITH (UPDLOCK, HOLDLOCK)
      WHERE SalesUserId = @su
        AND PeriodYear = @y
        AND (
          GoodId = @gid
          OR EXISTS (
            SELECT 1 FROM wf.GiveawayGoodAlias ga WITH (NOLOCK)
            WHERE ga.OldGoodId = @gid AND ga.NewGoodId = wf.GiveawayBudget.GoodId
          )
        )
      ORDER BY Id ASC
    `, {
      su: { type: sql.Int, value: Number(salesUserId) },
      y: { type: sql.Int, value: Number(periodYear) },
      gid: { type: sql.VarChar(50), value: goodIdStr },
    }))?.recordset?.[0] || null;
  }

  let deductedQty = 0;
  let quarantinedQty = rawQty;
  let availableBeforeThisRow = 0;

  if (budgetRow) {
    const budgetGoodId = budgetRow.GoodId != null ? String(budgetRow.GoodId).trim() : goodIdStr;
    const otherRes = await txRun(tx, `
      SELECT ISNULL(SUM(
        CASE
          WHEN w.Qty > 0 THEN
            CASE WHEN w.Qty - ISNULL(w.QuarantinedQty, 0) > 0
                 THEN w.Qty - ISNULL(w.QuarantinedQty, 0)
                 ELSE 0
            END
          ELSE w.Qty
        END
      ), 0) AS OtherWithdrawn
      FROM wf.GiveawayWithdrawal w WITH (UPDLOCK, HOLDLOCK)
      WHERE w.PeriodYear = @y
        AND w.CreatedAt >= ISNULL((SELECT MAX(z.ZeroAt) FROM wf.GiveawayZeroLog z WITH (NOLOCK)), CONVERT(DATETIME2, '1900-01-01'))
        AND ISNULL(w.ReconciledStatus, '') NOT IN ('SETTLED', 'CANCELLED_IN_WS', 'DELETED_IN_WS')
        AND w.Id <> @excludeWsId
        AND (@excludeAppId IS NULL OR w.Id <> @excludeAppId)
        AND (
          w.SalesUserId = @su
          OR (w.SalesUserId IS NULL AND w.Region = @rg)
        )
        AND (
          w.GoodId = @budgetGoodId
          OR EXISTS (
            SELECT 1 FROM wf.GiveawayGoodAlias ga WITH (NOLOCK)
            WHERE ga.OldGoodId = w.GoodId AND ga.NewGoodId = @budgetGoodId
          )
        )
    `, {
      y: { type: sql.Int, value: Number(periodYear) },
      excludeWsId: { type: sql.Int, value: Number(wsId) },
      excludeAppId: { type: sql.Int, value: excludeAppId != null ? Number(excludeAppId) : null },
      su: { type: sql.Int, value: Number(salesUserId) },
      rg: { type: sql.NVarChar(60), value: String(budgetRow.Region || region) },
      budgetGoodId: { type: sql.VarChar(50), value: budgetGoodId },
    });
    const otherWithdrawn = Number(otherRes?.recordset?.[0]?.OtherWithdrawn || 0);
    availableBeforeThisRow = round2(Number(budgetRow.BudgetQty || 0) - otherWithdrawn);
    const clampedAvail = Math.max(0, availableBeforeThisRow);
    if (rawQty > clampedAvail) {
      deductedQty = clampedAvail;
      quarantinedQty = round2(rawQty - deductedQty);
    } else {
      deductedQty = rawQty;
      quarantinedQty = 0;
    }
  }

  if (quarantinedQty > 0) {
    const incidentKey = `GIVEAWAY_IC_OVER_QUOTA:${docuId}:${listNo}`;
    const reasonTag = budgetRow ? 'เกินโควต้าคงเหลือ' : 'ไม่มีงบโควต้าสำหรับสินค้านี้';
    const goodLabel = goodCode ? `[${goodCode}] ${goodName || ''}`.trim() : (goodName || goodIdStr);
    const detail = `ใบเบิก WinSpeed (703) ${docuNo} #${listNo} ${goodLabel} · พนักงาน ${empCode || '-'} (${region}) · เบิก ${rawQty} ชิ้น (${reasonTag}) ตัดโควต้า ${deductedQty} ชิ้น พักยอดรอตรวจ ${quarantinedQty} ชิ้น คงเหลือ 0`.slice(0, 500);
    const occurredAt = isValidIsoDate(docuDate) ? new Date(`${docuDate}T00:00:00+07:00`) : new Date();

    await recordIncidentTxFn(tx, {
      key: incidentKey,
      type: 'GIVEAWAY_IC_OVER_QUOTA',
      soid: null,
      docuNo,
      wghdId: null,
      detail,
      occurredAt,
      originSource: 'WINSPEED_DIRECT',
    });

    const incRow = (await txRun(tx, `
      SELECT TOP 1 Id FROM wf.RuleIncident WITH (NOLOCK) WHERE IncidentKey = @key
    `, { key: { type: sql.NVarChar(120), value: incidentKey.slice(0, 120) } }))?.recordset?.[0] || null;
    const incidentId = incRow?.Id != null ? Number(incRow.Id) : existingQuarantineIncidentId;

    await txRun(tx, `
      UPDATE wf.GiveawayWithdrawal
      SET QuarantinedQty = @qq,
          QuarantineStatus = N'PENDING',
          QuarantineIncidentId = @incId,
          UpdatedAt = GETUTCDATE()
      WHERE Id = @wsId
    `, {
      qq: { type: sql.Decimal(12, 2), value: quarantinedQty },
      incId: { type: sql.Int, value: incidentId != null ? Number(incidentId) : null },
      wsId: { type: sql.Int, value: Number(wsId) },
    });

    return {
      quarantined: true,
      quarantinedQty,
      deductedQty,
      quarantineStatus: 'PENDING',
      incidentId,
      budgetFound: Boolean(budgetRow),
      availableBeforeThisRow,
    };
  }

  // Fit within quota: clear stale quarantine flags if previously quarantined
  if (Number(existingQuarantinedQty || 0) > 0 || existingQuarantineStatus === 'PENDING' || existingQuarantineStatus === 'SOURCE_CANCELLED') {
    await txRun(tx, `
      UPDATE wf.GiveawayWithdrawal
      SET QuarantinedQty = 0,
          QuarantineStatus = N'CLEARED',
          UpdatedAt = GETUTCDATE()
      WHERE Id = @wsId
    `, { wsId: { type: sql.Int, value: Number(wsId) } });
    return {
      quarantined: false,
      quarantinedQty: 0,
      deductedQty,
      quarantineStatus: 'CLEARED',
      incidentId: existingQuarantineIncidentId,
      budgetFound: Boolean(budgetRow),
      availableBeforeThisRow,
    };
  }

  return {
    quarantined: false,
    quarantinedQty: 0,
    deductedQty,
    quarantineStatus: null,
    incidentId: null,
    budgetFound: Boolean(budgetRow),
    availableBeforeThisRow,
  };
}

async function scanWrongGroupSpGiveawayDocs({
  strictEffectiveDate = DEFAULT_STRICT_EFFECTIVE_DATE,
  deps = {},
} = {}) {
  const effectiveWfQuery = deps.wfQuery || wfQuery;
  const effectiveWfTransaction = deps.wfTransaction || wfTransaction;
  const effectiveAssertPrimary = deps.assertPrimaryDatabase || defaultAssertPrimary;
  const effectiveRecordIncidentTx = deps.recordIncidentTx || defaultRecordIncidentTx;
  const effStrictDate = isValidIsoDate(strictEffectiveDate) ? strictEffectiveDate.trim() : DEFAULT_STRICT_EFFECTIVE_DATE;

  let wrongRows = [];
  try {
    wrongRows = (await effectiveWfQuery(`
      SELECT
        h.DocuID,
        RTRIM(h.DocuNo) AS DocuNo,
        CONVERT(VARCHAR(10), h.DocuDate, 120) AS DocuDate,
        d.ListNo,
        d.GoodID,
        RTRIM(g.GoodCode) AS GoodCode,
        RTRIM(g.GoodName1) AS GoodName,
        g.GoodGroupID,
        RTRIM(ISNULL(gg.GoodGroupName, N'')) AS GoodGroupName,
        ISNULL(d.GoodStockQty, 0) AS Qty,
        RTRIM(ISNULL(u.GoodUnitName, N'')) AS UnitName,
        sd.savetime AS SaveTime
      FROM dbo.ICStockHD h WITH (NOLOCK)
      JOIN dbo.ICStockDT d WITH (NOLOCK) ON d.DocuID = h.DocuID
      JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = d.GoodID
      LEFT JOIN dbo.EMGoodGroup gg WITH (NOLOCK) ON gg.GoodGroupID = g.GoodGroupID
      LEFT JOIN dbo.EMGoodUnit u WITH (NOLOCK) ON u.GoodUnitID = d.GoodUnitID2
      LEFT JOIN dbo.ICStockDetail sd WITH (NOLOCK)
        ON sd.DocuID = h.DocuID AND sd.DocuType = h.DocuType AND sd.ListNo = d.ListNo
      WHERE h.DocuType = 703
        AND RTRIM(h.DocuNo) LIKE 'SP%'
        AND ISNULL(LTRIM(RTRIM(h.CancelFlag)), 'N') <> 'Y'
        AND ISNULL(LTRIM(RTRIM(h.DocuStatus)), 'N') <> 'C'
        AND g.GoodGroupID <> 1005
        AND (
          h.DocuDate >= @strictEffectiveDate
          OR (LEN(ISNULL(sd.savetime, '')) >= 10 AND LEFT(sd.savetime, 10) >= @strictEffectiveDate)
        )
      ORDER BY h.DocuDate ASC, h.DocuID ASC, d.ListNo ASC
    `, {
      strictEffectiveDate: { type: sql.VarChar(10), value: effStrictDate },
    }))?.recordset || [];
  } catch {
    // Gracefully skip if optional WinSpeed columns/tables are absent in minimal stubs
    return { scanned: 0, recorded: 0 };
  }

  const seenKeys = new Set();
  let recorded = 0;

  for (const row of wrongRows) {
    const docuId = Number(row.DocuID);
    const listNo = Number(row.ListNo);
    const docuNo = normStr(row.DocuNo);
    const docuDate = normDate(row.DocuDate);
    const saveDate = normDate(row.SaveTime);
    const goodGroupId = row.GoodGroupID != null ? Number(row.GoodGroupID) : null;
    if (!Number.isInteger(docuId) || docuId <= 0 || !Number.isInteger(listNo)) continue;
    if (goodGroupId === 1005) continue;
    // Defensive JS effective-date check for mocks ignoring SQL WHERE clause
    const inWindow = (isValidIsoDate(docuDate) && docuDate >= effStrictDate)
      || (isValidIsoDate(saveDate) && saveDate >= effStrictDate);
    if (!inWindow) continue;
    const dedupeKey = `${docuId}:${listNo}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const goodCode = normStr(row.GoodCode);
    const goodName = normStr(row.GoodName);
    const goodGroupName = normStr(row.GoodGroupName);
    const qty = Math.abs(Number(row.Qty || 0));
    const unitName = normStr(row.UnitName) || 'หน่วย';
    const goodLabel = goodCode ? `[${goodCode}] ${goodName}`.trim() : (goodName || String(row.GoodID || ''));
    const groupLabel = goodGroupName ? `${goodGroupId} (${goodGroupName})` : String(goodGroupId ?? '-');
    const detail = `ใบเบิกของแถม ${docuNo} #${listNo} วันที่ ${docuDate || '-'} คีย์สินค้า ${goodLabel} หมวด ${groupLabel} จำนวน ${qty} ${unitName} — ไม่ใช่หมวดของแถม (GoodGroupID 1005)! อาจตัดสต็อกสินค้าหลักผิดพลาด กรุณาตรวจสอบใน WinSpeed ทันที`.slice(0, 500);
    const occurredAt = isValidIsoDate(docuDate) ? new Date(`${docuDate}T00:00:00+07:00`) : new Date();
    const incidentKey = `GIVEAWAY_IC_WRONG_GROUP:${docuId}:${listNo}`;

    await effectiveWfTransaction(async (tx) => {
      await effectiveAssertPrimary(tx);
      await effectiveRecordIncidentTx(tx, {
        key: incidentKey,
        type: 'GIVEAWAY_IC_WRONG_GROUP_CRITICAL',
        soid: null,
        docuNo,
        wghdId: null,
        detail,
        occurredAt,
        originSource: 'WINSPEED_DIRECT',
      });
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
    recorded++;
  }

  return { scanned: wrongRows.length, recorded };
}

async function syncWinSpeedGiveawayIssues({
  actorUserId = null,
  cutoffDate = null,
  calendarCutoffDate = null,
  strictEffectiveDate = null,
  force = false,
  deps = {},
} = {}) {
  const effectiveWfQuery = deps.wfQuery || wfQuery;
  const effectiveWfTransaction = deps.wfTransaction || wfTransaction;
  const effectiveAssertPrimary = deps.assertPrimaryDatabase || defaultAssertPrimary;
  const effectiveLogChangeEvent = deps.logChangeEvent || logChangeEvent;
  const effectiveRecordIncidentTx = deps.recordIncidentTx || defaultRecordIncidentTx;

  const cfg = await readGiveawayIcSyncConfig(effectiveWfQuery);
  if (!force && !cfg.enabled) {
    return {
      skipped: true,
      reason: 'DISABLED',
      inserted: 0,
      updated: 0,
      settledApp: 0,
      cancelled: 0,
      deleted: 0,
      quarantined: 0,
      wrongGroupIncidents: 0,
      skippedRows: 0,
      totalScanned: 0,
      syncedAt: new Date().toISOString(),
    };
  }

  const effCutoff = isValidIsoDate(cutoffDate) ? cutoffDate.trim() : cfg.cutoffDate;
  const effCalCutoff = isValidIsoDate(calendarCutoffDate) ? calendarCutoffDate.trim() : cfg.calendarCutoffDate;
  const effStrictDate = isValidIsoDate(strictEffectiveDate) ? strictEffectiveDate.trim() : cfg.strictEffectiveDate;
  const hasQuarantineCols = await detectQuarantineColumns(effectiveWfQuery);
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

  const fetchedKeys = new Set();
  for (const r of rows) {
    const did = Number(r.DocuID);
    const lno = Number(r.ListNo);
    if (Number.isInteger(did) && did > 0 && Number.isInteger(lno)) {
      fetchedKeys.add(`${did}:${lno}`);
    }
  }

  const regionCache = new Map();
  const mappingCache = new Map();

  let inserted = 0;
  let updated = 0;
  let settledApp = 0;
  let cancelled = 0;
  let deleted = 0;
  let quarantined = 0;
  let skippedRows = 0;

  const extraExistingCols = hasQuarantineCols
    ? ', QuarantinedQty, QuarantineStatus, QuarantineIncidentId'
    : '';

  for (const row of rows) {
    const docuId = Number(row.DocuID);
    const listNo = Number(row.ListNo);
    const docuType = Number(row.DocuType);
    const docuNo = normStr(row.DocuNo);
    const docuDate = normDate(row.DocuDate);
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
    const inStrictWindow = hasQuarantineCols && docuType === 703 && isValidIsoDate(docuDate) && docuDate >= effStrictDate;

    await effectiveWfTransaction(async (tx) => {
      await effectiveAssertPrimary(tx);

      if (inStrictWindow) {
        await acquireGoodLockIfAvailable(tx, goodIdStr, deps);
      }

      const existing = (await txRun(tx, `
        SELECT TOP 1
          Id, Source, Qty, ReconciledStatus, MatchedWithdrawalId,
          SalesUserId, EmpId, EmpCode, Region,
          GoodId, GoodCode, GoodName, Brand, ItemName,
          CONVERT(VARCHAR(10), IssueDate, 120) AS IssueDate,
          PeriodYear, IssueMonth, WinSpeedDocuNo, WinSpeedDocuType, Note${extraExistingCols}
        FROM wf.GiveawayWithdrawal WITH (UPDLOCK, HOLDLOCK)
        WHERE (Source = 'WINSPEED_IC' OR Source = 'APP_NATIVE_IC')
          AND WinSpeedDocuId = @docuId
          AND WinSpeedListNo = @listNo
      `, {
        docuId: { type: sql.Int, value: docuId },
        listNo: { type: sql.Int, value: listNo },
      }))?.recordset?.[0] || null;

      // Case 1: Existing row cancelled in WinSpeed
      if (existing && isCancelled) {
        const curRecStatus = String(existing.ReconciledStatus || '').toUpperCase();
        if (curRecStatus === 'CANCELLED_IN_WS' || curRecStatus === 'VOIDED_IN_APP') {
          if (hasQuarantineCols && existing.QuarantineStatus === 'PENDING') {
            await txRun(tx, `
              UPDATE wf.GiveawayWithdrawal
              SET QuarantineStatus = N'SOURCE_CANCELLED',
                  UpdatedAt = GETUTCDATE()
              WHERE Id = @id
            `, { id: { type: sql.Int, value: Number(existing.Id) } });
          } else {
            skippedRows++;
          }
          return;
        }
        const cancelQuarantineSql = hasQuarantineCols
          ? `, QuarantineStatus = CASE WHEN QuarantineStatus = 'PENDING' THEN N'SOURCE_CANCELLED' ELSE QuarantineStatus END`
          : '';
        await txRun(tx, `
          UPDATE wf.GiveawayWithdrawal
          SET ReconciledStatus = N'CANCELLED_IN_WS'${cancelQuarantineSql},
              UpdatedAt = GETUTCDATE()
          WHERE Id = @id
        `, { id: { type: sql.Int, value: Number(existing.Id) } });

        await unsettleLinkedAppTx(tx, existing.MatchedWithdrawalId);

        await effectiveLogChangeEvent(tx, {
          entityType: 'GIVEAWAY_WITHDRAWAL',
          entityId: String(existing.Id),
          action: 'CANCEL_WINSPEED_IC',
          beforeJson: {
            reconciledStatus: existing.ReconciledStatus,
            matchedWithdrawalId: existing.MatchedWithdrawalId,
            ...(hasQuarantineCols ? { quarantineStatus: existing.QuarantineStatus || null } : {}),
          },
          afterJson: {
            reconciledStatus: 'CANCELLED_IN_WS',
            docuNo,
            docuType,
            listNo,
            ...(hasQuarantineCols && existing.QuarantineStatus === 'PENDING' ? { quarantineStatus: 'SOURCE_CANCELLED' } : {}),
          },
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

      // Case 3: Existing active row — Bug 1 fix: compare ALL synced fields
      if (existing) {
        const qtyChanged = Math.abs(Number(existing.Qty) - signedQty) > 0.0001;
        const wasCancelled = existing.ReconciledStatus === 'CANCELLED_IN_WS'
          || existing.ReconciledStatus === 'DELETED_IN_WS';
        const salesUserChanged = normInt(existing.SalesUserId) !== normInt(salesUserId);
        const empIdChanged = normStr(existing.EmpId) !== normStr(empIdStr);
        const empCodeChanged = normStr(existing.EmpCode).toUpperCase() !== normStr(empCode).toUpperCase();
        const regionChanged = normStr(existing.Region) !== normStr(region);
        const goodIdChanged = normStr(existing.GoodId) !== normStr(goodIdStr);
        const goodCodeChanged = normStr(existing.GoodCode) !== normStr(goodCode);
        const goodNameChanged = normStr(existing.GoodName) !== normStr(goodName);
        const brandChanged = normStr(existing.Brand) !== normStr(brand);
        const itemNameChanged = normStr(existing.ItemName) !== normStr(itemName);
        const issueDateChanged = normDate(existing.IssueDate) !== normDate(docuDate);
        const periodYearChanged = normInt(existing.PeriodYear) !== normInt(periodYear);
        const issueMonthChanged = normInt(existing.IssueMonth) !== normInt(issueMonth);

        const anyChanged = qtyChanged || wasCancelled || salesUserChanged || empIdChanged || empCodeChanged
          || regionChanged || goodIdChanged || goodCodeChanged || goodNameChanged || brandChanged
          || itemNameChanged || issueDateChanged || periodYearChanged || issueMonthChanged;

        if (!anyChanged) {
          skippedRows++;
          return;
        }

        const shouldUnsettle = existing.MatchedWithdrawalId != null && (
          qtyChanged || salesUserChanged || empCodeChanged || goodIdChanged || issueDateChanged || wasCancelled
        );
        let nextMatchedAppId = existing.MatchedWithdrawalId != null ? Number(existing.MatchedWithdrawalId) : null;
        if (shouldUnsettle) {
          await unsettleLinkedAppTx(tx, existing.MatchedWithdrawalId);
          nextMatchedAppId = null;
        }

        let restoredStatus = nextMatchedAppId != null ? 'MATCHED_APP' : 'UNMATCHED';

        const beforeJson = {
          qty: Number(existing.Qty),
          reconciledStatus: existing.ReconciledStatus,
          matchedWithdrawalId: existing.MatchedWithdrawalId ?? null,
          salesUserId: normInt(existing.SalesUserId),
          empId: existing.EmpId ?? null,
          empCode: existing.EmpCode ?? null,
          region: existing.Region ?? null,
          goodId: existing.GoodId ?? null,
          goodCode: existing.GoodCode ?? null,
          goodName: existing.GoodName ?? null,
          brand: existing.Brand ?? null,
          itemName: existing.ItemName ?? null,
          issueDate: normDate(existing.IssueDate) || null,
          periodYear: normInt(existing.PeriodYear),
          issueMonth: normInt(existing.IssueMonth),
        };

        await txRun(tx, `
          UPDATE wf.GiveawayWithdrawal
          SET Qty = @qty,
              SalesUserId = @su,
              EmpId = @ei,
              EmpCode = @ec,
              Region = @rg,
              GoodId = @gid,
              GoodCode = @gc,
              GoodName = @gn,
              Brand = @br,
              ItemName = @it,
              IssueDate = @idt,
              PeriodYear = @y,
              IssueMonth = @mo,
              WinSpeedDocuNo = @docuNo,
              WinSpeedDocuType = @docuType,
              Note = @nt,
              ReconciledStatus = @status,
              MatchedWithdrawalId = @mid,
              UpdatedAt = GETUTCDATE()
          WHERE Id = @id
        `, {
          id: { type: sql.Int, value: Number(existing.Id) },
          qty: { type: sql.Decimal(12, 2), value: signedQty },
          su: { type: sql.Int, value: salesUserId },
          ei: { type: sql.NVarChar(20), value: empIdStr },
          ec: { type: sql.NVarChar(20), value: empCode },
          rg: { type: sql.NVarChar(60), value: region },
          gid: { type: sql.VarChar(50), value: goodIdStr },
          gc: { type: sql.NVarChar(50), value: goodCode },
          gn: { type: sql.NVarChar(200), value: goodName },
          br: { type: sql.NVarChar(50), value: brand },
          it: { type: sql.NVarChar(100), value: itemName },
          idt: { type: sql.VarChar(10), value: docuDate },
          y: { type: sql.Int, value: periodYear },
          mo: { type: sql.Int, value: issueMonth },
          docuNo: { type: sql.NVarChar(50), value: docuNo },
          docuType: { type: sql.Int, value: docuType },
          nt: { type: sql.NVarChar(300), value: note },
          status: { type: sql.NVarChar(32), value: restoredStatus },
          mid: { type: sql.Int, value: nextMatchedAppId },
        });

        // Re-attempt APP auto-settle if previously unmatched or just unsettled
        if (nextMatchedAppId == null && docuType === 703 && (salesUserId != null || empCode)) {
          const appMatch = await findMatchingAppRowTx(tx, { rawQty, salesUserId, empCode, goodIdStr, docuDate });
          if (appMatch?.Id) {
            nextMatchedAppId = Number(appMatch.Id);
            restoredStatus = 'MATCHED_APP';
            await txRun(tx, `
              UPDATE wf.GiveawayWithdrawal
              SET ReconciledStatus = N'SETTLED',
                  MatchedWithdrawalId = @wsId,
                  UpdatedAt = GETUTCDATE()
              WHERE Id = @appId
            `, {
              wsId: { type: sql.Int, value: Number(existing.Id) },
              appId: { type: sql.Int, value: nextMatchedAppId },
            });
            await txRun(tx, `
              UPDATE wf.GiveawayWithdrawal
              SET ReconciledStatus = N'MATCHED_APP',
                  MatchedWithdrawalId = @appId,
                  UpdatedAt = GETUTCDATE()
              WHERE Id = @wsId
            `, {
              appId: { type: sql.Int, value: nextMatchedAppId },
              wsId: { type: sql.Int, value: Number(existing.Id) },
            });
            settledApp++;
          }
        }

        let qRes = null;
        if (inStrictWindow) {
          qRes = await evaluateAndApplyQuarantineTx(tx, {
            wsId: Number(existing.Id),
            docuId,
            listNo,
            docuNo,
            docuDate,
            periodYear,
            salesUserId,
            empCode,
            region,
            goodIdStr,
            goodCode,
            goodName,
            rawQty,
            excludeAppId: nextMatchedAppId,
            existingQuarantinedQty: existing.QuarantinedQty,
            existingQuarantineStatus: existing.QuarantineStatus,
            existingQuarantineIncidentId: existing.QuarantineIncidentId,
            recordIncidentTxFn: effectiveRecordIncidentTx,
          });
          if (qRes.quarantined) quarantined++;
        }

        await effectiveLogChangeEvent(tx, {
          entityType: 'GIVEAWAY_WITHDRAWAL',
          entityId: String(existing.Id),
          action: 'UPDATE_WINSPEED_IC',
          beforeJson,
          afterJson: {
            qty: signedQty,
            reconciledStatus: restoredStatus,
            matchedWithdrawalId: nextMatchedAppId,
            salesUserId,
            empId: empIdStr,
            empCode,
            region,
            goodId: goodIdStr,
            goodCode,
            goodName,
            brand,
            itemName,
            issueDate: docuDate,
            periodYear,
            issueMonth,
            docuNo,
            docuType,
            listNo,
            ...(qRes ? { quarantinedQty: qRes.quarantinedQty, quarantineStatus: qRes.quarantineStatus } : {}),
          },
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
        const appMatch = await findMatchingAppRowTx(tx, { rawQty, salesUserId, empCode, goodIdStr, docuDate });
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

      // Strict Over-Quota Quarantine (ONLY for docuType 703 on/after GIVEAWAY_IC_STRICT_EFFECTIVE_DATE)
      let qRes = null;
      if (inStrictWindow) {
        qRes = await evaluateAndApplyQuarantineTx(tx, {
          wsId: newWsId,
          docuId,
          listNo,
          docuNo,
          docuDate,
          periodYear,
          salesUserId,
          empCode,
          region,
          goodIdStr,
          goodCode,
          goodName,
          rawQty,
          excludeAppId: matchedAppId,
          recordIncidentTxFn: effectiveRecordIncidentTx,
        });
        if (qRes.quarantined) quarantined++;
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
          ...(qRes ? { quarantinedQty: qRes.quarantinedQty, deductedQty: qRes.deductedQty, quarantineStatus: qRes.quarantineStatus } : {}),
        },
        reasonCode: 'GIVEAWAY_IC_SYNC',
        reasonText: qRes?.quarantined
          ? `Synced ${docuNo} (quarantined ${qRes.quarantinedQty} over quota)`
          : (matchedAppId ? `Synced ${docuNo} and settled APP withdrawal #${matchedAppId}` : `Synced ${docuNo}`),
        userId: String(uid || 'SYSTEM'),
      });
      inserted++;
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
  }

  // Bug 2 fix: Detect deleted ListNo lines on active 703/704 docs in cutoff scope
  // Only reached when the full dbo.ICStockHD/ICStockDT query succeeded without error.
  const activeExisting = (await effectiveWfQuery(`
    SELECT
      Id, Source, WinSpeedDocuId, WinSpeedDocuNo, WinSpeedDocuType, WinSpeedListNo,
      Qty, ReconciledStatus, MatchedWithdrawalId, GoodCode,
      CONVERT(VARCHAR(10), IssueDate, 120) AS IssueDate${extraExistingCols}
    FROM wf.GiveawayWithdrawal WITH (NOLOCK)
    WHERE (Source = 'WINSPEED_IC' OR Source = 'APP_NATIVE_IC')
      AND WinSpeedDocuId IS NOT NULL
      AND WinSpeedListNo IS NOT NULL
      AND ISNULL(ReconciledStatus, '') NOT IN ('CANCELLED_IN_WS', 'DELETED_IN_WS', 'VOIDED_IN_APP')
      AND (
        (RTRIM(ISNULL(GoodCode, '')) = @calCode AND IssueDate >= CONVERT(DATE, @calCutoff))
        OR (RTRIM(ISNULL(GoodCode, '')) <> @calCode AND IssueDate >= CONVERT(DATE, @cutoff))
      )
  `, {
    calCode: { type: sql.VarChar(50), value: CALENDAR_GOOD_CODE },
    calCutoff: { type: sql.VarChar(10), value: effCalCutoff },
    cutoff: { type: sql.VarChar(10), value: effCutoff },
  }))?.recordset || [];

  for (const cand of activeExisting) {
    const docuId = Number(cand.WinSpeedDocuId);
    const listNo = Number(cand.WinSpeedListNo);
    const issueDate = normDate(cand.IssueDate);
    const goodCode = normStr(cand.GoodCode);
    if (!Number.isInteger(docuId) || docuId <= 0 || !Number.isInteger(listNo)) continue;
    // Defensive JS cutoff check in case a mock ignores WHERE clause
    const requiredCutoff = goodCode === CALENDAR_GOOD_CODE ? effCalCutoff : effCutoff;
    if (!isValidIsoDate(issueDate) || issueDate < requiredCutoff) continue;
    if (fetchedKeys.has(`${docuId}:${listNo}`)) continue;

    await effectiveWfTransaction(async (tx) => {
      await effectiveAssertPrimary(tx);

      const locked = (await txRun(tx, `
        SELECT TOP 1
          Id, Source, ReconciledStatus, MatchedWithdrawalId, WinSpeedDocuNo, WinSpeedDocuType, WinSpeedListNo${extraExistingCols}
        FROM wf.GiveawayWithdrawal WITH (UPDLOCK, HOLDLOCK)
        WHERE Id = @id
      `, { id: { type: sql.Int, value: Number(cand.Id) } }))?.recordset?.[0] || null;
      if (!locked) return;
      if (['CANCELLED_IN_WS', 'DELETED_IN_WS', 'VOIDED_IN_APP'].includes(String(locked.ReconciledStatus || '').toUpperCase())) return;

      const delQuarantineSql = hasQuarantineCols
        ? `, QuarantineStatus = CASE WHEN QuarantineStatus = 'PENDING' THEN N'SOURCE_CANCELLED' ELSE QuarantineStatus END`
        : '';
      await txRun(tx, `
        UPDATE wf.GiveawayWithdrawal
        SET ReconciledStatus = N'DELETED_IN_WS'${delQuarantineSql},
            UpdatedAt = GETUTCDATE()
        WHERE Id = @id
      `, { id: { type: sql.Int, value: Number(locked.Id) } });

      await unsettleLinkedAppTx(tx, locked.MatchedWithdrawalId);

      await effectiveLogChangeEvent(tx, {
        entityType: 'GIVEAWAY_WITHDRAWAL',
        entityId: String(locked.Id),
        action: 'DELETE_LINE_WINSPEED_IC',
        beforeJson: {
          source: locked.Source || 'WINSPEED_IC',
          reconciledStatus: locked.ReconciledStatus,
          matchedWithdrawalId: locked.MatchedWithdrawalId ?? null,
          ...(hasQuarantineCols ? { quarantineStatus: locked.QuarantineStatus || null } : {}),
        },
        afterJson: {
          source: locked.Source || 'WINSPEED_IC',
          reconciledStatus: 'DELETED_IN_WS',
          docuNo: locked.WinSpeedDocuNo,
          docuType: locked.WinSpeedDocuType,
          listNo: locked.WinSpeedListNo,
          ...(hasQuarantineCols && locked.QuarantineStatus === 'PENDING' ? { quarantineStatus: 'SOURCE_CANCELLED' } : {}),
        },
        reasonCode: 'GIVEAWAY_IC_SYNC',
        reasonText: `WinSpeed ${locked.WinSpeedDocuNo || ''} line ${locked.WinSpeedListNo} deleted`,
        userId: String(uid || 'SYSTEM'),
      });
      deleted++;
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
  }

  // Non-blocking Phase 2 watchdog: flag SP* 703 docs keyed with non-1005 GoodGroupID
  const wrongGroupScan = await scanWrongGroupSpGiveawayDocs({
    strictEffectiveDate: effStrictDate,
    deps: {
      wfQuery: effectiveWfQuery,
      wfTransaction: effectiveWfTransaction,
      assertPrimaryDatabase: effectiveAssertPrimary,
      recordIncidentTx: effectiveRecordIncidentTx,
    },
  });
  const wrongGroupIncidents = Number(wrongGroupScan.recorded || 0);

  if (quarantined > 0 || cancelled > 0 || deleted > 0 || wrongGroupIncidents > 0) {
    tryBroadcast('incidents:updated', { source: 'giveaway_ic_sync', quarantined, cancelled, deleted, wrongGroupIncidents }, deps.broadcast);
    tryBroadcast('giveaway:updated', { source: 'giveaway_ic_sync', inserted, updated, quarantined, cancelled, deleted, wrongGroupIncidents }, deps.broadcast);
  }

  return {
    skipped: false,
    inserted,
    updated,
    settledApp,
    cancelled,
    deleted,
    quarantined,
    wrongGroupIncidents,
    skippedRows,
    totalScanned: rows.length,
    cutoffDate: effCutoff,
    calendarCutoffDate: effCalCutoff,
    strictEffectiveDate: effStrictDate,
    syncedAt: new Date().toISOString(),
  };
}

module.exports = {
  POSITION_REGION_MAP,
  DEFAULT_CUTOFF_DATE,
  DEFAULT_CALENDAR_CUTOFF_DATE,
  DEFAULT_STRICT_EFFECTIVE_DATE,
  CALENDAR_GOOD_CODE,
  MATCH_WINDOW_DAYS,
  readGiveawayIcSyncConfig,
  scanWrongGroupSpGiveawayDocs,
  syncWinSpeedGiveawayIssues,
};
