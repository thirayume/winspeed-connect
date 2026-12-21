-- @transaction
-- Migration 323:
-- Support decimal tonnage quantities (e.g. 0.05 ton = 1 bag / 50 kg) for fertilizer giveaways
-- (GoodGroupID 1003 / 1004) through confirm, views, and WinSpeed booking descriptions:
-- 1. Add GiveawayQtyTon DECIMAL(12,3) NULL to wf.SalesOrderLineExt.
-- 2. Add wf.fn_FormatQtyTon(@Qty DECIMAL(12,3)) helper (trims trailing zeros & decimal point).
-- 3. Update wf.v_AllSalesOrderLines (from Migration 312) to project GiveawayQtyTon, MasterQty, ChildQty.
-- 4. Update wf.sp_ConfirmSalesOrder (from Migration 318) to persist GiveawayQtyTon, MasterQty, ChildQty
--    while keeping all giveaways out of dbo.SODT and preserving all 312/316/318 logic.
-- 5. Update wf.usp_WriteBookingDescription (from Migration 316) to format fertilizer giveaways as
--    '<qty> ตัน', bag giveaways (1000) as '<pcs> ใบ', promo giveaways (1005) as '<pcs> ชิ้น',
--    and include fertilizer giveaways with LoadSequence in 'ขึ้นของตามลำดับ'.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL/DML. Zero filtered indexes.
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
    RAISERROR('MIGRATION_323_PREREQUISITE_REQUIRED', 16, 1);
GO

-- 1. Add GiveawayQtyTon DECIMAL(12,3) NULL to wf.SalesOrderLineExt
IF OBJECT_ID('wf.SalesOrderLineExt', 'U') IS NOT NULL
   AND COL_LENGTH('wf.SalesOrderLineExt', 'GiveawayQtyTon') IS NULL
BEGIN
    ALTER TABLE wf.SalesOrderLineExt
        ADD GiveawayQtyTon DECIMAL(12,3) NULL;
END;
GO

-- 2. Scalar helper wf.fn_FormatQtyTon (trims trailing zeros & decimal point; compat 80)
IF OBJECT_ID('wf.fn_FormatQtyTon', 'FN') IS NULL
    EXEC('CREATE FUNCTION wf.fn_FormatQtyTon(@Qty DECIMAL(12,3)) RETURNS NVARCHAR(30) AS BEGIN RETURN N''0'' END');
GO

ALTER FUNCTION wf.fn_FormatQtyTon(@Qty DECIMAL(12,3))
RETURNS NVARCHAR(30)
AS
BEGIN
    DECLARE @s NVARCHAR(30);
    SET @s = CONVERT(NVARCHAR(30), CAST(ISNULL(@Qty, 0) AS DECIMAL(12,3)));
    IF CHARINDEX(N'.', @s) > 0
    BEGIN
        WHILE LEN(@s) > 1 AND RIGHT(@s, 1) = N'0'
            SET @s = LEFT(@s, LEN(@s) - 1);
        IF RIGHT(@s, 1) = N'.'
            SET @s = LEFT(@s, LEN(@s) - 1);
    END;
    RETURN @s;
END;
GO

-- 3. Update wf.v_AllSalesOrderLines (starting from exact Migration 312 body)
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
    CAST(dt.GoodQty2 * 20 AS INT) AS QtyBag,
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

-- 4. Update wf.sp_ConfirmSalesOrder (starting from exact Migration 318 body)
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
            @NewSoid, ROW_NUMBER() OVER (ORDER BY sol.LineNum), sol.GoodId, COALESCE(NULLIF(sol.GoodName, ''), g.GoodName1), 1000, 1000,
            NULL, 0, 0, COALESCE(g.MainGoodUnitID, 1002), 0, sol.QtyTon, sol.PricePerTon,
            0, 0, 0, CAST(ROUND(sol.QtyTon * sol.PricePerTon,2) AS DECIMAL(18,2)),
            '103', 'N', 'N', '1', COALESCE(g.VatType, '3'), '-1', 'G',
            sol.QtyTon, 0, 'N', 1, COALESCE(g.MainGoodUnitID, 1002), sol.QtyTon,
            0, sol.QtyTon, sol.QtyTon, sol.QtyTon, sol.QtyTon, 'N', 'N',
            sol.QtyTon, CAST(ROUND(sol.QtyTon * sol.PricePerTon,2) AS DECIMAL(18,2)), 'Y',
            CASE WHEN sol.MasterQty IS NULL AND sol.ChildQty IS NULL THEN sol.QtyTon ELSE ISNULL(sol.MasterQty,0) END,
            ISNULL(sol.ChildQty,0),
            CAST(ROUND(sol.QtyTon * sol.PricePerTon,2) AS DECIMAL(18,2)),
            @ShipDate
        FROM wf.SalesOrderLine sol
        LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = sol.GoodId
        WHERE sol.SoId = @SoId
          AND ISNULL(sol.IsGiveaway, 0) = 0
          AND (@IsMixed = 0 OR (ISNULL(sol.IsCouponDrawn, 0) = 0 AND ISNULL(sol.IsControlTicketDrawn, 0) = 0));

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
            ROW_NUMBER() OVER (
                ORDER BY CASE
                    WHEN ISNULL(IsGiveaway, 0) = 1 THEN 2
                    WHEN @IsMixed = 1 AND ISNULL(IsGiveaway, 0) = 0 AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1) THEN 1
                    ELSE 0
                END,
                LineNum
            ),
            NetPricePerTon, IsGiveaway, RebateBooked, LoadSequence, RefControlTicketNo, IsControlTicketDrawn,
            GiveawayApprovalStatus, GiveawayApprovedBy, GiveawayApprovedAt, GiveawayApprovalNote,
            CASE WHEN IsGiveaway = 1 THEN GoodId END,
            CASE WHEN IsGiveaway = 1 THEN GoodCode END,
            CASE WHEN IsGiveaway = 1 THEN GoodName END,
            CASE WHEN IsGiveaway = 1 THEN
                CASE WHEN ISNULL(QtyTon, 0) > 0 THEN
                    CASE WHEN ISNULL(QtyBag, 0) > 0 THEN QtyBag ELSE CAST(ROUND(QtyTon * 20.0, 0) AS INT) END
                ELSE ISNULL(QtyBag, 0)
                END
            ELSE NULL END,
            CASE WHEN IsGiveaway = 1 AND ISNULL(QtyTon, 0) > 0 THEN QtyTon ELSE NULL END,
            CASE WHEN IsGiveaway = 1 AND ISNULL(QtyTon, 0) > 0 THEN ISNULL(MasterQty, QtyTon) ELSE MasterQty END,
            CASE WHEN IsGiveaway = 1 AND ISNULL(QtyTon, 0) > 0 THEN ISNULL(ChildQty, 0) ELSE ChildQty END,
            ISNULL(IsCouponDrawn, 0), CouponReservationId, RefCouponDocuNo,
            CASE WHEN @IsMixed = 1 AND ISNULL(IsGiveaway, 0) = 0 AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1) THEN GoodId END,
            CASE WHEN @IsMixed = 1 AND ISNULL(IsGiveaway, 0) = 0 AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1) THEN GoodCode END,
            CASE WHEN @IsMixed = 1 AND ISNULL(IsGiveaway, 0) = 0 AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1) THEN GoodName END,
            CASE WHEN @IsMixed = 1 AND ISNULL(IsGiveaway, 0) = 0 AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1) THEN QtyTon END,
            CASE WHEN @IsMixed = 1 AND ISNULL(IsGiveaway, 0) = 0 AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1) THEN QtyBag END
        FROM wf.SalesOrderLine
        WHERE SoId = @SoId;

        ;WITH MappedLines AS (
            SELECT
                CouponReservationId,
                ROW_NUMBER() OVER (
                    ORDER BY CASE
                        WHEN ISNULL(IsGiveaway, 0) = 1 THEN 2
                        WHEN @IsMixed = 1 AND ISNULL(IsGiveaway, 0) = 0 AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1) THEN 1
                        ELSE 0
                    END,
                    LineNum
                ) AS NewListNo
            FROM wf.SalesOrderLine
            WHERE SoId = @SoId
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

-- 5. Update wf.usp_WriteBookingDescription (starting from exact Migration 316 body)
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
        SELECT LTRIM(RTRIM(COALESCE(NULLIF(e.GiveawayGoodName, N''), d.GoodName, g.GoodName1, N'')))
             + CASE
                   WHEN ISNULL(e.GiveawayQtyTon, 0) > 0
                     THEN N' ' + wf.fn_FormatQtyTon(e.GiveawayQtyTon) + N' ตัน'
                   WHEN ISNULL(e.GiveawayPieces, 0) > 0
                     THEN N' ' + CONVERT(NVARCHAR(10), e.GiveawayPieces)
                          + CASE WHEN g.GoodGroupID = 1000 THEN N' ใบ' ELSE N' ชิ้น' END
                   ELSE N''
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
        SELECT LTRIM(RTRIM(COALESCE(NULLIF(sol.GoodName, N''), g.GoodName1, N'')))
             + CASE
                   WHEN ISNULL(sol.QtyTon, 0) > 0 AND ISNULL(g.GoodGroupID, 0) NOT IN (1000, 1005)
                     THEN N' ' + wf.fn_FormatQtyTon(sol.QtyTon) + N' ตัน'
                   WHEN (CASE WHEN ISNULL(sol.QtyBag, 0) > 0 THEN sol.QtyBag WHEN ISNULL(sol.QtyTon, 0) > 0 THEN CAST(sol.QtyTon AS INT) ELSE 0 END) > 0
                     THEN N' ' + CONVERT(NVARCHAR(10), CASE WHEN ISNULL(sol.QtyBag, 0) > 0 THEN sol.QtyBag ELSE CAST(sol.QtyTon AS INT) END)
                          + CASE WHEN g.GoodGroupID = 1000 THEN N' ใบ' ELSE N' ชิ้น' END
                   ELSE N''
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
