-- @transaction
-- Migration 319:
-- Unified Sales Report & Position/Report Access Control:
-- 1. Create wf.PositionAccessPolicy and seed COSTLIST_ACCESS with default allowed org positions.
-- 2. Create wf.ReportAccessRule and seed costlist_sheet with AccessMode = COSTLIST_POLICY.
-- 3. Create wf.Migration319ReportCfgBackup and safely reorder persisted REPORT_CFG_* rows in
--    wf.SystemSetting (remove sales-target-comparison, place remain-delivery-as-of at order 0
--    and sales-performance at order 1, shift remaining reports cleanly to 2, 3, ...) with
--    lossless backup for rollback.
-- 4. Ensure wf.ReportTemplateAssignment has an active A4 Landscape template for sales-performance.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL/DML.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

-- 1. wf.PositionAccessPolicy
IF OBJECT_ID('wf.PositionAccessPolicy', 'U') IS NULL
BEGIN
    CREATE TABLE wf.PositionAccessPolicy (
        PolicyKey            VARCHAR(64)   NOT NULL CONSTRAINT PK_PositionAccessPolicy PRIMARY KEY,
        AllowedPositionsJson NVARCHAR(MAX) NOT NULL,
        UpdatedBy            INT           NULL,
        UpdatedAt            DATETIME2     NOT NULL CONSTRAINT DF_PositionAccessPolicy_UpdatedAt DEFAULT (GETUTCDATE())
    );
END;
GO

IF NOT EXISTS (SELECT 1 FROM wf.PositionAccessPolicy WHERE PolicyKey = 'COSTLIST_ACCESS')
BEGIN
    INSERT INTO wf.PositionAccessPolicy (PolicyKey, AllowedPositionsJson, UpdatedBy, UpdatedAt)
    VALUES ('COSTLIST_ACCESS', N'["EXEC-PUR","EXEC-SALE","MGR-ACC","ACC-COST-MAT"]', NULL, GETUTCDATE());
END;
GO

-- 2. wf.ReportAccessRule
IF OBJECT_ID('wf.ReportAccessRule', 'U') IS NULL
BEGIN
    CREATE TABLE wf.ReportAccessRule (
        ReportKey            NVARCHAR(64)  NOT NULL CONSTRAINT PK_ReportAccessRule PRIMARY KEY,
        AccessMode           VARCHAR(20)   NOT NULL CONSTRAINT DF_ReportAccessRule_Mode DEFAULT ('DEFAULT')
                             CONSTRAINT CK_ReportAccessRule_Mode CHECK (AccessMode IN ('DEFAULT', 'RESTRICTED', 'COSTLIST_POLICY')),
        AllowedRolesJson     NVARCHAR(MAX) NULL,
        AllowedPositionsJson NVARCHAR(MAX) NULL,
        UpdatedBy            INT           NULL,
        UpdatedAt            DATETIME2     NOT NULL CONSTRAINT DF_ReportAccessRule_UpdatedAt DEFAULT (GETUTCDATE())
    );
END;
GO

IF NOT EXISTS (SELECT 1 FROM wf.ReportAccessRule WHERE ReportKey = N'costlist_sheet')
BEGIN
    INSERT INTO wf.ReportAccessRule (ReportKey, AccessMode, AllowedRolesJson, AllowedPositionsJson, UpdatedBy, UpdatedAt)
    VALUES (N'costlist_sheet', 'COSTLIST_POLICY', NULL, NULL, NULL, GETUTCDATE());
END;
GO

-- 3. Backup & reorder persisted REPORT_CFG_* rows in wf.SystemSetting
IF OBJECT_ID('wf.Migration319ReportCfgBackup', 'U') IS NULL
BEGIN
    CREATE TABLE wf.Migration319ReportCfgBackup (
        SettingKey   NVARCHAR(50)  NOT NULL CONSTRAINT PK_Migration319ReportCfgBackup PRIMARY KEY,
        SettingValue NVARCHAR(500) NOT NULL,
        Description  NVARCHAR(500) NULL,
        BackedUpAt   DATETIME2     NOT NULL CONSTRAINT DF_Migration319ReportCfgBackup_BackedUpAt DEFAULT (GETUTCDATE())
    );
END;
GO

IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
   AND EXISTS (
       SELECT 1
       FROM wf.SystemSetting
       WHERE SettingKey LIKE N'REPORT_CFG_%'
         AND LEFT(SettingKey, 11) = N'REPORT_CFG_'
   )
   AND NOT EXISTS (SELECT 1 FROM wf.Migration319ReportCfgBackup)
BEGIN
    -- 3a. Lossless backup of all existing REPORT_CFG_% rows
    INSERT INTO wf.Migration319ReportCfgBackup (SettingKey, SettingValue, Description, BackedUpAt)
    SELECT SettingKey, SettingValue, Description, GETUTCDATE()
    FROM wf.SystemSetting
    WHERE SettingKey LIKE N'REPORT_CFG_%'
      AND LEFT(SettingKey, 11) = N'REPORT_CFG_';

    -- 3b. Remove retired sales-target-comparison config
    DELETE FROM wf.SystemSetting
    WHERE SettingKey = N'REPORT_CFG_sales-target-comparison';

    -- 3c. Ensure remain-delivery-as-of (order 0) and sales-performance (order 1) rows exist
    IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'REPORT_CFG_remain-delivery-as-of')
    BEGIN
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (
            N'REPORT_CFG_remain-delivery-as-of',
            N'{"order":0,"enabled":true,"isoStamp":null}',
            N'Report catalog config for remain-delivery-as-of',
            GETUTCDATE()
        );
    END;

    IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'REPORT_CFG_sales-performance')
    BEGIN
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (
            N'REPORT_CFG_sales-performance',
            N'{"order":1,"enabled":true,"isoStamp":null}',
            N'Report catalog config for sales-performance',
            GETUTCDATE()
        );
    END;

    -- 3d. Parse current "order" values safely (compat-80) and assign contiguous orders 0, 1, 2, 3, ...
    DECLARE @Work TABLE (
        SettingKey   NVARCHAR(50)  NOT NULL PRIMARY KEY,
        SettingValue NVARCHAR(500) NOT NULL,
        OrderKeyPos  INT           NOT NULL,
        EndRel       INT           NOT NULL,
        OldOrder     INT           NOT NULL,
        NewOrder     INT           NULL
    );

    INSERT INTO @Work (SettingKey, SettingValue, OrderKeyPos, EndRel, OldOrder, NewOrder)
    SELECT
        t.SettingKey,
        t.SettingValue,
        t.OrderKeyPos,
        t.EndRel,
        CASE
            WHEN t.OrderKeyPos > 0
             AND t.EndRel > 1
             AND t.RawToken <> N''
             AND t.RawToken NOT LIKE N'%[^0-9]%'
             AND LEN(t.RawToken) <= 9
                THEN CAST(t.RawToken AS INT)
            ELSE 999999
        END AS OldOrder,
        CASE
            WHEN t.SettingKey = N'REPORT_CFG_remain-delivery-as-of' THEN 0
            WHEN t.SettingKey = N'REPORT_CFG_sales-performance' THEN 1
            ELSE NULL
        END AS NewOrder
    FROM (
        SELECT
            p.SettingKey,
            p.SettingValue,
            p.OrderKeyPos,
            p.EndRel,
            LTRIM(RTRIM(SUBSTRING(p.AfterKey, 1, CASE WHEN p.EndRel > 1 THEN p.EndRel - 1 ELSE 0 END))) AS RawToken
        FROM (
            SELECT
                b.SettingKey,
                b.SettingValue,
                b.OrderKeyPos,
                b.AfterKey,
                CASE
                    WHEN b.OrderKeyPos > 0
                     AND CHARINDEX(N',', b.AfterKey) > 0
                     AND (CHARINDEX(N'}', b.AfterKey) = 0 OR CHARINDEX(N',', b.AfterKey) < CHARINDEX(N'}', b.AfterKey))
                        THEN CHARINDEX(N',', b.AfterKey)
                    WHEN b.OrderKeyPos > 0 AND CHARINDEX(N'}', b.AfterKey) > 0
                        THEN CHARINDEX(N'}', b.AfterKey)
                    ELSE 0
                END AS EndRel
            FROM (
                SELECT
                    s.SettingKey,
                    s.SettingValue,
                    CHARINDEX(N'"order":', s.SettingValue) AS OrderKeyPos,
                    CASE
                        WHEN CHARINDEX(N'"order":', s.SettingValue) > 0
                            THEN SUBSTRING(s.SettingValue, CHARINDEX(N'"order":', s.SettingValue) + 8, 500)
                        ELSE N''
                    END AS AfterKey
                FROM wf.SystemSetting s
                WHERE s.SettingKey LIKE N'REPORT_CFG_%'
                  AND LEFT(s.SettingKey, 11) = N'REPORT_CFG_'
            ) b
        ) p
    ) t;

    UPDATE w
    SET w.NewOrder = r.AssignedOrder
    FROM @Work w
    JOIN (
        SELECT
            SettingKey,
            ROW_NUMBER() OVER (ORDER BY OldOrder ASC, SettingKey ASC) + 1 AS AssignedOrder
        FROM @Work
        WHERE NewOrder IS NULL
    ) r ON r.SettingKey = w.SettingKey;

    -- 3e. Rewrite only the numeric "order" token in place, preserving enabled and isoStamp
    UPDATE s
    SET s.SettingValue = CASE
            WHEN w.OrderKeyPos > 0 AND w.EndRel > 0 THEN
                STUFF(
                    w.SettingValue,
                    w.OrderKeyPos + 8,
                    CASE WHEN w.EndRel > 0 THEN w.EndRel - 1 ELSE 0 END,
                    CAST(w.NewOrder AS NVARCHAR(20))
                )
            WHEN LTRIM(RTRIM(w.SettingValue)) = N'{}' THEN
                N'{"order":' + CAST(w.NewOrder AS NVARCHAR(20)) + N'}'
            WHEN LEFT(LTRIM(w.SettingValue), 1) = N'{'
             AND CHARINDEX(N'}', w.SettingValue) > CHARINDEX(N'{', w.SettingValue) THEN
                STUFF(
                    w.SettingValue,
                    CHARINDEX(N'{', w.SettingValue) + 1,
                    0,
                    N'"order":' + CAST(w.NewOrder AS NVARCHAR(20)) + N','
                )
            ELSE
                N'{"order":' + CAST(w.NewOrder AS NVARCHAR(20)) + N',"enabled":true,"isoStamp":null}'
        END,
        s.UpdatedAt = GETUTCDATE()
    FROM wf.SystemSetting s
    JOIN @Work w ON w.SettingKey = s.SettingKey;
END;
GO

-- 4. Ensure wf.ReportTemplateAssignment has an active A4 Landscape template for sales-performance
IF OBJECT_ID('wf.ReportTemplate', 'U') IS NOT NULL
   AND OBJECT_ID('wf.ReportTemplateAssignment', 'U') IS NOT NULL
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM wf.ReportTemplateAssignment
        WHERE ReportKey = 'sales-performance'
          AND IsActive = 1
    )
    BEGIN
        DECLARE @LandscapeTplId INT;
        SET @LandscapeTplId = NULL;

        -- Prefer active landscape template already assigned to remain-delivery-as-of or sales-target-comparison
        SELECT TOP 1 @LandscapeTplId = a.TemplateId
        FROM wf.ReportTemplateAssignment a
        JOIN wf.ReportTemplate t ON t.TemplateId = a.TemplateId
        WHERE a.ReportKey IN ('remain-delivery-as-of', 'sales-target-comparison')
          AND a.IsActive = 1
          AND t.IsActive = 1
          AND LOWER(LTRIM(RTRIM(t.Orientation))) = 'landscape'
        ORDER BY
            CASE WHEN LOWER(LTRIM(RTRIM(t.PaperSize))) = 'a4' THEN 0 ELSE 1 END,
            CASE WHEN a.ReportKey = 'remain-delivery-as-of' THEN 0 ELSE 1 END,
            a.AssignmentId ASC;

        -- Fallback to top active A4 landscape template
        IF @LandscapeTplId IS NULL
        BEGIN
            SELECT TOP 1 @LandscapeTplId = t.TemplateId
            FROM wf.ReportTemplate t
            WHERE t.IsActive = 1
              AND LOWER(LTRIM(RTRIM(t.Orientation))) = 'landscape'
            ORDER BY
                CASE WHEN LOWER(LTRIM(RTRIM(t.PaperSize))) = 'a4' THEN 0 ELSE 1 END,
                CASE WHEN t.TemplateCode = 'TPL_FINANCIAL_REBATE' THEN 0 ELSE 1 END,
                t.TemplateId ASC;
        END;

        IF @LandscapeTplId IS NOT NULL
        BEGIN
            IF EXISTS (SELECT 1 FROM wf.ReportTemplateAssignment WHERE ReportKey = 'sales-performance')
            BEGIN
                UPDATE wf.ReportTemplateAssignment
                SET TemplateId = @LandscapeTplId,
                    IsActive   = 1,
                    UpdatedBy  = 'MIGRATION_319_REACTIVATE',
                    UpdatedAt  = SYSUTCDATETIME()
                WHERE ReportKey = 'sales-performance'
                  AND IsActive = 0;
            END
            ELSE
            BEGIN
                INSERT INTO wf.ReportTemplateAssignment (ReportKey, TemplateId, IsActive, UpdatedBy)
                VALUES ('sales-performance', @LandscapeTplId, 1, 'MIGRATION_319');
            END;
        END;
    END;
END;
GO
