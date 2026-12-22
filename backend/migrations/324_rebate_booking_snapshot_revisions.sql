-- @transaction
-- ============================================================================
-- 324_rebate_booking_snapshot_revisions.sql
-- Support append-only SnapshotRevision on wf.RebateBookingPriceSnapshot so
-- issued Sale-App 103 bookings can be edited (before 104/116/WGHD/Accrual) or
-- reconciled from WinSpeed (before Accrual) without mutating/deleting Rev 1.
-- Does NOT overload DocumentRevision (bound to draft ApprovalEvidence).
-- wf only; zero dbo.* DDL/DML.
-- SQL Server 2008 R2 compatible (compatibility 80). Zero filtered indexes.
-- ============================================================================
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO

IF OBJECT_ID('wf.RebateBookingPriceSnapshot', 'U') IS NULL
 OR OBJECT_ID('wf.RebateShipmentAccrual', 'U') IS NULL
 OR OBJECT_ID('wf.RebatePriceApprovalEvidence', 'U') IS NULL
BEGIN
    RAISERROR('MIGRATION_324_PREREQUISITE_REQUIRED: migrations 205, 207 and 255', 16, 1);
    RETURN;
END;
GO

-- 1. Add SnapshotRevision & revision audit columns to wf.RebateBookingPriceSnapshot
IF COL_LENGTH('wf.RebateBookingPriceSnapshot', 'SnapshotRevision') IS NULL
    ALTER TABLE wf.RebateBookingPriceSnapshot
        ADD SnapshotRevision INT NOT NULL CONSTRAINT DF_RebateBookingPriceSnapshot_SnapshotRevision DEFAULT (1);
IF COL_LENGTH('wf.RebateBookingPriceSnapshot', 'RevisionSource') IS NULL
    ALTER TABLE wf.RebateBookingPriceSnapshot
        ADD RevisionSource VARCHAR(24) NOT NULL CONSTRAINT DF_RebateBookingPriceSnapshot_RevisionSource DEFAULT ('CONFIRM');
IF COL_LENGTH('wf.RebateBookingPriceSnapshot', 'RevisedByUserId') IS NULL
    ALTER TABLE wf.RebateBookingPriceSnapshot
        ADD RevisedByUserId INT NULL;
IF COL_LENGTH('wf.RebateBookingPriceSnapshot', 'RevisedActorUserId') IS NULL
    ALTER TABLE wf.RebateBookingPriceSnapshot
        ADD RevisedActorUserId INT NULL;
IF COL_LENGTH('wf.RebateBookingPriceSnapshot', 'RevisionReason') IS NULL
    ALTER TABLE wf.RebateBookingPriceSnapshot
        ADD RevisionReason NVARCHAR(500) NULL;
GO

-- Drop temporary backfill defaults so every new insert states its revision and source explicitly
IF OBJECT_ID('wf.DF_RebateBookingPriceSnapshot_SnapshotRevision', 'D') IS NOT NULL
    ALTER TABLE wf.RebateBookingPriceSnapshot DROP CONSTRAINT DF_RebateBookingPriceSnapshot_SnapshotRevision;
IF OBJECT_ID('wf.DF_RebateBookingPriceSnapshot_RevisionSource', 'D') IS NOT NULL
    ALTER TABLE wf.RebateBookingPriceSnapshot DROP CONSTRAINT DF_RebateBookingPriceSnapshot_RevisionSource;
GO

-- 2. Add BookingSnapshotRevision to wf.RebateShipmentAccrual
IF COL_LENGTH('wf.RebateShipmentAccrual', 'BookingSnapshotRevision') IS NULL
    ALTER TABLE wf.RebateShipmentAccrual
        ADD BookingSnapshotRevision INT NOT NULL CONSTRAINT DF_RebateShipmentAccrual_BookingSnapshotRevision DEFAULT (1);
GO

IF OBJECT_ID('wf.DF_RebateShipmentAccrual_BookingSnapshotRevision', 'D') IS NOT NULL
    ALTER TABLE wf.RebateShipmentAccrual DROP CONSTRAINT DF_RebateShipmentAccrual_BookingSnapshotRevision;
GO

-- 3. Rebuild PK on wf.RebateBookingPriceSnapshot and FK/index on wf.RebateShipmentAccrual
IF EXISTS (SELECT 1 FROM sys.foreign_keys
           WHERE parent_object_id = OBJECT_ID('wf.RebateShipmentAccrual')
             AND name = 'FK_RebateShipmentAccrual_BookingSnapshot'
             AND EXISTS (
                 SELECT 1 FROM sys.foreign_key_columns fkc
                 JOIN sys.columns c ON c.object_id = fkc.parent_object_id AND c.column_id = fkc.parent_column_id
                 WHERE fkc.constraint_object_id = sys.foreign_keys.object_id
                 HAVING COUNT(*) <> 3
             ))
    ALTER TABLE wf.RebateShipmentAccrual DROP CONSTRAINT FK_RebateShipmentAccrual_BookingSnapshot;
GO

IF EXISTS (SELECT 1 FROM sys.key_constraints
           WHERE parent_object_id = OBJECT_ID('wf.RebateBookingPriceSnapshot')
             AND name = 'PK_RebateBookingPriceSnapshot'
             AND EXISTS (
                 SELECT 1 FROM sys.index_columns ic
                 WHERE ic.object_id = sys.key_constraints.parent_object_id
                   AND ic.index_id = sys.key_constraints.unique_index_id
                 HAVING COUNT(*) <> 3
             ))
    ALTER TABLE wf.RebateBookingPriceSnapshot DROP CONSTRAINT PK_RebateBookingPriceSnapshot;
GO

IF NOT EXISTS (SELECT 1 FROM sys.key_constraints
               WHERE parent_object_id = OBJECT_ID('wf.RebateBookingPriceSnapshot')
                 AND name = 'PK_RebateBookingPriceSnapshot')
    ALTER TABLE wf.RebateBookingPriceSnapshot
        ADD CONSTRAINT PK_RebateBookingPriceSnapshot PRIMARY KEY CLUSTERED (BookingSOID, SnapshotRevision, [LineNo]);
GO

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys
               WHERE parent_object_id = OBJECT_ID('wf.RebateShipmentAccrual')
                 AND name = 'FK_RebateShipmentAccrual_BookingSnapshot')
    ALTER TABLE wf.RebateShipmentAccrual WITH CHECK ADD CONSTRAINT FK_RebateShipmentAccrual_BookingSnapshot
        FOREIGN KEY (BookingSOID, BookingSnapshotRevision, BookingLineNo)
        REFERENCES wf.RebateBookingPriceSnapshot (BookingSOID, SnapshotRevision, [LineNo]);
GO

IF EXISTS (SELECT 1 FROM sys.indexes
           WHERE object_id = OBJECT_ID('wf.RebateShipmentAccrual')
             AND name = 'IX_RebateShipmentAccrual_Booking'
             AND NOT EXISTS (
                 SELECT 1 FROM sys.index_columns ic
                 JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                 WHERE ic.object_id = sys.indexes.object_id
                   AND ic.index_id = sys.indexes.index_id
                   AND ic.is_included_column = 0
                   AND c.name = 'BookingSnapshotRevision'
             ))
    DROP INDEX IX_RebateShipmentAccrual_Booking ON wf.RebateShipmentAccrual;
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes
               WHERE object_id = OBJECT_ID('wf.RebateShipmentAccrual')
                 AND name = 'IX_RebateShipmentAccrual_Booking')
    CREATE INDEX IX_RebateShipmentAccrual_Booking
        ON wf.RebateShipmentAccrual (EnvironmentKind, ResetId, BookingSOID, BookingSnapshotRevision, BookingLineNo)
        INCLUDE (SourceSOID, SourceListNo, QuantityTon);
GO

-- 4. Update CHECK constraints to include SnapshotRevision / RevisionSource / BookingSnapshotRevision
IF EXISTS (SELECT 1 FROM sys.check_constraints
           WHERE parent_object_id = OBJECT_ID('wf.RebateBookingPriceSnapshot')
             AND name = 'CK_RebateBookingPriceSnapshot_LimitValues'
             AND definition NOT LIKE '%SnapshotRevision%')
    ALTER TABLE wf.RebateBookingPriceSnapshot DROP CONSTRAINT CK_RebateBookingPriceSnapshot_LimitValues;
GO

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints
               WHERE parent_object_id = OBJECT_ID('wf.RebateBookingPriceSnapshot')
                 AND name = 'CK_RebateBookingPriceSnapshot_LimitValues')
    ALTER TABLE wf.RebateBookingPriceSnapshot WITH CHECK ADD CONSTRAINT CK_RebateBookingPriceSnapshot_LimitValues CHECK
   (BookingSOID>0 AND SnapshotRevision>0 AND [LineNo]>0 AND DraftId>0 AND DocumentRevision>0 AND GoodId>0
    AND RevisionSource IN ('CONFIRM','NATIVE_EDIT','WINSPEED_RECONCILE')
    AND SetPriceId>0 AND SetPriceListNo>0 AND BasePrice>0 AND SellingPrice>=0 AND InvoicePrice>=0
    AND QuantityTon>0 AND RebatePerTon>=0 AND TotalRebate>=0 AND PriceBegin<=SaleDate
    AND (PriceEnd IS NULL OR PriceEnd>=SaleDate)
    AND StandardLimitPerTon>=0 AND StandardLimitPerTon<=1000 AND MaxLimitPerTon>=StandardLimitPerTon AND MaxLimitPerTon<=1500
    AND StandardLimitPerTon=ROUND(StandardLimitPerTon,0) AND MaxLimitPerTon=ROUND(MaxLimitPerTon,0)
    AND TotalRebate=CAST(ROUND(QuantityTon*RebatePerTon,2) AS decimal(18,2))
    AND ((SellingPrice<BasePrice AND IsCashDiscount=1 AND InvoicePrice=SellingPrice AND RebatePerTon=0 AND RequiresManagerApproval=0)
      OR (SellingPrice<BasePrice AND IsCashDiscount=0 AND InvoicePrice=BasePrice AND RebatePerTon=BasePrice-SellingPrice
        AND RebatePerTon<=MaxLimitPerTon
        AND ((RebatePerTon<=StandardLimitPerTon AND RequiresManagerApproval=0) OR (RebatePerTon>StandardLimitPerTon AND RequiresManagerApproval=1)))
      OR (SellingPrice>=BasePrice AND InvoicePrice=SellingPrice AND RequiresManagerApproval=0
        AND RebatePerTon=CASE WHEN SellingPrice-BasePrice>StandardLimitPerTon THEN StandardLimitPerTon ELSE SellingPrice-BasePrice END))
    AND ((RequiresManagerApproval=1 AND ApprovalEvidenceId IS NOT NULL) OR
         (RequiresManagerApproval=0 AND ApprovalEvidenceId IS NULL)));
GO

IF EXISTS (SELECT 1 FROM sys.check_constraints
           WHERE parent_object_id = OBJECT_ID('wf.RebateShipmentAccrual')
             AND name = 'CK_RebateShipmentAccrual_PoolValues'
             AND definition NOT LIKE '%BookingSnapshotRevision%')
    ALTER TABLE wf.RebateShipmentAccrual DROP CONSTRAINT CK_RebateShipmentAccrual_PoolValues;
GO

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints
               WHERE parent_object_id = OBJECT_ID('wf.RebateShipmentAccrual')
                 AND name = 'CK_RebateShipmentAccrual_PoolValues')
    ALTER TABLE wf.RebateShipmentAccrual WITH CHECK ADD CONSTRAINT CK_RebateShipmentAccrual_PoolValues CHECK
   (Generation>0 AND EvidenceId>0 AND SourceSOID>0 AND SourceListNo>0 AND CouponId>0 AND GoodId>0 AND CustId>0
    AND PlanId IS NULL AND BookingSOID IS NOT NULL AND BookingSOID>0
    AND BookingSnapshotRevision IS NOT NULL AND BookingSnapshotRevision>0
    AND BookingLineNo IS NOT NULL AND BookingLineNo>0
    AND QuantityTon>0 AND ListPricePerTon>0 AND NetPricePerTon>=0 AND RebatePerTon>0 AND RebatePerTon<=1500
    AND AmountBaht>0 AND AmountBaht=CAST(ROUND(QuantityTon*RebatePerTon,2) AS decimal(18,2)));
GO

-- 5. Update immutability trigger: keep Rev 1+ strictly immutable; block new revisions after accrual
IF OBJECT_ID('wf.trg_RebateBookingPriceSnapshot_Immutable', 'TR') IS NULL
    EXEC('CREATE TRIGGER wf.trg_RebateBookingPriceSnapshot_Immutable ON wf.RebateBookingPriceSnapshot AFTER INSERT, UPDATE, DELETE AS BEGIN SET NOCOUNT ON; END');
GO

ALTER TRIGGER wf.trg_RebateBookingPriceSnapshot_Immutable ON wf.RebateBookingPriceSnapshot AFTER INSERT, UPDATE, DELETE
AS BEGIN
    SET NOCOUNT ON;
    IF EXISTS (SELECT 1 FROM deleted)
    BEGIN
        RAISERROR('Rebate booking price snapshot is immutable', 16, 1);
        ROLLBACK TRANSACTION;
        RETURN;
    END;
    IF EXISTS (
        SELECT 1
        FROM inserted i
        JOIN wf.RebateShipmentAccrual a ON a.BookingSOID = i.BookingSOID
        WHERE i.SnapshotRevision > 1
    )
    BEGIN
        RAISERROR('Cannot revise rebate booking price snapshot after shipment accrual exists', 16, 1);
        ROLLBACK TRANSACTION;
        RETURN;
    END;
    IF EXISTS (
        SELECT 1
        FROM inserted i
        LEFT JOIN wf.RebatePriceApprovalEvidence a ON a.Id = i.ApprovalEvidenceId
        WHERE i.RequiresManagerApproval = 1
          AND (a.Id IS NULL OR a.Decision <> 'APPROVED' OR a.DecisionFingerprint <> i.DecisionFingerprint
               OR a.DraftId <> i.DraftId OR a.[LineNo] <> i.[LineNo] OR a.DocumentRevision <> i.DocumentRevision)
    )
    BEGIN
        RAISERROR('Rebate booking price approval mismatch', 16, 1);
        ROLLBACK TRANSACTION;
        RETURN;
    END;
END;
GO

-- 6. Update accrual snapshot trigger to join on BookingSnapshotRevision and enforce MAX(SnapshotRevision)
IF OBJECT_ID('wf.trg_RebateShipmentAccrual_PoolSnapshot', 'TR') IS NULL
    EXEC('CREATE TRIGGER wf.trg_RebateShipmentAccrual_PoolSnapshot ON wf.RebateShipmentAccrual AFTER INSERT, UPDATE AS BEGIN SET NOCOUNT ON; END');
GO

ALTER TRIGGER wf.trg_RebateShipmentAccrual_PoolSnapshot ON wf.RebateShipmentAccrual AFTER INSERT, UPDATE
AS BEGIN
    SET NOCOUNT ON;
    IF EXISTS (
        SELECT 1
        FROM inserted i
        LEFT JOIN wf.RebateBookingPriceSnapshot s
          ON s.BookingSOID = i.BookingSOID
         AND s.SnapshotRevision = i.BookingSnapshotRevision
         AND s.[LineNo] = i.BookingLineNo
        LEFT JOIN dbo.SODT d ON d.SOID = i.SourceSOID AND d.ListNo = i.SourceListNo AND d.DocuType = 104
        LEFT JOIN dbo.SOHD dh ON dh.SOID = d.SOID AND dh.DocuType = 104
        LEFT JOIN dbo.SOHD bh ON bh.SOID = s.BookingSOID AND bh.DocuType = 103
        LEFT JOIN dbo.SODT bd ON bd.SOID = bh.SOID AND bd.ListNo = s.[LineNo] AND bd.DocuType = 103
        WHERE s.BookingSOID IS NULL
           OR i.BookingSnapshotRevision <> (
                  SELECT MAX(s2.SnapshotRevision)
                  FROM wf.RebateBookingPriceSnapshot s2
                  WHERE s2.BookingSOID = i.BookingSOID
              )
           OR d.SOID IS NULL OR dh.SOID IS NULL OR bh.SOID IS NULL OR bd.SOID IS NULL
           OR d.RefSOID <> s.BookingSOID OR d.RefSOID IS NULL OR d.RefListNo <> s.[LineNo] OR d.RefListNo IS NULL
           OR d.GoodID IS NULL OR d.GoodID <> s.GoodId OR bd.GoodID IS NULL OR bd.GoodID <> s.GoodId OR i.GoodId <> s.GoodId
           OR dh.CustID IS NULL OR dh.CustID <> i.CustId OR bh.CustID IS NULL OR bh.CustID <> i.CustId
           OR bh.DocuDate IS NULL OR CAST(bh.DocuDate AS date) <> s.SaleDate OR RTRIM(ISNULL(bh.DocuStatus, '')) NOT IN ('N', 'Y')
           OR i.ListPricePerTon <> s.BasePrice OR i.NetPricePerTon <> s.SellingPrice OR i.RebatePerTon <> s.RebatePerTon
           OR d.GoodPrice2 IS NULL OR d.GoodPrice2 <> s.InvoicePrice OR bd.GoodPrice2 IS NULL OR bd.GoodPrice2 <> s.InvoicePrice
           OR d.GoodQty2 IS NULL OR bd.GoodQty2 IS NULL OR d.GoodQty2 > bd.GoodQty2 OR bd.GoodQty2 <> s.QuantityTon
           OR d.GoodUnitID2 IS NULL OR bd.GoodUnitID2 IS NULL OR d.GoodUnitID2 <> bd.GoodUnitID2 OR i.QuantityTon > d.GoodQty2
    )
    BEGIN
        RAISERROR('Shipment accrual does not match booking price snapshot', 16, 1);
        ROLLBACK TRANSACTION;
        RETURN;
    END;
END;
GO
