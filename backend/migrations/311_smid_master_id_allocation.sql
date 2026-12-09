-- @transaction
-- ============================================================================
-- 311_smid_master_id_allocation.sql
--
-- Phase 2B: Align all master-data ID allocators with WinSpeed's dbo.SMID
-- 1000-ID block protocol and fix the substring matching bug in
-- wf.usp_AllocateWinspeedId:
--   1. Exact '/<table>' suffix matching (prevents 'emgood' matching
--      'emgoodgroup', 'emgoodunit', etc.).
--   2. MAX(table.ID) floor check so new blocks never land inside a range
--      already occupied by historical MAX+1 rows or unrecorded workstation IDs.
--   3. Update wf.sp_MasterCreatePrice, wf.sp_MasterSaveGoodGroup, and
--      wf.sp_MasterCreateGood to allocate IDs via wf.usp_AllocateWinspeedId.
--
-- SQL Server 2008 R2 (compat 80): no CREATE OR ALTER, THROW, TRY_CAST, CONCAT,
-- IIF, MERGE, DROP IF EXISTS, or compound operators. Only wf.* objects modified.
-- ============================================================================
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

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
    END;
    SET @IdColumn = CASE @Key
        WHEN N'sohd'         THEN N'SOID'
        WHEN N'smaudit'      THEN N'audit_id'
        WHEN N'wfcoupon'     THEN N'CouponID'
        WHEN N'soinvhd'      THEN N'SOInvID'
        WHEN N'emgood'       THEN N'GoodID'
        WHEN N'emgoodgroup'  THEN N'GoodGroupID'
        WHEN N'emsetpricehd' THEN N'SetPriceID'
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
END
GO

IF OBJECT_ID('wf.sp_MasterCreatePrice', 'P') IS NULL
    EXEC('CREATE PROCEDURE wf.sp_MasterCreatePrice AS RETURN 0');
GO
ALTER PROCEDURE wf.sp_MasterCreatePrice
    @GoodID        INT,
    @CustID        VARCHAR(20) = NULL,
    @GoodPriceNet  DECIMAL(18, 4),
    @BeginDate     DATE,
    @EndDate       DATE,
    @StartQty      DECIMAL(18, 4) = 1,
    @EndQty        DECIMAL(18, 4) = 999999,
    @NewSetPriceID INT OUTPUT,
    @DocuNo        VARCHAR(50) OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;
    IF @GoodID IS NULL OR NOT EXISTS (SELECT 1 FROM dbo.EMGood WITH (NOLOCK) WHERE GoodID = @GoodID)
    BEGIN
        RAISERROR('ไม่พบรหัสสินค้า %d', 16, 1, @GoodID);
        RETURN;
    END
    IF @GoodPriceNet IS NULL OR @GoodPriceNet <= 0
    BEGIN
        RAISERROR('ราคาต้องมากกว่า 0', 16, 1);
        RETURN;
    END
    IF @BeginDate IS NULL OR @EndDate IS NULL OR @BeginDate > @EndDate
    BEGIN
        RAISERROR('ต้องระบุวันเริ่มและวันสิ้นสุด และวันเริ่มต้องไม่เกินวันสิ้นสุด', 16, 1);
        RETURN;
    END

    BEGIN TRANSACTION;
    SET @NewSetPriceID = NULL;
    EXEC wf.usp_AllocateWinspeedId @TableName = N'EMSetPriceHD', @NewId = @NewSetPriceID OUTPUT;
    IF @NewSetPriceID IS NULL
    BEGIN
        IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
        RAISERROR('ไม่สามารถออกเลข SetPriceID จาก SMID ได้', 16, 1);
        RETURN;
    END

    DECLARE @Prefix VARCHAR(20), @Seq INT;
    SET @Prefix = 'WEB-' + CONVERT(VARCHAR(8), GETDATE(), 112) + '-';
    SELECT @Seq = ISNULL(MAX(CASE WHEN ISNUMERIC(RIGHT(DocuNo, 4)) = 1 THEN CONVERT(INT, RIGHT(DocuNo, 4)) ELSE 0 END), 0) + 1
    FROM dbo.EMSetPriceHD WITH (UPDLOCK, HOLDLOCK)
    WHERE DocuNo LIKE @Prefix + '%';
    SET @DocuNo = @Prefix + RIGHT('0000' + CONVERT(VARCHAR(4), @Seq), 4);

    INSERT INTO dbo.EMSetPriceHD (
        SetPriceID, DocuType, BrchID, DocuNo, DocuDate, BeginDate, EndDate, CustID,
        SetPriceFlag, CustFlag, GoodFlag, DocuFlag, PromotionFlag, GoldenTimeFlag, ChangedDate
    ) VALUES (
        @NewSetPriceID, 133, 1, @DocuNo, CAST(GETDATE() AS DATE), @BeginDate, @EndDate, @CustID,
        'Y', 'A', 'C', 'Y', 'N', 'N', GETDATE()
    );
    INSERT INTO dbo.EMSetPriceDT (
        SetPriceID, ListNo, ListID, GoodPriceNet, startgoodqty, endgoodqty, ListFlag, EditFlag
    ) VALUES (
        @NewSetPriceID, 1, @GoodID, @GoodPriceNet, ISNULL(@StartQty, 1), ISNULL(@EndQty, 999999), 'A', 'N'
    );
    COMMIT TRANSACTION;
END
GO

IF OBJECT_ID('wf.sp_MasterSaveGoodGroup', 'P') IS NULL
    EXEC('CREATE PROCEDURE wf.sp_MasterSaveGoodGroup AS RETURN 0');
GO
ALTER PROCEDURE wf.sp_MasterSaveGoodGroup
    @GoodGroupID      INT = NULL,
    @GoodGroupCode    VARCHAR(25),
    @GoodGroupName    NVARCHAR(255),
    @GoodGroupNameEng NVARCHAR(255) = NULL,
    @Remark           NVARCHAR(255) = NULL,
    @UserId           INT,
    @ActorUserId      INT,
    @SavedID          INT OUTPUT
AS
BEGIN
    SET NOCOUNT ON; SET ARITHABORT ON; SET ANSI_WARNINGS ON;
    IF @@TRANCOUNT < 1 OR XACT_STATE() <> 1
    BEGIN RAISERROR('MASTER_TRANSACTION_REQUIRED', 16, 1); RETURN; END;
    SET @GoodGroupCode = LTRIM(RTRIM(ISNULL(@GoodGroupCode, '')));
    SET @GoodGroupName = LTRIM(RTRIM(ISNULL(@GoodGroupName, N'')));
    IF @GoodGroupCode = '' OR @GoodGroupName = N''
    BEGIN RAISERROR('MASTER_GROUP_CODE_NAME_REQUIRED', 16, 1); RETURN; END;
    IF EXISTS (SELECT 1 FROM dbo.EMGoodGroup WITH (UPDLOCK, HOLDLOCK)
               WHERE LTRIM(RTRIM(GoodGroupCode)) = @GoodGroupCode AND (@GoodGroupID IS NULL OR GoodGroupID <> @GoodGroupID))
    BEGIN RAISERROR('MASTER_GROUP_CODE_DUPLICATE', 16, 1); RETURN; END;
    IF EXISTS (SELECT 1 FROM dbo.EMGoodGroup WITH (UPDLOCK, HOLDLOCK)
               WHERE LTRIM(RTRIM(GoodGroupName)) = @GoodGroupName AND (@GoodGroupID IS NULL OR GoodGroupID <> @GoodGroupID))
    BEGIN RAISERROR('MASTER_GROUP_NAME_DUPLICATE', 16, 1); RETURN; END;

    DECLARE @before NVARCHAR(1000);
    IF @GoodGroupID IS NULL
    BEGIN
        SET @SavedID = NULL;
        EXEC wf.usp_AllocateWinspeedId @TableName = N'EMGoodGroup', @NewId = @SavedID OUTPUT;
        IF @SavedID IS NULL BEGIN RAISERROR('MASTER_GROUP_ID_ALLOCATION_FAILED', 16, 1); RETURN; END;
        INSERT INTO dbo.EMGoodGroup (GoodGroupID, GoodGroupCode, GoodGroupName, GoodGroupNameEng, Remark)
        VALUES (@SavedID, @GoodGroupCode, @GoodGroupName, NULLIF(LTRIM(RTRIM(@GoodGroupNameEng)), N''), NULLIF(LTRIM(RTRIM(@Remark)), N''));
    END
    ELSE
    BEGIN
        SELECT @before = N'{"code":"' + REPLACE(RTRIM(GoodGroupCode), '"', '') + N'","name":"' + REPLACE(RTRIM(GoodGroupName), '"', '') + N'"}'
        FROM dbo.EMGoodGroup WITH (UPDLOCK, HOLDLOCK) WHERE GoodGroupID = @GoodGroupID;
        IF @before IS NULL BEGIN RAISERROR('MASTER_GROUP_NOT_FOUND', 16, 1); RETURN; END;
        UPDATE dbo.EMGoodGroup
        SET GoodGroupCode = @GoodGroupCode, GoodGroupName = @GoodGroupName,
            GoodGroupNameEng = NULLIF(LTRIM(RTRIM(@GoodGroupNameEng)), N''), Remark = NULLIF(LTRIM(RTRIM(@Remark)), N'')
        WHERE GoodGroupID = @GoodGroupID;
        SET @SavedID = @GoodGroupID;
    END;
    INSERT wf.ChangeEvent (EntityType, EntityId, Action, BeforeJson, AfterJson, ReasonCode, UserId, ActorUserId)
    VALUES ('WINSPEED_GOOD_GROUP', CONVERT(VARCHAR(20), @SavedID), CASE WHEN @before IS NULL THEN 'CREATE' ELSE 'UPDATE' END, @before,
            N'{"code":"' + REPLACE(@GoodGroupCode, '"', '') + N'","name":"' + REPLACE(@GoodGroupName, '"', '') + N'"}',
            'MASTER_DATA', CONVERT(VARCHAR(20), @UserId), CONVERT(VARCHAR(20), @ActorUserId));
END
GO

IF OBJECT_ID('wf.sp_MasterCreateGood', 'P') IS NULL
    EXEC('CREATE PROCEDURE wf.sp_MasterCreateGood AS RETURN 0');
GO
ALTER PROCEDURE wf.sp_MasterCreateGood
    @GoodCode       VARCHAR(50),
    @GoodName       NVARCHAR(255),
    @GoodGroupID    INT,
    @MainGoodUnitID INT = NULL,
    @TemplateGoodID INT = NULL,
    @GoodWeight     MONEY = NULL,
    @UserId         INT,
    @ActorUserId    INT,
    @NewGoodID      INT OUTPUT
AS
BEGIN
    SET NOCOUNT ON; SET ARITHABORT ON; SET ANSI_WARNINGS ON;
    IF @@TRANCOUNT < 1 OR XACT_STATE() <> 1
    BEGIN RAISERROR('MASTER_TRANSACTION_REQUIRED', 16, 1); RETURN; END;
    SET @GoodCode = LTRIM(RTRIM(ISNULL(@GoodCode, '')));
    SET @GoodName = LTRIM(RTRIM(ISNULL(@GoodName, N'')));
    IF @GoodCode = '' OR @GoodName = N''
    BEGIN RAISERROR('MASTER_GOOD_CODE_NAME_REQUIRED', 16, 1); RETURN; END;
    IF NOT EXISTS (SELECT 1 FROM dbo.EMGoodGroup WHERE GoodGroupID = @GoodGroupID)
    BEGIN RAISERROR('MASTER_GROUP_NOT_FOUND', 16, 1); RETURN; END;
    IF EXISTS (SELECT 1 FROM dbo.EMGood WITH (UPDLOCK, HOLDLOCK) WHERE LTRIM(RTRIM(GoodCode)) = @GoodCode)
    BEGIN RAISERROR('MASTER_GOOD_CODE_DUPLICATE', 16, 1); RETURN; END;
    IF EXISTS (SELECT 1 FROM dbo.EMGood WITH (UPDLOCK, HOLDLOCK)
               WHERE GoodGroupID = @GoodGroupID AND ISNULL(Inactive, 'A') = 'A' AND LTRIM(RTRIM(GoodName1)) = @GoodName)
    BEGIN RAISERROR('MASTER_GOOD_NAME_DUPLICATE', 16, 1); RETURN; END;

    IF @TemplateGoodID IS NULL
        SELECT @TemplateGoodID = MAX(GoodID) FROM dbo.EMGood WHERE GoodGroupID = @GoodGroupID AND ISNULL(Inactive, 'A') = 'A';
    IF @TemplateGoodID IS NULL OR NOT EXISTS (SELECT 1 FROM dbo.EMGood WHERE GoodID = @TemplateGoodID)
    BEGIN RAISERROR('MASTER_GOOD_TEMPLATE_REQUIRED', 16, 1); RETURN; END;

    DECLARE @templateUnit INT;
    SELECT @templateUnit = MainGoodUnitID FROM dbo.EMGood WHERE GoodID = @TemplateGoodID;
    SET @MainGoodUnitID = ISNULL(@MainGoodUnitID, @templateUnit);
    IF @MainGoodUnitID IS NULL OR NOT EXISTS (SELECT 1 FROM dbo.EMGoodUnit WHERE GoodUnitID = @MainGoodUnitID)
    BEGIN RAISERROR('MASTER_GOOD_UNIT_NOT_FOUND', 16, 1); RETURN; END;

    SET @NewGoodID = NULL;
    EXEC wf.usp_AllocateWinspeedId @TableName = N'EMGood', @NewId = @NewGoodID OUTPUT;
    IF @NewGoodID IS NULL BEGIN RAISERROR('MASTER_GOOD_ID_ALLOCATION_FAILED', 16, 1); RETURN; END;

    SELECT * INTO #good FROM dbo.EMGood WHERE GoodID = @TemplateGoodID;
    UPDATE #good SET
        GoodID = @NewGoodID, GoodCode = @GoodCode, GoodName1 = @GoodName,
        GoodName2 = NULL, GoodNameEng1 = NULL, GoodNameEng2 = NULL, GoodBillName = NULL, GoodMarketName = NULL,
        GoodGroupID = @GoodGroupID,
        MainGoodUnitID = @MainGoodUnitID,
        SaleGoodUnitID = CASE WHEN SaleGoodUnitID IS NULL THEN NULL ELSE @MainGoodUnitID END,
        BuyGoodUnitID  = CASE WHEN BuyGoodUnitID  IS NULL THEN NULL ELSE @MainGoodUnitID END,
        SubGoodUnitID  = NULL, GoodUnitID1 = NULL, GoodUnitID2 = NULL, GoodCompareUnitID = NULL,
        GoodWeight = ISNULL(@GoodWeight, GoodWeight),
        RemaQty = 0, RemaCost = 0, RemaAmnt = 0, StockQty = 0, BackReceQty = 0, BackSendQty = 0, MarkQty = 0,
        SerialRunningNo = NULL, GoodSegCode = NULL,
        Inactive = 'A', InactiveDate = NULL;
    INSERT INTO dbo.EMGood SELECT * FROM #good;
    DROP TABLE #good;

    INSERT INTO dbo.EMGoodMultiUnit (GoodUnitID, GoodID, GoodUnitRate, SaleUnitFlag, MainUnitFlag, BuyUnitFlag)
    SELECT @MainGoodUnitID, @NewGoodID, 1, ISNULL(MAX(m.SaleUnitFlag), 'N'), 'Y', ISNULL(MAX(m.BuyUnitFlag), 'N')
    FROM dbo.EMGoodMultiUnit m
    WHERE m.GoodID = @TemplateGoodID AND m.MainUnitFlag = 'Y';

    INSERT wf.ChangeEvent (EntityType, EntityId, Action, AfterJson, ReasonCode, ReasonText, UserId, ActorUserId)
    VALUES ('WINSPEED_GOOD', CONVERT(VARCHAR(20), @NewGoodID), 'CREATE',
            N'{"code":"' + REPLACE(@GoodCode, '"', '') + N'","name":"' + REPLACE(@GoodName, '"', '') + N'","group":' + CONVERT(NVARCHAR(20), @GoodGroupID)
              + N',"unit":' + CONVERT(NVARCHAR(20), @MainGoodUnitID) + N',"template":' + CONVERT(NVARCHAR(20), @TemplateGoodID) + N'}',
            'MASTER_DATA', NULL, CONVERT(VARCHAR(20), @UserId), CONVERT(VARCHAR(20), @ActorUserId));
END
GO
