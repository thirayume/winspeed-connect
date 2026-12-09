-- @transaction
-- Migration 314:
-- Add nullable audit-trace columns on wf.SalesTrip, wf.SalesOrder, wf.SalesOrderExt,
-- and wf.Quotation for creator, last-editor, and Access-As actor attribution, plus
-- an idempotent one-time backfill from existing audit/lifecycle columns.
-- Strictly wf.* schema only (zero dbo.* changes; wf.sp_ConfirmSalesOrder untouched).
-- SQL Server 2008 R2 compatible (compat level 80).
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.SalesTrip', 'U') IS NULL
 OR OBJECT_ID('wf.SalesOrder', 'U') IS NULL
 OR OBJECT_ID('wf.SalesOrderExt', 'U') IS NULL
 OR OBJECT_ID('wf.Quotation', 'U') IS NULL
 OR OBJECT_ID('wf.SalesOrderAudit', 'U') IS NULL
BEGIN
    RAISERROR('MIGRATION_314_PREREQUISITE_REQUIRED', 16, 1);
    RETURN;
END;
GO

-- 1. wf.SalesTrip (4 columns)
IF COL_LENGTH('wf.SalesTrip', 'CreatedActorUserId') IS NULL
    ALTER TABLE wf.SalesTrip ADD CreatedActorUserId INT NULL;
GO

IF COL_LENGTH('wf.SalesTrip', 'UpdatedBy') IS NULL
    ALTER TABLE wf.SalesTrip ADD UpdatedBy INT NULL;
GO

IF COL_LENGTH('wf.SalesTrip', 'UpdatedActorUserId') IS NULL
    ALTER TABLE wf.SalesTrip ADD UpdatedActorUserId INT NULL;
GO

IF COL_LENGTH('wf.SalesTrip', 'UpdatedAt') IS NULL
    ALTER TABLE wf.SalesTrip ADD UpdatedAt DATETIME2 NULL;
GO

-- 2. wf.SalesOrder (3 columns)
IF COL_LENGTH('wf.SalesOrder', 'EnteredActorUserId') IS NULL
    ALTER TABLE wf.SalesOrder ADD EnteredActorUserId INT NULL;
GO

IF COL_LENGTH('wf.SalesOrder', 'UpdatedBy') IS NULL
    ALTER TABLE wf.SalesOrder ADD UpdatedBy INT NULL;
GO

IF COL_LENGTH('wf.SalesOrder', 'UpdatedActorUserId') IS NULL
    ALTER TABLE wf.SalesOrder ADD UpdatedActorUserId INT NULL;
GO

-- 3. wf.SalesOrderExt (3 columns)
IF COL_LENGTH('wf.SalesOrderExt', 'EnteredActorUserId') IS NULL
    ALTER TABLE wf.SalesOrderExt ADD EnteredActorUserId INT NULL;
GO

IF COL_LENGTH('wf.SalesOrderExt', 'UpdatedBy') IS NULL
    ALTER TABLE wf.SalesOrderExt ADD UpdatedBy INT NULL;
GO

IF COL_LENGTH('wf.SalesOrderExt', 'UpdatedActorUserId') IS NULL
    ALTER TABLE wf.SalesOrderExt ADD UpdatedActorUserId INT NULL;
GO

-- 4. wf.Quotation (4 columns)
IF COL_LENGTH('wf.Quotation', 'EnteredByUserId') IS NULL
    ALTER TABLE wf.Quotation ADD EnteredByUserId INT NULL;
GO

IF COL_LENGTH('wf.Quotation', 'EnteredActorUserId') IS NULL
    ALTER TABLE wf.Quotation ADD EnteredActorUserId INT NULL;
GO

IF COL_LENGTH('wf.Quotation', 'UpdatedBy') IS NULL
    ALTER TABLE wf.Quotation ADD UpdatedBy INT NULL;
GO

IF COL_LENGTH('wf.Quotation', 'UpdatedActorUserId') IS NULL
    ALTER TABLE wf.Quotation ADD UpdatedActorUserId INT NULL;
GO

-- 5. Idempotent one-time historical backfill (runs in its own batch after ALTER TABLE)

-- 5a. wf.SalesOrder: EnteredActorUserId from earliest CREATED audit row where actor differs
;WITH DraftCreateAudit AS (
    SELECT
        so.Id AS DraftId,
        a.ActorUserId,
        ROW_NUMBER() OVER (PARTITION BY so.Id ORDER BY a.CreatedAt ASC, a.Id ASC) AS rn
    FROM wf.SalesOrder so
    INNER JOIN wf.SalesOrderAudit a
        ON a.SoId = CAST(so.Id AS VARCHAR(50))
    WHERE so.EnteredActorUserId IS NULL
      AND a.Action = N'CREATED'
      AND a.ActorUserId IS NOT NULL
      AND a.ActorUserId <> a.UserId
)
UPDATE so
SET so.EnteredActorUserId = dca.ActorUserId
FROM wf.SalesOrder so
INNER JOIN DraftCreateAudit dca
    ON dca.DraftId = so.Id
   AND dca.rn = 1
WHERE so.EnteredActorUserId IS NULL;

-- 5b. wf.SalesOrder: UpdatedBy & UpdatedActorUserId from latest non-CREATED row (or latest overall when updated >2s after create)
;WITH DraftUpdateAudit AS (
    SELECT
        so.Id AS DraftId,
        a.UserId,
        CASE
            WHEN a.ActorUserId IS NOT NULL AND a.ActorUserId <> a.UserId THEN a.ActorUserId
            ELSE NULL
        END AS EffectiveActorUserId,
        ROW_NUMBER() OVER (
            PARTITION BY so.Id
            ORDER BY CASE WHEN a.Action <> N'CREATED' THEN 0 ELSE 1 END, a.CreatedAt DESC, a.Id DESC
        ) AS rn
    FROM wf.SalesOrder so
    INNER JOIN wf.SalesOrderAudit a
        ON a.SoId = CAST(so.Id AS VARCHAR(50))
    WHERE so.UpdatedBy IS NULL
      AND (
          a.Action <> N'CREATED'
          OR so.UpdatedAt > DATEADD(second, 2, so.CreatedAt)
      )
)
UPDATE so
SET so.UpdatedBy = dua.UserId,
    so.UpdatedActorUserId = dua.EffectiveActorUserId
FROM wf.SalesOrder so
INNER JOIN DraftUpdateAudit dua
    ON dua.DraftId = so.Id
   AND dua.rn = 1
WHERE so.UpdatedBy IS NULL;

-- 5c. wf.SalesOrderExt: EnteredActorUserId from earliest CREATED audit row (matching SOID or SourceDraftId)
;WITH ExtCreateAudit AS (
    SELECT
        ext.SOID,
        a.ActorUserId,
        ROW_NUMBER() OVER (PARTITION BY ext.SOID ORDER BY a.CreatedAt ASC, a.Id ASC) AS rn
    FROM wf.SalesOrderExt ext
    INNER JOIN wf.SalesOrderAudit a
        ON a.SoId = CAST(ext.SOID AS VARCHAR(50))
        OR (ext.SourceDraftId IS NOT NULL AND a.SoId = CAST(ext.SourceDraftId AS VARCHAR(50)))
    WHERE ext.EnteredActorUserId IS NULL
      AND a.Action = N'CREATED'
      AND a.ActorUserId IS NOT NULL
      AND a.ActorUserId <> a.UserId
)
UPDATE ext
SET ext.EnteredActorUserId = eca.ActorUserId
FROM wf.SalesOrderExt ext
INNER JOIN ExtCreateAudit eca
    ON eca.SOID = ext.SOID
   AND eca.rn = 1
WHERE ext.EnteredActorUserId IS NULL;

-- 5d. wf.SalesOrderExt: UpdatedBy & UpdatedActorUserId from latest audit row (matching SOID or SourceDraftId)
;WITH ExtUpdateAudit AS (
    SELECT
        ext.SOID,
        a.UserId,
        CASE
            WHEN a.ActorUserId IS NOT NULL AND a.ActorUserId <> a.UserId THEN a.ActorUserId
            ELSE NULL
        END AS EffectiveActorUserId,
        ROW_NUMBER() OVER (
            PARTITION BY ext.SOID
            ORDER BY CASE WHEN a.Action <> N'CREATED' THEN 0 ELSE 1 END, a.CreatedAt DESC, a.Id DESC
        ) AS rn
    FROM wf.SalesOrderExt ext
    INNER JOIN wf.SalesOrderAudit a
        ON a.SoId = CAST(ext.SOID AS VARCHAR(50))
        OR (ext.SourceDraftId IS NOT NULL AND a.SoId = CAST(ext.SourceDraftId AS VARCHAR(50)))
    WHERE ext.UpdatedBy IS NULL
      AND (
          a.Action <> N'CREATED'
          OR ext.UpdatedAt > DATEADD(second, 2, ext.CreatedAt)
      )
)
UPDATE ext
SET ext.UpdatedBy = eua.UserId,
    ext.UpdatedActorUserId = eua.EffectiveActorUserId
FROM wf.SalesOrderExt ext
INNER JOIN ExtUpdateAudit eua
    ON eua.SOID = ext.SOID
   AND eua.rn = 1
WHERE ext.UpdatedBy IS NULL;

-- 5e. wf.Quotation: EnteredByUserId fallback to SalesUserId
UPDATE wf.Quotation
SET EnteredByUserId = SalesUserId
WHERE EnteredByUserId IS NULL
  AND SalesUserId IS NOT NULL;

-- 5f. wf.SalesTrip: UpdatedBy & UpdatedAt from the later of SaleConfirmed* and WarehouseAck*
UPDATE wf.SalesTrip
SET UpdatedBy = CASE
        WHEN WarehouseAckBy IS NOT NULL AND SaleConfirmedBy IS NOT NULL THEN
            CASE
                WHEN WarehouseAckAt IS NOT NULL AND (SaleConfirmedAt IS NULL OR WarehouseAckAt >= SaleConfirmedAt) THEN WarehouseAckBy
                WHEN SaleConfirmedAt IS NOT NULL THEN SaleConfirmedBy
                ELSE WarehouseAckBy
            END
        WHEN WarehouseAckBy IS NOT NULL THEN WarehouseAckBy
        ELSE SaleConfirmedBy
    END,
    UpdatedAt = CASE
        WHEN WarehouseAckBy IS NOT NULL AND SaleConfirmedBy IS NOT NULL THEN
            CASE
                WHEN WarehouseAckAt IS NOT NULL AND (SaleConfirmedAt IS NULL OR WarehouseAckAt >= SaleConfirmedAt) THEN WarehouseAckAt
                WHEN SaleConfirmedAt IS NOT NULL THEN SaleConfirmedAt
                ELSE WarehouseAckAt
            END
        WHEN WarehouseAckBy IS NOT NULL THEN WarehouseAckAt
        ELSE SaleConfirmedAt
    END
WHERE UpdatedBy IS NULL
  AND (SaleConfirmedBy IS NOT NULL OR WarehouseAckBy IS NOT NULL);
GO
