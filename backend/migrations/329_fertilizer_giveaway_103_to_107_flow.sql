-- @transaction
-- Migration 329:
-- Flow approved 1003/1004 fertilizer giveaways through 103 -> 104 -> TruckScale (WGHD/WGDT) -> 116 -> 107
-- at GoodPrice2 = 0.00, GoodAmnt = 0.00, FreeFlag = 'N' (deducting dbo.ICStockDetail once on 107; zero IC 703).
-- Promo 1005 & bag 1000 giveaways remain strictly outside dbo.SODT.
-- Mixed bills only (standalone 0-baht fertilizer bills remain on IsPromoZeroControlTicket).
-- 1. wf.v_AllSalesOrderLines (from Migration 323): add NOT EXISTS guard on SalesOrderLineExt giveaway branch
--    so approved 1003/1004 lines living in both dbo.SODT and wf.SalesOrderLineExt are not double-projected.
-- 2. wf.sp_ConfirmSalesOrder (from Migration 323): gate unapproved 1003/1004 IsGiveaway=1 lines on
--    non-IsPromoZeroControlTicket orders with FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED; apply 4-bucket ListNo
--    ordering (0: paid, 1: approved fert giveaway, 2: excluded mixed cut-ticket, 3: 1005/1000 promo/bag ext);
--    insert Bucket 1 into dbo.SODT (GoodPrice2=0, GoodAmnt=0, FreeFlag='N', MasterQty/ChildQty preserved)
--    AND record metadata in wf.SalesOrderLineExt.
-- 3. wf.usp_WriteBookingDescription (from Migration 323): render 1003/1004 fertilizer giveaways as
--    '[แถมปุ๋ย] <GoodName> <qty> ตัน (฿0)' within the compact 3-line/packed format.
-- 4. wf.usp_WarehouseStartPickingIssue104 (from Migration 316): allow Price=0 lines when verified as approved
--    1003/1004 fertilizer giveaway via wf.SalesOrderLineExt + dbo.EMGood.
-- 5. wf.usp_WriteNativeDelivery (from Migration 316): allow Price=0 lines when verified as approved
--    1003/1004 fertilizer giveaway via wf.SalesOrderLineExt + dbo.EMGood.
-- Note: wf.usp_WriteNativeInvoice (107) already accepts Price=0 lines with zero edit needed.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL/triggers. Zero EXECUTE AS.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ARITHABORT ON;
GO

IF OBJECT_ID('wf.SalesOrder', 'U') IS NULL
 OR OBJECT_ID('wf.SalesOrderLine', 'U') IS NULL
 OR OBJECT_ID('wf.SalesOrderExt', 'U') IS NULL
 OR OBJECT_ID('wf.SalesOrderLineExt', 'U') IS NULL
 OR OBJECT_ID('wf.v_AllSalesOrderLines', 'V') IS NULL
 OR OBJECT_ID('wf.sp_ConfirmSalesOrder', 'P') IS NULL
 OR OBJECT_ID('wf.usp_WriteBookingDescription', 'P') IS NULL
 OR OBJECT_ID('wf.usp_WarehouseStartPickingIssue104', 'P') IS NULL
 OR OBJECT_ID('wf.usp_WriteNativeDelivery', 'P') IS NULL
 OR OBJECT_ID('wf.fn_FormatQtyTon', 'FN') IS NULL
 OR COL_LENGTH('wf.SalesOrderLineExt', 'GiveawayQtyTon') IS NULL
 OR COL_LENGTH('wf.SalesOrderExt', 'IsPromoZeroControlTicket') IS NULL
    RAISERROR('MIGRATION_329_PREREQUISITE_REQUIRED', 16, 1);
GO

-- 1. Update wf.v_AllSalesOrderLines (starting from Migration 323)
ALTER VIEW wf.v_AllSalesOrderLines AS
SELECT
    CAST(sol.SoId AS VARCHAR(50)) AS SoId,
    sol.LineNum,
    sol.GoodId,
    sol.GoodCode,
    sol.GoodName,
    sol.QtyTon,
    sol.QtyBag,
    sol.PricePerTon,
    sol.NetPricePerTon,
    sol.IsGiveaway,
    sol.RebateBooked,
    sol.RefControlTicketNo,
    sol.IsControlTicketDrawn,
    sol.LoadSequence,
    sol.GiveawayApprovalStatus,
    sol.GiveawayApprovedBy,
    sol.GiveawayApprovedAt,
    sol.GiveawayApprovalNote,
    au.DisplayName AS GiveawayApprovedByName,
    sol.CreatedAt,
    ISNULL(sol.MasterQty, sol.QtyTon) AS MasterQty,
    ISNULL(sol.ChildQty, 0) AS ChildQty,
    ISNULL(sol.IsCouponDrawn, 0) AS IsCouponDrawn,
    sol.CouponReservationId,
    sol.RefCouponDocuNo
FROM wf.SalesOrderLine sol
JOIN wf.SalesOrder so ON so.Id = sol.SoId
LEFT JOIN wf.AppUser au ON au.Id = sol.GiveawayApprovedBy
WHERE so.Status = 'DRAFT'

UNION ALL

SELECT
    CAST(dt.SOID AS VARCHAR(50)) AS SoId,
    dt.ListNo AS LineNum,
    dt.GoodID AS GoodId,
    g.GoodCode,
    COALESCE(dt.GoodName, g.GoodName1) AS GoodName,
    dt.GoodQty2 AS QtyTon,
    CASE WHEN ISNULL(ext.IsGiveaway, 0) = 1 AND ISNULL(ext.GiveawayPieces, 0) > 0
         THEN ext.GiveawayPieces
         ELSE CAST(dt.GoodQty2 * 20 AS INT)
    END AS QtyBag,
    dt.GoodPrice2 AS PricePerTon,
    ISNULL(ext.NetPricePerTon, dt.GoodPrice2) AS NetPricePerTon,
    ISNULL(ext.IsGiveaway, CASE WHEN dt.FreeFlag = 'Y' THEN 1 ELSE 0 END) AS IsGiveaway,
    ISNULL(ext.RebateBooked, 0) AS RebateBooked,
    ext.RefControlTicketNo,
    ISNULL(ext.IsControlTicketDrawn, 0) AS IsControlTicketDrawn,
    ext.LoadSequence,
    ext.GiveawayApprovalStatus,
    ext.GiveawayApprovedBy,
    ext.GiveawayApprovedAt,
    ext.GiveawayApprovalNote,
    au.DisplayName AS GiveawayApprovedByName,
    hd.DocuDate AS CreatedAt,
    ISNULL(ext.MasterQty, dt.MasterQty) AS MasterQty,
    ISNULL(ext.ChildQty, dt.ChildQty) AS ChildQty,
    ISNULL(ext.IsCouponDrawn, 0) AS IsCouponDrawn,
    ext.CouponReservationId,
    ext.RefCouponDocuNo
FROM dbo.SODT dt
JOIN dbo.SOHD hd ON hd.SOID = dt.SOID
JOIN dbo.EMGood g ON g.GoodID = dt.GoodID
LEFT JOIN wf.SalesOrderLineExt ext ON ext.SOID = CONVERT(VARCHAR(50), dt.SOID) AND ext.ListNo = dt.ListNo
LEFT JOIN wf.AppUser au ON au.Id = ext.GiveawayApprovedBy

UNION ALL

SELECT
    CAST(ext.SOID AS VARCHAR(50)) AS SoId,
    ext.ListNo AS LineNum,
    ext.GiveawayGoodId AS GoodId,
    ext.GiveawayGoodCode AS GoodCode,
    ext.GiveawayGoodName AS GoodName,
    ISNULL(ext.GiveawayQtyTon, CAST(0 AS DECIMAL(12,3))) AS QtyTon,
    ext.GiveawayPieces AS QtyBag,
    CAST(0 AS DECIMAL(12,2)) AS PricePerTon,
    CAST(0 AS DECIMAL(12,2)) AS NetPricePerTon,
    ext.IsGiveaway,
    ISNULL(ext.RebateBooked, 0) AS RebateBooked,
    ext.RefControlTicketNo,
    ISNULL(ext.IsControlTicketDrawn, 0) AS IsControlTicketDrawn,
    ext.LoadSequence,
    ext.GiveawayApprovalStatus,
    ext.GiveawayApprovedBy,
    ext.GiveawayApprovedAt,
    ext.GiveawayApprovalNote,
    au.DisplayName AS GiveawayApprovedByName,
    ext.GiveawayApprovedAt AS CreatedAt,
    ISNULL(ext.MasterQty, CAST(0 AS DECIMAL(12,3))) AS MasterQty,
    ISNULL(ext.ChildQty, CAST(0 AS DECIMAL(12,3))) AS ChildQty,
    CAST(0 AS BIT) AS IsCouponDrawn,
    CAST(NULL AS INT) AS CouponReservationId,
    CAST(NULL AS VARCHAR(50)) AS RefCouponDocuNo
FROM wf.SalesOrderLineExt ext
LEFT JOIN wf.AppUser au ON au.Id = ext.GiveawayApprovedBy
WHERE ext.IsGiveaway = 1 AND ext.GiveawayGoodId IS NOT NULL
  AND NOT EXISTS (
      SELECT 1 FROM dbo.SODT dt
      WHERE CONVERT(VARCHAR(50), dt.SOID) = ext.SOID
        AND dt.ListNo = ext.ListNo
  )

UNION ALL

SELECT
    CAST(ext.SOID AS VARCHAR(50)) AS SoId,
    ext.ListNo AS LineNum,
    ext.ExcludedGoodId AS GoodId,
    ext.ExcludedGoodCode AS GoodCode,
    ext.ExcludedGoodName AS GoodName,
    ISNULL(ext.ExcludedQtyTon, CAST(0 AS DECIMAL(12,3))) AS QtyTon,
    ISNULL(ext.ExcludedQtyBag, CAST(ISNULL(ext.ExcludedQtyTon, 0) * 20 AS INT)) AS QtyBag,
    CAST(0 AS DECIMAL(12,2)) AS PricePerTon,
    ISNULL(ext.NetPricePerTon, CAST(0 AS DECIMAL(12,2))) AS NetPricePerTon,
    CAST(0 AS BIT) AS IsGiveaway,
    ISNULL(ext.RebateBooked, 0) AS RebateBooked,
    ext.RefControlTicketNo,
    ISNULL(ext.IsControlTicketDrawn, 0) AS IsControlTicketDrawn,
    ext.LoadSequence,
    ext.GiveawayApprovalStatus,
    ext.GiveawayApprovedBy,
    ext.GiveawayApprovedAt,
    ext.GiveawayApprovalNote,
    au.DisplayName AS GiveawayApprovedByName,
    hd.DocuDate AS CreatedAt,
    ISNULL(ext.MasterQty, ISNULL(ext.ExcludedQtyTon, CAST(0 AS DECIMAL(12,3)))) AS MasterQty,
    ISNULL(ext.ChildQty, CAST(0 AS DECIMAL(12,3))) AS ChildQty,
    ISNULL(ext.IsCouponDrawn, 0) AS IsCouponDrawn,
    ext.CouponReservationId,
    ext.RefCouponDocuNo
FROM wf.SalesOrderLineExt ext
LEFT JOIN dbo.SOHD hd ON CONVERT(VARCHAR(50), hd.SOID) = ext.SOID
LEFT JOIN wf.AppUser au ON au.Id = ext.GiveawayApprovedBy
WHERE ISNULL(ext.IsGiveaway, 0) = 0
  AND (ISNULL(ext.IsCouponDrawn, 0) = 1 OR ISNULL(ext.IsControlTicketDrawn, 0) = 1)
  AND ext.ExcludedGoodId IS NOT NULL
  AND NOT EXISTS (
      SELECT 1 FROM dbo.SODT dt
      WHERE CONVERT(VARCHAR(50), dt.SOID) = ext.SOID AND dt.ListNo = ext.ListNo
  );
GO

-- 2. Update wf.sp_ConfirmSalesOrder (starting from Migration 323)
ALTER PROCEDURE wf.sp_ConfirmSalesOrder
    @SoId INT,
    @NewSoid VARCHAR(50) OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    BEGIN TRY
        BEGIN TRANSACTION;

        DECLARE @WfRef NVARCHAR(30), @SoPrefix NVARCHAR(5), @CustId NVARCHAR(20), @CustName NVARCHAR(200),
                @TruckPlate NVARCHAR(100), @ControlTicketNo NVARCHAR(20), @DeliveryDate DATE,
                @RequestedAt DATETIME2, @IsOwnTruck BIT, @NoTruckRequired BIT, @PSling BIT,
                @Remark NVARCHAR(500), @SalesUserId INT, @CreatedAt DATETIME2, @DocuNo NVARCHAR(30),
                @EmpID INT, @TotalAmnt DECIMAL(18,2), @ImportFilePath NVARCHAR(500), @RebateDiscountAmt DECIMAL(12,2),
                @MaxSoid INT, @CreditDays INT, @TruckRemark NVARCHAR(500), @BillRemark NVARCHAR(500),
                @EnteredByUserId INT, @EnteredActorUserId INT, @ReservedSOID INT, @IsPromoZeroControlTicket BIT;

        DECLARE @PickupDueDate DATE, @PickupDueType VARCHAR(20), @ConfirmedAt DATETIME2, @PickupPolicySnapshotId INT;
        DECLARE @NativeDocuDate DATE, @ValidDays INT, @ShipDate DATE, @IsMixed BIT;
        DECLARE @SaleAreaID INT, @DeptID INT, @Subtotal DECIMAL(18,2);
        DECLARE @CustIdInt INT, @ResolvedSalesUserId INT, @CustomerPrimaryEmpId INT,
                @CustomerPrimarySalesUserId INT, @EmpIdSource NVARCHAR(40);

        SELECT @WfRef = WfRef, @SoPrefix = SoPrefix, @CustId = CustId, @CustName = CustName,
               @TruckPlate = TruckPlate, @ControlTicketNo = ControlTicketNo, @DeliveryDate = DeliveryDate,
               @RequestedAt = RequestedAt, @IsOwnTruck = IsOwnTruck, @NoTruckRequired = NoTruckRequired, @PSling = PSling,
               @Remark = Remark, @SalesUserId = SalesUserId, @CreatedAt = CreatedAt, @RebateDiscountAmt = RebateDiscountAmt,
               @CreditDays = CreditDays, @TruckRemark = TruckRemark, @BillRemark = BillRemark,
               @EnteredByUserId = EnteredByUserId, @EnteredActorUserId = EnteredActorUserId,
               @PickupDueDate = PickupDueDate, @PickupDueType = PickupDueType,
               @ConfirmedAt = ConfirmedAt, @PickupPolicySnapshotId = PickupPolicySnapshotId,
               @ReservedSOID = ReservedSOID,
               @IsPromoZeroControlTicket = ISNULL(IsPromoZeroControlTicket, 0)
        FROM wf.SalesOrder
        WHERE Id = @SoId AND Status = 'DRAFT';

        IF @WfRef IS NULL
        BEGIN
            RAISERROR('SalesOrder draft not found', 16, 1);
            ROLLBACK TRANSACTION;
            RETURN;
        END;

        IF @PickupDueDate IS NULL
        BEGIN
            RAISERROR('Confirmed pickup due date is required before native SO creation',16,1);
            RETURN;
        END;
        SET @NativeDocuDate = CAST(DATEADD(hour,7,ISNULL(@ConfirmedAt,GETUTCDATE())) AS DATE);
        SET @ValidDays = CASE WHEN ISNULL(@CreditDays, 0) < 0 THEN 0 ELSE ISNULL(@CreditDays, 0) END;
        SET @ShipDate = DATEADD(day, @ValidDays, @NativeDocuDate);

        IF EXISTS (
            SELECT 1 FROM wf.SalesOrderLine WHERE SoId = @SoId
            AND (ISNULL(MasterQty,0) < 0 OR ISNULL(ChildQty,0) < 0)
        )
            RAISERROR('Mother and trailer quantities must be nonnegative',16,1);

        SET @CustIdInt = CASE
            WHEN @CustId IS NOT NULL
             AND LTRIM(RTRIM(@CustId)) <> ''
             AND LTRIM(RTRIM(@CustId)) NOT LIKE '%[^0-9]%'
             AND LEN(LTRIM(RTRIM(@CustId))) <= 10
             AND CONVERT(BIGINT, LTRIM(RTRIM(@CustId))) <= 2147483647
                THEN CONVERT(INT, LTRIM(RTRIM(@CustId)))
            ELSE NULL
        END;

        EXEC wf.usp_ResolveOrderSalesperson
            @CustId = @CustIdInt,
            @RequestedSalesUserId = @SalesUserId,
            @EnteredByUserId = @EnteredByUserId,
            @EnteredActorUserId = @EnteredActorUserId,
            @ResolvedSalesUserId = @ResolvedSalesUserId OUTPUT,
            @ResolvedEmpId = @EmpID OUTPUT,
            @ResolvedDeptId = @DeptID OUTPUT,
            @CustomerPrimaryEmpId = @CustomerPrimaryEmpId OUTPUT,
            @CustomerPrimarySalesUserId = @CustomerPrimarySalesUserId OUTPUT,
            @EmpIdSource = @EmpIdSource OUTPUT;

        SET @SalesUserId = COALESCE(@ResolvedSalesUserId, @SalesUserId);

        SET @Remark=LTRIM(RTRIM(@Remark));
        SET @TruckRemark=LTRIM(RTRIM(@TruckRemark));
        SET @BillRemark=LTRIM(RTRIM(@BillRemark));
        EXEC wf.usp_ValidateBookingNote @Remark;
        EXEC wf.usp_ValidateBookingNote @TruckRemark;
        EXEC wf.usp_ValidateBookingNote @BillRemark;
        DECLARE @TripNote NVARCHAR(MAX);
        SELECT @TripNote=t.TripRemark FROM wf.SalesOrder o JOIN wf.SalesTrip t ON t.TripId=o.TripId WHERE o.Id=@SoId;
        EXEC wf.usp_ValidateBookingNote @TripNote;

        SELECT @SaleAreaID = SaleAreaID FROM dbo.EMCust WHERE CustID = @CustId;
        DECLARE @ContactName VARCHAR(255);
        SELECT TOP 1 @ContactName = ContactName FROM dbo.EMCustContact WHERE CustID = @CustId AND IsDefault = 'Y' ORDER BY ListNo, ContactID;

        SET @DocuNo = @WfRef;
        SET @ImportFilePath = NULL;

        IF NOT EXISTS (SELECT 1 FROM wf.SalesOrderLine WHERE SoId=@SoId AND ISNULL(IsGiveaway,0)=0)
            RAISERROR('Native booking requires at least one sale line',16,1);

        IF EXISTS (SELECT 1 FROM wf.SalesOrderLine WHERE SoId=@SoId
                   AND (QtyTon < 0 OR PricePerTon < 0 OR (IsGiveaway=1 AND PricePerTon<>0)))
            RAISERROR('Native booking requires nonnegative amounts and zero-priced giveaway lines',16,1);

        IF @IsPromoZeroControlTicket = 0 AND EXISTS (
            SELECT 1
            FROM wf.SalesOrderLine sol
            JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = sol.GoodId
            WHERE sol.SoId = @SoId
              AND ISNULL(sol.IsGiveaway, 0) = 1
              AND g.GoodGroupID IN (1003, 1004)
              AND ISNULL(sol.GiveawayApprovalStatus, 'PENDING') <> 'APPROVED'
        )
            RAISERROR('FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED', 16, 1);
        SELECT @Subtotal = SUM(CAST(ROUND(QtyTon * PricePerTon,2) AS DECIMAL(18,2)))
        FROM wf.SalesOrderLine WHERE SoId=@SoId;
        SET @Subtotal=ISNULL(@Subtotal,0);
        SET @RebateDiscountAmt=ISNULL(@RebateDiscountAmt,0);
        IF @RebateDiscountAmt<0 OR @RebateDiscountAmt>@Subtotal
            RAISERROR('Rebate discount must be between zero and booking subtotal',16,1);
        SET @TotalAmnt=@Subtotal;

        SET @IsMixed = CASE
            WHEN EXISTS (
                SELECT 1 FROM wf.SalesOrderLine
                WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0
                  AND ISNULL(IsCouponDrawn, 0) = 0 AND ISNULL(IsControlTicketDrawn, 0) = 0
            ) AND EXISTS (
                SELECT 1 FROM wf.SalesOrderLine
                WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0
                  AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1)
            ) THEN 1 ELSE 0
        END;

        IF @ReservedSOID IS NOT NULL
        BEGIN
            IF NOT EXISTS (
                SELECT 1 FROM dbo.SOHD
                WHERE SOID = @ReservedSOID AND DocuType = 103 AND ISNULL(DocuStatus, 'N') <> 'C'
            )
                RAISERROR('Reserved native 103 booking not found or already cancelled', 16, 1);

            SET @NewSoid = CAST(@ReservedSOID AS VARCHAR(50));

            UPDATE dbo.SOHD
            SET DocuNo = @DocuNo,
                CustID = @CustId,
                CustName = @CustName,
                ContactName = @ContactName,
                DocuDate = @NativeDocuDate,
                NetAmnt = @TotalAmnt,
                SaleAreaID = @SaleAreaID,
                DeptID = @DeptID,
                SumGoodAmnt = @Subtotal,
                BillAftrDiscAmnt = @TotalAmnt,
                AppvFlag = 'W',
                PkgStatus = 'N',
                clearflag = 'N',
                EmpID = @EmpID,
                BrchID = '1',
                OnHold = 'N',
                StatusRemark = NULL,
                VatRate = 0,
                VatType = '3',
                GoodType = '1',
                ExchRate = 1,
                ClearSO = 'N',
                MultiCurrency = 'N',
                DocuStatus = 'N',
                AlertFlag = 'N',
                TransRegistration = @TruckPlate,
                Remark = @Remark,
                CreditDays = @CreditDays,
                Desc1 = NULL,
                Desc2 = NULL,
                Desc3 = NULL,
                CheckAll = 'Y',
                QuotStatus = N'รอผู้ใหญ่ตัดสินใจ',
                VATGroupID = 2,
                ValidDays = @ValidDays,
                ShipDate = @ShipDate
            WHERE SOID = @ReservedSOID AND DocuType = 103;

            DELETE FROM dbo.SODTRemark WHERE SOID = @ReservedSOID;
            DELETE FROM dbo.SODT WHERE SOID = @ReservedSOID;
        END
        ELSE
        BEGIN
            EXEC wf.usp_AllocateWinspeedId @TableName = 'SOHD', @NewId = @MaxSoid OUTPUT;
            SET @NewSoid = CAST(@MaxSoid AS VARCHAR(50));

            INSERT INTO dbo.SOHD (
                SOID, DocuNo, CustID, CustName, ContactName, DocuDate, NetAmnt, SaleAreaID, DeptID, SumGoodAmnt, BillAftrDiscAmnt, AppvFlag, PkgStatus, clearflag, EmpID, BrchID,
                DocuType, OnHold, VatRate, VatType, GoodType, ExchRate, ClearSO, MultiCurrency, DocuStatus, AlertFlag,
                TransRegistration, Remark, CreditDays, Desc1, Desc2, Desc3, CheckAll,
                QuotStatus, VATGroupID, ValidDays, ShipDate,
                SumIncludeAmnt, BaseDiscAmnt, BillDiscAmnt, VATAmnt, MiscChargAmnt, CommissionAmnt,
                ResvAmnt1, ResvAmnt2, ResvAmnt3, ResvAmnt4, SumExcludeAmnt, TotaExcludeAmnt, TotaBaseAmnt, BillDiscFormula
            )
            VALUES (
                @NewSoid, @DocuNo, @CustId, @CustName, @ContactName, @NativeDocuDate, @TotalAmnt, @SaleAreaID, @DeptID, @Subtotal, @TotalAmnt, 'W', 'N', 'N', @EmpID, '1',
                '103', 'N', 0, '3', '1', 1, 'N', 'N', 'N', 'N',
                @TruckPlate, @Remark, @CreditDays, NULL, NULL, NULL, 'Y',
                N'รอผู้ใหญ่ตัดสินใจ', 2, @ValidDays,
                @ShipDate,
                0, 0, 0, 0, 0, 0,
                0, 0, 0, 0, 0, 0, 0, ''
            );
        END;

        -- 4-bucket ListNo order:
        -- 0: Paid commercial sale lines (dbo.SODT + wf.SalesOrderLineExt)
        -- 1: Approved 1003/1004 fertilizer giveaway lines on non-IsPromoZeroControlTicket orders (dbo.SODT @ 0.00 FreeFlag='N' + wf.SalesOrderLineExt)
        -- 2: Excluded mixed cut-ticket lines (wf.SalesOrderLineExt only)
        -- 3: 1005/1000 promo/bag giveaway lines (wf.SalesOrderLineExt only)
        ;WITH ClassifiedLines AS (
            SELECT
                sol.*,
                CASE
                    WHEN ISNULL(sol.IsGiveaway, 0) = 1
                         AND @IsPromoZeroControlTicket = 0
                         AND g.GoodGroupID IN (1003, 1004)
                         AND ISNULL(sol.GiveawayApprovalStatus, 'PENDING') = 'APPROVED'
                         AND ISNULL(sol.QtyTon, 0) > 0
                        THEN 1
                    WHEN ISNULL(sol.IsGiveaway, 0) = 1
                        THEN 3
                    WHEN @IsMixed = 1
                         AND (ISNULL(sol.IsCouponDrawn, 0) = 1 OR ISNULL(sol.IsControlTicketDrawn, 0) = 1)
                        THEN 2
                    ELSE 0
                END AS Bucket,
                g.GoodName1 AS EmGoodName1,
                g.MainGoodUnitID AS EmMainGoodUnitID,
                g.VatType AS EmVatType
            FROM wf.SalesOrderLine sol
            LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = sol.GoodId
            WHERE sol.SoId = @SoId
        ),
        NumberedLines AS (
            SELECT
                *,
                ROW_NUMBER() OVER (ORDER BY Bucket, LineNum) AS NewListNo
            FROM ClassifiedLines
        )
        INSERT INTO dbo.SODT (
            SOID, ListNo, GoodID, GoodName, InveID, LocaID,
            GoodUnitID1, GoodPrice1, GoodQty1, GoodUnitID2, GoodStockRate1, GoodQty2, GoodPrice2,
            GoodDiscAmnt, MiscChargAmnt, SumExcludeAmnt, GoodAmnt,
            DocuType, LotFlag, SerialFlag, GoodType, VatType, StockFlag, GoodFlag,
            RemaQty, ReserveQty, FreeFlag, GoodStockRate2, GoodStockUnitID, GoodStockQty,
            GoodCost, GoodRemaQty1, GoodRemaQty2, POQty, RemaQtyPkg, Expireflag, Poststock,
            RemaGoodStockQty, remaamnt, CheckFlag, MasterQty, ChildQty, AfterMarkupamnt, ShipDate
        )
        SELECT
            @NewSoid, nl.NewListNo, nl.GoodId, COALESCE(NULLIF(nl.GoodName, ''), nl.EmGoodName1), 1000, 1000,
            NULL, 0, 0, COALESCE(nl.EmMainGoodUnitID, 1002), 0, nl.QtyTon,
            CASE WHEN nl.Bucket = 1 THEN CAST(0 AS DECIMAL(18,2)) ELSE nl.PricePerTon END,
            0, 0, 0,
            CASE WHEN nl.Bucket = 1 THEN CAST(0 AS DECIMAL(18,2)) ELSE CAST(ROUND(nl.QtyTon * nl.PricePerTon, 2) AS DECIMAL(18,2)) END,
            '103', 'N', 'N', '1', COALESCE(nl.EmVatType, '3'), '-1', 'G',
            nl.QtyTon, 0, 'N', 1, COALESCE(nl.EmMainGoodUnitID, 1002), nl.QtyTon,
            0, nl.QtyTon, nl.QtyTon, nl.QtyTon, nl.QtyTon, 'N', 'N',
            nl.QtyTon,
            CASE WHEN nl.Bucket = 1 THEN CAST(0 AS DECIMAL(18,2)) ELSE CAST(ROUND(nl.QtyTon * nl.PricePerTon, 2) AS DECIMAL(18,2)) END,
            'Y',
            CASE WHEN nl.MasterQty IS NULL AND nl.ChildQty IS NULL THEN nl.QtyTon ELSE ISNULL(nl.MasterQty, 0) END,
            ISNULL(nl.ChildQty, 0),
            CASE WHEN nl.Bucket = 1 THEN CAST(0 AS DECIMAL(18,2)) ELSE CAST(ROUND(nl.QtyTon * nl.PricePerTon, 2) AS DECIMAL(18,2)) END,
            @ShipDate
        FROM NumberedLines nl
        WHERE nl.Bucket IN (0, 1);

        INSERT INTO wf.SalesOrderExt (
            SOID, WfRef, SoPrefix, SalesUserId, ControlTicketNo, DeliveryDate,
            RequestedAt, IsOwnTruck, NoTruckRequired, PSling,
            ImportFilePath, CreatedAt, UpdatedAt, RebateDiscountAmt,
            CreditDays, TruckRemark, BillRemark, EnteredByUserId, EnteredActorUserId, TripId,
            PickupDueDate, PickupDueType, ConfirmedAt, PickupPolicySnapshotId,
            IsPromoZeroControlTicket,
            CustomerPrimaryEmpId, CustomerPrimarySalesUserId, ResolvedEmpId, EmpIdSource
        )
        VALUES (
            @NewSoid, @WfRef, @SoPrefix, @SalesUserId, @ControlTicketNo, @DeliveryDate,
            @RequestedAt, ISNULL(@IsOwnTruck, 0), ISNULL(@NoTruckRequired, 0), ISNULL(@PSling, 0),
            @ImportFilePath, @CreatedAt, GETUTCDATE(), ISNULL(@RebateDiscountAmt, 0),
            @CreditDays, @TruckRemark, @BillRemark, @EnteredByUserId, @EnteredActorUserId,
            (SELECT TripId FROM wf.SalesOrder WHERE Id = @SoId),
            @PickupDueDate, @PickupDueType, @ConfirmedAt, @PickupPolicySnapshotId,
            ISNULL(@IsPromoZeroControlTicket, 0),
            @CustomerPrimaryEmpId, @CustomerPrimarySalesUserId, @EmpID, @EmpIdSource
        );

        ;WITH ClassifiedExt AS (
            SELECT
                sol.*,
                CASE
                    WHEN ISNULL(sol.IsGiveaway, 0) = 1
                         AND @IsPromoZeroControlTicket = 0
                         AND g.GoodGroupID IN (1003, 1004)
                         AND ISNULL(sol.GiveawayApprovalStatus, 'PENDING') = 'APPROVED'
                         AND ISNULL(sol.QtyTon, 0) > 0
                        THEN 1
                    WHEN ISNULL(sol.IsGiveaway, 0) = 1
                        THEN 3
                    WHEN @IsMixed = 1
                         AND (ISNULL(sol.IsCouponDrawn, 0) = 1 OR ISNULL(sol.IsControlTicketDrawn, 0) = 1)
                        THEN 2
                    ELSE 0
                END AS Bucket
            FROM wf.SalesOrderLine sol
            LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = sol.GoodId
            WHERE sol.SoId = @SoId
        )
        INSERT INTO wf.SalesOrderLineExt (
            SOID, ListNo, NetPricePerTon, IsGiveaway, RebateBooked, LoadSequence, RefControlTicketNo, IsControlTicketDrawn,
            GiveawayApprovalStatus, GiveawayApprovedBy, GiveawayApprovedAt, GiveawayApprovalNote,
            GiveawayGoodId, GiveawayGoodCode, GiveawayGoodName, GiveawayPieces, GiveawayQtyTon,
            MasterQty, ChildQty,
            IsCouponDrawn, CouponReservationId, RefCouponDocuNo,
            ExcludedGoodId, ExcludedGoodCode, ExcludedGoodName, ExcludedQtyTon, ExcludedQtyBag
        )
        SELECT
            @NewSoid,
            ROW_NUMBER() OVER (ORDER BY ce.Bucket, ce.LineNum),
            ce.NetPricePerTon, ce.IsGiveaway, ce.RebateBooked, ce.LoadSequence, ce.RefControlTicketNo, ce.IsControlTicketDrawn,
            ce.GiveawayApprovalStatus, ce.GiveawayApprovedBy, ce.GiveawayApprovedAt, ce.GiveawayApprovalNote,
            CASE WHEN ce.IsGiveaway = 1 THEN ce.GoodId END,
            CASE WHEN ce.IsGiveaway = 1 THEN ce.GoodCode END,
            CASE WHEN ce.IsGiveaway = 1 THEN ce.GoodName END,
            CASE WHEN ce.IsGiveaway = 1 THEN
                CASE WHEN ISNULL(ce.QtyTon, 0) > 0 THEN
                    CASE WHEN ISNULL(ce.QtyBag, 0) > 0 THEN ce.QtyBag ELSE CAST(ROUND(ce.QtyTon * 20.0, 0) AS INT) END
                ELSE ISNULL(ce.QtyBag, 0)
                END
            ELSE NULL END,
            CASE WHEN ce.IsGiveaway = 1 AND ISNULL(ce.QtyTon, 0) > 0 THEN ce.QtyTon ELSE NULL END,
            CASE WHEN ce.IsGiveaway = 1 AND ISNULL(ce.QtyTon, 0) > 0 THEN ISNULL(ce.MasterQty, ce.QtyTon) ELSE ce.MasterQty END,
            CASE WHEN ce.IsGiveaway = 1 AND ISNULL(ce.QtyTon, 0) > 0 THEN ISNULL(ce.ChildQty, 0) ELSE ce.ChildQty END,
            ISNULL(ce.IsCouponDrawn, 0), ce.CouponReservationId, ce.RefCouponDocuNo,
            CASE WHEN ce.Bucket = 2 THEN ce.GoodId END,
            CASE WHEN ce.Bucket = 2 THEN ce.GoodCode END,
            CASE WHEN ce.Bucket = 2 THEN ce.GoodName END,
            CASE WHEN ce.Bucket = 2 THEN ce.QtyTon END,
            CASE WHEN ce.Bucket = 2 THEN ce.QtyBag END
        FROM ClassifiedExt ce;

        ;WITH MappedLines AS (
            SELECT
                sol.CouponReservationId,
                ROW_NUMBER() OVER (
                    ORDER BY CASE
                        WHEN ISNULL(sol.IsGiveaway, 0) = 1
                             AND @IsPromoZeroControlTicket = 0
                             AND g.GoodGroupID IN (1003, 1004)
                             AND ISNULL(sol.GiveawayApprovalStatus, 'PENDING') = 'APPROVED'
                             AND ISNULL(sol.QtyTon, 0) > 0
                            THEN 1
                        WHEN ISNULL(sol.IsGiveaway, 0) = 1
                            THEN 3
                        WHEN @IsMixed = 1
                             AND (ISNULL(sol.IsCouponDrawn, 0) = 1 OR ISNULL(sol.IsControlTicketDrawn, 0) = 1)
                            THEN 2
                        ELSE 0
                    END,
                    sol.LineNum
                ) AS NewListNo
            FROM wf.SalesOrderLine sol
            LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = sol.GoodId
            WHERE sol.SoId = @SoId
        )
        UPDATE cr
        SET cr.LineNum = ml.NewListNo,
            cr.UpdatedAt = GETUTCDATE()
        FROM wf.CouponReservation cr
        JOIN MappedLines ml ON ml.CouponReservationId = cr.Id
        WHERE cr.CarrierSoId = CONVERT(VARCHAR(50), @SoId)
          AND ml.CouponReservationId IS NOT NULL;

        INSERT INTO wf.SalesAttributionLog (
            EntityType, EventType, SalesOrderId, SOID, DocuNo, DocuType, CustId,
            CustomerPrimaryEmpId, CustomerPrimarySalesUserId,
            ResolvedEmpId, ResolvedDeptId, ResolvedSalesUserId,
            EffectiveUserId, ActorUserId, EmpIdSource, Note
        )
        VALUES (
            'SO_NATIVE', 'CONFIRM', @SoId, CONVERT(INT, @NewSoid), @DocuNo, 103, @CustIdInt,
            @CustomerPrimaryEmpId, @CustomerPrimarySalesUserId,
            @EmpID, @DeptID, @SalesUserId,
            @EnteredByUserId, @EnteredActorUserId, ISNULL(@EmpIdSource, N'UNRESOLVED'),
            N'Confirmed 103 via wf.sp_ConfirmSalesOrder'
        );

        EXEC wf.usp_WriteBookingDescription @NewSoid,@SoId;
        DELETE FROM wf.SalesOrderLine WHERE SoId = @SoId;
        DELETE FROM wf.SalesOrder WHERE Id = @SoId;

        COMMIT TRANSACTION;
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
        DECLARE @ErrorMessage NVARCHAR(4000);
        DECLARE @ErrorSeverity INT;
        DECLARE @ErrorState INT;
        SELECT
            @ErrorMessage = ERROR_MESSAGE(),
            @ErrorSeverity = ERROR_SEVERITY(),
            @ErrorState = ERROR_STATE();
        IF @ErrorSeverity < 16 SET @ErrorSeverity = 16;
        IF @ErrorState < 1 SET @ErrorState = 1;
        RAISERROR ('%s', @ErrorSeverity, @ErrorState, @ErrorMessage);
    END CATCH
END
GO

-- 3. Update wf.usp_WriteBookingDescription (starting from Migration 323)
ALTER PROCEDURE wf.usp_WriteBookingDescription @SOID VARCHAR(50), @DraftId INT = NULL
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @Bill NVARCHAR(MAX), @Trip NVARCHAR(MAX), @TruckLegacy NVARCHAR(MAX), @BillLegacy NVARCHAR(MAX),
            @Plate NVARCHAR(MAX), @Flags NVARCHAR(MAX), @Seq NVARCHAR(MAX), @Ticket NVARCHAR(20),
            @Rebate DECIMAL(18,2), @Full DECIMAL(18,2);
    DECLARE @ResolvedDraftId INT, @FoundConfirmed BIT, @FoundDraft BIT, @IsMixed BIT, @IsPureCut BIT, @IsControlTicket BIT;
    DECLARE @PurchasedCount INT, @CutTicketCount INT, @HasActiveCouponRes BIT;
    DECLARE @Line1 NVARCHAR(MAX), @Line2 NVARCHAR(MAX), @MixedText NVARCHAR(MAX), @RefText NVARCHAR(MAX),
            @RefPlaced BIT, @GiftBuf NVARCHAR(MAX), @Token NVARCHAR(MAX), @PackBuf NVARCHAR(MAX), @Part NVARCHAR(MAX), @Row NVARCHAR(MAX);

    SET @FoundConfirmed = 0;
    SET @FoundDraft = 0;
    SET @IsMixed = 0;
    SET @IsPureCut = 0;
    SET @IsControlTicket = 0;
    SET @PurchasedCount = 0;
    SET @CutTicketCount = 0;
    SET @HasActiveCouponRes = 0;
    SET @MixedText = N'';
    SET @RefText = N'';
    SET @RefPlaced = 0;
    SET @ResolvedDraftId = @DraftId;

    IF @SOID IS NOT NULL
       AND @SOID <> ''
       AND @SOID NOT LIKE '%[^0-9]%'
       AND LEN(@SOID) <= 10
       AND CONVERT(BIGINT, @SOID) <= 2147483647
    BEGIN
        SELECT @Bill = h.Remark,
               @Plate = h.TransRegistration,
               @TruckLegacy = e.TruckRemark,
               @BillLegacy = e.BillRemark,
               @Trip = t.TripRemark,
               @Ticket = e.ControlTicketNo,
               @Rebate = e.RebateDiscountAmt,
               @Full = h.NetAmnt,
               @Flags = LTRIM(RTRIM(
                        CASE WHEN e.PSling = 1 THEN N'ขึ้นพีสลิง ' ELSE N'' END +
                        CASE WHEN e.IsOwnTruck = 1 THEN N'ลูกค้าติดรถมาเอง ' ELSE N'' END +
                        CASE WHEN e.NoTruckRequired = 1
                              AND LTRIM(RTRIM(ISNULL(h.TransRegistration, N''))) NOT LIKE N'ตั๋วคุม%'
                             THEN N'ไม่ใช้รถบรรทุก ' ELSE N'' END)),
               @FoundConfirmed = 1
        FROM dbo.SOHD h
        JOIN wf.SalesOrderExt e ON e.SOID = CONVERT(VARCHAR(50), h.SOID)
        LEFT JOIN wf.SalesTrip t ON t.TripId = e.TripId
        WHERE h.SOID = CONVERT(INT, @SOID);
    END;

    IF @FoundConfirmed = 0
    BEGIN
        IF @ResolvedDraftId IS NULL
           AND ISNUMERIC(@SOID) = 1
           AND @SOID NOT LIKE '%[^0-9]%'
           AND LEN(@SOID) <= 10
           AND CONVERT(BIGINT, @SOID) <= 2147483647
        BEGIN
            SELECT TOP 1 @ResolvedDraftId = Id
            FROM wf.SalesOrder
            WHERE ReservedSOID = CONVERT(INT, @SOID)
            ORDER BY Id DESC;
        END;

        IF @ResolvedDraftId IS NOT NULL
        BEGIN
            SELECT @Bill = o.Remark,
                   @Plate = COALESCE(NULLIF(LTRIM(RTRIM(h.TransRegistration)), N''), o.TruckPlate),
                   @TruckLegacy = o.TruckRemark,
                   @BillLegacy = o.BillRemark,
                   @Trip = t.TripRemark,
                   @Ticket = o.ControlTicketNo,
                   @Rebate = o.RebateDiscountAmt,
                   @Full = COALESCE(
                               h.NetAmnt,
                               (SELECT SUM(CAST(ROUND(sol.QtyTon * sol.PricePerTon, 2) AS DECIMAL(18,2)))
                                FROM wf.SalesOrderLine sol
                                WHERE sol.SoId = o.Id AND ISNULL(sol.IsGiveaway, 0) = 0),
                               0
                           ),
                   @Flags = LTRIM(RTRIM(
                            CASE WHEN o.PSling = 1 THEN N'ขึ้นพีสลิง ' ELSE N'' END +
                            CASE WHEN o.IsOwnTruck = 1 THEN N'ลูกค้าติดรถมาเอง ' ELSE N'' END +
                            CASE WHEN o.NoTruckRequired = 1
                                  AND LTRIM(RTRIM(ISNULL(COALESCE(NULLIF(LTRIM(RTRIM(h.TransRegistration)), N''), o.TruckPlate), N''))) NOT LIKE N'ตั๋วคุม%'
                                 THEN N'ไม่ใช้รถบรรทุก ' ELSE N'' END)),
                   @FoundDraft = 1
            FROM wf.SalesOrder o
            LEFT JOIN dbo.SOHD h ON h.SOID = o.ReservedSOID AND h.DocuType = 103
            LEFT JOIN wf.SalesTrip t ON t.TripId = o.TripId
            WHERE o.Id = @ResolvedDraftId;
        END;
    END;

    IF @FoundConfirmed = 0 AND @FoundDraft = 0
        RETURN;

    EXEC wf.usp_ValidateBookingNote @Bill;
    EXEC wf.usp_ValidateBookingNote @Trip;
    EXEC wf.usp_ValidateBookingNote @TruckLegacy;
    EXEC wf.usp_ValidateBookingNote @BillLegacy;

    DELETE dbo.SOHDRemark WHERE SOID = @SOID;

    SET @IsControlTicket = CASE
        WHEN LTRIM(RTRIM(ISNULL(@Plate, N''))) LIKE N'ตั๋วคุม%' THEN 1
        ELSE 0
    END;

    -- Detect active wf.CouponReservation fallback (covers pre-312 SOs where SalesOrderLineExt.CouponReservationId is NULL)
    IF EXISTS (
        SELECT 1
        FROM wf.CouponReservation cr
        WHERE cr.Status IN ('RESERVED', 'COMMITTED', 'REDEEMED')
          AND (
              cr.CarrierSoId = @SOID
              OR (@ResolvedDraftId IS NOT NULL AND cr.CarrierSoId = CONVERT(VARCHAR(50), @ResolvedDraftId))
          )
    )
        SET @HasActiveCouponRes = 1;

    -- Classify order (pure cut-ticket vs mixed purchase + cut-ticket vs normal purchase)
    IF @FoundConfirmed = 1
    BEGIN
        SELECT @PurchasedCount = COUNT(*)
        FROM dbo.SODT d
        LEFT JOIN wf.SalesOrderLineExt le
            ON le.SOID = CONVERT(VARCHAR(50), d.SOID) AND le.ListNo = d.ListNo
        WHERE d.SOID = CONVERT(INT, @SOID)
          AND ISNULL(le.IsGiveaway, CASE WHEN d.FreeFlag = 'Y' THEN 1 ELSE 0 END) = 0
          AND ISNULL(le.IsCouponDrawn, 0) = 0
          AND ISNULL(le.IsControlTicketDrawn, 0) = 0
          AND le.CouponReservationId IS NULL
          AND NOT (d.GoodPrice2 = 0 AND @HasActiveCouponRes = 1);

        SELECT @CutTicketCount = COUNT(*)
        FROM wf.SalesOrderLineExt le
        WHERE le.SOID = @SOID
          AND ISNULL(le.IsGiveaway, 0) = 0
          AND (
              ISNULL(le.IsCouponDrawn, 0) = 1
              OR ISNULL(le.IsControlTicketDrawn, 0) = 1
              OR le.CouponReservationId IS NOT NULL
          );

        IF @PurchasedCount = 0 AND (@CutTicketCount > 0 OR @HasActiveCouponRes = 1)
            SET @IsPureCut = 1;

        IF @PurchasedCount > 0 AND EXISTS (
            SELECT 1
            FROM wf.SalesOrderLineExt le
            WHERE le.SOID = @SOID
              AND ISNULL(le.IsGiveaway, 0) = 0
              AND (ISNULL(le.IsCouponDrawn, 0) = 1 OR ISNULL(le.IsControlTicketDrawn, 0) = 1 OR le.CouponReservationId IS NOT NULL)
              AND le.ExcludedGoodId IS NOT NULL
        )
            SET @IsMixed = 1;
    END
    ELSE
    BEGIN
        SELECT @PurchasedCount = COUNT(*)
        FROM wf.SalesOrderLine sol
        WHERE sol.SoId = @ResolvedDraftId
          AND ISNULL(sol.IsGiveaway, 0) = 0
          AND ISNULL(sol.IsCouponDrawn, 0) = 0
          AND ISNULL(sol.IsControlTicketDrawn, 0) = 0
          AND sol.CouponReservationId IS NULL;

        SELECT @CutTicketCount = COUNT(*)
        FROM wf.SalesOrderLine sol
        WHERE sol.SoId = @ResolvedDraftId
          AND ISNULL(sol.IsGiveaway, 0) = 0
          AND (
              ISNULL(sol.IsCouponDrawn, 0) = 1
              OR ISNULL(sol.IsControlTicketDrawn, 0) = 1
              OR sol.CouponReservationId IS NOT NULL
          );

        IF @PurchasedCount = 0 AND (@CutTicketCount > 0 OR @HasActiveCouponRes = 1)
            SET @IsPureCut = 1;

        IF @PurchasedCount > 0 AND @CutTicketCount > 0
            SET @IsMixed = 1;
    END;

    -- Collect coupon and source I/K references (primary via CouponReservationId, fallback via CarrierSoId)
    DECLARE @CouponRefs TABLE (Seq INT IDENTITY(1, 1), SourceDocuNo NVARCHAR(50), CouponNo NVARCHAR(50));

    IF @FoundConfirmed = 1
    BEGIN
        INSERT INTO @CouponRefs (SourceDocuNo, CouponNo)
        SELECT
            ISNULL(COALESCE(NULLIF(LTRIM(RTRIM(c.SONo)), N''), NULLIF(LTRIM(RTRIM(h104.DocuNo)), N''), NULLIF(LTRIM(RTRIM(h103.DocuNo)), N'')), N''),
            ISNULL(COALESCE(NULLIF(LTRIM(RTRIM(c.CouponNo)), N''), NULLIF(LTRIM(RTRIM(cr.CouponNo)), N''), NULLIF(LTRIM(RTRIM(e.RefCouponDocuNo)), N'')), N'')
        FROM wf.SalesOrderLineExt e
        LEFT JOIN wf.CouponReservation cr
            ON cr.Id = e.CouponReservationId
           AND cr.Status IN ('RESERVED', 'COMMITTED', 'REDEEMED')
        LEFT JOIN dbo.WFCoupon c
            ON c.CouponID = cr.CouponId
        LEFT JOIN dbo.SOHD h104
            ON h104.SOID = c.DocuID AND h104.DocuType = 104
        LEFT JOIN dbo.SODT d104
            ON d104.SOID = c.DocuID AND d104.ListNo = c.RefListNo
        LEFT JOIN dbo.SOHD h103
            ON h103.SOID = d104.RefSOID AND h103.DocuType = 103
        WHERE e.SOID = @SOID
          AND ISNULL(e.IsGiveaway, 0) = 0
          AND (
              ISNULL(e.IsCouponDrawn, 0) = 1
              OR e.CouponReservationId IS NOT NULL
              OR NULLIF(LTRIM(RTRIM(e.RefCouponDocuNo)), N'') IS NOT NULL
          )
        ORDER BY e.ListNo;
    END
    ELSE
    BEGIN
        INSERT INTO @CouponRefs (SourceDocuNo, CouponNo)
        SELECT
            ISNULL(COALESCE(NULLIF(LTRIM(RTRIM(c.SONo)), N''), NULLIF(LTRIM(RTRIM(h104.DocuNo)), N''), NULLIF(LTRIM(RTRIM(h103.DocuNo)), N'')), N''),
            ISNULL(COALESCE(NULLIF(LTRIM(RTRIM(c.CouponNo)), N''), NULLIF(LTRIM(RTRIM(cr.CouponNo)), N''), NULLIF(LTRIM(RTRIM(sol.RefCouponDocuNo)), N'')), N'')
        FROM wf.SalesOrderLine sol
        LEFT JOIN wf.CouponReservation cr
            ON cr.Id = sol.CouponReservationId
           AND cr.Status IN ('RESERVED', 'COMMITTED', 'REDEEMED')
        LEFT JOIN dbo.WFCoupon c
            ON c.CouponID = cr.CouponId
        LEFT JOIN dbo.SOHD h104
            ON h104.SOID = c.DocuID AND h104.DocuType = 104
        LEFT JOIN dbo.SODT d104
            ON d104.SOID = c.DocuID AND d104.ListNo = c.RefListNo
        LEFT JOIN dbo.SOHD h103
            ON h103.SOID = d104.RefSOID AND h103.DocuType = 103
        WHERE sol.SoId = @ResolvedDraftId
          AND ISNULL(sol.IsGiveaway, 0) = 0
          AND (
              ISNULL(sol.IsCouponDrawn, 0) = 1
              OR sol.CouponReservationId IS NOT NULL
              OR NULLIF(LTRIM(RTRIM(sol.RefCouponDocuNo)), N'') IS NOT NULL
          )
        ORDER BY sol.LineNum;
    END;

    IF NOT EXISTS (SELECT 1 FROM @CouponRefs WHERE SourceDocuNo <> N'' OR CouponNo <> N'')
    BEGIN
        DELETE FROM @CouponRefs;
        INSERT INTO @CouponRefs (SourceDocuNo, CouponNo)
        SELECT
            ISNULL(COALESCE(NULLIF(LTRIM(RTRIM(c.SONo)), N''), NULLIF(LTRIM(RTRIM(h104.DocuNo)), N''), NULLIF(LTRIM(RTRIM(h103.DocuNo)), N'')), N''),
            ISNULL(COALESCE(NULLIF(LTRIM(RTRIM(c.CouponNo)), N''), NULLIF(LTRIM(RTRIM(cr.CouponNo)), N'')), N'')
        FROM wf.CouponReservation cr
        LEFT JOIN dbo.WFCoupon c
            ON c.CouponID = cr.CouponId
        LEFT JOIN dbo.SOHD h104
            ON h104.SOID = c.DocuID AND h104.DocuType = 104
        LEFT JOIN dbo.SODT d104
            ON d104.SOID = c.DocuID AND d104.ListNo = c.RefListNo
        LEFT JOIN dbo.SOHD h103
            ON h103.SOID = d104.RefSOID AND h103.DocuType = 103
        WHERE cr.Status IN ('RESERVED', 'COMMITTED', 'REDEEMED')
          AND (
              cr.CarrierSoId = @SOID
              OR (@ResolvedDraftId IS NOT NULL AND cr.CarrierSoId = CONVERT(VARCHAR(50), @ResolvedDraftId))
          )
        ORDER BY ISNULL(cr.LineNum, 2147483647), cr.Id;
    END;

    -- Build grouped & deduplicated @RefText preserving first-seen order
    DECLARE @RefGroups TABLE (Seq INT IDENTITY(1, 1), SourceDocuNo NVARCHAR(50));
    DECLARE @RefGroupCoupons TABLE (Seq INT IDENTITY(1, 1), SourceDocuNo NVARCHAR(50), CouponNo NVARCHAR(50));
    DECLARE @OrphanCoupons TABLE (Seq INT IDENTITY(1, 1), CouponNo NVARCHAR(50));
    DECLARE @RefTokens TABLE (Seq INT IDENTITY(1, 1), Token NVARCHAR(MAX));

    INSERT INTO @RefGroups (SourceDocuNo)
    SELECT g.SourceDocuNo
    FROM (
        SELECT SourceDocuNo, MIN(Seq) AS FirstSeq
        FROM @CouponRefs
        WHERE SourceDocuNo <> N''
        GROUP BY SourceDocuNo
    ) g
    ORDER BY g.FirstSeq;

    INSERT INTO @RefGroupCoupons (SourceDocuNo, CouponNo)
    SELECT gc.SourceDocuNo, gc.CouponNo
    FROM (
        SELECT SourceDocuNo, CouponNo, MIN(Seq) AS FirstSeq
        FROM @CouponRefs
        WHERE SourceDocuNo <> N'' AND CouponNo <> N''
        GROUP BY SourceDocuNo, CouponNo
    ) gc
    ORDER BY gc.FirstSeq;

    INSERT INTO @OrphanCoupons (CouponNo)
    SELECT oc.CouponNo
    FROM (
        SELECT CouponNo, MIN(Seq) AS FirstSeq
        FROM @CouponRefs
        WHERE SourceDocuNo = N'' AND CouponNo <> N''
        GROUP BY CouponNo
    ) oc
    ORDER BY oc.FirstSeq;

    INSERT INTO @RefTokens (Token)
    SELECT rg.SourceDocuNo + CASE
        WHEN EXISTS (SELECT 1 FROM @RefGroupCoupons gc WHERE gc.SourceDocuNo = rg.SourceDocuNo)
        THEN N' (' + STUFF((
            SELECT N', ' + gc.CouponNo
            FROM @RefGroupCoupons gc
            WHERE gc.SourceDocuNo = rg.SourceDocuNo
            ORDER BY gc.Seq
            FOR XML PATH(''), TYPE
        ).value('.', 'NVARCHAR(MAX)'), 1, 2, N'') + N')'
        ELSE N''
    END
    FROM @RefGroups rg
    ORDER BY rg.Seq;

    INSERT INTO @RefTokens (Token)
    SELECT oc.CouponNo
    FROM @OrphanCoupons oc
    ORDER BY oc.Seq;

    SET @RefText = ISNULL(STUFF((
        SELECT N', ' + rt.Token
        FROM @RefTokens rt
        ORDER BY rt.Seq
        FOR XML PATH(''), TYPE
    ).value('.', 'NVARCHAR(MAX)'), 1, 2, N''), N'');

    IF @RefText <> N''
        SET @RefText = N'อ้างอิง ' + @RefText;

    -- Build compact @MixedText when @IsMixed = 1
    IF @IsMixed = 1
    BEGIN
        DECLARE @MixedJoined NVARCHAR(MAX);
        IF @FoundConfirmed = 1
        BEGIN
            SELECT @MixedJoined = STUFF((
                SELECT N', ' + wf.fn_ShortCutTicketGoodName(COALESCE(NULLIF(LTRIM(RTRIM(e.ExcludedGoodName)), N''), g.GoodName1, NULLIF(LTRIM(RTRIM(e.ExcludedGoodCode)), N''), N''))
                     + N' '
                     + wf.fn_FormatQtyTon(ISNULL(e.ExcludedQtyTon, 0))
                     + N' ตัน'
                FROM wf.SalesOrderLineExt e
                LEFT JOIN dbo.EMGood g ON g.GoodID = CASE WHEN ISNUMERIC(e.ExcludedGoodId) = 1 AND e.ExcludedGoodId NOT LIKE '%[^0-9]%' AND LEN(e.ExcludedGoodId) <= 10 THEN CONVERT(INT, e.ExcludedGoodId) END
                WHERE e.SOID = @SOID
                  AND ISNULL(e.IsGiveaway, 0) = 0
                  AND (ISNULL(e.IsCouponDrawn, 0) = 1 OR ISNULL(e.IsControlTicketDrawn, 0) = 1 OR e.CouponReservationId IS NOT NULL)
                  AND e.ExcludedGoodId IS NOT NULL
                  AND wf.fn_ShortCutTicketGoodName(COALESCE(NULLIF(LTRIM(RTRIM(e.ExcludedGoodName)), N''), g.GoodName1, NULLIF(LTRIM(RTRIM(e.ExcludedGoodCode)), N''), N'')) <> N''
                ORDER BY e.ListNo
                FOR XML PATH(''), TYPE
            ).value('.', 'NVARCHAR(MAX)'), 1, 2, N'');
        END
        ELSE
        BEGIN
            SELECT @MixedJoined = STUFF((
                SELECT N', ' + wf.fn_ShortCutTicketGoodName(COALESCE(NULLIF(LTRIM(RTRIM(sol.GoodName)), N''), g.GoodName1, NULLIF(LTRIM(RTRIM(sol.GoodCode)), N''), N''))
                     + N' '
                     + wf.fn_FormatQtyTon(ISNULL(sol.QtyTon, 0))
                     + N' ตัน'
                FROM wf.SalesOrderLine sol
                LEFT JOIN dbo.EMGood g ON g.GoodID = sol.GoodId
                WHERE sol.SoId = @ResolvedDraftId
                  AND ISNULL(sol.IsGiveaway, 0) = 0
                  AND (ISNULL(sol.IsCouponDrawn, 0) = 1 OR ISNULL(sol.IsControlTicketDrawn, 0) = 1 OR sol.CouponReservationId IS NOT NULL)
                  AND wf.fn_ShortCutTicketGoodName(COALESCE(NULLIF(LTRIM(RTRIM(sol.GoodName)), N''), g.GoodName1, NULLIF(LTRIM(RTRIM(sol.GoodCode)), N''), N'')) <> N''
                ORDER BY sol.LineNum
                FOR XML PATH(''), TYPE
            ).value('.', 'NVARCHAR(MAX)'), 1, 2, N'');
        END;

        IF NULLIF(LTRIM(RTRIM(ISNULL(@MixedJoined, N''))), N'') IS NOT NULL
            SET @MixedText = N'รับพร้อม ' + LTRIM(RTRIM(@MixedJoined)) + N' ตัดตั๋ว';
    END;

    -- Line 1: plate + per-bill flags (<= 120 chars/line); control-ticket plates suppress 'ไม่ใช้รถบรรทุก'
    SET @Plate = LTRIM(RTRIM(ISNULL(@Plate, N'')));
    IF @IsMixed = 1
    BEGIN
        SET @Plate = LTRIM(RTRIM(REPLACE(REPLACE(@Plate, N' (ตัดตั๋ว)', N''), N'(ตัดตั๋ว)', N'')));
        WHILE CHARINDEX(N'  ', @Plate) > 0
            SET @Plate = REPLACE(@Plate, N'  ', N' ');
    END
    ELSE IF @IsPureCut = 1
         AND @IsControlTicket = 0
         AND @Plate <> N''
         AND @Plate NOT IN (N'ยังไม่ระบุรถ', N'ไม่ระบุทะเบียนรถ', N'ไม่ต้องระบุรถ', N'ตั๋วคุม')
         AND @Plate NOT LIKE N'ตั๋วคุม%'
         AND CHARINDEX(N'ตัดตั๋ว', @Plate) = 0
    BEGIN
        SET @Plate = @Plate + N' (ตัดตั๋ว)';
    END;

    SET @Flags = LTRIM(RTRIM(ISNULL(@Flags, N'')));
    SET @Line1 = CASE
        WHEN @Plate <> N'' AND @Flags <> N'' THEN @Plate + N' ' + @Flags
        WHEN @Plate <> N'' THEN @Plate
        ELSE @Flags
    END;
    IF @Line1 <> N''
        EXEC wf.usp_AppendBookingTextMax @SOID, @Line1, 120;

    -- Line 2: compact mixed cut-ticket items (+ refs if <= 120), or pure cut-ticket refs
    IF @IsMixed = 1 AND @MixedText <> N''
    BEGIN
        IF @RefText <> N'' AND LEN(@MixedText) + 1 + LEN(@RefText) <= 120
        BEGIN
            SET @Line2 = @MixedText + N' ' + @RefText;
            EXEC wf.usp_AppendBookingTextMax @SOID, @Line2, 120;
            SET @RefPlaced = 1;
        END
        ELSE
        BEGIN
            EXEC wf.usp_AppendBookingTextMax @SOID, @MixedText, 120;
        END;
    END
    ELSE IF @IsPureCut = 1 AND @RefText <> N''
    BEGIN
        EXEC wf.usp_AppendBookingTextMax @SOID, @RefText, 120;
        SET @RefPlaced = 1;
    END;

    -- Secondary Greedy Pack (<= 120 chars joined by ' / ')
    DECLARE @PackParts TABLE (Seq INT IDENTITY(1, 1), PartText NVARCHAR(MAX));

    -- 1. Unplaced @RefText
    IF @RefText <> N'' AND @RefPlaced = 0
        INSERT INTO @PackParts (PartText) VALUES (@RefText);

    -- 2. Loading order for SALE lines and physical fertilizer giveaways (GiveawayQtyTon > 0 / sol.QtyTon > 0)
    IF @FoundConfirmed = 1
    BEGIN
        SELECT @Seq = STUFF((
            SELECT N' ' + CONVERT(NVARCHAR(10), e.LoadSequence) + N'.' + wf.fn_ExtractFormulaName(COALESCE(g.GoodName1, d.GoodName, e.ExcludedGoodName, NULLIF(e.GiveawayGoodName, N''), N'?'))
            FROM wf.SalesOrderLineExt e
            LEFT JOIN dbo.SODT d ON d.SOID = CONVERT(INT, @SOID) AND d.ListNo = e.ListNo
            LEFT JOIN dbo.EMGood g ON g.GoodID = COALESCE(
                d.GoodID,
                CASE WHEN ISNUMERIC(e.ExcludedGoodId) = 1 AND e.ExcludedGoodId NOT LIKE '%[^0-9]%' AND LEN(e.ExcludedGoodId) <= 10 AND CONVERT(BIGINT, e.ExcludedGoodId) <= 2147483647 THEN CONVERT(INT, e.ExcludedGoodId) END,
                CASE WHEN ISNUMERIC(e.GiveawayGoodId) = 1 AND e.GiveawayGoodId NOT LIKE '%[^0-9]%' AND LEN(e.GiveawayGoodId) <= 10 AND CONVERT(BIGINT, e.GiveawayGoodId) <= 2147483647 THEN CONVERT(INT, e.GiveawayGoodId) END
            )
            WHERE e.SOID = @SOID
              AND (ISNULL(e.IsGiveaway, 0) = 0 OR ISNULL(e.GiveawayQtyTon, 0) > 0)
              AND e.LoadSequence IS NOT NULL
            ORDER BY e.LoadSequence, e.ListNo
            FOR XML PATH(''), TYPE
        ).value('.', 'NVARCHAR(MAX)'), 1, 1, N'');
    END
    ELSE
    BEGIN
        SELECT @Seq = STUFF((
            SELECT N' ' + CONVERT(NVARCHAR(10), sol.LoadSequence) + N'.' + wf.fn_ExtractFormulaName(COALESCE(g.GoodName1, NULLIF(sol.GoodName, N''), N'?'))
            FROM wf.SalesOrderLine sol
            LEFT JOIN dbo.EMGood g ON g.GoodID = sol.GoodId
            WHERE sol.SoId = @ResolvedDraftId
              AND (ISNULL(sol.IsGiveaway, 0) = 0 OR ISNULL(sol.QtyTon, 0) > 0)
              AND sol.LoadSequence IS NOT NULL
            ORDER BY sol.LoadSequence, sol.LineNum
            FOR XML PATH(''), TYPE
        ).value('.', 'NVARCHAR(MAX)'), 1, 1, N'');
    END;

    IF NULLIF(@Seq, N'') IS NOT NULL
        INSERT INTO @PackParts (PartText) VALUES (N'ขึ้นของตามลำดับ ' + @Seq);

    -- 3. Giveaways chunked <= 120 chars as 'ของแถม: ...', each chunk fed into secondary pack
    --    Fertilizer giveaway (GiveawayQtyTon > 0 / sol.QtyTon > 0) -> '<qty> ตัน'
    --    Bag giveaway (GoodGroupID = 1000) -> '<pcs> ใบ'
    --    Promo giveaway (GoodGroupID = 1005 / default) -> '<pcs> ชิ้น'
    DECLARE @Gifts TABLE (Seq INT IDENTITY(1, 1), Token NVARCHAR(MAX));
    IF @FoundConfirmed = 1
    BEGIN
        INSERT INTO @Gifts (Token)
        SELECT CASE
                   WHEN g.GoodGroupID IN (1003, 1004)
                    AND COALESCE(NULLIF(e.GiveawayQtyTon, 0), d.GoodQty2, 0) > 0
                     THEN N'[แถมปุ๋ย] '
                          + LTRIM(RTRIM(COALESCE(NULLIF(e.GiveawayGoodName, N''), d.GoodName, g.GoodName1, N'')))
                          + N' ' + wf.fn_FormatQtyTon(COALESCE(NULLIF(e.GiveawayQtyTon, 0), d.GoodQty2, 0))
                          + N' ตัน (฿0)'
                   ELSE LTRIM(RTRIM(COALESCE(NULLIF(e.GiveawayGoodName, N''), d.GoodName, g.GoodName1, N'')))
                        + CASE
                              WHEN ISNULL(e.GiveawayQtyTon, 0) > 0
                                THEN N' ' + wf.fn_FormatQtyTon(e.GiveawayQtyTon) + N' ตัน'
                              WHEN ISNULL(e.GiveawayPieces, 0) > 0
                                THEN N' ' + CONVERT(NVARCHAR(10), e.GiveawayPieces)
                                     + CASE WHEN g.GoodGroupID = 1000 THEN N' ใบ' ELSE N' ชิ้น' END
                              ELSE N''
                          END
               END
        FROM wf.SalesOrderLineExt e
        LEFT JOIN dbo.SODT d ON d.SOID = CONVERT(INT, @SOID) AND d.ListNo = e.ListNo
        LEFT JOIN dbo.EMGood g ON g.GoodID = COALESCE(
            CASE WHEN e.GiveawayGoodId IS NOT NULL
                  AND LTRIM(RTRIM(e.GiveawayGoodId)) <> ''
                  AND LTRIM(RTRIM(e.GiveawayGoodId)) NOT LIKE '%[^0-9]%'
                  AND LEN(LTRIM(RTRIM(e.GiveawayGoodId))) <= 10
                  AND CONVERT(BIGINT, LTRIM(RTRIM(e.GiveawayGoodId))) <= 2147483647
                 THEN CONVERT(INT, LTRIM(RTRIM(e.GiveawayGoodId))) END,
            d.GoodID
        )
        WHERE e.SOID = @SOID AND e.IsGiveaway = 1
        ORDER BY e.ListNo;
    END
    ELSE
    BEGIN
        INSERT INTO @Gifts (Token)
        SELECT CASE
                   WHEN g.GoodGroupID IN (1003, 1004)
                    AND ISNULL(sol.QtyTon, 0) > 0
                     THEN N'[แถมปุ๋ย] '
                          + LTRIM(RTRIM(COALESCE(NULLIF(sol.GoodName, N''), g.GoodName1, N'')))
                          + N' ' + wf.fn_FormatQtyTon(sol.QtyTon)
                          + N' ตัน (฿0)'
                   ELSE LTRIM(RTRIM(COALESCE(NULLIF(sol.GoodName, N''), g.GoodName1, N'')))
                        + CASE
                              WHEN ISNULL(sol.QtyTon, 0) > 0 AND ISNULL(g.GoodGroupID, 0) NOT IN (1000, 1005)
                                THEN N' ' + wf.fn_FormatQtyTon(sol.QtyTon) + N' ตัน'
                              WHEN (CASE WHEN ISNULL(sol.QtyBag, 0) > 0 THEN sol.QtyBag WHEN ISNULL(sol.QtyTon, 0) > 0 THEN CAST(sol.QtyTon AS INT) ELSE 0 END) > 0
                                THEN N' ' + CONVERT(NVARCHAR(10), CASE WHEN ISNULL(sol.QtyBag, 0) > 0 THEN sol.QtyBag ELSE CAST(sol.QtyTon AS INT) END)
                                     + CASE WHEN g.GoodGroupID = 1000 THEN N' ใบ' ELSE N' ชิ้น' END
                              ELSE N''
                          END
               END
        FROM wf.SalesOrderLine sol
        LEFT JOIN dbo.EMGood g ON g.GoodID = sol.GoodId
        WHERE sol.SoId = @ResolvedDraftId AND sol.IsGiveaway = 1
        ORDER BY sol.LineNum;
    END;

    SET @GiftBuf = N'';
    DECLARE gifts CURSOR LOCAL FAST_FORWARD FOR
        SELECT Token FROM @Gifts WHERE NULLIF(LTRIM(RTRIM(Token)), N'') IS NOT NULL ORDER BY Seq;

    OPEN gifts;
    FETCH NEXT FROM gifts INTO @Token;
    WHILE @@FETCH_STATUS = 0
    BEGIN
        SET @Token = LTRIM(RTRIM(@Token));
        IF @GiftBuf = N''
        BEGIN
            SET @GiftBuf = N'ของแถม: ' + @Token;
        END
        ELSE IF LEN(@GiftBuf) + 2 + LEN(@Token) <= 120
        BEGIN
            SET @GiftBuf = @GiftBuf + N', ' + @Token;
        END
        ELSE
        BEGIN
            INSERT INTO @PackParts (PartText) VALUES (@GiftBuf);
            SET @GiftBuf = N'ของแถม: ' + @Token;
        END;
        FETCH NEXT FROM gifts INTO @Token;
    END;
    CLOSE gifts;
    DEALLOCATE gifts;

    IF @GiftBuf <> N''
        INSERT INTO @PackParts (PartText) VALUES (@GiftBuf);

    -- 4. Deduplicated remarks (each unique part)
    SET @Bill = NULLIF(LTRIM(RTRIM(ISNULL(@Bill, N''))), N'');
    SET @Trip = NULLIF(LTRIM(RTRIM(ISNULL(@Trip, N''))), N'');
    SET @TruckLegacy = NULLIF(LTRIM(RTRIM(ISNULL(@TruckLegacy, N''))), N'');
    SET @BillLegacy = NULLIF(LTRIM(RTRIM(ISNULL(@BillLegacy, N''))), N'');

    IF @Bill IS NOT NULL
        INSERT INTO @PackParts (PartText) VALUES (@Bill);
    IF @Trip IS NOT NULL AND @Trip <> ISNULL(@Bill, N'')
        INSERT INTO @PackParts (PartText) VALUES (@Trip);
    IF @TruckLegacy IS NOT NULL AND @TruckLegacy <> ISNULL(@Bill, N'') AND @TruckLegacy <> ISNULL(@Trip, N'')
        INSERT INTO @PackParts (PartText) VALUES (@TruckLegacy);
    IF @BillLegacy IS NOT NULL AND @BillLegacy <> ISNULL(@Bill, N'') AND @BillLegacy <> ISNULL(@Trip, N'') AND @BillLegacy <> ISNULL(@TruckLegacy, N'')
        INSERT INTO @PackParts (PartText) VALUES (@BillLegacy);

    -- 5. Rebate summary
    IF @Rebate > 0
    BEGIN
        SET @Row = N'หักรีเบท = ' + CONVERT(NVARCHAR(40), CAST(@Rebate AS MONEY), 1) + N' บาท  คงเหลือชำระ = ' + CONVERT(NVARCHAR(40), CAST(@Full - @Rebate AS MONEY), 1) + N' บาท';
        INSERT INTO @PackParts (PartText) VALUES (@Row);
    END;

    -- Greedy pack parts into <= 120 chars joined by ' / '
    SET @PackBuf = N'';
    DECLARE pack_cur CURSOR LOCAL FAST_FORWARD FOR
        SELECT PartText FROM @PackParts WHERE NULLIF(LTRIM(RTRIM(PartText)), N'') IS NOT NULL ORDER BY Seq;

    OPEN pack_cur;
    FETCH NEXT FROM pack_cur INTO @Part;
    WHILE @@FETCH_STATUS = 0
    BEGIN
        SET @Part = LTRIM(RTRIM(@Part));
        IF @PackBuf = N''
        BEGIN
            SET @PackBuf = @Part;
        END
        ELSE IF LEN(@PackBuf) + 3 + LEN(@Part) <= 120
        BEGIN
            SET @PackBuf = @PackBuf + N' / ' + @Part;
        END
        ELSE
        BEGIN
            EXEC wf.usp_AppendBookingTextMax @SOID, @PackBuf, 120;
            SET @PackBuf = @Part;
        END;
        FETCH NEXT FROM pack_cur INTO @Part;
    END;
    CLOSE pack_cur;
    DEALLOCATE pack_cur;

    IF @PackBuf <> N''
        EXEC wf.usp_AppendBookingTextMax @SOID, @PackBuf, 120;

    -- Standalone Control Ticket line (preserved for wf.fn_BookingTicketNos and reports.js)
    EXEC wf.usp_WriteControlTicketRemark @SOID, @ResolvedDraftId, @Ticket;
END;
GO

-- 4. Update wf.usp_WarehouseStartPickingIssue104 (starting from Migration 316)
ALTER PROCEDURE wf.usp_WarehouseStartPickingIssue104
  @SOID int,
  @UserId int,
  @ActorId int,
  @Plan xml
AS
BEGIN
  SET NOCOUNT ON;
  SET XACT_ABORT ON;
  SET ARITHABORT ON;
  SET ANSI_WARNINGS ON;

  IF @@TRANCOUNT = 0 OR wf.fn_IsNativeDocumentTarget() <> 1
  BEGIN
    RAISERROR('ND_TARGET_NOT_READY', 16, 1);
    RETURN;
  END;

  DECLARE @Emp int, @User nvarchar(100);
  SELECT TOP 1 @Emp = e.EmpID, @User = u.Username
  FROM wf.AppUser u WITH (UPDLOCK, HOLDLOCK)
  JOIN dbo.EMEmp e WITH (HOLDLOCK) ON CONVERT(varchar(30), e.EmpID) = u.EmpId
  WHERE u.Id = @UserId
    AND u.IsActive = 1
    AND u.MustChangePassword = 0;

  IF @Emp IS NULL OR NOT EXISTS (
    SELECT 1 FROM wf.AppUser WITH (UPDLOCK, HOLDLOCK)
    WHERE Id = @ActorId AND IsActive = 1 AND MustChangePassword = 0
  )
  BEGIN
    RAISERROR('PICKING_EMP_MAPPING_REQUIRED', 16, 1);
    RETURN;
  END;

  DECLARE @SourceNo varchar(30), @CustID int, @BrchID int, @DocuStatus char(1),
          @OnHold char(1), @ClearSO char(1), @AppvFlag char(1), @AiNo varchar(30),
          @AppvDate datetime;

  SELECT
    @SourceNo = RTRIM(DocuNo),
    @CustID = CustID,
    @BrchID = BrchID,
    @DocuStatus = DocuStatus,
    @OnHold = ISNULL(OnHold, 'N'),
    @ClearSO = ISNULL(ClearSO, 'N'),
    @AppvFlag = ISNULL(AppvFlag, 'W'),
    @AiNo = NULLIF(RTRIM(ISNULL(AppvDocuNo, '')), ''),
    @AppvDate = AppvDate
  FROM dbo.SOHD WITH (UPDLOCK, HOLDLOCK)
  WHERE SOID = @SOID AND DocuType = 103 AND BrchID = 1;

  IF @SourceNo IS NULL OR @DocuStatus = 'C' OR @OnHold = 'Y' OR @ClearSO = 'Y'
  BEGIN
    RAISERROR('PICKING_BOOKING_UNAVAILABLE', 16, 1);
    RETURN;
  END;

  DECLARE @ExistingDeliveryId int, @ExistingDeliveryNo varchar(30);
  SELECT TOP 1
    @ExistingDeliveryId = d.SOID,
    @ExistingDeliveryNo = RTRIM(d.DocuNo)
  FROM dbo.SOHD d WITH (UPDLOCK, HOLDLOCK)
  WHERE d.DocuType = 104
    AND ISNULL(d.DocuStatus, '') <> 'C'
    AND d.CustID = @CustID
    AND d.BrchID = @BrchID
    AND d.RefNo = COALESCE(@AiNo, @SourceNo)
  ORDER BY d.SOID DESC;

  IF @ExistingDeliveryId IS NOT NULL
  BEGIN
    UPDATE dbo.SOHD
    SET PkgStatus = 'Y'
    WHERE SOID = @SOID AND ISNULL(PkgStatus, 'N') <> 'Y';

    SELECT
      @SOID AS BookingSOID,
      @AiNo AS AiNo,
      @ExistingDeliveryId AS DeliverySOID,
      @ExistingDeliveryNo AS DeliveryNo,
      CAST(NULL AS int) AS FinanceSOInvID,
      CAST(1 AS bit) AS AlreadyIssued;
    RETURN;
  END;

  IF @DocuStatus <> 'N'
  BEGIN
    RAISERROR('PICKING_BOOKING_UNAVAILABLE', 16, 1);
    RETURN;
  END;

  IF @Plan IS NULL
  BEGIN
    RAISERROR('ND_PLAN_UNAVAILABLE', 16, 1);
    RETURN;
  END;

  DECLARE @Date datetime;
  SET @Date = CONVERT(datetime, CONVERT(varchar(10), DATEADD(hour, 7, GETUTCDATE()), 120), 120);

  -- Step 1: Auto-approve AI (119) on the 103 booking using configured executive signer
  IF @AppvFlag <> 'Y' OR @AiNo IS NULL
  BEGIN
    DECLARE @AiApproverEmp int, @ResolveRc int, @AuditAi int;
    EXEC @ResolveRc = wf.usp_ResolveNativeAiApprover @ApproverEmpId = @AiApproverEmp OUTPUT;
    IF @ResolveRc <> 0 OR @AiApproverEmp IS NULL
      RETURN;

    EXEC wf.usp_AllocateNativeDocumentNo '119', 'AI', @Date, @AiNo OUTPUT;
    UPDATE dbo.SOHD
    SET AppvFlag = 'Y', AppvDocuNo = @AiNo, Appvid = @AiApproverEmp, AppvDate = @Date
    WHERE SOID = @SOID AND DocuType = 103 AND DocuStatus = 'N';
    IF @@ROWCOUNT <> 1
    BEGIN
      RAISERROR('PICKING_BOOKING_UNAVAILABLE', 16, 1);
      RETURN;
    END;
    SET @AppvDate = @Date;

    EXEC wf.usp_AllocateWinspeedId @TableName = 'SMAudit', @NewId = @AuditAi OUTPUT;
    INSERT dbo.SMAudit(
      audit_id, audit_system, audit_screen, audit_datetime, audit_username,
      audit_action, audit_docuno, audit_docudate, audit_columnid, brchid,
      audit_computername, audit_query, Version
    )
    VALUES(
      @AuditAi, 990, 990000005, GETDATE(), LEFT(N'wf:' + @User, 100),
      'APPROVE', @SourceNo, @Date, @SOID, 1,
      HOST_NAME(), N'PICKING_AUTO_AI', 'WF PICKING AI'
    );
  END;

  -- Step 2: Issue full 104 + WFCoupon + 202 + VTVAT + SMAudit + SMEvent
  DECLARE @Book varchar(2), @Series char(1),
          @Gross decimal(18,4), @Discount decimal(18,4), @Base decimal(18,4),
          @Tax decimal(18,4), @Rate decimal(8,4), @Net decimal(18,4);

  SET @Book = @Plan.value('(/plan/@book)[1]', 'varchar(2)');
  SET @Series = CASE @Book WHEN 'I' THEN 'C' WHEN 'K' THEN 'D' END;
  SET @Gross = @Plan.value('(/plan/@gross)[1]', 'decimal(18,4)');
  SET @Discount = @Plan.value('(/plan/@discount)[1]', 'decimal(18,4)');
  SET @Base = @Plan.value('(/plan/@taxBase)[1]', 'decimal(18,4)');
  SET @Tax = @Plan.value('(/plan/@tax)[1]', 'decimal(18,4)');
  SET @Rate = @Plan.value('(/plan/@vatRate)[1]', 'decimal(8,4)');
  SET @Net = @Plan.value('(/plan/@net)[1]', 'decimal(18,4)');

  IF @Series IS NULL
   OR NOT EXISTS (
     SELECT 1 FROM dbo.SOHD h WITH (UPDLOCK, HOLDLOCK)
     WHERE h.SOID = @SOID AND h.DocuType = 103 AND h.BrchID = 1
       AND h.AppvFlag = 'Y' AND NULLIF(RTRIM(ISNULL(h.AppvDocuNo, '')), '') IS NOT NULL
       AND h.DocuStatus = 'N' AND ISNULL(h.OnHold, 'N') = 'N' AND ISNULL(h.ClearSO, 'N') = 'N'
       AND LEFT(LTRIM(RTRIM(h.DocuNo)), 1) = @Book
       AND h.SumGoodAmnt = @Gross AND ISNULL(h.BillDiscAmnt, 0) = @Discount
       AND h.BillAftrDiscAmnt = @Base AND ISNULL(h.VatAmnt, 0) = @Tax AND h.NetAmnt = @Net
       AND ISNULL(h.VatRate, 0) = @Rate AND ISNULL(h.ExchRate, 1) = 1
       AND ISNULL(h.MiscChargAmnt, 0) = 0 AND ISNULL(h.CommissionAmnt, 0) = 0 AND ISNULL(h.BaseDiscAmnt, 0) = 0
   )
   OR @Gross < 0 OR @Discount < 0 OR @Discount > @Gross OR @Base <> @Gross - @Discount
   OR @Net <> @Base + @Tax OR @Tax <> ROUND(@Base * @Rate / 100.0, 2)
   OR EXISTS (SELECT 1 FROM dbo.SODT WITH (UPDLOCK, HOLDLOCK) WHERE RefSOID = @SOID)
   OR EXISTS (SELECT 1 FROM dbo.SOHD WITH (UPDLOCK, HOLDLOCK) WHERE RefSOID = @SOID)
  BEGIN
    RAISERROR('ND_DELIVERY_SOURCE_CHANGED', 16, 1);
    RETURN;
  END;

  DECLARE @Lines TABLE(
    [LineNo] int PRIMARY KEY,
    GoodId int,
    Qty decimal(18,4),
    Price decimal(18,4),
    Gross decimal(18,4),
    Discount decimal(18,4),
    TaxBase decimal(18,4),
    Pack decimal(18,4),
    Sacks int
  );

  INSERT @Lines
  SELECT
    n.value('@lineNo', 'int'),
    n.value('@goodId', 'int'),
    n.value('@quantity', 'decimal(18,4)'),
    n.value('@price', 'decimal(18,4)'),
    n.value('@gross', 'decimal(18,4)'),
    n.value('@discount', 'decimal(18,4)'),
    n.value('@taxBase', 'decimal(18,4)'),
    n.value('@packKg', 'decimal(18,4)'),
    n.value('@sacks', 'int')
  FROM @Plan.nodes('/plan/line') t(n);

  IF NOT EXISTS (SELECT 1 FROM @Lines)
   OR (SELECT COUNT(*) FROM @Lines) <> (SELECT COUNT(*) FROM dbo.SODT WITH (UPDLOCK, HOLDLOCK) WHERE SOID = @SOID)
   OR @Gross <> (SELECT SUM(Gross) FROM @Lines)
   OR @Discount <> (SELECT SUM(Discount) FROM @Lines)
   OR @Base <> (SELECT SUM(TaxBase) FROM @Lines)
   OR EXISTS (
     SELECT 1 FROM @Lines p
     LEFT JOIN dbo.SODT l WITH (UPDLOCK, HOLDLOCK) ON l.SOID = @SOID AND l.ListNo = p.[LineNo]
     LEFT JOIN dbo.EMGood g WITH (HOLDLOCK) ON g.GoodID = l.GoodID
     LEFT JOIN dbo.EMGoodUnit u WITH (HOLDLOCK) ON u.GoodUnitID = l.GoodUnitID2
     WHERE l.SOID IS NULL OR l.DocuType <> 103
       OR p.Qty <= 0 OR p.Pack <= 0 OR p.Sacks <= 0 OR p.Qty * 1000 <> p.Pack * p.Sacks
       OR l.GoodID <> p.GoodId OR l.GoodQty2 <> p.Qty OR l.RemaQty <> p.Qty
       OR l.GoodPrice2 <> p.Price OR l.GoodAmnt <> p.Gross
       OR p.Gross <> CONVERT(decimal(18,4), p.Qty * p.Price)
       OR p.Discount < 0 OR p.Discount > p.Gross OR p.TaxBase <> p.Gross - p.Discount
       OR g.GoodWeight <> p.Pack OR g.ExpnID IS NULL
       OR u.GoodUnitCode <> N'ตัน' OR ISNULL(l.GoodStockRate2, 0) <> 1
       OR l.GoodStockQty <> p.Qty OR ISNULL(l.LotFlag, 'N') <> 'N' OR ISNULL(l.SerialFlag, 'N') <> 'N'
       OR ISNULL(l.GoodDiscAmnt, 0) <> 0 OR ISNULL(l.RefSOID, 0) <> 0 OR ISNULL(l.FreeFlag, 'N') = 'Y'
       OR (p.Price = 0 AND NOT EXISTS (
         SELECT 1 FROM wf.RebateTicketRedemptionReceipt tr WITH (UPDLOCK, HOLDLOCK)
         JOIN wf.RebateTicketReceiptState ts WITH (UPDLOCK, HOLDLOCK)
           ON ts.ReceiptId = tr.Id AND ts.Status = 'RESERVED'
         WHERE tr.BookingSOID = @SOID AND tr.BookingLineNo = p.[LineNo] AND tr.Treatment = 'ZERO'
       ) AND NOT EXISTS (
         SELECT 1 FROM wf.SalesOrderExt ext WITH (UPDLOCK, HOLDLOCK)
         JOIN dbo.SOHD bh WITH (UPDLOCK, HOLDLOCK) ON bh.SOID = @SOID AND bh.DocuType = 103
         WHERE ext.SOID = CONVERT(VARCHAR(50), @SOID)
           AND ISNULL(ext.IsPromoZeroControlTicket, 0) = 1
           AND bh.DocuNo LIKE 'K%'
           AND LTRIM(RTRIM(ISNULL(bh.TransRegistration, N''))) LIKE N'ตั๋วคุม%'
       ) AND NOT EXISTS (
         SELECT 1 FROM wf.SalesOrderLineExt fle WITH (UPDLOCK, HOLDLOCK)
         WHERE fle.SOID = CONVERT(VARCHAR(50), @SOID)
           AND fle.ListNo = p.[LineNo]
           AND ISNULL(fle.IsGiveaway, 0) = 1
           AND fle.GiveawayApprovalStatus = 'APPROVED'
           AND g.GoodGroupID IN (1003, 1004)
       ))
   )
  BEGIN
    RAISERROR('ND_DELIVERY_LINES_CHANGED', 16, 1);
    RETURN;
  END;

  IF (SELECT COUNT(*) FROM dbo.EMPeriod WITH (UPDLOCK, HOLDLOCK)
      WHERE PeriodType = 'N' AND CloseStatus = 'N' AND @Date BETWEEN BeginDate AND EndDate) <> 1
  BEGIN
    RAISERROR('ND_PERIOD_UNAVAILABLE', 16, 1);
    RETURN;
  END;

  DECLARE @Period int, @New int, @Finance int, @Global int, @VatId int, @Audit int, @Event int,
          @DeliveryNo varchar(30), @CouponNo varchar(25), @Coupon int;

  SELECT @Period = PeriodID FROM dbo.EMPeriod
  WHERE PeriodType = 'N' AND CloseStatus = 'N' AND @Date BETWEEN BeginDate AND EndDate;

  EXEC wf.usp_AllocateNativeDocumentNo '104', @Book, @Date, @DeliveryNo OUTPUT;
  EXEC wf.usp_AllocateWinspeedId @TableName = 'SOHD', @NewId = @New OUTPUT;
  EXEC wf.usp_AllocateWinspeedId @TableName = 'SOInvHD', @NewId = @Finance OUTPUT;
  EXEC wf.usp_AllocateNativeDocumentSAT @GlobalFlag = 202, @Username = @User, @NewId = @Global OUTPUT;
  EXEC wf.usp_AllocateNativeDocumentVAT @NewId = @VatId OUTPUT;
  EXEC wf.usp_AllocateWinspeedId @TableName = 'SMAudit', @NewId = @Audit OUTPUT;
  EXEC wf.usp_AllocateNativeDocumentEventId @NewId = @Event OUTPUT;

  INSERT dbo.SOHD(
    SOID, SaleAreaID, EmpID, BrchID, CustID, DocuNo, DocuType, DocuDate, ValidDays, OnHold,
    VatRate, VatType, GoodType, CreditDays, ExchRate, ShipDate, SumIncludeAmnt, SumExcludeAmnt, SumGoodAmnt,
    BaseDiscAmnt, BillDiscFormula, BillDiscAmnt, BillAftrDiscAmnt, TotaExcludeAmnt, TotaBaseAmnt, VATAmnt, NetAmnt,
    DocuStatus, CustPONo, RefNo, RefDate, CommissionAmnt, ClearSO, FromFlag, MiscChargAmnt, MultiCurrency, CustName,
    ResvAmnt1, ResvAmnt2, ResvAmnt3, ResvAmnt4, VATGroupID, QuotStatus, AppvFlag, PkgStatus, Refeflag, CouponFlag, ContactName
  )
  SELECT
    @New, SaleAreaID, EmpID, BrchID, CustID, @DeliveryNo, 104, @Date, ValidDays, OnHold,
    VatRate, VatType, GoodType, CreditDays, ExchRate, ShipDate, SumIncludeAmnt, SumExcludeAmnt, SumGoodAmnt,
    BaseDiscAmnt, BillDiscFormula, BillDiscAmnt, BillAftrDiscAmnt, TotaExcludeAmnt, TotaBaseAmnt, VATAmnt, NetAmnt,
    'Y', ISNULL(CustPONo, ''), @AiNo, COALESCE(@AppvDate, @Date), CommissionAmnt, ClearSO, 103, MiscChargAmnt, MultiCurrency, CustName,
    ResvAmnt1, ResvAmnt2, ResvAmnt3, ResvAmnt4, VATGroupID, QuotStatus, 'W', 'N', Refeflag, 'Y', ContactName
  FROM dbo.SOHD WHERE SOID = @SOID;

  INSERT dbo.SODT(
    DocuType, GoodID, GoodName, InveID, LocaID, GoodPrice1, GoodQty1, GoodUnitID2,
    GoodStockRate1, GoodQty2, GoodPrice2, GoodStockRate2, MiscChargAmnt, SumExcludeAmnt, ShipDate, RefListNo,
    RemaBefoQty, GoodType, GoodStockUnitID, GoodStockQty, GoodCost, VatType, StockFlag, GoodFlag, RemaQty,
    GoodDiscAmnt, LotFlag, SerialFlag, GoodAmnt, ResvAmnt2, ResvAmnt1, ReserveQty, ListNo, SOID, RefSOID,
    GoodRemaQty1, GoodRemaQty2, MarkUpAmnt, CommisAmnt, Refno, POQty, RemaQtyPkg, Expireflag, PostStock, AfterMarkupamnt, RemaGoodStockQty, RemaAmnt
  )
  SELECT
    104, GoodID, GoodName, InveID, LocaID, GoodPrice1, GoodQty1, GoodUnitID2, 1, GoodQty2, GoodPrice2, GoodStockRate2, MiscChargAmnt, SumExcludeAmnt, ShipDate, ListNo,
    0, GoodType, GoodStockUnitID, GoodStockQty, GoodCost, VatType, StockFlag, GoodFlag, GoodQty2, GoodDiscAmnt, LotFlag, SerialFlag, GoodAmnt, 0, 0, ReserveQty, ListNo, @New, @SOID,
    GoodRemaQty1, 0, 0, 0, @AiNo, POQty, RemaQtyPkg, Expireflag, PostStock, AfterMarkupamnt, RemaGoodStockQty, RemaAmnt
  FROM dbo.SODT WHERE SOID = @SOID;

  INSERT dbo.SOHDRemark(ListNo, SOID, Remark)
  SELECT ListNo, @New, Remark FROM dbo.SOHDRemark WHERE SOID = @SOID;

  DECLARE @Line int, @Pack decimal(18,4), @Sacks int, @Qty decimal(18,4);
  DECLARE coupons CURSOR LOCAL FAST_FORWARD FOR
    SELECT [LineNo], Pack, Sacks, Qty FROM @Lines ORDER BY [LineNo];
  OPEN coupons;
  FETCH NEXT FROM coupons INTO @Line, @Pack, @Sacks, @Qty;
  WHILE @@FETCH_STATUS = 0
  BEGIN
    EXEC wf.usp_AllocateWinspeedId @TableName = 'WFCoupon', @NewId = @Coupon OUTPUT;
    EXEC wf.usp_AllocateCouponNo @Series = @Series, @DocuDate = @Date, @BrchID = '1', @CouponNo = @CouponNo OUTPUT;
    INSERT dbo.WFCoupon(
      CouponID, GoodID, InveID, LocaID, GoodUnitID, GoodPrice, DocuID, RefListNo,
      Docutype, Listno, CouponNo, SONo, ContainQty, GoodQty, SackQty, RemaQty, GoodName
    )
    SELECT
      @Coupon, GoodID, InveID, LocaID, GoodUnitID2, GoodPrice2, @New, ListNo,
      104, 1, @CouponNo, @DeliveryNo, @Pack, GoodQty2, @Sacks, GoodQty2, GoodName
    FROM dbo.SODT WHERE SOID = @SOID AND ListNo = @Line;
    FETCH NEXT FROM coupons INTO @Line, @Pack, @Sacks, @Qty;
  END;
  CLOSE coupons;
  DEALLOCATE coupons;

  UPDATE d SET RemaQty = 0
  FROM dbo.SODT d
  JOIN @Lines l ON l.[LineNo] = d.ListNo
  WHERE d.SOID = @SOID AND d.RemaQty = l.Qty;
  IF @@ROWCOUNT <> (SELECT COUNT(*) FROM @Lines)
  BEGIN
    RAISERROR('ND_DELIVERY_SOURCE_CHANGED', 16, 1);
    RETURN;
  END;

  UPDATE dbo.SOHD SET DocuStatus = 'Y', PkgStatus = 'Y'
  WHERE SOID = @SOID AND DocuStatus = 'N';
  IF @@ROWCOUNT <> 1
  BEGIN
    RAISERROR('ND_DELIVERY_SOURCE_CHANGED', 16, 1);
    RETURN;
  END;

  INSERT dbo.Define_104(ID) VALUES(@New);
  INSERT dbo.SMSat(GlobalID, GlobalFlag, DocuDate, UserName)
  VALUES(@Global, 202, GETDATE(), LEFT(N'wf:' + @User, 255));

  INSERT dbo.SOInvHD(
    SaleAreaID, SOInvID, CustID, ARID, BrchID, EmpID, VATGroupID, ExchRate, PostID, DocuDate, DocuNo,
    VATType, VATRate, GoodType, CreditDays, PrintTime, CreditEndDate, SumIncludeAmnt, SumExcludeAmnt, SumGoodAmnt,
    BaseDiscAmnt, BillDiscFormula, BillDiscAmnt, BillAftrDiscAmnt, AdvnAmnt, AftrAdvnAmnt, TotaExcludeAmnt, TotaBaseAmnt,
    VATAmnt, NetAmnt, CommisAmnt, DocuStatus, MiscChargAmnt, PostGL, CustPONo, DueDate, Docutype, InvNo, InvDate, DocuFlag,
    MultiCurrency, RemaAmnt, BillAmnt, StockEffc, LastInvAmnt, CurrentInvAmnt, Sign, ResvAmnt1, ResvAmnt2, ResvAmnt3, ResvAmnt4,
    CutAdvnFlag, SONo, ReplaceFlag, LastRevExchRate, CustName, AdvnGainLost, sumbaseadvance, CouponFlag, ContactName
  )
  SELECT
    SaleAreaID, @Finance, CustID, CustID, BrchID, EmpID, VATGroupID, 1, @Global, @Date, @DeliveryNo,
    VATType, @Rate, GoodType, CreditDays, 0, DATEADD(day, CreditDays, @Date), 0, @Gross, @Gross,
    0, ISNULL(BillDiscFormula, ''), @Discount, @Base, 0, @Base, 0, @Base,
    @Tax, @Net, 0, 'N', 0, 'N', ISNULL(CustPONo, ''), DATEADD(day, CreditDays, @Date), 202, @DeliveryNo, @Date, 'N',
    'N', @Net, 0, 'N', 0, 0, 1, @Net, 0, 0, 0,
    'N', @DeliveryNo, 'N', 1, CustName, 0, 0, 'Y', ContactName
  FROM dbo.SOHD WHERE SOID = @New;

  INSERT dbo.SOInvDT(SOInvID, ListNo, ExpnID, GoodAmnt, VATType, TotaExcludeAmnt, Docutype, RefID, RefListNo)
  SELECT @Finance, l.[LineNo], g.ExpnID, l.TaxBase, CASE WHEN @Rate > 0 THEN h.VatType ELSE '2' END, l.TaxBase, 202, @New, l.[LineNo]
  FROM @Lines l
  JOIN dbo.EMGood g ON g.GoodID = l.GoodId
  JOIN dbo.SOHD h ON h.SOID = @New;

  IF @Rate > 0
  BEGIN
    UPDATE f SET VatRate = @Rate, VATGroupID = h.VATGroupID
    FROM dbo.SOInvDT f
    JOIN dbo.SOHD h ON h.SOID = @New
    WHERE f.SOInvID = @Finance;
  END;

  INSERT dbo.VTVAT(InvNo, InvDate, DocuNo, DocuDate, Remark, BaseAmnt, VatType, VatRate, VatAmnt, PercentClm, ClmAmnt, PeriodID, TaxType, FromFlag, IsLocked, ListNo, VATID, BrchID, VATGroupID, FromID)
  SELECT @DeliveryNo, @Date, @DeliveryNo, @Date, CustName, @Base, CASE WHEN @Rate > 0 THEN VatType ELSE '2' END, @Rate, @Tax, 0, 0, @Period, '1', 202, 'Y', 1, @VatId, 1, VATGroupID, @Global
  FROM dbo.SOHD WHERE SOID = @New;

  INSERT dbo.SMAudit(audit_id, audit_system, audit_screen, audit_datetime, audit_username, audit_action, audit_docuno, audit_docudate, audit_columnid, brchid, audit_computername, audit_refid, version, audit_query)
  VALUES(@Audit, 3, 2098003049, GETDATE(), LEFT(N'wf:' + @User, 100), 'INSERT', @DeliveryNo, @Date, @New, 1, HOST_NAME(), @Audit, 'WF PICKING 104', N'SOID=' + CONVERT(nvarchar(20), @SOID));

  INSERT dbo.SMEvent(eventid, docudate, docuno, code, c_v_name, amount, vat, totalamnt, username, objectid, brchid, docuid, c_v_id, systemid)
  SELECT @Event, @Date, @DeliveryNo, c.CustCode, h.CustName, 0, @Tax, @Net, LEFT(N'wf:' + @User, 100), 2098003049, 1, @New, h.CustID, 3
  FROM dbo.SOHD h JOIN dbo.EMCust c ON c.CustID = h.CustID WHERE h.SOID = @SOID;

  SELECT
    @SOID AS BookingSOID,
    @AiNo AS AiNo,
    @New AS DeliverySOID,
    @DeliveryNo AS DeliveryNo,
    @Finance AS FinanceSOInvID,
    CAST(0 AS bit) AS AlreadyIssued;
END;
GO

-- 5. Update wf.usp_WriteNativeDelivery (starting from Migration 316)
ALTER PROCEDURE wf.usp_WriteNativeDelivery @RequestId varchar(36),@UserId int,@ActorId int
AS
BEGIN
 SET NOCOUNT ON;SET XACT_ABORT ON;SET ARITHABORT ON;SET ANSI_WARNINGS ON;
 DECLARE @Plan xml,@SOID int,@Validated int,@Date datetime,@New int,@Finance int,@Global int,@VatId int,@Period int,@Audit int,@Event int,
  @No varchar(30),@CouponNo varchar(25),@Coupon int,@Book varchar(2),@Series char(1),@User nvarchar(100),@AI varchar(30),
  @Gross decimal(18,4),@Discount decimal(18,4),@Base decimal(18,4),@Tax decimal(18,4),@Rate decimal(8,4),@Net decimal(18,4);
 EXEC @Validated=wf.usp_ReadNativeDocumentRequest @RequestId,104,@UserId,@ActorId,@Plan OUTPUT,@SOID OUTPUT;
 IF @Validated<>0 RETURN;
 SET @Date=CONVERT(datetime,CONVERT(varchar(10),DATEADD(hour,7,GETUTCDATE()),120),120);
 SET @Book=@Plan.value('(/plan/@book)[1]','varchar(2)');SET @Series=CASE @Book WHEN 'I' THEN 'C' WHEN 'K' THEN 'D' END;
 SET @Gross=@Plan.value('(/plan/@gross)[1]','decimal(18,4)');SET @Discount=@Plan.value('(/plan/@discount)[1]','decimal(18,4)');
 SET @Base=@Plan.value('(/plan/@taxBase)[1]','decimal(18,4)');SET @Tax=@Plan.value('(/plan/@tax)[1]','decimal(18,4)');
 SET @Rate=@Plan.value('(/plan/@vatRate)[1]','decimal(8,4)');SET @Net=@Plan.value('(/plan/@net)[1]','decimal(18,4)');
 SELECT @User=Username FROM wf.AppUser WHERE Id=@UserId;
 SELECT @AI=h.AppvDocuNo FROM dbo.SOHD h WITH(UPDLOCK,HOLDLOCK)
 JOIN wf.SalesOrderExt e WITH(UPDLOCK,HOLDLOCK) ON e.SOID=CONVERT(varchar(50),h.SOID)
 JOIN wf.NativeBookingOrigin o WITH(UPDLOCK,HOLDLOCK) ON o.SOID=h.SOID AND o.SourceDraftId=e.SourceDraftId AND o.SalesUserId=e.SalesUserId
 WHERE h.SOID=@SOID AND h.DocuType=103 AND h.BrchID=1 AND h.AppvFlag='Y' AND h.Appvid IS NOT NULL AND h.AppvDate IS NOT NULL
  AND h.DocuStatus='N' AND h.OnHold='N' AND h.ClearSO='N' AND ISNULL(e.IsUnlocked,0)=0
  AND h.DocuDate<=@Date AND DATEADD(day,h.ValidDays,h.DocuDate)>=@Date AND LEFT(h.DocuNo,1)=@Book
  AND h.SumGoodAmnt=@Gross AND ISNULL(h.BillDiscAmnt,0)=@Discount AND h.BillAftrDiscAmnt=@Base AND ISNULL(h.VatAmnt,0)=@Tax AND h.NetAmnt=@Net
  AND ISNULL(h.VatRate,0)=@Rate AND ISNULL(h.ExchRate,1)=1 AND ISNULL(h.MiscChargAmnt,0)=0 AND ISNULL(h.CommissionAmnt,0)=0 AND ISNULL(h.BaseDiscAmnt,0)=0
  AND NOT EXISTS(SELECT 1 FROM wf.PriceApproval p WITH(UPDLOCK,HOLDLOCK) WHERE p.SoId=e.SourceDraftId AND p.Status='PENDING');
 IF @Series IS NULL OR NULLIF(@AI,'') IS NULL OR @Gross<0 OR @Discount<0 OR @Discount>@Gross OR @Base<>@Gross-@Discount
  OR @Net<>@Base+@Tax OR @Tax<>ROUND(@Base*@Rate/100.0,2)
  OR EXISTS(SELECT 1 FROM dbo.SODT WITH(UPDLOCK,HOLDLOCK) WHERE RefSOID=@SOID)
  OR EXISTS(SELECT 1 FROM dbo.SOHD WITH(UPDLOCK,HOLDLOCK) WHERE RefSOID=@SOID)
 BEGIN RAISERROR('ND_DELIVERY_SOURCE_CHANGED',16,1);RETURN;END;
 DECLARE @Lines TABLE([LineNo] int PRIMARY KEY,GoodId int,Qty decimal(18,4),Price decimal(18,4),Gross decimal(18,4),
  Discount decimal(18,4),TaxBase decimal(18,4),Pack decimal(18,4),Sacks int);
 INSERT @Lines SELECT n.value('@lineNo','int'),n.value('@goodId','int'),n.value('@quantity','decimal(18,4)'),n.value('@price','decimal(18,4)'),
  n.value('@gross','decimal(18,4)'),n.value('@discount','decimal(18,4)'),n.value('@taxBase','decimal(18,4)'),n.value('@packKg','decimal(18,4)'),n.value('@sacks','int') FROM @Plan.nodes('/plan/line') t(n);
 IF NOT EXISTS(SELECT 1 FROM @Lines) OR(SELECT COUNT(*) FROM @Lines)<>(SELECT COUNT(*) FROM dbo.SODT WITH(UPDLOCK,HOLDLOCK) WHERE SOID=@SOID)
  OR @Gross<>(SELECT SUM(Gross) FROM @Lines) OR @Discount<>(SELECT SUM(Discount) FROM @Lines) OR @Base<>(SELECT SUM(TaxBase) FROM @Lines)
  OR EXISTS(SELECT 1 FROM @Lines p LEFT JOIN dbo.SODT l WITH(UPDLOCK,HOLDLOCK) ON l.SOID=@SOID AND l.ListNo=p.[LineNo]
   LEFT JOIN dbo.EMGood g WITH(HOLDLOCK) ON g.GoodID=l.GoodID LEFT JOIN dbo.EMGoodUnit u WITH(HOLDLOCK) ON u.GoodUnitID=l.GoodUnitID2
   WHERE l.SOID IS NULL OR l.DocuType<>103 OR p.Qty<=0 OR p.Pack<=0 OR p.Sacks<=0 OR p.Qty*1000<>p.Pack*p.Sacks
    OR l.GoodID<>p.GoodId OR l.GoodQty2<>p.Qty OR l.RemaQty<>p.Qty OR l.GoodPrice2<>p.Price OR l.GoodAmnt<>p.Gross OR p.Gross<>CONVERT(decimal(18,4),p.Qty*p.Price)
    OR p.Discount<0 OR p.Discount>p.Gross OR p.TaxBase<>p.Gross-p.Discount OR g.GoodWeight<>p.Pack OR g.ExpnID IS NULL
    OR u.GoodUnitCode<>N'ตัน' OR ISNULL(l.GoodStockRate2,0)<>1 OR l.GoodStockQty<>p.Qty OR ISNULL(l.LotFlag,'N')<>'N' OR ISNULL(l.SerialFlag,'N')<>'N'
    OR ISNULL(l.GoodDiscAmnt,0)<>0 OR ISNULL(l.RefSOID,0)<>0 OR ISNULL(l.FreeFlag,'N')='Y'
    OR(p.Price=0 AND NOT EXISTS(SELECT 1 FROM wf.RebateTicketRedemptionReceipt tr WITH(UPDLOCK,HOLDLOCK)
      JOIN wf.RebateTicketReceiptState ts WITH(UPDLOCK,HOLDLOCK) ON ts.ReceiptId=tr.Id AND ts.Status='RESERVED'
      WHERE tr.BookingSOID=@SOID AND tr.BookingLineNo=p.[LineNo] AND tr.Treatment='ZERO')
     AND NOT EXISTS(
      SELECT 1 FROM wf.SalesOrderExt ext WITH(UPDLOCK,HOLDLOCK)
      JOIN dbo.SOHD bh WITH(UPDLOCK,HOLDLOCK) ON bh.SOID=@SOID AND bh.DocuType=103
      WHERE ext.SOID=CONVERT(VARCHAR(50),@SOID)
        AND ISNULL(ext.IsPromoZeroControlTicket,0)=1
        AND bh.DocuNo LIKE 'K%'
        AND LTRIM(RTRIM(ISNULL(bh.TransRegistration,N''))) LIKE N'ตั๋วคุม%')
     AND NOT EXISTS(
      SELECT 1 FROM wf.SalesOrderLineExt fle WITH(UPDLOCK,HOLDLOCK)
      WHERE fle.SOID=CONVERT(VARCHAR(50),@SOID)
        AND fle.ListNo=p.[LineNo]
        AND ISNULL(fle.IsGiveaway,0)=1
        AND fle.GiveawayApprovalStatus='APPROVED'
        AND g.GoodGroupID IN (1003,1004))))
 BEGIN RAISERROR('ND_DELIVERY_LINES_CHANGED',16,1);RETURN;END;
 IF(SELECT COUNT(*) FROM dbo.EMPeriod WITH(UPDLOCK,HOLDLOCK) WHERE PeriodType='N' AND CloseStatus='N' AND @Date BETWEEN BeginDate AND EndDate)<>1
 BEGIN RAISERROR('ND_PERIOD_UNAVAILABLE',16,1);RETURN;END;
 SELECT @Period=PeriodID FROM dbo.EMPeriod WHERE PeriodType='N' AND CloseStatus='N' AND @Date BETWEEN BeginDate AND EndDate;
 EXEC wf.usp_AllocateNativeDocumentNo '104',@Book,@Date,@No OUTPUT;
 EXEC wf.usp_AllocateWinspeedId @TableName='SOHD',@NewId=@New OUTPUT;
 EXEC wf.usp_AllocateWinspeedId @TableName='SOInvHD',@NewId=@Finance OUTPUT;
 EXEC wf.usp_AllocateNativeDocumentSAT @GlobalFlag=202,@Username=@User,@NewId=@Global OUTPUT;
 EXEC wf.usp_AllocateNativeDocumentVAT @NewId=@VatId OUTPUT;
 EXEC wf.usp_AllocateWinspeedId @TableName='SMAudit',@NewId=@Audit OUTPUT;
 EXEC wf.usp_AllocateNativeDocumentEventId @NewId=@Event OUTPUT;
 INSERT dbo.SOHD(SOID,SaleAreaID,EmpID,BrchID,CustID,DocuNo,DocuType,DocuDate,ValidDays,OnHold,
  VatRate,VatType,GoodType,CreditDays,ExchRate,ShipDate,SumIncludeAmnt,SumExcludeAmnt,SumGoodAmnt,
  BaseDiscAmnt,BillDiscFormula,BillDiscAmnt,BillAftrDiscAmnt,TotaExcludeAmnt,TotaBaseAmnt,VATAmnt,NetAmnt,
  DocuStatus,CustPONo,RefNo,RefDate,CommissionAmnt,ClearSO,FromFlag,MiscChargAmnt,MultiCurrency,CustName,
  ResvAmnt1,ResvAmnt2,ResvAmnt3,ResvAmnt4,VATGroupID,QuotStatus,AppvFlag,PkgStatus,Refeflag,CouponFlag,ContactName)
 SELECT @New,SaleAreaID,EmpID,BrchID,CustID,@No,104,@Date,ValidDays,OnHold,
  VatRate,VatType,GoodType,CreditDays,ExchRate,ShipDate,SumIncludeAmnt,SumExcludeAmnt,SumGoodAmnt,
  BaseDiscAmnt,BillDiscFormula,BillDiscAmnt,BillAftrDiscAmnt,TotaExcludeAmnt,TotaBaseAmnt,VATAmnt,NetAmnt,
  'Y',ISNULL(CustPONo,''),@AI,AppvDate,CommissionAmnt,ClearSO,103,MiscChargAmnt,MultiCurrency,CustName,
  ResvAmnt1,ResvAmnt2,ResvAmnt3,ResvAmnt4,VATGroupID,QuotStatus,'W','N',Refeflag,'Y',ContactName FROM dbo.SOHD WHERE SOID=@SOID;
 INSERT dbo.SODT(DocuType,GoodID,GoodName,InveID,LocaID,GoodPrice1,GoodQty1,GoodUnitID2,
  GoodStockRate1,GoodQty2,GoodPrice2,GoodStockRate2,MiscChargAmnt,SumExcludeAmnt,ShipDate,RefListNo,
  RemaBefoQty,GoodType,GoodStockUnitID,GoodStockQty,GoodCost,VatType,StockFlag,GoodFlag,RemaQty,
  GoodDiscAmnt,LotFlag,SerialFlag,GoodAmnt,ResvAmnt2,ResvAmnt1,ReserveQty,ListNo,SOID,RefSOID,
  GoodRemaQty1,GoodRemaQty2,MarkUpAmnt,CommisAmnt,Refno,POQty,RemaQtyPkg,Expireflag,PostStock,AfterMarkupamnt,RemaGoodStockQty,RemaAmnt)
 SELECT 104,GoodID,GoodName,InveID,LocaID,GoodPrice1,GoodQty1,GoodUnitID2,1,GoodQty2,GoodPrice2,GoodStockRate2,MiscChargAmnt,SumExcludeAmnt,ShipDate,ListNo,
  0,GoodType,GoodStockUnitID,GoodStockQty,GoodCost,VatType,StockFlag,GoodFlag,GoodQty2,GoodDiscAmnt,LotFlag,SerialFlag,GoodAmnt,0,0,ReserveQty,ListNo,@New,@SOID,
  GoodRemaQty1,0,0,0,@AI,POQty,RemaQtyPkg,Expireflag,PostStock,AfterMarkupamnt,RemaGoodStockQty,RemaAmnt FROM dbo.SODT WHERE SOID=@SOID;
 INSERT dbo.SOHDRemark(ListNo,SOID,Remark) SELECT ListNo,@New,Remark FROM dbo.SOHDRemark WHERE SOID=@SOID;
 DECLARE @Line int,@Pack decimal(18,4),@Sacks int,@Qty decimal(18,4);
 DECLARE coupons CURSOR LOCAL FAST_FORWARD FOR SELECT [LineNo],Pack,Sacks,Qty FROM @Lines ORDER BY [LineNo];
 OPEN coupons;FETCH NEXT FROM coupons INTO @Line,@Pack,@Sacks,@Qty;
 WHILE @@FETCH_STATUS=0
 BEGIN
  EXEC wf.usp_AllocateWinspeedId @TableName='WFCoupon',@NewId=@Coupon OUTPUT;
  EXEC wf.usp_AllocateCouponNo @Series=@Series,@DocuDate=@Date,@BrchID='1',@CouponNo=@CouponNo OUTPUT;
  INSERT dbo.WFCoupon(CouponID,GoodID,InveID,LocaID,GoodUnitID,GoodPrice,DocuID,RefListNo,Docutype,Listno,CouponNo,SONo,ContainQty,GoodQty,SackQty,RemaQty,GoodName)
   SELECT @Coupon,GoodID,InveID,LocaID,GoodUnitID2,GoodPrice2,@New,ListNo,104,1,@CouponNo,@No,@Pack,GoodQty2,@Sacks,GoodQty2,GoodName
   FROM dbo.SODT WHERE SOID=@SOID AND ListNo=@Line;
  INSERT #NativeLines(NativeLineNo,SourceId,SourceLineNo,CouponId,CouponNo,Quantity,GrossAmount,DiscountAmount,TaxBase)
   SELECT @Line,@SOID,@Line,@Coupon,@CouponNo,Qty,Gross,Discount,TaxBase FROM @Lines WHERE [LineNo]=@Line;
  FETCH NEXT FROM coupons INTO @Line,@Pack,@Sacks,@Qty;
 END;
 CLOSE coupons;DEALLOCATE coupons;
 UPDATE d SET RemaQty=0 FROM dbo.SODT d JOIN @Lines l ON l.[LineNo]=d.ListNo WHERE d.SOID=@SOID AND d.RemaQty=l.Qty;
 IF @@ROWCOUNT<>(SELECT COUNT(*) FROM @Lines) BEGIN RAISERROR('ND_DELIVERY_SOURCE_CHANGED',16,1);RETURN;END;
 UPDATE dbo.SOHD SET DocuStatus='Y' WHERE SOID=@SOID AND DocuStatus='N';
 IF @@ROWCOUNT<>1 BEGIN RAISERROR('ND_DELIVERY_SOURCE_CHANGED',16,1);RETURN;END;
 INSERT dbo.Define_104(ID) VALUES(@New);
 INSERT dbo.SMSat(GlobalID,GlobalFlag,DocuDate,UserName) VALUES(@Global,202,GETDATE(),LEFT(N'wf:'+@User,255));
 INSERT dbo.SOInvHD(SaleAreaID,SOInvID,CustID,ARID,BrchID,EmpID,VATGroupID,ExchRate,PostID,DocuDate,DocuNo,
  VATType,VATRate,GoodType,CreditDays,PrintTime,CreditEndDate,SumIncludeAmnt,SumExcludeAmnt,SumGoodAmnt,
  BaseDiscAmnt,BillDiscFormula,BillDiscAmnt,BillAftrDiscAmnt,AdvnAmnt,AftrAdvnAmnt,TotaExcludeAmnt,TotaBaseAmnt,
  VATAmnt,NetAmnt,CommisAmnt,DocuStatus,MiscChargAmnt,PostGL,CustPONo,DueDate,Docutype,InvNo,InvDate,DocuFlag,
  MultiCurrency,RemaAmnt,BillAmnt,StockEffc,LastInvAmnt,CurrentInvAmnt,Sign,ResvAmnt1,ResvAmnt2,ResvAmnt3,ResvAmnt4,
  CutAdvnFlag,SONo,ReplaceFlag,LastRevExchRate,CustName,AdvnGainLost,sumbaseadvance,CouponFlag,ContactName)
 SELECT SaleAreaID,@Finance,CustID,CustID,BrchID,EmpID,VATGroupID,1,@Global,@Date,@No,VATType,@Rate,GoodType,CreditDays,0,DATEADD(day,CreditDays,@Date),
  0,@Gross,@Gross,0,ISNULL(BillDiscFormula,''),@Discount,@Base,0,@Base,0,@Base,@Tax,@Net,0,'N',0,'N',ISNULL(CustPONo,''),DATEADD(day,CreditDays,@Date),202,@No,@Date,'N',
  'N',@Net,0,'N',0,0,1,@Net,0,0,0,'N',@No,'N',1,CustName,0,0,'Y',ContactName FROM dbo.SOHD WHERE SOID=@New;
 INSERT dbo.SOInvDT(SOInvID,ListNo,ExpnID,GoodAmnt,VATType,TotaExcludeAmnt,Docutype,RefID,RefListNo)
  SELECT @Finance,l.[LineNo],g.ExpnID,l.TaxBase,CASE WHEN @Rate>0 THEN h.VatType ELSE '2' END,l.TaxBase,202,@New,l.[LineNo]
  FROM @Lines l JOIN dbo.EMGood g ON g.GoodID=l.GoodId JOIN dbo.SOHD h ON h.SOID=@New;
 IF @Rate>0 UPDATE f SET VatRate=@Rate,VATGroupID=h.VATGroupID FROM dbo.SOInvDT f JOIN dbo.SOHD h ON h.SOID=@New WHERE f.SOInvID=@Finance;
 INSERT dbo.VTVAT(InvNo,InvDate,DocuNo,DocuDate,Remark,BaseAmnt,VatType,VatRate,VatAmnt,PercentClm,ClmAmnt,PeriodID,TaxType,FromFlag,IsLocked,ListNo,VATID,BrchID,VATGroupID,FromID)
  SELECT @No,@Date,@No,@Date,CustName,@Base,CASE WHEN @Rate>0 THEN VatType ELSE '2' END,@Rate,@Tax,0,0,@Period,'1',202,'Y',1,@VatId,1,VATGroupID,@Global FROM dbo.SOHD WHERE SOID=@New;
 INSERT dbo.SMAudit(audit_id,audit_system,audit_screen,audit_datetime,audit_username,audit_action,audit_docuno,audit_docudate,audit_columnid,brchid,audit_computername,audit_refid,version,audit_query)
 VALUES(@Audit,3,2098003049,GETDATE(),LEFT(N'wf:'+@User,100),'INSERT',@No,@Date,@New,1,HOST_NAME(),@Audit,'WF NATIVE v3',@RequestId);
 INSERT dbo.SMEvent(eventid,docudate,docuno,code,c_v_name,amount,vat,totalamnt,username,objectid,brchid,docuid,c_v_id,systemid)
  SELECT @Event,@Date,@No,c.CustCode,h.CustName,0,@Tax,@Net,LEFT(N'wf:'+@User,100),2098003049,1,@New,h.CustID,3
  FROM dbo.SOHD h JOIN dbo.EMCust c ON c.CustID=h.CustID WHERE h.SOID=@SOID;
 INSERT #NativeResult(NativeId,NativeNo,FinanceId) VALUES(@New,@No,@Finance);
END;
GO
