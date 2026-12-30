-- @transaction
-- ============================================================================
-- 328_native_giveaway_ic_703_writer.sql
-- Phase 2: Native WinSpeed IC 703 Writer (Group 1005 promotional giveaways ONLY)
--
-- Hard guardrails:
--   - Zero custom triggers on dbo.ICStock*
--   - Zero EXECUTE AS on wf.usp_IssueNativeGiveaway703 / wf.usp_VoidNativeGiveaway703
--     (pure static dbo.* DML inherits dbo ownership chaining under existing grants)
--   - Zero modifications to frozen Native Writer v3 artifacts
--   - SQL Server 2008 R2 compatible (compat level 80): NO CONCAT, IIF, THROW,
--     TRY_CAST, TRY_CONVERT, FORMAT, OFFSET/FETCH, or filtered indexes.
--   - Optional object guards for minimal databases (e.g. dbwins_worldfert2).
-- ============================================================================
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ARITHABORT ON;
GO

-- 1. Extend wf.usp_AllocateWinspeedId (Migration 311) to whitelist 'ICStockHD'
IF OBJECT_ID('wf.usp_AllocateWinspeedId', 'P') IS NULL
    EXEC('CREATE PROCEDURE wf.usp_AllocateWinspeedId AS RETURN 0');
GO
ALTER PROCEDURE wf.usp_AllocateWinspeedId
    @TableName SYSNAME,
    @NewId     INT OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    SET @NewId = NULL;

    DECLARE @Key SYSNAME;
    SET @Key = LOWER(LTRIM(RTRIM(ISNULL(@TableName, N''))));

    DECLARE @CanonicalTable SYSNAME, @IdColumn SYSNAME;
    SET @CanonicalTable = CASE @Key
        WHEN N'sohd'         THEN N'SOHD'
        WHEN N'smaudit'      THEN N'SMAudit'
        WHEN N'wfcoupon'     THEN N'WFCoupon'
        WHEN N'soinvhd'      THEN N'SOInvHD'
        WHEN N'emgood'       THEN N'EMGood'
        WHEN N'emgoodgroup'  THEN N'EMGoodGroup'
        WHEN N'emsetpricehd' THEN N'EMSetPriceHD'
        WHEN N'icstockhd'    THEN N'ICStockHD'
    END;
    SET @IdColumn = CASE @Key
        WHEN N'sohd'         THEN N'SOID'
        WHEN N'smaudit'      THEN N'audit_id'
        WHEN N'wfcoupon'     THEN N'CouponID'
        WHEN N'soinvhd'      THEN N'SOInvID'
        WHEN N'emgood'       THEN N'GoodID'
        WHEN N'emgoodgroup'  THEN N'GoodGroupID'
        WHEN N'emsetpricehd' THEN N'SetPriceID'
        WHEN N'icstockhd'    THEN N'DocuID'
    END;

    IF @CanonicalTable IS NULL OR @IdColumn IS NULL
    BEGIN
        RAISERROR('wf.usp_AllocateWinspeedId: ยังไม่รองรับตาราง %s', 16, 1, @TableName);
        RETURN;
    END;

    DECLARE @Owner VARCHAR(255), @SuffixPattern VARCHAR(260), @BareName VARCHAR(255);
    SET @BareName = LOWER(@CanonicalTable);
    SET @Owner = 'wssale-app/backend/' + @BareName;
    SET @SuffixPattern = '%/' + @BareName;

    DECLARE @Prefix INT, @MaxBook INT, @MaxData INT, @Next INT, @Guard INT, @Sql NVARCHAR(MAX);
    SET @Guard = 0;

    SELECT @Prefix = MAX(Prefix)
    FROM dbo.SMID WITH (UPDLOCK, HOLDLOCK)
    WHERE Name = @Owner AND Type = 1;

    WHILE @Guard < 20
    BEGIN
        SET @Guard = @Guard + 1;

        IF @Prefix IS NOT NULL AND (
            @Prefix % 1000 <> 0
            OR @Prefix > 2147482000
            OR EXISTS (
                SELECT 1
                FROM dbo.SMID WITH (UPDLOCK, HOLDLOCK)
                WHERE Type = 1
                  AND Prefix = @Prefix
                  AND (LOWER(Name) LIKE @SuffixPattern OR LOWER(Name) = @BareName)
                  AND Name <> @Owner
            )
        )
        BEGIN
            SET @Prefix = NULL;
        END;

        IF @Prefix IS NULL
        BEGIN
            SELECT @MaxBook = ISNULL(MAX(Prefix), 0)
            FROM dbo.SMID WITH (UPDLOCK, HOLDLOCK)
            WHERE Type = 1
              AND (LOWER(Name) LIKE @SuffixPattern OR LOWER(Name) = @BareName);

            SET @MaxData = 0;
            SET @Sql = N'SELECT @maxOut = ISNULL(MAX(' + QUOTENAME(@IdColumn) + N'), 0)
                         FROM dbo.' + QUOTENAME(@CanonicalTable) + N' WITH (UPDLOCK, HOLDLOCK);';
            EXEC sp_executesql @Sql, N'@maxOut INT OUTPUT', @maxOut = @MaxData OUTPUT;

            IF (@MaxData / 1000) * 1000 > @MaxBook
                SET @MaxBook = (@MaxData / 1000) * 1000;

            IF @MaxBook > 2147481000
            BEGIN
                RAISERROR('wf.usp_AllocateWinspeedId: บล็อกเลขของตาราง %s เต็มแล้ว', 16, 1, @CanonicalTable);
                RETURN;
            END;

            SET @Prefix = @MaxBook + 1000;
            INSERT INTO dbo.SMID (Name, Prefix, Type) VALUES (@Owner, @Prefix, 1);
        END;

        SET @Next = NULL;
        SET @Sql = N'SELECT @out = ISNULL(MAX(' + QUOTENAME(@IdColumn) + N') + 1, @p)
                     FROM dbo.' + QUOTENAME(@CanonicalTable) + N' WITH (UPDLOCK, HOLDLOCK)
                     WHERE ' + QUOTENAME(@IdColumn) + N' >= @p
                       AND ' + QUOTENAME(@IdColumn) + N' <  @p + 1000;';
        EXEC sp_executesql @Sql, N'@p INT, @out INT OUTPUT', @p = @Prefix, @out = @Next OUTPUT;

        IF @Next < @Prefix + 1000
        BEGIN
            SET @NewId = @Next;
            RETURN;
        END;

        SET @Prefix = NULL;
    END;

    RAISERROR('wf.usp_AllocateWinspeedId: ขอเลขให้ตาราง %s ไม่สำเร็จ', 16, 1, @CanonicalTable);
END;
GO

-- 2. Create wf.GiveawayNativeIcReceipt
IF OBJECT_ID('wf.GiveawayNativeIcReceipt', 'U') IS NULL
BEGIN
    CREATE TABLE wf.GiveawayNativeIcReceipt (
        Id                    INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_GiveawayNativeIcReceipt PRIMARY KEY,
        RequestId             VARCHAR(36)       NOT NULL CONSTRAINT UQ_GiveawayNativeIcReceipt_Request UNIQUE,
        Fingerprint           VARCHAR(64)       NOT NULL,
        DocuId                INT               NOT NULL CONSTRAINT UQ_GiveawayNativeIcReceipt_DocuId UNIQUE,
        DocuNo                NVARCHAR(50)      NOT NULL,
        DocuDate              DATE              NOT NULL,
        SourceKind            VARCHAR(20)       NOT NULL CONSTRAINT CK_GNIR_SourceKind CHECK (SourceKind IN ('STANDALONE', 'SO_LINKED')),
        SoId                  INT               NULL,
        WfRef                 NVARCHAR(50)      NULL,
        PairedAppWithdrawalId INT               NULL,
        NativeWithdrawalId    INT               NULL,
        QuotaOwnerUserId      INT               NOT NULL,
        QuotaOwnerEmpId       INT               NOT NULL,
        IssuerUserId          INT               NOT NULL,
        IssuerActorUserId     INT               NULL,
        IssuerEmpId           INT               NOT NULL,
        Remark                NVARCHAR(250)     NULL,
        Status                VARCHAR(16)       NOT NULL CONSTRAINT CK_GNIR_Status CHECK (Status IN ('ISSUED', 'VOIDED')),
        VoidedAtUtc           DATETIME2         NULL,
        VoidedByUserId        INT               NULL,
        VoidedActorUserId     INT               NULL,
        VoidReason            NVARCHAR(500)     NULL,
        CreatedAtUtc          DATETIME2         NOT NULL CONSTRAINT DF_GNIR_CreatedAtUtc DEFAULT (GETUTCDATE())
    );
END;
GO

IF OBJECT_ID('wf.GiveawayNativeIcReceipt', 'U') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1 FROM sys.indexes
       WHERE name = 'IX_GNIR_SoId_Status'
         AND object_id = OBJECT_ID('wf.GiveawayNativeIcReceipt')
   )
BEGIN
    CREATE NONCLUSTERED INDEX IX_GNIR_SoId_Status
        ON wf.GiveawayNativeIcReceipt (SoId, Status);
END;
GO

IF OBJECT_ID('wf.GiveawayNativeIcReceipt', 'U') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1 FROM sys.indexes
       WHERE name = 'IX_GNIR_Status_DocuDate'
         AND object_id = OBJECT_ID('wf.GiveawayNativeIcReceipt')
   )
BEGIN
    CREATE NONCLUSTERED INDEX IX_GNIR_Status_DocuDate
        ON wf.GiveawayNativeIcReceipt (Status, DocuDate);
END;
GO

-- 3. Extend wf.GiveawayWithdrawal.chk_GWd_Source to allow 'APP_NATIVE_IC'
IF EXISTS (
    SELECT 1 FROM sys.check_constraints
    WHERE name = 'chk_GWd_Source'
      AND parent_object_id = OBJECT_ID('wf.GiveawayWithdrawal')
)
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal DROP CONSTRAINT chk_GWd_Source;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal
        ADD CONSTRAINT chk_GWd_Source CHECK (Source IN ('APP', 'IMPORT', 'WINSPEED_IC', 'APP_NATIVE_IC'));
END;
GO

-- 4. Alter wf.v_GiveawayBudgetStatus to exclude 'VOIDED_IN_APP'
--    (preserves Migration 327 QuarantinedQty logic 100%)
IF OBJECT_ID('wf.v_GiveawayBudgetStatus', 'V') IS NOT NULL
   AND OBJECT_ID('wf.GiveawayBudget', 'U') IS NOT NULL
   AND OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantinedQty') IS NOT NULL
BEGIN
    EXEC(N'ALTER VIEW wf.v_GiveawayBudgetStatus AS
SELECT b.Id, b.SalesUserId, b.EmpId, b.EmpCode, b.Region, b.RegionCode, b.PeriodYear,
       b.Brand, b.ItemName, b.GoodId, b.GoodCode, b.GoodName, b.BudgetQty,
       ISNULL(w.Withdrawn, 0)                AS WithdrawnQty,
       b.BudgetQty - ISNULL(w.Withdrawn, 0)  AS RemainingQty,
       ISNULL(w.QuarantinedQtySum, 0)        AS QuarantinedQty
FROM wf.GiveawayBudget b
OUTER APPLY (
  SELECT
    SUM(CASE
      WHEN w.Qty > 0 THEN
        CASE
          WHEN w.Qty - ISNULL(w.QuarantinedQty, 0) > 0 THEN w.Qty - ISNULL(w.QuarantinedQty, 0)
          ELSE 0
        END
      ELSE w.Qty
    END) AS Withdrawn,
    SUM(ISNULL(w.QuarantinedQty, 0)) AS QuarantinedQtySum
  FROM wf.GiveawayWithdrawal w
  WHERE w.PeriodYear = b.PeriodYear
    AND w.CreatedAt >= ISNULL((SELECT MAX(z.ZeroAt) FROM wf.GiveawayZeroLog z), CONVERT(DATETIME2, ''1900-01-01''))
    AND ISNULL(w.ReconciledStatus, N'''') NOT IN (N''SETTLED'', N''CANCELLED_IN_WS'', N''DELETED_IN_WS'', N''VOIDED_IN_APP'')
    AND (
      (b.SalesUserId IS NOT NULL AND w.SalesUserId = b.SalesUserId)
      OR (b.SalesUserId IS NOT NULL AND w.SalesUserId IS NULL AND w.Region = b.Region)
      OR (b.SalesUserId IS NULL AND w.Region = b.Region)
    )
    AND (
      (b.GoodId IS NOT NULL AND w.GoodId IS NOT NULL
        AND (w.GoodId = b.GoodId
             OR EXISTS (SELECT 1 FROM wf.GiveawayGoodAlias ga WHERE ga.OldGoodId = w.GoodId AND ga.NewGoodId = b.GoodId)))
      OR ((b.GoodId IS NULL OR w.GoodId IS NULL) AND w.Brand = b.Brand AND w.ItemName = b.ItemName)
    )
) w;');
END;
GO

-- 5. Grant 'giveaway.issue-native-703' to exact standard Option B role profiles (excludes SALES_PROMOTER and custom profiles)
IF OBJECT_ID('wf.RoleProfile', 'U') IS NOT NULL
   AND OBJECT_ID('wf.RolePermission', 'U') IS NOT NULL
BEGIN
    INSERT INTO wf.RolePermission (RoleCode, PermissionCode)
    SELECT p.Code, 'giveaway.issue-native-703'
    FROM wf.RoleProfile p
    WHERE p.Code IN ('WAREHOUSE', 'COUNTER_SALES', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN')
      AND CHARINDEX('"giveaway.issue-native-703"', ISNULL(p.DisabledActions, N'')) = 0
      AND NOT EXISTS (
          SELECT 1 FROM wf.RolePermission rp
          WHERE rp.RoleCode = p.Code AND rp.PermissionCode = 'giveaway.issue-native-703'
      );
END;
GO

-- 6. Create wf.usp_IssueNativeGiveaway703 (NO EXECUTE AS; pure static dbo.* DML)
IF OBJECT_ID('wf.usp_IssueNativeGiveaway703', 'P') IS NULL
    EXEC('CREATE PROCEDURE wf.usp_IssueNativeGiveaway703 AS RETURN 0');
GO
ALTER PROCEDURE wf.usp_IssueNativeGiveaway703
    @RequestId             VARCHAR(36),
    @Fingerprint           VARCHAR(64),
    @SourceKind            VARCHAR(20),
    @SoId                  INT = NULL,
    @WfRef                 NVARCHAR(50) = NULL,
    @PairedAppWithdrawalId INT = NULL,
    @QuotaOwnerUserId      INT,
    @SaveEmpId             INT,
    @IssuerUserId          INT,
    @IssuerActorUserId     INT = NULL,
    @ReceEmpId             INT,
    @ActorUsername         NVARCHAR(100),
    @MachineName           NVARCHAR(255) = NULL,
    @DocuDate              DATE,
    @Remark                NVARCHAR(250) = NULL,
    @LinesXml              XML,
    @Region                NVARCHAR(60) = NULL,
    @PeriodYear            INT = NULL,
    @OutReceiptId          INT OUTPUT,
    @OutDocuId             INT OUTPUT,
    @OutDocuNo             NVARCHAR(50) OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    SET ARITHABORT ON;
    SET ANSI_WARNINGS ON;
    SET ANSI_PADDING ON;
    SET CONCAT_NULL_YIELDS_NULL ON;
    SET NUMERIC_ROUNDABORT OFF;

    SET @OutReceiptId = NULL;
    SET @OutDocuId = NULL;
    SET @OutDocuNo = NULL;

    IF wf.fn_IsNativeDocumentTarget() <> 1
    BEGIN
        RAISERROR('NATIVE_IC_703_TARGET_DISABLED', 16, 1);
        RETURN;
    END;

    IF @@TRANCOUNT < 1 OR XACT_STATE() <> 1
    BEGIN
        RAISERROR('NATIVE_IC_703_TX_REQUIRED', 16, 1);
        RETURN;
    END;

    IF @SourceKind NOT IN ('STANDALONE', 'SO_LINKED')
    BEGIN
        RAISERROR('NATIVE_IC_703_SOURCE_KIND_INVALID', 16, 1);
        RETURN;
    END;

    -- Idempotency guard inside the transaction
    DECLARE @ExistingId INT, @ExistingFp VARCHAR(64), @ExistingDocuId INT, @ExistingDocuNo NVARCHAR(50);
    SELECT @ExistingId = Id, @ExistingFp = Fingerprint, @ExistingDocuId = DocuId, @ExistingDocuNo = DocuNo
    FROM wf.GiveawayNativeIcReceipt WITH (UPDLOCK, HOLDLOCK)
    WHERE RequestId = @RequestId;

    IF @ExistingId IS NOT NULL
    BEGIN
        IF @ExistingFp <> @Fingerprint
        BEGIN
            RAISERROR('NATIVE_IC_703_REQUEST_CONFLICT', 16, 1);
            RETURN;
        END;
        SET @OutReceiptId = @ExistingId;
        SET @OutDocuId = @ExistingDocuId;
        SET @OutDocuNo = @ExistingDocuNo;
        RETURN;
    END;

    -- Pre-validate EVERY header FK BEFORE inserting (avoids tI_ICStockHD sp_addmessage trap)
    IF NOT EXISTS (SELECT 1 FROM dbo.EMBrch WITH (NOLOCK) WHERE BrchID = 1)
    BEGIN
        RAISERROR('NATIVE_IC_703_BRCH_MISSING', 16, 1);
        RETURN;
    END;
    IF NOT EXISTS (SELECT 1 FROM dbo.EMEmp WITH (NOLOCK) WHERE EmpID = @SaveEmpId)
    BEGIN
        RAISERROR('NATIVE_IC_703_SAVE_EMP_MISSING', 16, 1);
        RETURN;
    END;
    IF NOT EXISTS (SELECT 1 FROM dbo.EMEmp WITH (NOLOCK) WHERE EmpID = @ReceEmpId)
    BEGIN
        RAISERROR('NATIVE_IC_703_RECE_EMP_MISSING', 16, 1);
        RETURN;
    END;
    IF NOT EXISTS (SELECT 1 FROM dbo.ICDocuTypeDT WITH (NOLOCK) WHERE DocuType = 703 AND DocuTypeCode = 6)
    BEGIN
        RAISERROR('NATIVE_IC_703_DOCUTYPE_MISSING', 16, 1);
        RETURN;
    END;
    IF NOT EXISTS (SELECT 1 FROM dbo.EMInve WITH (NOLOCK) WHERE InveID = 1000)
    BEGIN
        RAISERROR('NATIVE_IC_703_INVE_MISSING', 16, 1);
        RETURN;
    END;
    IF NOT EXISTS (SELECT 1 FROM dbo.EMLoca WITH (NOLOCK) WHERE LocaID = 1000)
    BEGIN
        RAISERROR('NATIVE_IC_703_LOCA_MISSING', 16, 1);
        RETURN;
    END;

    -- Parse XML lines into table variable
    DECLARE @Lines TABLE (
        ListNo      INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        GoodId      INT               NOT NULL,
        GoodCode    NVARCHAR(50)      NULL,
        GoodName    NVARCHAR(200)     NULL,
        GoodUnitId  INT               NULL,
        Qty         DECIMAL(12,2)     NOT NULL,
        Brand       NVARCHAR(50)      NULL,
        ItemName    NVARCHAR(100)     NULL
    );

    INSERT INTO @Lines (GoodId, Qty, Brand, ItemName)
    SELECT
        T.c.value('@goodId', 'INT'),
        T.c.value('@qty', 'DECIMAL(12,2)'),
        NULLIF(LTRIM(RTRIM(T.c.value('@brand', 'NVARCHAR(50)'))), N''),
        NULLIF(LTRIM(RTRIM(T.c.value('@itemName', 'NVARCHAR(100)'))), N'')
    FROM @LinesXml.nodes('/lines/line') AS T(c);

    IF NOT EXISTS (SELECT 1 FROM @Lines)
    BEGIN
        RAISERROR('NATIVE_IC_703_LINES_EMPTY', 16, 1);
        RETURN;
    END;

    IF EXISTS (SELECT 1 FROM @Lines WHERE Qty <= 0)
    BEGIN
        RAISERROR('NATIVE_IC_703_QTY_INVALID', 16, 1);
        RETURN;
    END;

    -- Enrich line metadata from dbo.EMGood and enforce GoodGroupID = 1005 ONLY
    UPDATE l
    SET l.GoodCode = RTRIM(g.GoodCode),
        l.GoodName = RTRIM(g.GoodName1),
        l.GoodUnitId = COALESCE(g.MainGoodUnitID, g.SaleGoodUnitID)
    FROM @Lines l
    JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = l.GoodId;

    IF EXISTS (
        SELECT 1 FROM @Lines l
        LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = l.GoodId
        WHERE g.GoodID IS NULL OR ISNULL(g.GoodGroupID, 0) <> 1005
    )
    BEGIN
        RAISERROR('NATIVE_IC_703_WRONG_GROUP', 16, 1);
        RETURN;
    END;

    IF EXISTS (
        SELECT 1 FROM @Lines l
        LEFT JOIN dbo.EMGoodUnit u WITH (NOLOCK) ON u.GoodUnitID = l.GoodUnitId
        WHERE l.GoodUnitId IS NULL OR u.GoodUnitID IS NULL
    )
    BEGIN
        RAISERROR('NATIVE_IC_703_UNIT_MISSING', 16, 1);
        RETURN;
    END;

    -- Allocate WinSpeed ICStockHD.DocuID via SMID block protocol
    EXEC wf.usp_AllocateWinspeedId @TableName = N'ICStockHD', @NewId = @OutDocuId OUTPUT;
    IF @OutDocuId IS NULL
    BEGIN
        RAISERROR('NATIVE_IC_703_DOCUID_ALLOC_FAILED', 16, 1);
        RETURN;
    END;

    -- Allocate running number SPyymm-NNN from dbo.EMRunBrch (RunCode='703', BrchID=1)
    DECLARE @Byy INT, @Prefix VARCHAR(10), @LastNo NVARCHAR(50);
    DECLARE @LastSeq INT, @MaxSeq INT, @NextSeq INT;
    SET @Byy = (YEAR(@DocuDate) + 543) % 100;
    SET @Prefix = 'SP'
        + RIGHT('00' + CONVERT(VARCHAR(2), @Byy), 2)
        + RIGHT('00' + CONVERT(VARCHAR(2), MONTH(@DocuDate)), 2)
        + '-';

    SELECT @LastNo = RTRIM(ISNULL(LastNo, N''))
    FROM dbo.EMRunBrch WITH (UPDLOCK, HOLDLOCK)
    WHERE RunCode = '703' AND BrchID = 1;

    SET @LastSeq = 0;
    IF LEFT(@LastNo, 7) = @Prefix
       AND LEN(@LastNo) >= 10
       AND SUBSTRING(@LastNo, 8, 10) NOT LIKE '%[^0-9]%'
    BEGIN
        SET @LastSeq = CONVERT(INT, SUBSTRING(@LastNo, 8, 10));
    END;

    SET @MaxSeq = 0;
    SELECT @MaxSeq = ISNULL(MAX(
        CASE
            WHEN LEN(RTRIM(DocuNo)) >= 10 AND SUBSTRING(RTRIM(DocuNo), 8, 10) NOT LIKE '%[^0-9]%'
            THEN CONVERT(INT, SUBSTRING(RTRIM(DocuNo), 8, 10))
            ELSE 0
        END
    ), 0)
    FROM dbo.ICStockHD WITH (UPDLOCK, HOLDLOCK)
    WHERE DocuType = 703 AND RTRIM(DocuNo) LIKE @Prefix + '%';

    SET @NextSeq = CASE WHEN @MaxSeq > @LastSeq THEN @MaxSeq ELSE @LastSeq END + 1;
    SET @OutDocuNo = @Prefix + CASE
        WHEN @NextSeq < 1000 THEN RIGHT('000' + CONVERT(VARCHAR(10), @NextSeq), 3)
        ELSE CONVERT(VARCHAR(10), @NextSeq)
    END;

    UPDATE dbo.EMRunBrch
    SET LastNo = @OutDocuNo
    WHERE RunCode = '703' AND BrchID = 1;

    DECLARE @SaveTimeStr VARCHAR(25);
    SET @SaveTimeStr = CONVERT(VARCHAR(19), DATEADD(HOUR, 7, GETUTCDATE()), 120);

    DECLARE @DocuDateDT DATETIME;
    SET @DocuDateDT = CONVERT(DATETIME, @DocuDate);

    -- Insert dbo.ICStockHD (exact WinSpeed Desktop 703/6 defaults per Phase 2 audit)
    INSERT INTO dbo.ICStockHD (
        DocuID, BrchID, DeptID, SaveEmpID, ReceEmpID, PermitEmpID, AuditEmpID,
        DocuType, DocuTypeCode, DocuDate, DocuNo,
        Remark1, Remark2,
        StockFlag, TransferFlag, RemaAmnt, ICFlag, GLFlag,
        DocuStatus, AppvFlag, CancelFlag, AddCostFlag,
        ResvAmnt1, ResvAmnt2, ResvAmnt3, ResvAmnt4,
        PostGL, JobFlag, JCFlag, AlertFlag
    )
    VALUES (
        @OutDocuId, 1, NULL, @SaveEmpId, @ReceEmpId, NULL, NULL,
        703, 6, @DocuDateDT, @OutDocuNo,
        NULLIF(LTRIM(RTRIM(@Remark)), N''), NULL,
        0, 'N', 0, 'N', 'N',
        'N', 'N', 'N', 'N',
        0, 0, 0, 0,
        'N', '1', 'N', 'N'
    );

    -- Insert dbo.ICStockDT (exact live WinSpeed 703/6 columns: GoodStockRate1=0, VatType='1'; no GoodDiscAmnt/CheckFlag)
    INSERT INTO dbo.ICStockDT (
        DocuID, ListNo, GoodID, DocuType, DocuTypeCode, GoodName,
        InveID, LocaID,
        GoodUnitID1, GoodUnitID2, GoodStockUnitID,
        GoodStockRate1, GoodStockRate2,
        GoodQty1, GoodRemaQty1, GoodQty2, GoodRemaQty2, GoodStockQty, GoodStockRemaQty,
        GoodPrice1, GoodPrice2, GoodAmnt, GoodCost,
        StockFlag, PostStock, VatType, VatRate,
        GoodFlag, CostFlag, FreeFlag, JobFlag, AppvFlag, AdjustFlag, ListFlag, JCFlag, AddCostSign,
        LotFlag, SerialFlag, ExpireFlag
    )
    SELECT
        @OutDocuId, l.ListNo, l.GoodId, 703, 6, l.GoodName,
        1000, 1000,
        NULL, l.GoodUnitId, l.GoodUnitId,
        0, 1,
        0, 0, l.Qty, l.Qty, l.Qty, l.Qty,
        0, 0, 0, 0,
        -1, 'N', '1', 0,
        'G', 'N', 'N', 'N', 'N', 'N', 'N', 'N', 0,
        'N', 'N', 'N'
    FROM @Lines l
    ORDER BY l.ListNo;

    -- Insert dbo.ICStockDetail (GoodStockRate1=1, VatType='3', RemaQty=-Qty, StockFlag=-1, CostFlag='Y')
    INSERT INTO dbo.ICStockDetail (
        BrchID, DeptID, GoodID, GoodUnitID1, GoodUnitID2, GoodStockUnitID,
        InveID, LocaID,
        DocuType, DocuTypeCode, DocuID, DocuNo, DocuDate, ListNo,
        GoodQty1, GoodQty2, GoodStockQty, GoodCompareQty,
        GoodStockRate1, GoodStockRate2,
        RemaQty, StockFlag,
        GoodPrice1, GoodPrice2, GoodAddCost, GoodAddFlag, GoodCost, GoodAmnt,
        LandedAmnt, GoodDiscAmnt, AdjustCost,
        VatType, VatRate, VatAmnt, ResvAmnt1, ResvAmnt2,
        JobFlag, FreeFlag, LotFlag, ExpireFlag, SerialFlag,
        AdjustFlag, PostFlag, CostFlag,
        MultiCurrFlag, MultiCurrRate, MultiCurrAmnt,
        AddCostSign, FromFlag, StockCalcFlag, savetime
    )
    SELECT
        1, NULL, l.GoodId, NULL, l.GoodUnitId, l.GoodUnitId,
        1000, 1000,
        703, 6, @OutDocuId, @OutDocuNo, @DocuDateDT, l.ListNo,
        0, l.Qty, l.Qty, 0,
        1, 1,
        -l.Qty, -1,
        0, 0, 0, 'N', 0, 0,
        0, 0, 0,
        '3', 0, 0, 0, 0,
        'N', 'N', 'N', 'N', 'N',
        'N', 'N', 'Y',
        'N', 0, 0,
        0, NULL, 'N', @SaveTimeStr
    FROM @Lines l
    ORDER BY l.ListNo;

    -- Insert dbo.SMAudit (audit_system=990, audit_screen=990000005, action='I')
    DECLARE @AuditId INT;
    EXEC wf.usp_AllocateWinspeedId @TableName = N'SMAudit', @NewId = @AuditId OUTPUT;

    INSERT INTO dbo.SMAudit (
        audit_id, audit_system, audit_screen, audit_datetime, audit_username,
        audit_action, audit_docuno, audit_docudate, audit_columnid, brchid,
        audit_computername, audit_query, audit_refid, Version
    )
    VALUES (
        @AuditId, 990, 990000005, GETDATE(), LEFT(N'wf:' + ISNULL(@ActorUsername, N'app'), 100),
        'I', @OutDocuNo, @DocuDateDT, @OutDocuId, 1,
        LEFT(ISNULL(@MachineName, N'wf-saleapp'), 255),
        LEFT(N'Issue Native Giveaway 703 (' + @SourceKind + N')' + CASE WHEN @WfRef IS NOT NULL THEN N' ref ' + @WfRef ELSE N'' END, 255),
        @AuditId, 'WF'
    );

    -- Insert wf.GiveawayNativeIcReceipt
    INSERT INTO wf.GiveawayNativeIcReceipt (
        RequestId, Fingerprint, DocuId, DocuNo, DocuDate,
        SourceKind, SoId, WfRef, PairedAppWithdrawalId, NativeWithdrawalId,
        QuotaOwnerUserId, QuotaOwnerEmpId,
        IssuerUserId, IssuerActorUserId, IssuerEmpId,
        Remark, Status
    )
    VALUES (
        @RequestId, @Fingerprint, @OutDocuId, @OutDocuNo, @DocuDate,
        @SourceKind, @SoId, @WfRef, @PairedAppWithdrawalId, NULL,
        @QuotaOwnerUserId, @SaveEmpId,
        @IssuerUserId, @IssuerActorUserId, @ReceEmpId,
        NULLIF(LTRIM(RTRIM(@Remark)), N''), 'ISSUED'
    );
    SET @OutReceiptId = CONVERT(INT, SCOPE_IDENTITY());

    -- Resolve quota owner EmpCode + Region
    DECLARE @OwnerEmpCode NVARCHAR(20), @EffRegion NVARCHAR(60), @EffYear INT;
    SELECT TOP 1 @OwnerEmpCode = RTRIM(EmpCode) FROM dbo.EMEmp WITH (NOLOCK) WHERE EmpID = @SaveEmpId;
    SET @EffRegion = COALESCE(NULLIF(LTRIM(RTRIM(@Region)), N''), N'ส่วนกลาง');
    SET @EffYear = ISNULL(@PeriodYear, YEAR(@DocuDate) + 543);

    -- Insert wf.GiveawayWithdrawal rows (Source='APP_NATIVE_IC')
    DECLARE @FirstNativeWdId INT, @RecStatus NVARCHAR(32);
    SET @RecStatus = CASE WHEN @PairedAppWithdrawalId IS NOT NULL THEN N'MATCHED_APP' ELSE N'NATIVE_ISSUED' END;

    DECLARE @WdIds TABLE (Id INT NOT NULL);
    INSERT INTO wf.GiveawayWithdrawal (
        SalesUserId, EmpId, EmpCode, Region, PeriodYear, IssueMonth, IssueDate,
        Brand, ItemName, GoodId, GoodCode, GoodName,
        Qty, SoId, Note, Source,
        WinSpeedDocuId, WinSpeedDocuNo, WinSpeedDocuType, WinSpeedListNo,
        ReconciledStatus, MatchedWithdrawalId, UpdatedAt
    )
    OUTPUT INSERTED.Id INTO @WdIds(Id)
    SELECT
        @QuotaOwnerUserId,
        CONVERT(NVARCHAR(20), @SaveEmpId),
        @OwnerEmpCode,
        @EffRegion,
        @EffYear,
        MONTH(@DocuDate),
        @DocuDate,
        ISNULL(l.Brand, N'ทั่วไป'),
        ISNULL(l.ItemName, LEFT(ISNULL(l.GoodName, N''), 100)),
        CONVERT(VARCHAR(50), l.GoodId),
        l.GoodCode,
        l.GoodName,
        l.Qty,
        @SoId,
        LEFT(ISNULL(NULLIF(LTRIM(RTRIM(@Remark)), N''), N'ออกใบเบิก 703 ' + @OutDocuNo + CASE WHEN @WfRef IS NOT NULL THEN N' (' + @WfRef + N')' ELSE N'' END), 300),
        'APP_NATIVE_IC',
        @OutDocuId,
        @OutDocuNo,
        703,
        l.ListNo,
        @RecStatus,
        @PairedAppWithdrawalId,
        GETUTCDATE()
    FROM @Lines l
    ORDER BY l.ListNo;

    SELECT @FirstNativeWdId = MIN(Id) FROM @WdIds;

    UPDATE wf.GiveawayNativeIcReceipt
    SET NativeWithdrawalId = @FirstNativeWdId
    WHERE Id = @OutReceiptId;

    -- Atomically settle paired SO APP row so zero double-deduction occurs
    IF @PairedAppWithdrawalId IS NOT NULL
    BEGIN
        UPDATE wf.GiveawayWithdrawal
        SET ReconciledStatus = N'SETTLED',
            MatchedWithdrawalId = @FirstNativeWdId,
            UpdatedAt = GETUTCDATE()
        WHERE Id = @PairedAppWithdrawalId
          AND Source = 'APP';
    END;

    -- Write wf.ChangeEvent
    INSERT INTO wf.ChangeEvent (
        EntityType, EntityId, Action, BeforeJson, AfterJson,
        ReasonCode, ReasonText, UserId, ActorUserId, CreatedAt
    )
    VALUES (
        'GIVEAWAY_NATIVE_IC_703',
        CONVERT(VARCHAR(100), @OutDocuId),
        'ISSUE',
        NULL,
        N'{"docuId":' + CONVERT(NVARCHAR(20), @OutDocuId)
            + N',"docuNo":"' + REPLACE(@OutDocuNo, N'"', N'')
            + N'","sourceKind":"' + CONVERT(NVARCHAR(20), @SourceKind)
            + N'","receiptId":' + CONVERT(NVARCHAR(20), @OutReceiptId)
            + N'}',
        'NATIVE_IC_703_ISSUE',
        LEFT(@Remark, 500),
        CONVERT(VARCHAR(50), @IssuerUserId),
        CONVERT(VARCHAR(50), ISNULL(@IssuerActorUserId, @IssuerUserId)),
        GETUTCDATE()
    );
END;
GO

-- 7. Create wf.usp_VoidNativeGiveaway703 (NO EXECUTE AS; exact WinSpeed hard-delete sequence)
IF OBJECT_ID('wf.usp_VoidNativeGiveaway703', 'P') IS NULL
    EXEC('CREATE PROCEDURE wf.usp_VoidNativeGiveaway703 AS RETURN 0');
GO
ALTER PROCEDURE wf.usp_VoidNativeGiveaway703
    @DocuId        INT,
    @UserId        INT,
    @ActorUserId   INT = NULL,
    @ActorUsername NVARCHAR(100),
    @MachineName   NVARCHAR(255) = NULL,
    @Reason        NVARCHAR(500),
    @OutDocuNo     NVARCHAR(50) OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    SET ARITHABORT ON;
    SET ANSI_WARNINGS ON;
    SET ANSI_PADDING ON;
    SET CONCAT_NULL_YIELDS_NULL ON;
    SET NUMERIC_ROUNDABORT OFF;

    SET @OutDocuNo = NULL;

    IF wf.fn_IsNativeDocumentTarget() <> 1
    BEGIN
        RAISERROR('NATIVE_IC_703_TARGET_DISABLED', 16, 1);
        RETURN;
    END;

    IF @@TRANCOUNT < 1 OR XACT_STATE() <> 1
    BEGIN
        RAISERROR('NATIVE_IC_703_TX_REQUIRED', 16, 1);
        RETURN;
    END;

    IF LTRIM(RTRIM(ISNULL(@Reason, N''))) = N''
    BEGIN
        RAISERROR('NATIVE_IC_703_VOID_REASON_REQUIRED', 16, 1);
        RETURN;
    END;

    DECLARE @ReceiptId INT, @Status VARCHAR(16), @DocuDate DATE, @PairedAppId INT;
    SELECT @ReceiptId = Id, @Status = Status, @OutDocuNo = DocuNo, @DocuDate = DocuDate, @PairedAppId = PairedAppWithdrawalId
    FROM wf.GiveawayNativeIcReceipt WITH (UPDLOCK, HOLDLOCK)
    WHERE DocuId = @DocuId;

    IF @ReceiptId IS NULL
    BEGIN
        RAISERROR('NATIVE_IC_703_NOT_FOUND', 16, 1);
        RETURN;
    END;

    IF @Status <> 'ISSUED'
    BEGIN
        RAISERROR('NATIVE_IC_703_ALREADY_VOIDED', 16, 1);
        RETURN;
    END;

    DECLARE @PostGL CHAR(1), @ICFlag CHAR(1), @GLFlag CHAR(1), @DocuStatus CHAR(1);
    SELECT @PostGL = ISNULL(PostGL, 'N'), @ICFlag = ISNULL(ICFlag, 'N'),
           @GLFlag = ISNULL(GLFlag, 'N'), @DocuStatus = ISNULL(DocuStatus, 'N')
    FROM dbo.ICStockHD WITH (UPDLOCK, HOLDLOCK)
    WHERE DocuID = @DocuId AND DocuType = 703;

    IF @PostGL IS NULL
    BEGIN
        RAISERROR('NATIVE_IC_703_DOC_MISSING_IN_WS', 16, 1);
        RETURN;
    END;

    IF @PostGL <> 'N' OR @ICFlag <> 'N' OR @GLFlag <> 'N' OR @DocuStatus <> 'N'
    BEGIN
        RAISERROR('NATIVE_IC_703_POSTED_CANNOT_VOID', 16, 1);
        RETURN;
    END;

    -- Exact WinSpeed Desktop hard-delete sequence:
    -- 1. Delete ICStockDetail first (tD_ICStockHD does NOT cascade to ICStockDetail)
    DELETE FROM dbo.ICStockDetail WHERE DocuID = @DocuId AND DocuType = 703;
    -- 2. Delete ICStockHD (cascades ICStockDT and ICHDRemark)
    DELETE FROM dbo.ICStockHD WHERE DocuID = @DocuId AND DocuType = 703;

    -- 3. Log deletion in dbo.SMAudit
    DECLARE @AuditId INT;
    EXEC wf.usp_AllocateWinspeedId @TableName = N'SMAudit', @NewId = @AuditId OUTPUT;

    INSERT INTO dbo.SMAudit (
        audit_id, audit_system, audit_screen, audit_datetime, audit_username,
        audit_action, audit_docuno, audit_docudate, audit_columnid, brchid,
        audit_computername, audit_query, audit_refid, Version
    )
    VALUES (
        @AuditId, 990, 990000005, GETDATE(), LEFT(N'wf:' + ISNULL(@ActorUsername, N'app'), 100),
        'D', @OutDocuNo, CONVERT(DATETIME, @DocuDate), @DocuId, 1,
        LEFT(ISNULL(@MachineName, N'wf-saleapp'), 255),
        LEFT(N'Void Native Giveaway 703: ' + @Reason, 255),
        @AuditId, 'WF'
    );

    -- 4. Update receipt & withdrawal statuses
    UPDATE wf.GiveawayNativeIcReceipt
    SET Status = 'VOIDED',
        VoidedAtUtc = GETUTCDATE(),
        VoidedByUserId = @UserId,
        VoidedActorUserId = @ActorUserId,
        VoidReason = @Reason
    WHERE Id = @ReceiptId;

    UPDATE wf.GiveawayWithdrawal
    SET ReconciledStatus = N'VOIDED_IN_APP',
        UpdatedAt = GETUTCDATE()
    WHERE Source = 'APP_NATIVE_IC'
      AND WinSpeedDocuId = @DocuId;

    -- If this 703 settled an SO APP withdrawal, un-settle it back to UNMATCHED so reservation remains intact
    IF @PairedAppId IS NOT NULL
    BEGIN
        UPDATE wf.GiveawayWithdrawal
        SET ReconciledStatus = N'UNMATCHED',
            MatchedWithdrawalId = NULL,
            UpdatedAt = GETUTCDATE()
        WHERE Id = @PairedAppId
          AND Source = 'APP'
          AND ReconciledStatus = N'SETTLED';
    END;

    -- 5. Audit wf.ChangeEvent
    INSERT INTO wf.ChangeEvent (
        EntityType, EntityId, Action, BeforeJson, AfterJson,
        ReasonCode, ReasonText, UserId, ActorUserId, CreatedAt
    )
    VALUES (
        'GIVEAWAY_NATIVE_IC_703',
        CONVERT(VARCHAR(100), @DocuId),
        'VOID',
        N'{"status":"ISSUED","docuNo":"' + REPLACE(@OutDocuNo, N'"', N'') + N'"}',
        N'{"status":"VOIDED","docuNo":"' + REPLACE(@OutDocuNo, N'"', N'') + N'"}',
        'NATIVE_IC_703_VOID',
        @Reason,
        CONVERT(VARCHAR(50), @UserId),
        CONVERT(VARCHAR(50), ISNULL(@ActorUserId, @UserId)),
        GETUTCDATE()
    );
END;
GO
