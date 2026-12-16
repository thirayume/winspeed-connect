-- @transaction
-- Migration 318:
-- Salesperson attribution resolution and 3-party audit logging (103 -> 104 -> 202 -> 107):
-- 1. Add CustomerPrimaryEmpId, CustomerPrimarySalesUserId, ResolvedEmpId, EmpIdSource
--    to wf.SalesOrder, wf.SalesOrderExt, and wf.Quotation.
-- 2. Create wf.SalesAttributionLog with indexes on (SOID), (SalesOrderId), (QuotationId), (CreatedAt).
-- 3. Create wf.usp_ResolveCustomerPrimarySalesperson and wf.usp_ResolveOrderSalesperson
--    (all candidate EmpIDs validated against dbo.EMSales).
-- 4. Update wf.sp_SyncDraftNative103 and wf.sp_ConfirmSalesOrder (from Migration 316)
--    to resolve/persist 3-party attribution, populate dbo.SOHD.EmpID/DeptID, and write
--    CONFIRM events into wf.SalesAttributionLog.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.SalesOrder', 'U') IS NULL
 OR OBJECT_ID('wf.SalesOrderExt', 'U') IS NULL
 OR OBJECT_ID('wf.Quotation', 'U') IS NULL
 OR OBJECT_ID('wf.AppUser', 'U') IS NULL
 OR OBJECT_ID('wf.CustomerExt', 'U') IS NULL
 OR OBJECT_ID('wf.usp_WriteBookingDescription', 'P') IS NULL
 OR OBJECT_ID('wf.sp_SyncDraftNative103', 'P') IS NULL
 OR OBJECT_ID('wf.sp_ConfirmSalesOrder', 'P') IS NULL
    RAISERROR('MIGRATION_318_PREREQUISITE_REQUIRED', 16, 1);
GO

-- 1. Snapshot columns on wf.SalesOrder, wf.SalesOrderExt, wf.Quotation
IF COL_LENGTH('wf.SalesOrder', 'CustomerPrimaryEmpId') IS NULL
    ALTER TABLE wf.SalesOrder ADD CustomerPrimaryEmpId INT NULL;
GO
IF COL_LENGTH('wf.SalesOrder', 'CustomerPrimarySalesUserId') IS NULL
    ALTER TABLE wf.SalesOrder ADD CustomerPrimarySalesUserId INT NULL;
GO
IF COL_LENGTH('wf.SalesOrder', 'ResolvedEmpId') IS NULL
    ALTER TABLE wf.SalesOrder ADD ResolvedEmpId INT NULL;
GO
IF COL_LENGTH('wf.SalesOrder', 'EmpIdSource') IS NULL
    ALTER TABLE wf.SalesOrder ADD EmpIdSource NVARCHAR(40) NULL;
GO

IF COL_LENGTH('wf.SalesOrderExt', 'CustomerPrimaryEmpId') IS NULL
    ALTER TABLE wf.SalesOrderExt ADD CustomerPrimaryEmpId INT NULL;
GO
IF COL_LENGTH('wf.SalesOrderExt', 'CustomerPrimarySalesUserId') IS NULL
    ALTER TABLE wf.SalesOrderExt ADD CustomerPrimarySalesUserId INT NULL;
GO
IF COL_LENGTH('wf.SalesOrderExt', 'ResolvedEmpId') IS NULL
    ALTER TABLE wf.SalesOrderExt ADD ResolvedEmpId INT NULL;
GO
IF COL_LENGTH('wf.SalesOrderExt', 'EmpIdSource') IS NULL
    ALTER TABLE wf.SalesOrderExt ADD EmpIdSource NVARCHAR(40) NULL;
GO

IF COL_LENGTH('wf.Quotation', 'CustomerPrimaryEmpId') IS NULL
    ALTER TABLE wf.Quotation ADD CustomerPrimaryEmpId INT NULL;
GO
IF COL_LENGTH('wf.Quotation', 'CustomerPrimarySalesUserId') IS NULL
    ALTER TABLE wf.Quotation ADD CustomerPrimarySalesUserId INT NULL;
GO
IF COL_LENGTH('wf.Quotation', 'ResolvedEmpId') IS NULL
    ALTER TABLE wf.Quotation ADD ResolvedEmpId INT NULL;
GO
IF COL_LENGTH('wf.Quotation', 'EmpIdSource') IS NULL
    ALTER TABLE wf.Quotation ADD EmpIdSource NVARCHAR(40) NULL;
GO

-- 2. Create wf.SalesAttributionLog + indexes
IF OBJECT_ID('wf.SalesAttributionLog', 'U') IS NULL
BEGIN
    CREATE TABLE wf.SalesAttributionLog (
        LogId                       INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        EntityType                  VARCHAR(20)       NOT NULL,
        EventType                   VARCHAR(40)       NOT NULL,
        SalesOrderId                INT               NULL,
        SOID                        INT               NULL,
        SOInvID                     INT               NULL,
        QuotationId                 INT               NULL,
        DocuNo                      NVARCHAR(40)      NULL,
        DocuType                    INT               NULL,
        CustId                      INT               NULL,
        CustomerPrimaryEmpId        INT               NULL,
        CustomerPrimarySalesUserId  INT               NULL,
        ResolvedEmpId               INT               NULL,
        ResolvedDeptId              INT               NULL,
        ResolvedSalesUserId         INT               NULL,
        EffectiveUserId             INT               NULL,
        ActorUserId                 INT               NULL,
        EmpIdSource                 NVARCHAR(40)      NOT NULL,
        Note                        NVARCHAR(500)     NULL,
        CreatedAt                   DATETIME          NOT NULL CONSTRAINT DF_SalesAttributionLog_CreatedAt DEFAULT (GETUTCDATE())
    );
END;
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_SalesAttributionLog_SOID' AND object_id = OBJECT_ID('wf.SalesAttributionLog'))
    CREATE NONCLUSTERED INDEX IX_SalesAttributionLog_SOID ON wf.SalesAttributionLog (SOID);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_SalesAttributionLog_SalesOrderId' AND object_id = OBJECT_ID('wf.SalesAttributionLog'))
    CREATE NONCLUSTERED INDEX IX_SalesAttributionLog_SalesOrderId ON wf.SalesAttributionLog (SalesOrderId);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_SalesAttributionLog_QuotationId' AND object_id = OBJECT_ID('wf.SalesAttributionLog'))
    CREATE NONCLUSTERED INDEX IX_SalesAttributionLog_QuotationId ON wf.SalesAttributionLog (QuotationId);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_SalesAttributionLog_CreatedAt' AND object_id = OBJECT_ID('wf.SalesAttributionLog'))
    CREATE NONCLUSTERED INDEX IX_SalesAttributionLog_CreatedAt ON wf.SalesAttributionLog (CreatedAt);
GO

-- 3. wf.usp_ResolveCustomerPrimarySalesperson
IF OBJECT_ID('wf.usp_ResolveCustomerPrimarySalesperson', 'P') IS NULL
    EXEC('CREATE PROCEDURE wf.usp_ResolveCustomerPrimarySalesperson AS RETURN 0');
GO

ALTER PROCEDURE wf.usp_ResolveCustomerPrimarySalesperson
    @CustId INT,
    @PrimaryEmpId INT = NULL OUTPUT,
    @PrimaryDeptId INT = NULL OUTPUT,
    @PrimarySalesUserId INT = NULL OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    SET @PrimaryEmpId = NULL;
    SET @PrimaryDeptId = NULL;
    SET @PrimarySalesUserId = NULL;

    IF @CustId IS NULL
        RETURN;

    -- 1. dbo.EMCustMultiEmp with IsDefault = 'Y' and valid dbo.EMSales
    SELECT TOP 1 @PrimaryEmpId = m.EmpID
    FROM dbo.EMCustMultiEmp m WITH (NOLOCK)
    WHERE m.CustID = @CustId
      AND ISNULL(m.IsDefault, 'N') = 'Y'
      AND m.EmpID IS NOT NULL
      AND EXISTS (SELECT 1 FROM dbo.EMSales s WITH (NOLOCK) WHERE s.EmpID = m.EmpID)
    ORDER BY m.ListNo;

    -- 2. dbo.EMCustMultiEmp (any valid dbo.EMSales)
    IF @PrimaryEmpId IS NULL
    BEGIN
        SELECT TOP 1 @PrimaryEmpId = m.EmpID
        FROM dbo.EMCustMultiEmp m WITH (NOLOCK)
        WHERE m.CustID = @CustId
          AND m.EmpID IS NOT NULL
          AND EXISTS (SELECT 1 FROM dbo.EMSales s WITH (NOLOCK) WHERE s.EmpID = m.EmpID)
        ORDER BY m.ListNo;
    END;

    -- 3. wf.CustomerExt.SalespersonUserId -> wf.AppUser.EmpId in dbo.EMSales
    IF @PrimaryEmpId IS NULL
    BEGIN
        DECLARE @ExtEmpIdRaw NVARCHAR(50), @ExtEmpIdInt INT;
        SELECT TOP 1 @ExtEmpIdRaw = LTRIM(RTRIM(u.EmpId))
        FROM wf.CustomerExt ce WITH (NOLOCK)
        JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = ce.SalespersonUserId
        WHERE ce.CustId = CONVERT(VARCHAR(20), @CustId);

        IF @ExtEmpIdRaw IS NOT NULL
           AND @ExtEmpIdRaw <> ''
           AND @ExtEmpIdRaw NOT LIKE '%[^0-9]%'
           AND LEN(@ExtEmpIdRaw) <= 10
           AND CONVERT(BIGINT, @ExtEmpIdRaw) <= 2147483647
        BEGIN
            SET @ExtEmpIdInt = CONVERT(INT, @ExtEmpIdRaw);
            IF EXISTS (SELECT 1 FROM dbo.EMSales s WITH (NOLOCK) WHERE s.EmpID = @ExtEmpIdInt)
                SET @PrimaryEmpId = @ExtEmpIdInt;
        END;
    END;

    -- 4. dbo.EMCust.BillEmp in dbo.EMSales
    IF @PrimaryEmpId IS NULL
    BEGIN
        SELECT TOP 1 @PrimaryEmpId = c.BillEmp
        FROM dbo.EMCust c WITH (NOLOCK)
        WHERE c.CustID = @CustId
          AND c.BillEmp IS NOT NULL
          AND EXISTS (SELECT 1 FROM dbo.EMSales s WITH (NOLOCK) WHERE s.EmpID = c.BillEmp);
    END;

    IF @PrimaryEmpId IS NOT NULL
    BEGIN
        SELECT TOP 1 @PrimaryDeptId = DeptID
        FROM dbo.EMEmp WITH (NOLOCK)
        WHERE EmpID = @PrimaryEmpId;

        SELECT TOP 1 @PrimarySalesUserId = u.Id
        FROM wf.AppUser u WITH (NOLOCK)
        WHERE CASE
                WHEN u.EmpId IS NOT NULL
                 AND LTRIM(RTRIM(u.EmpId)) <> ''
                 AND LTRIM(RTRIM(u.EmpId)) NOT LIKE '%[^0-9]%'
                 AND LEN(LTRIM(RTRIM(u.EmpId))) <= 10
                    THEN CONVERT(BIGINT, LTRIM(RTRIM(u.EmpId)))
                ELSE NULL
              END = @PrimaryEmpId
        ORDER BY
            CASE WHEN ISNULL(u.IsActive, 0) = 1 THEN 0 ELSE 1 END,
            CASE WHEN UPPER(ISNULL(u.Role, '')) = 'SALES' THEN 0 ELSE 1 END,
            u.Id;
    END;
END;
GO

-- 4. wf.usp_ResolveOrderSalesperson
IF OBJECT_ID('wf.usp_ResolveOrderSalesperson', 'P') IS NULL
    EXEC('CREATE PROCEDURE wf.usp_ResolveOrderSalesperson AS RETURN 0');
GO

ALTER PROCEDURE wf.usp_ResolveOrderSalesperson
    @CustId INT,
    @RequestedSalesUserId INT,
    @EnteredByUserId INT,
    @EnteredActorUserId INT,
    @ResolvedSalesUserId INT = NULL OUTPUT,
    @ResolvedEmpId INT = NULL OUTPUT,
    @ResolvedDeptId INT = NULL OUTPUT,
    @CustomerPrimaryEmpId INT = NULL OUTPUT,
    @CustomerPrimarySalesUserId INT = NULL OUTPUT,
    @EmpIdSource NVARCHAR(40) = NULL OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    SET @ResolvedSalesUserId = NULL;
    SET @ResolvedEmpId = NULL;
    SET @ResolvedDeptId = NULL;
    SET @CustomerPrimaryEmpId = NULL;
    SET @CustomerPrimarySalesUserId = NULL;
    SET @EmpIdSource = N'UNRESOLVED';

    DECLARE @CustomerPrimaryDeptId INT, @EffectiveUserId INT, @ReqLookupUserId INT, @ReqEmpId INT,
            @IsAccessAs BIT, @IsOnBehalf BIT;

    EXEC wf.usp_ResolveCustomerPrimarySalesperson
        @CustId = @CustId,
        @PrimaryEmpId = @CustomerPrimaryEmpId OUTPUT,
        @PrimaryDeptId = @CustomerPrimaryDeptId OUTPUT,
        @PrimarySalesUserId = @CustomerPrimarySalesUserId OUTPUT;

    SET @EffectiveUserId = COALESCE(@EnteredByUserId, @RequestedSalesUserId);
    SET @ReqLookupUserId = COALESCE(@RequestedSalesUserId, @EffectiveUserId);

    IF @ReqLookupUserId IS NOT NULL
    BEGIN
        DECLARE @ReqEmpIdRaw NVARCHAR(50), @ReqEmpIdInt INT;
        SELECT TOP 1 @ReqEmpIdRaw = LTRIM(RTRIM(u.EmpId))
        FROM wf.AppUser u WITH (NOLOCK)
        WHERE u.Id = @ReqLookupUserId;

        IF @ReqEmpIdRaw IS NOT NULL
           AND @ReqEmpIdRaw <> ''
           AND @ReqEmpIdRaw NOT LIKE '%[^0-9]%'
           AND LEN(@ReqEmpIdRaw) <= 10
           AND CONVERT(BIGINT, @ReqEmpIdRaw) <= 2147483647
        BEGIN
            SET @ReqEmpIdInt = CONVERT(INT, @ReqEmpIdRaw);
            IF EXISTS (SELECT 1 FROM dbo.EMSales s WITH (NOLOCK) WHERE s.EmpID = @ReqEmpIdInt)
                SET @ReqEmpId = @ReqEmpIdInt;
        END;
    END;

    SET @IsAccessAs = CASE
        WHEN @EnteredActorUserId IS NOT NULL AND @EffectiveUserId IS NOT NULL AND @EnteredActorUserId <> @EffectiveUserId THEN 1
        ELSE 0
    END;
    SET @IsOnBehalf = CASE
        WHEN @RequestedSalesUserId IS NOT NULL AND @EffectiveUserId IS NOT NULL AND @RequestedSalesUserId <> @EffectiveUserId THEN 1
        ELSE 0
    END;

    IF @IsAccessAs = 0 AND @IsOnBehalf = 0 AND @ReqEmpId IS NOT NULL
    BEGIN
        SET @ResolvedEmpId = @ReqEmpId;
        SET @ResolvedSalesUserId = COALESCE(@RequestedSalesUserId, @EffectiveUserId);
        SET @EmpIdSource = N'SELF_SALES';
    END
    ELSE IF @CustomerPrimaryEmpId IS NOT NULL
    BEGIN
        SET @ResolvedEmpId = @CustomerPrimaryEmpId;
        SET @ResolvedSalesUserId = COALESCE(@CustomerPrimarySalesUserId, @RequestedSalesUserId, @EffectiveUserId);
        SET @EmpIdSource = CASE
            WHEN (@IsAccessAs = 1 OR @IsOnBehalf = 1) AND @ReqEmpId IS NOT NULL AND @ReqEmpId = @CustomerPrimaryEmpId
                THEN CASE WHEN @IsAccessAs = 1 THEN N'ACCESS_AS_SALES' ELSE N'ON_BEHALF_SALES' END
            WHEN (@IsAccessAs = 1 OR @IsOnBehalf = 1) AND @ReqEmpId IS NOT NULL AND @ReqEmpId <> @CustomerPrimaryEmpId
                THEN N'CUSTOMER_PRIMARY_OVER_ACCESS_AS'
            ELSE N'CUSTOMER_PRIMARY_FALLBACK'
        END;
    END
    ELSE IF @ReqEmpId IS NOT NULL
    BEGIN
        SET @ResolvedEmpId = @ReqEmpId;
        SET @ResolvedSalesUserId = COALESCE(@RequestedSalesUserId, @EffectiveUserId);
        SET @EmpIdSource = CASE
            WHEN @IsAccessAs = 1 THEN N'ACCESS_AS_SALES_FALLBACK'
            ELSE N'ON_BEHALF_SALES_FALLBACK'
        END;
    END
    ELSE
    BEGIN
        SET @ResolvedEmpId = NULL;
        SET @ResolvedSalesUserId = COALESCE(@RequestedSalesUserId, @EffectiveUserId);
        SET @EmpIdSource = N'UNRESOLVED';
    END;

    IF @ResolvedEmpId IS NOT NULL
    BEGIN
        SELECT TOP 1 @ResolvedDeptId = DeptID
        FROM dbo.EMEmp WITH (NOLOCK)
        WHERE EmpID = @ResolvedEmpId;
    END;
END;
GO

-- 5. Update wf.sp_SyncDraftNative103 (starting from exact Migration 316 body)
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
                @TruckPlate NVARCHAR(100), @DeliveryDate DATE, @RequestedAt DATETIME2,
                @Remark NVARCHAR(500), @SalesUserId INT, @RebateDiscountAmt DECIMAL(12,2),
                @CreditDays INT, @TruckRemark NVARCHAR(500), @BillRemark NVARCHAR(500),
                @PickupDueDate DATE, @CurrentReservedSoid INT,
                @EnteredByUserId INT, @EnteredActorUserId INT;
        DECLARE @MaxSoid INT, @EmpID INT, @SaleAreaID INT, @DeptID INT, @Subtotal DECIMAL(18,2);
        DECLARE @NativeDocuDate DATE, @ShipDate DATE, @ValidDays INT, @ContactName VARCHAR(255);
        DECLARE @IsMixed BIT, @IsPureCut BIT, @EffectivePlate NVARCHAR(100);
        DECLARE @CustIdInt INT, @ResolvedSalesUserId INT, @CustomerPrimaryEmpId INT,
                @CustomerPrimarySalesUserId INT, @EmpIdSource NVARCHAR(40);

        SELECT @WfRef = WfRef,
               @SoPrefix = SoPrefix,
               @CustId = CustId,
               @CustName = CustName,
               @TruckPlate = TruckPlate,
               @DeliveryDate = DeliveryDate,
               @RequestedAt = RequestedAt,
               @Remark = Remark,
               @SalesUserId = SalesUserId,
               @EnteredByUserId = EnteredByUserId,
               @EnteredActorUserId = EnteredActorUserId,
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

        UPDATE wf.SalesOrder
        SET SalesUserId = COALESCE(@ResolvedSalesUserId, SalesUserId),
            CustomerPrimaryEmpId = @CustomerPrimaryEmpId,
            CustomerPrimarySalesUserId = @CustomerPrimarySalesUserId,
            ResolvedEmpId = @EmpID,
            EmpIdSource = @EmpIdSource
        WHERE Id = @SoId;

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
        SELECT TOP 1 @ContactName = ContactName
        FROM dbo.EMCustContact
        WHERE CustID = @CustId AND IsDefault = 'Y'
        ORDER BY ListNo, ContactID;

        SET @IsMixed = CASE
            WHEN EXISTS (
                SELECT 1 FROM wf.SalesOrderLine
                WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0
                  AND ISNULL(IsCouponDrawn, 0) = 0 AND ISNULL(IsControlTicketDrawn, 0) = 0
                  AND CouponReservationId IS NULL
            ) AND EXISTS (
                SELECT 1 FROM wf.SalesOrderLine
                WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0
                  AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1 OR CouponReservationId IS NOT NULL)
            ) THEN 1 ELSE 0
        END;

        SET @IsPureCut = CASE
            WHEN NOT EXISTS (
                SELECT 1 FROM wf.SalesOrderLine
                WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0
                  AND ISNULL(IsCouponDrawn, 0) = 0 AND ISNULL(IsControlTicketDrawn, 0) = 0
                  AND CouponReservationId IS NULL
            ) AND EXISTS (
                SELECT 1 FROM wf.SalesOrderLine
                WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0
                  AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1 OR CouponReservationId IS NOT NULL)
            ) THEN 1 ELSE 0
        END;

        SET @EffectivePlate = LTRIM(RTRIM(ISNULL(@TruckPlate, N'')));
        IF @IsMixed = 1
        BEGIN
            SET @EffectivePlate = LTRIM(RTRIM(REPLACE(REPLACE(@EffectivePlate, N' (ตัดตั๋ว)', N''), N'(ตัดตั๋ว)', N'')));
            WHILE CHARINDEX(N'  ', @EffectivePlate) > 0
                SET @EffectivePlate = REPLACE(@EffectivePlate, N'  ', N' ');
        END
        ELSE IF @IsPureCut = 1
             AND @EffectivePlate <> N''
             AND @EffectivePlate NOT IN (N'ยังไม่ระบุรถ', N'ไม่ระบุทะเบียนรถ', N'ไม่ต้องระบุรถ', N'ตั๋วคุม')
             AND @EffectivePlate NOT LIKE N'ตั๋วคุม%'
             AND CHARINDEX(N'ตัดตั๋ว', @EffectivePlate) = 0
             AND LEN(@EffectivePlate) <= 90
        BEGIN
            SET @EffectivePlate = @EffectivePlate + N' (ตัดตั๋ว)';
        END;
        IF @TruckPlate IS NULL
            SET @EffectivePlate = NULL;

        SELECT @Subtotal = SUM(CAST(ROUND(QtyTon * PricePerTon, 2) AS DECIMAL(18,2)))
        FROM wf.SalesOrderLine
        WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0;
        SET @Subtotal = ISNULL(@Subtotal, 0);

        SET @NativeDocuDate = COALESCE(@DeliveryDate, CAST(DATEADD(hour, 7, GETUTCDATE()) AS DATE));
        SET @ValidDays = CASE WHEN ISNULL(@CreditDays, 0) < 0 THEN 0 ELSE ISNULL(@CreditDays, 0) END;
        SET @ShipDate = DATEADD(day, @ValidDays, @NativeDocuDate);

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
                'N', 'N', @EffectivePlate, @Remark, @CreditDays, NULL, NULL, NULL, 'Y',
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
                TransRegistration = @EffectivePlate,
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
        WHERE sol.SoId = @SoId
          AND ISNULL(sol.IsGiveaway, 0) = 0
          AND (@IsMixed = 0 OR (ISNULL(sol.IsCouponDrawn, 0) = 0 AND ISNULL(sol.IsControlTicketDrawn, 0) = 0));

        DECLARE @ReservedSoidStr VARCHAR(50);
        SET @ReservedSoidStr = CONVERT(VARCHAR(50), @ReservedSoid);
        EXEC wf.usp_WriteBookingDescription @ReservedSoidStr, @SoId;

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

-- 6. Update wf.sp_ConfirmSalesOrder (starting from exact Migration 316 body)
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
        END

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
            GiveawayGoodId, GiveawayGoodCode, GiveawayGoodName, GiveawayPieces,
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
            CASE WHEN IsGiveaway=1 THEN GoodId END, CASE WHEN IsGiveaway=1 THEN GoodCode END, CASE WHEN IsGiveaway=1 THEN GoodName END,
            CASE WHEN IsGiveaway=1 THEN CASE WHEN QtyTon>0 THEN CAST(QtyTon AS INT) ELSE QtyBag END END,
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
