-- @transaction
-- ============================================================================
-- 328_native_giveaway_ic_703_writer.down.sql
-- Cleanly reverts Migration 328. Refuses rollback if any receipt rows exist
-- or any APP_NATIVE_IC withdrawal rows exist.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL/DML.
-- ============================================================================
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ARITHABORT ON;
GO

IF OBJECT_ID('wf.GiveawayNativeIcReceipt', 'U') IS NOT NULL
BEGIN
    IF EXISTS (SELECT 1 FROM wf.GiveawayNativeIcReceipt)
        RAISERROR('CANNOT_ROLLBACK_328_RECEIPTS_EXIST', 16, 1);
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
BEGIN
    IF EXISTS (SELECT 1 FROM wf.GiveawayWithdrawal WHERE Source = 'APP_NATIVE_IC')
        RAISERROR('CANNOT_ROLLBACK_328_NATIVE_WITHDRAWALS_EXIST', 16, 1);
END;
GO

-- 1. Drop writer procs
IF OBJECT_ID('wf.usp_VoidNativeGiveaway703', 'P') IS NOT NULL
    DROP PROCEDURE wf.usp_VoidNativeGiveaway703;
GO

IF OBJECT_ID('wf.usp_IssueNativeGiveaway703', 'P') IS NOT NULL
    DROP PROCEDURE wf.usp_IssueNativeGiveaway703;
GO

-- 2. Drop receipt table
IF OBJECT_ID('wf.GiveawayNativeIcReceipt', 'U') IS NOT NULL
    DROP TABLE wf.GiveawayNativeIcReceipt;
GO

-- 3. Remove permission grant
IF OBJECT_ID('wf.RolePermission', 'U') IS NOT NULL
    DELETE FROM wf.RolePermission WHERE PermissionCode = 'giveaway.issue-native-703';
GO

-- 4. Revert wf.v_GiveawayBudgetStatus to Migration 327 definition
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
    AND ISNULL(w.ReconciledStatus, N'''') NOT IN (N''SETTLED'', N''CANCELLED_IN_WS'', N''DELETED_IN_WS'')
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

-- 5. Revert chk_GWd_Source to Migration 325 definition
IF EXISTS (
    SELECT 1 FROM sys.check_constraints
    WHERE name = 'chk_GWd_Source'
      AND parent_object_id = OBJECT_ID('wf.GiveawayWithdrawal')
)
    ALTER TABLE wf.GiveawayWithdrawal DROP CONSTRAINT chk_GWd_Source;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal
        ADD CONSTRAINT chk_GWd_Source CHECK (Source IN ('APP', 'IMPORT', 'WINSPEED_IC'));
GO

-- 6. Revert wf.usp_AllocateWinspeedId to Migration 311 whitelist (without ICStockHD)
IF OBJECT_ID('wf.usp_AllocateWinspeedId', 'P') IS NOT NULL
BEGIN
    EXEC(N'ALTER PROCEDURE wf.usp_AllocateWinspeedId
    @TableName SYSNAME,
    @NewId     INT OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    SET @NewId = NULL;
    DECLARE @Key SYSNAME;
    SET @Key = LOWER(LTRIM(RTRIM(ISNULL(@TableName, N''''))));
    DECLARE @CanonicalTable SYSNAME, @IdColumn SYSNAME;
    SET @CanonicalTable = CASE @Key
        WHEN N''sohd''         THEN N''SOHD''
        WHEN N''smaudit''      THEN N''SMAudit''
        WHEN N''wfcoupon''     THEN N''WFCoupon''
        WHEN N''soinvhd''      THEN N''SOInvHD''
        WHEN N''emgood''       THEN N''EMGood''
        WHEN N''emgoodgroup''  THEN N''EMGoodGroup''
        WHEN N''emsetpricehd'' THEN N''EMSetPriceHD''
    END;
    SET @IdColumn = CASE @Key
        WHEN N''sohd''         THEN N''SOID''
        WHEN N''smaudit''      THEN N''audit_id''
        WHEN N''wfcoupon''     THEN N''CouponID''
        WHEN N''soinvhd''      THEN N''SOInvID''
        WHEN N''emgood''       THEN N''GoodID''
        WHEN N''emgoodgroup''  THEN N''GoodGroupID''
        WHEN N''emsetpricehd'' THEN N''SetPriceID''
    END;
    IF @CanonicalTable IS NULL OR @IdColumn IS NULL
    BEGIN
        RAISERROR(''wf.usp_AllocateWinspeedId: ยังไม่รองรับตาราง %s'', 16, 1, @TableName);
        RETURN;
    END;
    DECLARE @Owner VARCHAR(255), @SuffixPattern VARCHAR(260), @BareName VARCHAR(255);
    SET @BareName = LOWER(@CanonicalTable);
    SET @Owner = ''wssale-app/backend/'' + @BareName;
    SET @SuffixPattern = ''%/'' + @BareName;
    DECLARE @Prefix INT, @MaxBook INT, @MaxData INT, @Next INT, @Guard INT, @Sql NVARCHAR(MAX);
    SET @Guard = 0;
    SELECT @Prefix = MAX(Prefix) FROM dbo.SMID WITH (UPDLOCK, HOLDLOCK) WHERE Name = @Owner AND Type = 1;
    WHILE @Guard < 20
    BEGIN
        SET @Guard = @Guard + 1;
        IF @Prefix IS NOT NULL AND (@Prefix % 1000 <> 0 OR @Prefix > 2147482000 OR EXISTS (
            SELECT 1 FROM dbo.SMID WITH (UPDLOCK, HOLDLOCK)
            WHERE Type = 1 AND Prefix = @Prefix AND (LOWER(Name) LIKE @SuffixPattern OR LOWER(Name) = @BareName) AND Name <> @Owner
        )) SET @Prefix = NULL;
        IF @Prefix IS NULL
        BEGIN
            SELECT @MaxBook = ISNULL(MAX(Prefix), 0) FROM dbo.SMID WITH (UPDLOCK, HOLDLOCK)
            WHERE Type = 1 AND (LOWER(Name) LIKE @SuffixPattern OR LOWER(Name) = @BareName);
            SET @MaxData = 0;
            SET @Sql = N''SELECT @maxOut = ISNULL(MAX('' + QUOTENAME(@IdColumn) + N''), 0) FROM dbo.'' + QUOTENAME(@CanonicalTable) + N'' WITH (UPDLOCK, HOLDLOCK);'';
            EXEC sp_executesql @Sql, N''@maxOut INT OUTPUT'', @maxOut = @MaxData OUTPUT;
            IF (@MaxData / 1000) * 1000 > @MaxBook SET @MaxBook = (@MaxData / 1000) * 1000;
            IF @MaxBook > 2147481000 BEGIN RAISERROR(''wf.usp_AllocateWinspeedId: บล็อกเลขของตาราง %s เต็มแล้ว'', 16, 1, @CanonicalTable); RETURN; END;
            SET @Prefix = @MaxBook + 1000;
            INSERT INTO dbo.SMID (Name, Prefix, Type) VALUES (@Owner, @Prefix, 1);
        END;
        SET @Next = NULL;
        SET @Sql = N''SELECT @out = ISNULL(MAX('' + QUOTENAME(@IdColumn) + N'') + 1, @p) FROM dbo.'' + QUOTENAME(@CanonicalTable) + N'' WITH (UPDLOCK, HOLDLOCK) WHERE '' + QUOTENAME(@IdColumn) + N'' >= @p AND '' + QUOTENAME(@IdColumn) + N'' < @p + 1000;'';
        EXEC sp_executesql @Sql, N''@p INT, @out INT OUTPUT'', @p = @Prefix, @out = @Next OUTPUT;
        IF @Next < @Prefix + 1000 BEGIN SET @NewId = @Next; RETURN; END;
        SET @Prefix = NULL;
    END;
    RAISERROR(''wf.usp_AllocateWinspeedId: ขอเลขให้ตาราง %s ไม่สำเร็จ'', 16, 1, @CanonicalTable);
END');
END;
GO
