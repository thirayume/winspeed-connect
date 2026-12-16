/**
 * repair-dec2569-null-empid.js
 *
 * Dry-run by default: reports Sale-App DocuType=103 orders (>= --since, default 2026-12-01),
 * their downstream 104 / 202 / 107 documents with NULL EmpID, and open wf.SalesOrder drafts
 * missing attribution snapshots, along with what wf.usp_ResolveOrderSalesperson resolves.
 *
 * With --apply, repairs NULL EmpID / DeptID (SOHD only; SOInvHD has no DeptID) and NULL
 * attribution snapshot columns inside a single SQL transaction and records
 * EventType='BACKFILL_REPAIR' in wf.SalesAttributionLog.
 *
 * Usage:
 *   node backend/scripts/repair-dec2569-null-empid.js
 *   node backend/scripts/repair-dec2569-null-empid.js --db dbwins_worldfert9_uat --since 2026-12-01
 *   node backend/scripts/repair-dec2569-null-empid.js --db dbwins_worldfert9_uat --apply
 */
'use strict';

const path = require('path');

function parseArgs(argv) {
  let dbName = 'dbwins_worldfert9_uat';
  let since = '2026-12-01';
  let apply = false;
  let explicitDb = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--db' && argv[i + 1]) {
      dbName = String(argv[++i]).trim();
      explicitDb = true;
    } else if (arg.startsWith('--db=')) {
      dbName = String(arg.slice(5)).trim();
      explicitDb = true;
    } else if (arg === '--since' && argv[i + 1]) {
      since = String(argv[++i]).trim();
    } else if (arg.startsWith('--since=')) {
      since = String(arg.slice(8)).trim();
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node backend/scripts/repair-dec2569-null-empid.js [--db <name>] [--since <YYYY-MM-DD>] [--apply]');
      process.exit(0);
    }
  }

  if (!dbName || !/^[A-Za-z0-9_]+$/.test(dbName)) {
    throw new Error(`Invalid --db name: ${dbName}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) {
    throw new Error(`Invalid --since date (expected YYYY-MM-DD): ${since}`);
  }

  return { dbName, since, apply, explicitDb };
}

const opts = parseArgs(process.argv.slice(2));

require('dotenv').config({ path: path.resolve(__dirname, '..', '.env'), quiet: true });
process.env.DB_NAME = opts.dbName;
if (opts.explicitDb || !process.env.REMOTE_B_DB_NAME) {
  process.env.REMOTE_B_DB_NAME = opts.dbName;
}

const { sql, pools, closeAll, DEFAULT_TARGET } = require('../db');

async function resolveAttribution(executor, params) {
  const req = executor.request()
    .input('CustId', sql.Int, params.custId || null)
    .input('RequestedSalesUserId', sql.Int, params.requestedSalesUserId || null)
    .input('EnteredByUserId', sql.Int, params.enteredByUserId || null)
    .input('EnteredActorUserId', sql.Int, params.enteredActorUserId || null)
    .output('ResolvedSalesUserId', sql.Int)
    .output('ResolvedEmpId', sql.Int)
    .output('ResolvedDeptId', sql.Int)
    .output('CustomerPrimaryEmpId', sql.Int)
    .output('CustomerPrimarySalesUserId', sql.Int)
    .output('EmpIdSource', sql.NVarChar(40));

  const res = await req.execute('wf.usp_ResolveOrderSalesperson');
  return {
    resolvedSalesUserId: res.output.ResolvedSalesUserId ?? null,
    resolvedEmpId: res.output.ResolvedEmpId ?? null,
    resolvedDeptId: res.output.ResolvedDeptId ?? null,
    customerPrimaryEmpId: res.output.CustomerPrimaryEmpId ?? null,
    customerPrimarySalesUserId: res.output.CustomerPrimarySalesUserId ?? null,
    empIdSource: res.output.EmpIdSource || 'UNRESOLVED',
  };
}

async function checkPrerequisites(pool) {
  const res = await pool.request().query(`
    SELECT
      CASE WHEN OBJECT_ID('wf.usp_ResolveOrderSalesperson', 'P') IS NOT NULL THEN 1 ELSE 0 END AS HasResolveProc,
      CASE WHEN OBJECT_ID('wf.SalesAttributionLog', 'U') IS NOT NULL THEN 1 ELSE 0 END AS HasLogTable,
      CASE WHEN COL_LENGTH('wf.SalesOrder', 'ResolvedEmpId') IS NOT NULL THEN 1 ELSE 0 END AS HasSoCols,
      CASE WHEN COL_LENGTH('wf.SalesOrderExt', 'ResolvedEmpId') IS NOT NULL THEN 1 ELSE 0 END AS HasExtCols
  `);
  const row = res.recordset[0] || {};
  if (!row.HasResolveProc || !row.HasLogTable || !row.HasSoCols || !row.HasExtCols) {
    throw new Error('Migration 318 prerequisites missing (wf.usp_ResolveOrderSalesperson / wf.SalesAttributionLog / snapshot columns)');
  }
}

async function loadSaleApp103Chains(pool, since) {
  const orderRes = await pool.request()
    .input('Since', sql.Date, since)
    .query(`
      SELECT
        h103.SOID AS Soid103,
        LTRIM(RTRIM(ISNULL(h103.DocuNo, ''))) AS DocuNo103,
        LTRIM(RTRIM(ISNULL(h103.AppvDocuNo, ''))) AS AppvDocuNo103,
        CONVERT(VARCHAR(10), h103.DocuDate, 23) AS DocuDate103,
        h103.CustID AS CustId,
        h103.EmpID AS CurrentEmpId103,
        h103.DeptID AS CurrentDeptId103,
        COALESCE(e.SourceDraftId, soByRes.Id) AS SalesOrderId,
        CASE WHEN e.SOID IS NOT NULL THEN 1 ELSE 0 END AS HasExtRow,
        e.ResolvedEmpId AS ExtResolvedEmpId,
        e.CustomerPrimaryEmpId AS ExtCustomerPrimaryEmpId,
        soByAny.ResolvedEmpId AS DraftResolvedEmpId,
        soByAny.CustomerPrimaryEmpId AS DraftCustomerPrimaryEmpId,
        COALESCE(e.SalesUserId, soByAny.SalesUserId) AS RequestedSalesUserId,
        COALESCE(e.EnteredByUserId, soByAny.EnteredByUserId) AS EnteredByUserId,
        COALESCE(e.EnteredActorUserId, soByAny.EnteredActorUserId) AS EnteredActorUserId
      FROM dbo.SOHD h103
      LEFT JOIN wf.SalesOrderExt e ON e.SOID = CONVERT(VARCHAR(50), h103.SOID)
      LEFT JOIN wf.SalesOrder soByRes ON soByRes.ReservedSOID = h103.SOID
      LEFT JOIN wf.SalesOrder soByAny ON soByAny.Id = COALESCE(e.SourceDraftId, soByRes.Id)
      WHERE h103.DocuType = 103
        AND h103.DocuDate >= @Since
        AND ISNULL(h103.DocuStatus, '') <> 'C'
        AND (e.SOID IS NOT NULL OR soByRes.Id IS NOT NULL)
      ORDER BY h103.DocuDate, h103.SOID
    `);

  const chains = [];
  for (const row of orderRes.recordset) {
    const resolved = await resolveAttribution(pool, {
      custId: row.CustId,
      requestedSalesUserId: row.RequestedSalesUserId,
      enteredByUserId: row.EnteredByUserId,
      enteredActorUserId: row.EnteredActorUserId,
    });

    const ref104Res = await pool.request()
      .input('Soid103', sql.Int, row.Soid103)
      .input('DocuNo103', sql.VarChar(50), row.DocuNo103 || '')
      .input('AppvDocuNo103', sql.VarChar(50), row.AppvDocuNo103 || '')
      .query(`
        SELECT DISTINCT
          h104.SOID AS Soid104,
          LTRIM(RTRIM(ISNULL(h104.DocuNo, ''))) AS DocuNo104,
          h104.EmpID AS CurrentEmpId104
        FROM dbo.SOHD h104
        WHERE h104.DocuType = 104
          AND ISNULL(h104.DocuStatus, '') <> 'C'
          AND (
            EXISTS (SELECT 1 FROM dbo.SODT d104 WHERE d104.SOID = h104.SOID AND d104.RefSOID = @Soid103)
            OR (@DocuNo103 <> '' AND LTRIM(RTRIM(ISNULL(h104.RefNo, ''))) = @DocuNo103)
            OR (@AppvDocuNo103 <> '' AND LTRIM(RTRIM(ISNULL(h104.RefNo, ''))) = @AppvDocuNo103)
          )
      `);

    const docs104 = ref104Res.recordset || [];
    const docs202 = [];
    const docs107 = [];
    const seen202 = new Set();
    const seen107 = new Set();

    for (const d104 of docs104) {
      const res202 = await pool.request()
        .input('Soid104', sql.Int, d104.Soid104)
        .input('DocuNo104', sql.VarChar(50), d104.DocuNo104 || '')
        .query(`
          SELECT DISTINCT
            i202.SOInvID AS SoInvId,
            LTRIM(RTRIM(ISNULL(i202.DocuNo, ''))) AS DocuNo,
            i202.EmpID AS CurrentEmpId
          FROM dbo.SOInvHD i202
          WHERE i202.DocuType = 202
            AND ISNULL(i202.DocuStatus, '') <> 'C'
            AND (
              i202.RefSOID = @Soid104
              OR (@DocuNo104 <> '' AND LTRIM(RTRIM(ISNULL(i202.SONo, ''))) = @DocuNo104)
              OR EXISTS (
                SELECT 1
                FROM dbo.SOInvDT dt
                WHERE dt.SOInvID = i202.SOInvID
                  AND (
                    dt.RefID = @Soid104
                    OR (@DocuNo104 <> '' AND LTRIM(RTRIM(ISNULL(dt.RefDocuno, ''))) = @DocuNo104)
                  )
              )
            )
        `);
      for (const r202 of res202.recordset || []) {
        if (!seen202.has(r202.SoInvId)) {
          seen202.add(r202.SoInvId);
          docs202.push(r202);
        }
      }
    }

    const refIds = [...docs104.map(x => x.Soid104), ...docs202.map(x => x.SoInvId)];
    const refNos = [
      ...docs104.map(x => x.DocuNo104).filter(Boolean),
      ...docs202.map(x => x.DocuNo).filter(Boolean),
    ];

    if (refIds.length > 0 || refNos.length > 0) {
      const idCsv = refIds.length ? refIds.join(',') : '-1';
      const noSet = new Set(refNos);
      const cand107Res = await pool.request()
        .input('Since', sql.Date, since)
        .query(`
          SELECT DISTINCT
            i107.SOInvID AS SoInvId,
            LTRIM(RTRIM(ISNULL(i107.DocuNo, ''))) AS DocuNo,
            i107.EmpID AS CurrentEmpId,
            i107.RefSOID AS HdRefSoid,
            LTRIM(RTRIM(ISNULL(i107.SONo, ''))) AS HdSoNo,
            dt.RefID AS DtRefId,
            LTRIM(RTRIM(ISNULL(dt.RefDocuno, ''))) AS DtRefDocuno
          FROM dbo.SOInvHD i107
          LEFT JOIN dbo.SOInvDT dt ON dt.SOInvID = i107.SOInvID
          WHERE i107.DocuType = 107
            AND ISNULL(i107.DocuStatus, '') <> 'C'
            AND i107.DocuDate >= @Since
            AND (
              i107.RefSOID IN (${idCsv})
              OR dt.RefID IN (${idCsv})
              OR LTRIM(RTRIM(ISNULL(i107.SONo, ''))) <> ''
              OR LTRIM(RTRIM(ISNULL(dt.RefDocuno, ''))) <> ''
            )
        `);
      for (const r107 of cand107Res.recordset || []) {
        const matchesId = refIds.includes(r107.DtRefId) || refIds.includes(r107.HdRefSoid);
        const matchesNo = (r107.DtRefDocuno && noSet.has(r107.DtRefDocuno))
          || (r107.HdSoNo && noSet.has(r107.HdSoNo));
        if ((matchesId || matchesNo) && !seen107.has(r107.SoInvId)) {
          seen107.add(r107.SoInvId);
          docs107.push({
            SoInvId: r107.SoInvId,
            DocuNo: r107.DocuNo,
            CurrentEmpId: r107.CurrentEmpId,
          });
        }
      }
    }

    const null103 = row.CurrentEmpId103 == null;
    const nullExt = row.HasExtRow === 1 && (row.ExtResolvedEmpId == null || row.ExtCustomerPrimaryEmpId == null);
    const nullSo = row.SalesOrderId != null && (row.DraftResolvedEmpId == null || row.DraftCustomerPrimaryEmpId == null);
    const null104 = docs104.filter(d => d.CurrentEmpId104 == null);
    const null202 = docs202.filter(d => d.CurrentEmpId == null);
    const null107 = docs107.filter(d => d.CurrentEmpId == null);

    if (null103 || nullExt || nullSo || null104.length || null202.length || null107.length) {
      chains.push({
        order103: row,
        resolved,
        null103,
        nullExt,
        nullSo,
        null104,
        null202,
        null107,
      });
    }
  }

  return chains;
}

async function loadOpenDraftsMissingAttribution(pool, since) {
  const res = await pool.request()
    .input('Since', sql.Date, since)
    .query(`
      SELECT
        Id AS SalesOrderId,
        CustId,
        SalesUserId AS RequestedSalesUserId,
        EnteredByUserId,
        EnteredActorUserId,
        Status,
        ReservedSOID,
        CustomerPrimaryEmpId,
        ResolvedEmpId
      FROM wf.SalesOrder
      WHERE Status NOT IN ('CONFIRMED', 'CANCELLED', 'DELETED')
        AND ReservedSOID IS NULL
        AND COALESCE(RequestedAt, CreatedAt) >= @Since
        AND (ResolvedEmpId IS NULL OR CustomerPrimaryEmpId IS NULL)
      ORDER BY Id
    `);

  const drafts = [];
  for (const row of res.recordset || []) {
    const resolved = await resolveAttribution(pool, {
      custId: row.CustId,
      requestedSalesUserId: row.RequestedSalesUserId,
      enteredByUserId: row.EnteredByUserId,
      enteredActorUserId: row.EnteredActorUserId,
    });
    drafts.push({ draft: row, resolved });
  }
  return drafts;
}

async function insertRepairLog(tx, entry) {
  await new sql.Request(tx)
    .input('EntityType', sql.VarChar(20), entry.entityType)
    .input('SalesOrderId', sql.Int, entry.salesOrderId ?? null)
    .input('SOID', sql.Int, entry.soid ?? null)
    .input('SOInvID', sql.Int, entry.soInvId ?? null)
    .input('DocuNo', sql.NVarChar(40), entry.docuNo || null)
    .input('DocuType', sql.Int, entry.docuType ?? null)
    .input('CustId', sql.Int, entry.custId ?? null)
    .input('CustomerPrimaryEmpId', sql.Int, entry.resolved.customerPrimaryEmpId)
    .input('CustomerPrimarySalesUserId', sql.Int, entry.resolved.customerPrimarySalesUserId)
    .input('ResolvedEmpId', sql.Int, entry.resolved.resolvedEmpId)
    .input('ResolvedDeptId', sql.Int, entry.resolved.resolvedDeptId)
    .input('ResolvedSalesUserId', sql.Int, entry.resolved.resolvedSalesUserId)
    .input('EffectiveUserId', sql.Int, entry.resolved.resolvedSalesUserId ?? entry.enteredByUserId ?? null)
    .input('ActorUserId', sql.Int, entry.enteredActorUserId ?? entry.enteredByUserId ?? null)
    .input('EmpIdSource', sql.NVarChar(40), entry.resolved.empIdSource || 'UNRESOLVED')
    .input('Note', sql.NVarChar(500), entry.note)
    .query(`
      INSERT INTO wf.SalesAttributionLog (
        EntityType, EventType, SalesOrderId, SOID, SOInvID, QuotationId,
        DocuNo, DocuType, CustId,
        CustomerPrimaryEmpId, CustomerPrimarySalesUserId,
        ResolvedEmpId, ResolvedDeptId, ResolvedSalesUserId,
        EffectiveUserId, ActorUserId, EmpIdSource, Note
      )
      VALUES (
        @EntityType, 'BACKFILL_REPAIR', @SalesOrderId, @SOID, @SOInvID, NULL,
        @DocuNo, @DocuType, @CustId,
        @CustomerPrimaryEmpId, @CustomerPrimarySalesUserId,
        @ResolvedEmpId, @ResolvedDeptId, @ResolvedSalesUserId,
        @EffectiveUserId, @ActorUserId, @EmpIdSource, @Note
      )
    `);
}

async function applyRepairs(ownerPool, chains, drafts) {
  const tx = new sql.Transaction(ownerPool);
  await tx.begin();

  const applied = {
    so103: 0,
    ext: 0,
    soDraft: 0,
    so104: 0,
    inv202: 0,
    inv107: 0,
    openDrafts: 0,
    logs: 0,
    skippedUnresolved: 0,
  };

  try {
    for (const item of chains) {
      const { order103: o, resolved } = item;
      if (resolved.resolvedEmpId == null) {
        applied.skippedUnresolved += 1;
        continue;
      }

      if (item.null103) {
        const r = await new sql.Request(tx)
          .input('SOID', sql.Int, o.Soid103)
          .input('EmpId', sql.Int, resolved.resolvedEmpId)
          .input('DeptId', sql.Int, resolved.resolvedDeptId)
          .query(`
            UPDATE dbo.SOHD
            SET EmpID = @EmpId,
                DeptID = COALESCE(DeptID, @DeptId)
            WHERE SOID = @SOID AND DocuType = 103 AND EmpID IS NULL
          `);
        if ((r.rowsAffected?.[0] || 0) > 0) {
          applied.so103 += 1;
          await insertRepairLog(tx, {
            entityType: 'SO_103',
            salesOrderId: o.SalesOrderId,
            soid: o.Soid103,
            docuNo: o.DocuNo103,
            docuType: 103,
            custId: o.CustId,
            enteredByUserId: o.EnteredByUserId,
            enteredActorUserId: o.EnteredActorUserId,
            resolved,
            note: 'repair-dec2569-null-empid: dbo.SOHD(103).EmpID',
          });
          applied.logs += 1;
        }
      }

      if (item.nullExt) {
        const r = await new sql.Request(tx)
          .input('SOID', sql.VarChar(50), String(o.Soid103))
          .input('RSalesUser', sql.Int, resolved.resolvedSalesUserId)
          .input('CPEmp', sql.Int, resolved.customerPrimaryEmpId)
          .input('CPUser', sql.Int, resolved.customerPrimarySalesUserId)
          .input('REmp', sql.Int, resolved.resolvedEmpId)
          .input('Src', sql.NVarChar(40), resolved.empIdSource)
          .query(`
            UPDATE wf.SalesOrderExt
            SET SalesUserId = COALESCE(@RSalesUser, SalesUserId),
                CustomerPrimaryEmpId = COALESCE(CustomerPrimaryEmpId, @CPEmp),
                CustomerPrimarySalesUserId = COALESCE(CustomerPrimarySalesUserId, @CPUser),
                ResolvedEmpId = COALESCE(ResolvedEmpId, @REmp),
                EmpIdSource = COALESCE(EmpIdSource, @Src)
            WHERE SOID = @SOID
              AND (ResolvedEmpId IS NULL OR CustomerPrimaryEmpId IS NULL)
          `);
        applied.ext += r.rowsAffected?.[0] || 0;
      }

      if (item.nullSo && o.SalesOrderId != null) {
        const r = await new sql.Request(tx)
          .input('Id', sql.Int, o.SalesOrderId)
          .input('RSalesUser', sql.Int, resolved.resolvedSalesUserId)
          .input('CPEmp', sql.Int, resolved.customerPrimaryEmpId)
          .input('CPUser', sql.Int, resolved.customerPrimarySalesUserId)
          .input('REmp', sql.Int, resolved.resolvedEmpId)
          .input('Src', sql.NVarChar(40), resolved.empIdSource)
          .query(`
            UPDATE wf.SalesOrder
            SET SalesUserId = COALESCE(@RSalesUser, SalesUserId),
                CustomerPrimaryEmpId = COALESCE(CustomerPrimaryEmpId, @CPEmp),
                CustomerPrimarySalesUserId = COALESCE(CustomerPrimarySalesUserId, @CPUser),
                ResolvedEmpId = COALESCE(ResolvedEmpId, @REmp),
                EmpIdSource = COALESCE(EmpIdSource, @Src)
            WHERE Id = @Id
              AND (ResolvedEmpId IS NULL OR CustomerPrimaryEmpId IS NULL)
          `);
        applied.soDraft += r.rowsAffected?.[0] || 0;
      }

      for (const d104 of item.null104) {
        const r = await new sql.Request(tx)
          .input('SOID', sql.Int, d104.Soid104)
          .input('EmpId', sql.Int, resolved.resolvedEmpId)
          .input('DeptId', sql.Int, resolved.resolvedDeptId)
          .query(`
            UPDATE dbo.SOHD
            SET EmpID = @EmpId,
                DeptID = COALESCE(DeptID, @DeptId)
            WHERE SOID = @SOID AND DocuType = 104 AND EmpID IS NULL
          `);
        if ((r.rowsAffected?.[0] || 0) > 0) {
          applied.so104 += 1;
          await insertRepairLog(tx, {
            entityType: 'SO_104',
            salesOrderId: o.SalesOrderId,
            soid: d104.Soid104,
            docuNo: d104.DocuNo104,
            docuType: 104,
            custId: o.CustId,
            enteredByUserId: o.EnteredByUserId,
            enteredActorUserId: o.EnteredActorUserId,
            resolved,
            note: `repair-dec2569-null-empid: dbo.SOHD(104).EmpID from SOID=${o.Soid103}`,
          });
          applied.logs += 1;
        }
      }

      for (const d202 of item.null202) {
        const r = await new sql.Request(tx)
          .input('SOInvID', sql.Int, d202.SoInvId)
          .input('EmpId', sql.Int, resolved.resolvedEmpId)
          .query(`
            UPDATE dbo.SOInvHD
            SET EmpID = @EmpId
            WHERE SOInvID = @SOInvID AND DocuType = 202 AND EmpID IS NULL
          `);
        if ((r.rowsAffected?.[0] || 0) > 0) {
          applied.inv202 += 1;
          await insertRepairLog(tx, {
            entityType: 'INV_202',
            salesOrderId: o.SalesOrderId,
            soInvId: d202.SoInvId,
            docuNo: d202.DocuNo,
            docuType: 202,
            custId: o.CustId,
            enteredByUserId: o.EnteredByUserId,
            enteredActorUserId: o.EnteredActorUserId,
            resolved,
            note: `repair-dec2569-null-empid: dbo.SOInvHD(202).EmpID from SOID=${o.Soid103}`,
          });
          applied.logs += 1;
        }
      }

      for (const d107 of item.null107) {
        const r = await new sql.Request(tx)
          .input('SOInvID', sql.Int, d107.SoInvId)
          .input('EmpId', sql.Int, resolved.resolvedEmpId)
          .query(`
            UPDATE dbo.SOInvHD
            SET EmpID = @EmpId
            WHERE SOInvID = @SOInvID AND DocuType = 107 AND EmpID IS NULL
          `);
        if ((r.rowsAffected?.[0] || 0) > 0) {
          applied.inv107 += 1;
          await insertRepairLog(tx, {
            entityType: 'INV_107',
            salesOrderId: o.SalesOrderId,
            soInvId: d107.SoInvId,
            docuNo: d107.DocuNo,
            docuType: 107,
            custId: o.CustId,
            enteredByUserId: o.EnteredByUserId,
            enteredActorUserId: o.EnteredActorUserId,
            resolved,
            note: `repair-dec2569-null-empid: dbo.SOInvHD(107).EmpID from SOID=${o.Soid103}`,
          });
          applied.logs += 1;
        }
      }
    }

    for (const item of drafts) {
      const { draft: d, resolved } = item;
      if (resolved.resolvedEmpId == null) {
        applied.skippedUnresolved += 1;
        continue;
      }
      const r = await new sql.Request(tx)
        .input('Id', sql.Int, d.SalesOrderId)
        .input('RSalesUser', sql.Int, resolved.resolvedSalesUserId)
        .input('CPEmp', sql.Int, resolved.customerPrimaryEmpId)
        .input('CPUser', sql.Int, resolved.customerPrimarySalesUserId)
        .input('REmp', sql.Int, resolved.resolvedEmpId)
        .input('Src', sql.NVarChar(40), resolved.empIdSource)
        .query(`
          UPDATE wf.SalesOrder
          SET SalesUserId = COALESCE(@RSalesUser, SalesUserId),
              CustomerPrimaryEmpId = COALESCE(CustomerPrimaryEmpId, @CPEmp),
              CustomerPrimarySalesUserId = COALESCE(CustomerPrimarySalesUserId, @CPUser),
              ResolvedEmpId = COALESCE(ResolvedEmpId, @REmp),
              EmpIdSource = COALESCE(EmpIdSource, @Src)
          WHERE Id = @Id
            AND (ResolvedEmpId IS NULL OR CustomerPrimaryEmpId IS NULL)
        `);
      if ((r.rowsAffected?.[0] || 0) > 0) {
        applied.openDrafts += 1;
        await insertRepairLog(tx, {
          entityType: 'DRAFT',
          salesOrderId: d.SalesOrderId,
          custId: d.CustId,
          enteredByUserId: d.EnteredByUserId,
          enteredActorUserId: d.EnteredActorUserId,
          resolved,
          note: `repair-dec2569-null-empid: open draft Status=${d.Status}`,
        });
        applied.logs += 1;
      }
    }

    await tx.commit();
    return applied;
  } catch (err) {
    try { await tx.rollback(); } catch (_) {}
    throw err;
  }
}

async function main() {
  const entry = DEFAULT_TARGET === 'onprem'
    ? pools('onprem', opts.dbName)
    : pools(DEFAULT_TARGET);
  await entry.ready;

  const readerPool = entry.readerPool;
  const ownerPool = entry.ownerPool;

  await checkPrerequisites(readerPool);

  console.log(`[repair-dec2569-null-empid] target=${DEFAULT_TARGET} db=${opts.dbName} since=${opts.since} mode=${opts.apply ? 'APPLY' : 'DRY_RUN'}`);

  const chains = await loadSaleApp103Chains(readerPool, opts.since);
  const drafts = await loadOpenDraftsMissingAttribution(readerPool, opts.since);

  const summary = {
    chainsAffected: chains.length,
    null103Count: chains.filter(c => c.null103).length,
    nullExtCount: chains.filter(c => c.nullExt).length,
    nullLinkedSoCount: chains.filter(c => c.nullSo).length,
    null104Count: chains.reduce((n, c) => n + c.null104.length, 0),
    null202Count: chains.reduce((n, c) => n + c.null202.length, 0),
    null107Count: chains.reduce((n, c) => n + c.null107.length, 0),
    openDraftsMissingCount: drafts.length,
    unresolvedChainCount: chains.filter(c => c.resolved.resolvedEmpId == null).length,
  };

  console.log('Summary:', JSON.stringify(summary));

  if (chains.length > 0) {
    console.table(chains.map(c => ({
      SOID103: c.order103.Soid103,
      DocuNo103: c.order103.DocuNo103,
      DocuDate: c.order103.DocuDate103,
      CustId: c.order103.CustId,
      CurEmp103: c.order103.CurrentEmpId103,
      Null104: c.null104.map(x => x.DocuNo104).join(',') || '-',
      Null202: c.null202.map(x => x.DocuNo).join(',') || '-',
      Null107: c.null107.map(x => x.DocuNo).join(',') || '-',
      ResolvedEmpId: c.resolved.resolvedEmpId,
      ResolvedDeptId: c.resolved.resolvedDeptId,
      Source: c.resolved.empIdSource,
    })));
  }

  if (drafts.length > 0) {
    console.table(drafts.map(d => ({
      SalesOrderId: d.draft.SalesOrderId,
      Status: d.draft.Status,
      CustId: d.draft.CustId,
      ResolvedEmpId: d.resolved.resolvedEmpId,
      CustomerPrimaryEmpId: d.resolved.customerPrimaryEmpId,
      Source: d.resolved.empIdSource,
    })));
  }

  if (!opts.apply) {
    console.log('[DRY_RUN] No database writes performed. Re-run with --apply to commit.');
    return 0;
  }

  const applied = await applyRepairs(ownerPool, chains, drafts);
  console.log('[APPLIED]', JSON.stringify(applied));
  return 0;
}

if (require.main === module) {
  main()
    .then(async (code) => {
      await closeAll();
      process.exit(code);
    })
    .catch(async (err) => {
      console.error('[ERROR]', err && err.message ? err.message : err);
      await closeAll().catch(() => {});
      process.exit(1);
    });
}

module.exports = { parseArgs };
