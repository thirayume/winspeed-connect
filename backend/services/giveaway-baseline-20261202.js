'use strict';

/**
 * giveaway-baseline-20261202.js — Auditable 10-Region Giveaway Baseline Upsert
 *
 * Baseline cutoff: end of 2026-12-02 (Excel Col F "ยอดคงเหลือใหม่", with BG00011 South
 * corrected from 1,614 -> 1,314 to match WinSpeed stock; blank Col F cells -> 0;
 * PM00015 calendar uses full-year Col C budget synced from 2026-11-30; EMP-00021
 * added as region 15).
 *
 * Safety invariants:
 * - NEVER DELETEs rows from wf.GiveawayBudget (preserves FK_GiveawayQuotaLoan).
 * - Uses only EmpCode / RegionCode / GoodCode (zero real staff names in code).
 * - Refuses to run on dbwins_worldfert2 (CO2).
 */

const { sql, wfQuery, wfTransaction } = require('../db');
const { logChangeEvent } = require('./policy-contract');
const { matchGiveawayItem } = require('./giveaway-matcher');
const { syncWinSpeedGiveawayIssues } = require('./giveaway-ic-sync');

const BASELINE_PERIOD_YEAR = 2569;

const BASELINE_20261202 = Object.freeze([
  {
    empCode: 'EMP-00035',
    regionCode: '04',
    defaultRegion: 'ภาคเหนือ',
    items: { BG00027: 5327, PM00002: 960, BG00010: 1500, PM00015: 1900 },
  },
  {
    empCode: 'EMP-00034',
    regionCode: '02',
    defaultRegion: 'ภาคกลาง',
    items: { BG00023: 700, BG00063: 2100, PM00001: 1450, PM00015: 1700 },
  },
  {
    empCode: 'EMP-00027',
    regionCode: '06',
    defaultRegion: 'ภาคตะวันออก',
    items: { BG00045: 2400, BG00009: 900, BG00051: 2400, BG00065: 890, BG00038: 19, PM00001: 1300, PM00015: 1500 },
  },
  {
    empCode: 'EMP-00037',
    regionCode: '05',
    defaultRegion: 'ภาคใต้',
    items: { BG00009: 825, BG00011: 1314, BG00066: 22, PM00001: 1100, PM00015: 1400 },
  },
  {
    empCode: 'EMP-00036',
    regionCode: '11',
    defaultRegion: 'ภาคอีสานกลาง',
    items: { BG00032: 1800, PM00001: 2770, PM00015: 2100 },
  },
  {
    empCode: 'EMP-00041',
    regionCode: '10',
    defaultRegion: 'ภาคอีสานบน',
    items: { BG00025: 900, BG00037: 10, PM00015: 1800 },
  },
  {
    empCode: 'EMP-00042',
    regionCode: '12',
    defaultRegion: 'ภาคอีสานล่าง',
    items: { BG00024: 1700, BG00025: 2045, PM00015: 2800 },
  },
  {
    empCode: 'EMP-00053',
    regionCode: '13',
    defaultRegion: 'ภาคปุ๋ยเทพ 1',
    items: { PM00016: 400, PM00015: 1300 },
  },
  {
    empCode: 'EMP-00024',
    regionCode: '14',
    defaultRegion: 'ภาคปุ๋ยเทพ 2',
    items: { BG00045: 2270, BG00061: 2906, BG00067: 2400, BG00051: 1500, BG00065: 2800, PM00002: 1882 },
  },
  {
    empCode: 'EMP-00021',
    regionCode: '15',
    defaultRegion: 'โรงงานและหน่วยงานราชการ',
    items: { PM00001: 460, PM00015: 1100 },
  },
]);

function txRun(tx, queryText, inputs = {}) {
  const req = tx.request();
  for (const [k, v] of Object.entries(inputs)) {
    req.input(k, v.type, v.value);
  }
  return req.query(queryText);
}

function normalizeBrandAndItem(goodRow) {
  const matched = matchGiveawayItem({
    goodId: goodRow.GoodID,
    goodName: goodRow.GoodName,
  });
  return {
    brand: String(matched.brand || 'ทั่วไป').slice(0, 50),
    itemName: String(matched.itemName || goodRow.GoodName || goodRow.GoodCode).slice(0, 100),
  };
}

async function applyGiveawayBaseline20261202({
  dryRun = true,
  actorUserId = null,
  runSyncAfter = true,
  deps = {},
} = {}) {
  const effectiveWfQuery = deps.wfQuery || wfQuery;
  const effectiveWfTransaction = deps.wfTransaction || wfTransaction;
  const effectiveLogChangeEvent = deps.logChangeEvent || logChangeEvent;
  const effectiveSyncFn = deps.syncWinSpeedGiveawayIssues || syncWinSpeedGiveawayIssues;

  const dbName = String((await effectiveWfQuery('SELECT DB_NAME() AS d'))?.recordset?.[0]?.d || '');
  if (dbName.toLowerCase() === 'dbwins_worldfert2') {
    throw new Error('SAFETY_STOP: Giveaway baseline 2026-12-02 must NOT run on dbwins_worldfert2');
  }

  const allEmpCodes = BASELINE_20261202.map(r => r.empCode);
  const allGoodCodes = Array.from(new Set(BASELINE_20261202.flatMap(r => Object.keys(r.items))));

  const empRows = (await effectiveWfQuery(`
    SELECT e.EmpID, RTRIM(e.EmpCode) AS EmpCode, u.Id AS SalesUserId
    FROM dbo.EMEmp e WITH (NOLOCK)
    JOIN wf.AppUser u WITH (NOLOCK) ON u.EmpId = e.EmpID
    WHERE RTRIM(e.EmpCode) IN (${allEmpCodes.map((_, i) => `@e${i}`).join(',')})
  `, Object.fromEntries(allEmpCodes.map((c, i) => [`e${i}`, { type: sql.VarChar(20), value: c }]))))?.recordset || [];
  const empByCode = new Map(empRows.map(r => [String(r.EmpCode).trim(), r]));

  const goodRows = (await effectiveWfQuery(`
    SELECT g.GoodID, RTRIM(g.GoodCode) AS GoodCode, RTRIM(g.GoodName1) AS GoodName
    FROM dbo.EMGood g WITH (NOLOCK)
    WHERE g.GoodGroupID = 1005
      AND RTRIM(g.GoodCode) IN (${allGoodCodes.map((_, i) => `@g${i}`).join(',')})
  `, Object.fromEntries(allGoodCodes.map((c, i) => [`g${i}`, { type: sql.VarChar(50), value: c }]))))?.recordset || [];
  const goodByCode = new Map(goodRows.map(r => [String(r.GoodCode).trim(), r]));

  // Pre-validate every mapping before touching any row
  for (const spec of BASELINE_20261202) {
    if (!empByCode.has(spec.empCode)) {
      throw new Error(`BASELINE_EMP_NOT_FOUND: ${spec.empCode}`);
    }
    for (const goodCode of Object.keys(spec.items)) {
      if (!goodByCode.has(goodCode)) {
        throw new Error(`BASELINE_GOOD_NOT_FOUND: ${goodCode}`);
      }
    }
  }

  const actions = [];
  const uid = actorUserId != null && Number.isSafeInteger(Number(actorUserId)) && Number(actorUserId) > 0
    ? Number(actorUserId)
    : null;

  await effectiveWfTransaction(async (tx) => {
    for (const spec of BASELINE_20261202) {
      const emp = empByCode.get(spec.empCode);
      const salesUserId = Number(emp.SalesUserId);
      const empIdStr = String(emp.EmpID);

      const existingRows = (await txRun(tx, `
        SELECT Id, Region, RegionCode, SalesUserId, GoodId, RTRIM(GoodCode) AS GoodCode,
               Brand, ItemName, BudgetQty
        FROM wf.GiveawayBudget WITH (UPDLOCK, HOLDLOCK)
        WHERE SalesUserId = @su AND PeriodYear = @y
        ORDER BY Id ASC
      `, {
        su: { type: sql.Int, value: salesUserId },
        y: { type: sql.Int, value: BASELINE_PERIOD_YEAR },
      }))?.recordset || [];

      const canonicalRegion = existingRows.find(r => r.Region)?.Region || spec.defaultRegion;
      const canonicalRegionCode = existingRows.find(r => r.RegionCode)?.RegionCode || spec.regionCode;

      const matchedExistingIds = new Set();

      // Detect duplicate (GoodId) rows before mutating
      const dupCheck = new Set();
      for (const r of existingRows) {
        const key = String(r.GoodId || r.GoodCode || '');
        if (key && dupCheck.has(key)) {
          throw new Error(`DUPLICATE_BUDGET_ROW: SalesUserId=${salesUserId} GoodId/Code=${key}`);
        }
        if (key) dupCheck.add(key);
      }

      // 1. Upsert target baseline items
      for (const [goodCode, targetQty] of Object.entries(spec.items)) {
        const good = goodByCode.get(goodCode);
        const goodIdStr = String(good.GoodID);
        const found = existingRows.find(
          r => String(r.GoodId || '') === goodIdStr || String(r.GoodCode || '').trim() === goodCode
        );

        if (found) {
          matchedExistingIds.add(Number(found.Id));
          const oldQty = Number(found.BudgetQty || 0);
          if (Math.abs(oldQty - targetQty) > 0.0001) {
            actions.push({
              op: 'UPDATE',
              budgetId: Number(found.Id),
              empCode: spec.empCode,
              region: canonicalRegion,
              goodCode,
              beforeQty: oldQty,
              afterQty: targetQty,
            });
            if (!dryRun) {
              await txRun(tx, `
                UPDATE wf.GiveawayBudget
                SET BudgetQty = @qty,
                    UpdatedAt = GETUTCDATE()
                WHERE Id = @id
              `, {
                id: { type: sql.Int, value: Number(found.Id) },
                qty: { type: sql.Decimal(12, 2), value: targetQty },
              });
              await effectiveLogChangeEvent(tx, {
                entityType: 'GIVEAWAY_BUDGET',
                entityId: String(found.Id),
                action: 'UPDATE',
                beforeJson: { empCode: spec.empCode, goodCode, budgetQty: oldQty },
                afterJson: { empCode: spec.empCode, goodCode, budgetQty: targetQty },
                reasonCode: 'GIVEAWAY_BASELINE_20261202',
                reasonText: `Baseline 2026-12-02 update ${spec.empCode} ${goodCode}: ${oldQty} -> ${targetQty}`,
                userId: String(uid || 'SYSTEM'),
              });
            }
          } else {
            actions.push({
              op: 'UNCHANGED',
              budgetId: Number(found.Id),
              empCode: spec.empCode,
              region: canonicalRegion,
              goodCode,
              beforeQty: oldQty,
              afterQty: targetQty,
            });
          }
        } else {
          const { brand, itemName } = normalizeBrandAndItem(good);
          actions.push({
            op: 'INSERT',
            budgetId: null,
            empCode: spec.empCode,
            region: canonicalRegion,
            goodCode,
            beforeQty: null,
            afterQty: targetQty,
          });
          if (!dryRun) {
            const ins = await txRun(tx, `
              INSERT INTO wf.GiveawayBudget (
                SalesUserId, EmpId, EmpCode, Region, RegionCode, PeriodYear,
                Brand, ItemName, GoodId, GoodCode, GoodName, BudgetQty,
                CreatedAt, UpdatedAt
              )
              VALUES (
                @su, @ei, @ec, @rg, @rc, @y,
                @br, @it, @gid, @gc, @gn, @qty,
                GETUTCDATE(), GETUTCDATE()
              );
              SELECT CONVERT(INT, SCOPE_IDENTITY()) AS Id;
            `, {
              su: { type: sql.Int, value: salesUserId },
              ei: { type: sql.NVarChar(20), value: empIdStr },
              ec: { type: sql.NVarChar(20), value: spec.empCode },
              rg: { type: sql.NVarChar(60), value: canonicalRegion },
              rc: { type: sql.VarChar(10), value: canonicalRegionCode },
              y: { type: sql.Int, value: BASELINE_PERIOD_YEAR },
              br: { type: sql.NVarChar(50), value: brand },
              it: { type: sql.NVarChar(100), value: itemName },
              gid: { type: sql.VarChar(50), value: goodIdStr },
              gc: { type: sql.NVarChar(50), value: goodCode },
              gn: { type: sql.NVarChar(200), value: good.GoodName },
              qty: { type: sql.Decimal(12, 2), value: targetQty },
            });
            const newId = Number(ins?.recordset?.[0]?.Id || 0);
            await effectiveLogChangeEvent(tx, {
              entityType: 'GIVEAWAY_BUDGET',
              entityId: String(newId),
              action: 'CREATE',
              beforeJson: null,
              afterJson: { empCode: spec.empCode, region: canonicalRegion, goodCode, budgetQty: targetQty },
              reasonCode: 'GIVEAWAY_BASELINE_20261202',
              reasonText: `Baseline 2026-12-02 insert ${spec.empCode} ${goodCode}: ${targetQty}`,
              userId: String(uid || 'SYSTEM'),
            });
          }
        }
      }

      // 2. Zero out existing rows NOT present in target baseline (never DELETE)
      for (const r of existingRows) {
        if (matchedExistingIds.has(Number(r.Id))) continue;
        const oldQty = Number(r.BudgetQty || 0);
        if (Math.abs(oldQty) > 0.0001) {
          actions.push({
            op: 'ZERO',
            budgetId: Number(r.Id),
            empCode: spec.empCode,
            region: canonicalRegion,
            goodCode: r.GoodCode || r.GoodId,
            beforeQty: oldQty,
            afterQty: 0,
          });
          if (!dryRun) {
            await txRun(tx, `
              UPDATE wf.GiveawayBudget
              SET BudgetQty = 0,
                  UpdatedAt = GETUTCDATE()
              WHERE Id = @id
            `, { id: { type: sql.Int, value: Number(r.Id) } });
            await effectiveLogChangeEvent(tx, {
              entityType: 'GIVEAWAY_BUDGET',
              entityId: String(r.Id),
              action: 'UPDATE',
              beforeJson: { empCode: spec.empCode, goodCode: r.GoodCode, budgetQty: oldQty },
              afterJson: { empCode: spec.empCode, goodCode: r.GoodCode, budgetQty: 0 },
              reasonCode: 'GIVEAWAY_BASELINE_20261202',
              reasonText: `Baseline 2026-12-02 zero blank Col F ${spec.empCode} ${r.GoodCode}: ${oldQty} -> 0`,
              userId: String(uid || 'SYSTEM'),
            });
          }
        } else {
          actions.push({
            op: 'UNCHANGED',
            budgetId: Number(r.Id),
            empCode: spec.empCode,
            region: canonicalRegion,
            goodCode: r.GoodCode || r.GoodId,
            beforeQty: 0,
            afterQty: 0,
          });
        }
      }
    }
  }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });

  let syncResult = null;
  if (!dryRun && runSyncAfter) {
    syncResult = await effectiveSyncFn({ actorUserId: uid, force: true });
  }

  return {
    dbName,
    dryRun,
    periodYear: BASELINE_PERIOD_YEAR,
    summary: {
      insert: actions.filter(a => a.op === 'INSERT').length,
      update: actions.filter(a => a.op === 'UPDATE').length,
      zero: actions.filter(a => a.op === 'ZERO').length,
      unchanged: actions.filter(a => a.op === 'UNCHANGED').length,
      total: actions.length,
    },
    actions,
    syncResult,
  };
}

module.exports = {
  BASELINE_PERIOD_YEAR,
  BASELINE_20261202,
  applyGiveawayBaseline20261202,
};
