-- @transaction
-- Company policy update: relax the Mother + Trailer weight sum validation in
-- wf.sp_SyncDraftNative103 and wf.sp_ConfirmSalesOrder. TruckScale (dbo.WGxxx)
-- manages actual weigh-in / weigh-out allocation independently without affecting
-- 103/AI/104/116/AR/107. Default remains Mother = QtyTon unless changed;
-- only negative compartment quantities are blocked.
-- SQL Server 2008 R2 compatible (level 80); wf schema only.

IF OBJECT_ID('wf.sp_SyncDraftNative103', 'P') IS NULL
 OR OBJECT_ID('wf.sp_ConfirmSalesOrder', 'P') IS NULL
    RAISERROR('GOL_PREREQUISITE_REQUIRED', 16, 1);
GO

ALTER PROCEDURE wf.sp_SyncDraftNative103
    @SoId INT,
    @ReservedSoid INT = NULL OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @OwnTx BIT;
    SET @OwnTx = CASE WHEN @@TRANCOUNT = 0 THEN 1 ELSE 0 END;

    BEGIN TRY
        IF @OwnTx = 1 BEGIN TRANSACTION;

        DECLARE @WfRef NVARCHAR(30), @SoPrefix NVARCHAR(5), @CustId NVARCHAR(20), @CustName NVARCHAR(200),
                @TruckPlate NVARCHAR(30), @DeliveryDate DATE, @RequestedAt DATETIME2,
                @Remark NVARCHAR(500), @SalesUserId INT, @RebateDiscountAmt DECIMAL(12,2),
                @CreditDays INT, @TruckRemark NVARCHAR(500), @BillRemark NVARCHAR(500),
                @PickupDueDate DATE, @CurrentReservedSoid INT;
        DECLARE @MaxSoid INT, @EmpID INT, @SaleAreaID INT, @DeptID INT, @Subtotal DECIMAL(18,2);
        DECLARE @NativeDocuDate DATE, @ShipDate DATE, @ValidDays INT, @ContactName VARCHAR(255);

        SELECT @WfRef = WfRef,
               @SoPrefix = SoPrefix,
               @CustId = CustId,
               @CustName = CustName,
               @TruckPlate = TruckPlate,
               @DeliveryDate = DeliveryDate,
               @RequestedAt = RequestedAt,
               @Remark = Remark,
               @SalesUserId = SalesUserId,
               @RebateDiscountAmt = RebateDiscountAmt,
               @CreditDays = CreditDays,
               @TruckRemark = TruckRemark,
               @BillRemark = BillRemark,
               @PickupDueDate = PickupDueDate,
               @CurrentReservedSoid = ReservedSOID
        FROM wf.SalesOrder
        WHERE Id = @SoId AND Status = 'DRAFT';

        IF @WfRef IS NULL
        BEGIN
            RAISERROR('SalesOrder draft not found', 16, 1);
            IF @OwnTx = 1 ROLLBACK TRANSACTION;
            RETURN;
        END;

        IF EXISTS (
            SELECT 1 FROM wf.SalesOrderLine WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0
            AND (ISNULL(MasterQty, 0) < 0 OR ISNULL(ChildQty, 0) < 0)
        )
            RAISERROR('Mother and trailer quantities must be nonnegative', 16, 1);

        IF EXISTS (SELECT 1 FROM wf.SalesOrderLine WHERE SoId = @SoId
                   AND (QtyTon < 0 OR PricePerTon < 0 OR (IsGiveaway = 1 AND PricePerTon <> 0)))
            RAISERROR('Native booking requires nonnegative amounts and zero-priced giveaway lines', 16, 1);

        SELECT TOP 1 @EmpID = CASE WHEN ISNUMERIC(u.EmpId) = 1 THEN CAST(u.EmpId AS INT) ELSE NULL END
        FROM wf.AppUser u
        WHERE u.Id = @SalesUserId;

        IF @EmpID IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM dbo.EMSales s WHERE s.EmpID = @EmpID)
            SET @EmpID = NULL;

        SET @Remark = LTRIM(RTRIM(@Remark));
        SET @TruckRemark = LTRIM(RTRIM(@TruckRemark));
        SET @BillRemark = LTRIM(RTRIM(@BillRemark));
        EXEC wf.usp_ValidateBookingNote @Remark;
        EXEC wf.usp_ValidateBookingNote @TruckRemark;
        EXEC wf.usp_ValidateBookingNote @BillRemark;

        DECLARE @TripNote NVARCHAR(MAX);
        SELECT @TripNote = t.TripRemark FROM wf.SalesOrder o JOIN wf.SalesTrip t ON t.TripId = o.TripId WHERE o.Id = @SoId;
        EXEC wf.usp_ValidateBookingNote @TripNote;

        SELECT @SaleAreaID = SaleAreaID FROM dbo.EMCust WHERE CustID = @CustId;
        SELECT @DeptID = DeptID FROM dbo.EMEmp WHERE EmpID = @EmpID;
        SELECT TOP 1 @ContactName = ContactName
        FROM dbo.EMCustContact
        WHERE CustID = @CustId AND IsDefault = 'Y'
        ORDER BY ListNo, ContactID;

        SELECT @Subtotal = SUM(CAST(ROUND(QtyTon * PricePerTon, 2) AS DECIMAL(18,2)))
        FROM wf.SalesOrderLine
        WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0;
        SET @Subtotal = ISNULL(@Subtotal, 0);

        SET @NativeDocuDate = COALESCE(@DeliveryDate, CAST(DATEADD(hour, 7, GETUTCDATE()) AS DATE));
        SET @ShipDate = COALESCE(@PickupDueDate, CAST(@RequestedAt AS DATE), @NativeDocuDate);
        SET @ValidDays = DATEDIFF(day, @NativeDocuDate, @ShipDate);

        SET @ReservedSoid = @CurrentReservedSoid;

        IF @ReservedSoid IS NULL
        BEGIN
            EXEC wf.usp_AllocateWinspeedId @TableName = 'SOHD', @NewId = @MaxSoid OUTPUT;
            SET @ReservedSoid = @MaxSoid;

            INSERT INTO dbo.SOHD (
                SOID, DocuNo, CustID, CustName, ContactName, DocuDate, NetAmnt, SaleAreaID, DeptID,
                SumGoodAmnt, BillAftrDiscAmnt, AppvFlag, PkgStatus, clearflag, EmpID, BrchID,
                DocuType, OnHold, StatusRemark, VatRate, VatType, GoodType, ExchRate, ClearSO, MultiCurrency,
                DocuStatus, AlertFlag, TransRegistration, Remark, CreditDays, Desc1, Desc2, Desc3, CheckAll,
                QuotStatus, VATGroupID, ValidDays, ShipDate,
                SumIncludeAmnt, BaseDiscAmnt, BillDiscAmnt, VATAmnt, MiscChargAmnt, CommissionAmnt,
                ResvAmnt1, ResvAmnt2, ResvAmnt3, ResvAmnt4, SumExcludeAmnt, TotaExcludeAmnt, TotaBaseAmnt, BillDiscFormula
            )
            VALUES (
                @ReservedSoid, @WfRef, @CustId, @CustName, @ContactName, @NativeDocuDate, @Subtotal, @SaleAreaID, @DeptID,
                @Subtotal, @Subtotal, 'W', 'N', 'N', @EmpID, '1',
                '103', 'Y', N'ฉบับร่าง Sale-App (รอยืนยันเที่ยวรถ)', 0, '3', '1', 1, 'N', 'N',
                'N', 'N', @TruckPlate, @Remark, @CreditDays, NULL, NULL, NULL, 'Y',
                N'รอผู้ใหญ่ตัดสินใจ', 2, @ValidDays, @ShipDate,
                0, 0, 0, 0, 0, 0,
                0, 0, 0, 0, 0, 0, 0, ''
            );

            UPDATE wf.SalesOrder
            SET ReservedSOID = @ReservedSoid,
                UpdatedAt = GETUTCDATE()
            WHERE Id = @SoId;
        END
        ELSE
        BEGIN
            IF NOT EXISTS (
                SELECT 1 FROM dbo.SOHD
                WHERE SOID = @ReservedSoid AND DocuType = 103 AND ISNULL(DocuStatus, 'N') <> 'C'
            )
                RAISERROR('Reserved native 103 booking not found or already cancelled', 16, 1);

            UPDATE dbo.SOHD
            SET DocuNo = @WfRef,
                CustID = @CustId,
                CustName = @CustName,
                ContactName = @ContactName,
                DocuDate = @NativeDocuDate,
                NetAmnt = @Subtotal,
                SaleAreaID = @SaleAreaID,
                DeptID = @DeptID,
                SumGoodAmnt = @Subtotal,
                BillAftrDiscAmnt = @Subtotal,
                EmpID = @EmpID,
                OnHold = 'Y',
                StatusRemark = N'ฉบับร่าง Sale-App (รอยืนยันเที่ยวรถ)',
                TransRegistration = @TruckPlate,
                Remark = @Remark,
                CreditDays = @CreditDays,
                ValidDays = @ValidDays,
                ShipDate = @ShipDate,
                CheckAll = 'Y'
            WHERE SOID = @ReservedSoid AND DocuType = 103;

            DELETE FROM dbo.SODTRemark WHERE SOID = @ReservedSoid;
            DELETE FROM dbo.SODT WHERE SOID = @ReservedSoid;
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
            @ReservedSoid, ROW_NUMBER() OVER (ORDER BY sol.LineNum), sol.GoodId, COALESCE(NULLIF(sol.GoodName, ''), g.GoodName1), 1000, 1000,
            NULL, 0, 0, COALESCE(g.MainGoodUnitID, 1002), 0, sol.QtyTon, sol.PricePerTon,
            0, 0, 0, CAST(ROUND(sol.QtyTon * sol.PricePerTon, 2) AS DECIMAL(18,2)),
            '103', 'N', 'N', '1', COALESCE(g.VatType, '3'), '-1', 'G',
            sol.QtyTon, 0, 'N', 1, COALESCE(g.MainGoodUnitID, 1002), sol.QtyTon,
            0, sol.QtyTon, sol.QtyTon, sol.QtyTon, sol.QtyTon, 'N', 'N',
            sol.QtyTon, CAST(ROUND(sol.QtyTon * sol.PricePerTon, 2) AS DECIMAL(18,2)), 'Y',
            CASE WHEN sol.MasterQty IS NULL AND sol.ChildQty IS NULL THEN sol.QtyTon ELSE ISNULL(sol.MasterQty, 0) END,
            ISNULL(sol.ChildQty, 0),
            CAST(ROUND(sol.QtyTon * sol.PricePerTon, 2) AS DECIMAL(18,2)),
            @ShipDate
        FROM wf.SalesOrderLine sol
        LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = sol.GoodId
        WHERE sol.SoId = @SoId AND ISNULL(sol.IsGiveaway, 0) = 0;

        IF @OwnTx = 1 COMMIT TRANSACTION;
    END TRY
    BEGIN CATCH
        IF @OwnTx = 1 AND @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
        DECLARE @ErrorMessage NVARCHAR(4000), @ErrorSeverity INT, @ErrorState INT;
        SELECT @ErrorMessage = ERROR_MESSAGE(), @ErrorSeverity = ERROR_SEVERITY(), @ErrorState = ERROR_STATE();
        IF @ErrorSeverity < 16 SET @ErrorSeverity = 16;
        IF @ErrorState < 1 SET @ErrorState = 1;
        RAISERROR ('%s', @ErrorSeverity, @ErrorState, @ErrorMessage);
    END CATCH
END
GO

ALTER PROCEDURE wf.sp_ConfirmSalesOrder
    @SoId INT,
    @NewSoid VARCHAR(50) OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    BEGIN TRY
        BEGIN TRANSACTION;

        DECLARE @WfRef NVARCHAR(30), @SoPrefix NVARCHAR(5), @CustId NVARCHAR(20), @CustName NVARCHAR(200),
                @TruckPlate NVARCHAR(30), @ControlTicketNo NVARCHAR(20), @DeliveryDate DATE,
                @RequestedAt DATETIME2, @IsOwnTruck BIT, @NoTruckRequired BIT, @PSling BIT,
                @Remark NVARCHAR(500), @SalesUserId INT, @CreatedAt DATETIME2, @DocuNo NVARCHAR(30),
                @EmpID INT, @TotalAmnt DECIMAL(18,2), @ImportFilePath NVARCHAR(500), @RebateDiscountAmt DECIMAL(12,2),
                @MaxSoid INT, @CreditDays INT, @TruckRemark NVARCHAR(500), @BillRemark NVARCHAR(500),
                @EnteredByUserId INT, @ReservedSOID INT;

        DECLARE @PickupDueDate DATE, @PickupDueType VARCHAR(20), @ConfirmedAt DATETIME2, @PickupPolicySnapshotId INT;
        DECLARE @NativeDocuDate DATE;
        DECLARE @SaleAreaID INT, @DeptID INT, @Subtotal DECIMAL(18,2);
        SELECT @WfRef = WfRef, @SoPrefix = SoPrefix, @CustId = CustId, @CustName = CustName,
               @TruckPlate = TruckPlate, @ControlTicketNo = ControlTicketNo, @DeliveryDate = DeliveryDate,
               @RequestedAt = RequestedAt, @IsOwnTruck = IsOwnTruck, @NoTruckRequired = NoTruckRequired, @PSling = PSling,
               @Remark = Remark, @SalesUserId = SalesUserId, @CreatedAt = CreatedAt, @RebateDiscountAmt = RebateDiscountAmt,
               @CreditDays = CreditDays, @TruckRemark = TruckRemark, @BillRemark = BillRemark,
               @EnteredByUserId = EnteredByUserId,
               @PickupDueDate = PickupDueDate, @PickupDueType = PickupDueType,
               @ConfirmedAt = ConfirmedAt, @PickupPolicySnapshotId = PickupPolicySnapshotId,
               @ReservedSOID = ReservedSOID
        FROM wf.SalesOrder
        WHERE Id = @SoId AND Status = 'DRAFT';

        IF @WfRef IS NULL
        BEGIN
            RAISERROR('SalesOrder draft not found', 16, 1);
            ROLLBACK TRANSACTION;
            RETURN;
        END

        -- Policy must be resolved before native conversion; credit is unrelated.
        IF @PickupDueDate IS NULL
        BEGIN
            RAISERROR('Confirmed pickup due date is required before native SO creation',16,1);
            RETURN;
        END;
        SET @NativeDocuDate = CAST(DATEADD(hour,7,ISNULL(@ConfirmedAt,GETUTCDATE())) AS DATE);

        IF EXISTS (
            SELECT 1 FROM wf.SalesOrderLine WHERE SoId = @SoId
            AND (ISNULL(MasterQty,0) < 0 OR ISNULL(ChildQty,0) < 0)
        )
            RAISERROR('Mother and trailer quantities must be nonnegative',16,1);

        SELECT TOP 1 @EmpID = CASE WHEN ISNUMERIC(u.EmpId) = 1 THEN CAST(u.EmpId AS INT) ELSE NULL END
        FROM wf.AppUser u
        WHERE u.Id = @SalesUserId;

        IF @EmpID IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM dbo.EMSales s WHERE s.EmpID = @EmpID)
            SET @EmpID = NULL;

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
        SELECT @DeptID = DeptID FROM dbo.EMEmp WHERE EmpID = @EmpID;
        DECLARE @ContactName VARCHAR(255);
        SELECT TOP 1 @ContactName = ContactName FROM dbo.EMCustContact WHERE CustID = @CustId AND IsDefault = 'Y' ORDER BY ListNo, ContactID;

        SET @DocuNo = @WfRef;
        SET @ImportFilePath = NULL;

        -- A giveaway alone leaves the booking with no line for WINSpeed to approve.
        IF NOT EXISTS (SELECT 1 FROM wf.SalesOrderLine WHERE SoId=@SoId AND ISNULL(IsGiveaway,0)=0)
            RAISERROR('Native booking requires at least one sale line',16,1);

        -- Per-line currency rounding: header is the sum of persisted line amounts.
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
                ValidDays = DATEDIFF(day,@NativeDocuDate,@PickupDueDate),
                ShipDate = @PickupDueDate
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
                -- ค่าที่ WINSpeed ใส่ให้ทุกใบ · ถ้าขาด ใบจะไม่โผล่ในคิวอนุมัติ
                N'รอผู้ใหญ่ตัดสินใจ', 2, DATEDIFF(day,@NativeDocuDate,@PickupDueDate),
                @PickupDueDate,
                -- ช่องจำนวนเงินต้องเป็นศูนย์ ไม่ใช่ NULL — รายงานที่ SUM ข้ามคอลัมน์เหล่านี้จะเพี้ยน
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
            sol.QtyTon, CAST(ROUND(sol.QtyTon * sol.PricePerTon,2) AS DECIMAL(18,2)), 'Y', CASE WHEN sol.MasterQty IS NULL AND sol.ChildQty IS NULL THEN sol.QtyTon ELSE ISNULL(sol.MasterQty,0) END, ISNULL(sol.ChildQty,0), CAST(ROUND(sol.QtyTon * sol.PricePerTon,2) AS DECIMAL(18,2)), @PickupDueDate
        FROM wf.SalesOrderLine sol
        LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = sol.GoodId
        WHERE sol.SoId = @SoId AND ISNULL(sol.IsGiveaway,0) = 0;

        INSERT INTO wf.SalesOrderExt (
            SOID, WfRef, SoPrefix, SalesUserId, ControlTicketNo, DeliveryDate,
            RequestedAt, IsOwnTruck, NoTruckRequired, PSling,
            ImportFilePath, CreatedAt, UpdatedAt, RebateDiscountAmt,
            CreditDays, TruckRemark, BillRemark, EnteredByUserId, TripId,
            PickupDueDate, PickupDueType, ConfirmedAt, PickupPolicySnapshotId
        )
        VALUES (
            @NewSoid, @WfRef, @SoPrefix, @SalesUserId, @ControlTicketNo, @DeliveryDate,
            @RequestedAt, ISNULL(@IsOwnTruck, 0), ISNULL(@NoTruckRequired, 0), ISNULL(@PSling, 0),
            @ImportFilePath, @CreatedAt, GETUTCDATE(), ISNULL(@RebateDiscountAmt, 0),
            @CreditDays, @TruckRemark, @BillRemark, @EnteredByUserId,
            (SELECT TripId FROM wf.SalesOrder WHERE Id = @SoId),
            @PickupDueDate, @PickupDueType, @ConfirmedAt, @PickupPolicySnapshotId
        );

        INSERT INTO wf.SalesOrderLineExt (
            SOID, ListNo, NetPricePerTon, IsGiveaway, RebateBooked, LoadSequence, RefControlTicketNo, IsControlTicketDrawn,
            GiveawayApprovalStatus, GiveawayApprovedBy, GiveawayApprovedAt, GiveawayApprovalNote,
            GiveawayGoodId, GiveawayGoodCode, GiveawayGoodName, GiveawayPieces
        )
        SELECT
            @NewSoid, ROW_NUMBER() OVER (ORDER BY ISNULL(IsGiveaway,0), LineNum), NetPricePerTon, IsGiveaway, RebateBooked, LoadSequence, RefControlTicketNo, IsControlTicketDrawn,
            GiveawayApprovalStatus, GiveawayApprovedBy, GiveawayApprovedAt, GiveawayApprovalNote,
            CASE WHEN IsGiveaway=1 THEN GoodId END, CASE WHEN IsGiveaway=1 THEN GoodCode END, CASE WHEN IsGiveaway=1 THEN GoodName END,
            CASE WHEN IsGiveaway=1 THEN CASE WHEN QtyTon>0 THEN CAST(QtyTon AS INT) ELSE QtyBag END END
        FROM wf.SalesOrderLine
        WHERE SoId = @SoId;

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
