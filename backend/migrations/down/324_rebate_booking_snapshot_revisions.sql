-- @transaction
-- Rollback for 324_rebate_booking_snapshot_revisions.sql
-- Refuses to run if any SnapshotRevision > 1 or BookingSnapshotRevision > 1 row exists.
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO

IF COL_LENGTH('wf.RebateBookingPriceSnapshot', 'SnapshotRevision') IS NOT NULL
   AND EXISTS (SELECT 1 FROM wf.RebateBookingPriceSnapshot WHERE SnapshotRevision > 1)
BEGIN
    RAISERROR('Cannot rollback migration 324 while SnapshotRevision > 1 rows exist', 16, 1);
    RETURN;
END;
IF COL_LENGTH('wf.RebateShipmentAccrual', 'BookingSnapshotRevision') IS NOT NULL
   AND EXISTS (SELECT 1 FROM wf.RebateShipmentAccrual WHERE BookingSnapshotRevision > 1)
BEGIN
    RAISERROR('Cannot rollback migration 324 while BookingSnapshotRevision > 1 rows exist', 16, 1);
    RETURN;
END;
GO

-- 1. Restore triggers from migrations 205 and 207
IF OBJECT_ID('wf.trg_RebateShipmentAccrual_PoolSnapshot', 'TR') IS NOT NULL
    DROP TRIGGER wf.trg_RebateShipmentAccrual_PoolSnapshot;
GO
CREATE TRIGGER wf.trg_RebateShipmentAccrual_PoolSnapshot ON wf.RebateShipmentAccrual AFTER INSERT
AS BEGIN
 SET NOCOUNT ON;
 IF EXISTS(SELECT 1 FROM inserted i
   LEFT JOIN wf.RebateBookingPriceSnapshot s ON s.BookingSOID=i.BookingSOID AND s.[LineNo]=i.BookingLineNo
   LEFT JOIN dbo.SODT d ON d.SOID=i.SourceSOID AND d.ListNo=i.SourceListNo AND d.DocuType=104
   LEFT JOIN dbo.SOHD dh ON dh.SOID=d.SOID AND dh.DocuType=104
   LEFT JOIN dbo.SOHD bh ON bh.SOID=s.BookingSOID AND bh.DocuType=103
   LEFT JOIN dbo.SODT bd ON bd.SOID=bh.SOID AND bd.ListNo=s.[LineNo] AND bd.DocuType=103
   WHERE s.BookingSOID IS NULL OR d.SOID IS NULL OR dh.SOID IS NULL OR bh.SOID IS NULL OR bd.SOID IS NULL
     OR d.RefSOID<>s.BookingSOID OR d.RefSOID IS NULL OR d.RefListNo<>s.[LineNo] OR d.RefListNo IS NULL
     OR d.GoodID IS NULL OR d.GoodID<>s.GoodId OR bd.GoodID IS NULL OR bd.GoodID<>s.GoodId OR i.GoodId<>s.GoodId
     OR dh.CustID IS NULL OR dh.CustID<>i.CustId OR bh.CustID IS NULL OR bh.CustID<>i.CustId
     OR bh.DocuDate IS NULL OR CAST(bh.DocuDate AS date)<>s.SaleDate OR RTRIM(ISNULL(bh.DocuStatus,'')) NOT IN ('N','Y')
     OR i.ListPricePerTon<>s.BasePrice OR i.NetPricePerTon<>s.SellingPrice OR i.RebatePerTon<>s.RebatePerTon
     OR d.GoodPrice2 IS NULL OR d.GoodPrice2<>s.InvoicePrice OR bd.GoodPrice2 IS NULL OR bd.GoodPrice2<>s.InvoicePrice
     OR d.GoodQty2 IS NULL OR bd.GoodQty2 IS NULL OR d.GoodQty2>bd.GoodQty2 OR bd.GoodQty2<>s.QuantityTon
     OR d.GoodUnitID2 IS NULL OR bd.GoodUnitID2 IS NULL OR d.GoodUnitID2<>bd.GoodUnitID2 OR i.QuantityTon>d.GoodQty2)
  RAISERROR('Shipment accrual does not match booking price snapshot',16,1);
END;
GO

IF OBJECT_ID('wf.trg_RebateBookingPriceSnapshot_Immutable', 'TR') IS NOT NULL
    DROP TRIGGER wf.trg_RebateBookingPriceSnapshot_Immutable;
GO
CREATE TRIGGER wf.trg_RebateBookingPriceSnapshot_Immutable ON wf.RebateBookingPriceSnapshot AFTER INSERT, UPDATE, DELETE
AS BEGIN
 SET NOCOUNT ON;
 IF EXISTS(SELECT 1 FROM deleted) BEGIN RAISERROR('Rebate booking price snapshot is immutable',16,1); RETURN; END;
 IF EXISTS(SELECT 1 FROM inserted i LEFT JOIN wf.RebatePriceApprovalEvidence a ON a.Id=i.ApprovalEvidenceId
    WHERE i.RequiresManagerApproval=1 AND (a.Id IS NULL OR a.Decision<>'APPROVED' OR a.DecisionFingerprint<>i.DecisionFingerprint
      OR a.DraftId<>i.DraftId OR a.[LineNo]<>i.[LineNo] OR a.DocumentRevision<>i.DocumentRevision))
  RAISERROR('Rebate booking price approval mismatch',16,1);
END;
GO

-- 2. Restore CHECK constraints from migration 255
IF EXISTS (SELECT 1 FROM sys.check_constraints
           WHERE parent_object_id = OBJECT_ID('wf.RebateShipmentAccrual')
             AND name = 'CK_RebateShipmentAccrual_PoolValues')
    ALTER TABLE wf.RebateShipmentAccrual DROP CONSTRAINT CK_RebateShipmentAccrual_PoolValues;
IF EXISTS (SELECT 1 FROM sys.check_constraints
           WHERE parent_object_id = OBJECT_ID('wf.RebateBookingPriceSnapshot')
             AND name = 'CK_RebateBookingPriceSnapshot_LimitValues')
    ALTER TABLE wf.RebateBookingPriceSnapshot DROP CONSTRAINT CK_RebateBookingPriceSnapshot_LimitValues;
GO

ALTER TABLE wf.RebateShipmentAccrual WITH CHECK ADD CONSTRAINT CK_RebateShipmentAccrual_PoolValues CHECK
   (Generation>0 AND EvidenceId>0 AND SourceSOID>0 AND SourceListNo>0 AND CouponId>0 AND GoodId>0 AND CustId>0
    AND PlanId IS NULL AND BookingSOID IS NOT NULL AND BookingSOID>0 AND BookingLineNo IS NOT NULL AND BookingLineNo>0
    AND QuantityTon>0 AND ListPricePerTon>0 AND NetPricePerTon>=0 AND RebatePerTon>0 AND RebatePerTon<=1500
    AND AmountBaht>0 AND AmountBaht=CAST(ROUND(QuantityTon*RebatePerTon,2) AS decimal(18,2)));
ALTER TABLE wf.RebateBookingPriceSnapshot WITH CHECK ADD CONSTRAINT CK_RebateBookingPriceSnapshot_LimitValues CHECK
   (BookingSOID>0 AND [LineNo]>0 AND DraftId>0 AND DocumentRevision>0 AND GoodId>0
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

-- 3. Restore original IX, FK and PK
IF EXISTS (SELECT 1 FROM sys.indexes
           WHERE object_id = OBJECT_ID('wf.RebateShipmentAccrual')
             AND name = 'IX_RebateShipmentAccrual_Booking')
    DROP INDEX IX_RebateShipmentAccrual_Booking ON wf.RebateShipmentAccrual;
IF EXISTS (SELECT 1 FROM sys.foreign_keys
           WHERE parent_object_id = OBJECT_ID('wf.RebateShipmentAccrual')
             AND name = 'FK_RebateShipmentAccrual_BookingSnapshot')
    ALTER TABLE wf.RebateShipmentAccrual DROP CONSTRAINT FK_RebateShipmentAccrual_BookingSnapshot;
IF EXISTS (SELECT 1 FROM sys.key_constraints
           WHERE parent_object_id = OBJECT_ID('wf.RebateBookingPriceSnapshot')
             AND name = 'PK_RebateBookingPriceSnapshot')
    ALTER TABLE wf.RebateBookingPriceSnapshot DROP CONSTRAINT PK_RebateBookingPriceSnapshot;
GO

ALTER TABLE wf.RebateBookingPriceSnapshot
    ADD CONSTRAINT PK_RebateBookingPriceSnapshot PRIMARY KEY CLUSTERED (BookingSOID, [LineNo]);
ALTER TABLE wf.RebateShipmentAccrual WITH CHECK ADD CONSTRAINT FK_RebateShipmentAccrual_BookingSnapshot
    FOREIGN KEY (BookingSOID, BookingLineNo)
    REFERENCES wf.RebateBookingPriceSnapshot (BookingSOID, [LineNo]);
CREATE INDEX IX_RebateShipmentAccrual_Booking
    ON wf.RebateShipmentAccrual (EnvironmentKind, ResetId, BookingSOID, BookingLineNo)
    INCLUDE (SourceSOID, SourceListNo, QuantityTon);
GO

-- 4. Drop added columns
IF COL_LENGTH('wf.RebateShipmentAccrual', 'BookingSnapshotRevision') IS NOT NULL
    ALTER TABLE wf.RebateShipmentAccrual DROP COLUMN BookingSnapshotRevision;
IF COL_LENGTH('wf.RebateBookingPriceSnapshot', 'RevisionReason') IS NOT NULL
    ALTER TABLE wf.RebateBookingPriceSnapshot DROP COLUMN RevisionReason;
IF COL_LENGTH('wf.RebateBookingPriceSnapshot', 'RevisedActorUserId') IS NOT NULL
    ALTER TABLE wf.RebateBookingPriceSnapshot DROP COLUMN RevisedActorUserId;
IF COL_LENGTH('wf.RebateBookingPriceSnapshot', 'RevisedByUserId') IS NOT NULL
    ALTER TABLE wf.RebateBookingPriceSnapshot DROP COLUMN RevisedByUserId;
IF COL_LENGTH('wf.RebateBookingPriceSnapshot', 'RevisionSource') IS NOT NULL
    ALTER TABLE wf.RebateBookingPriceSnapshot DROP COLUMN RevisionSource;
IF COL_LENGTH('wf.RebateBookingPriceSnapshot', 'SnapshotRevision') IS NOT NULL
    ALTER TABLE wf.RebateBookingPriceSnapshot DROP COLUMN SnapshotRevision;
GO
