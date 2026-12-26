-- @transaction
-- ============================================================================
-- 326_rule_incident_triage_and_automation.sql
-- Rule Incident triage metadata, query index, and auto-AI draft-promote toggle:
--  1. Add nullable ResolutionCode & OriginSource columns to wf.RuleIncident.
--     Keep CK_RuleIncident_Status IN ('OPEN','ACK') intact.
--  2. Add non-filtered nonclustered index IX_RuleIncident_Status_Type_OccurredAt.
--  3. Seed wf.SystemSetting key AUTO_AI_ON_DRAFT_PROMOTE_ENABLED = 'true'.
--  4. Safe, idempotent metadata backfill (ONLY WHERE column IS NULL):
--     - ResolutionCode derived from AckNote prefix on ACK rows.
--     - OriginSource derived from wf.SalesOrderExt / wf.RebateBookingPriceSnapshot
--       / wf.NativeBookingOrigin for rows with SOID IS NOT NULL (guarded via
--       dynamic sp_executesql so minimal DBs such as dbwins_worldfert2 succeed).
-- SQL Server 2008 R2 compatible (compat level 80). Zero filtered indexes.
-- Zero dbo.* DDL/DML. Zero customer names, passwords, or real staff names.
-- ============================================================================
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ARITHABORT ON;
GO

-- 1. Extend wf.RuleIncident with nullable triage/origin metadata columns
IF OBJECT_ID('wf.RuleIncident', 'U') IS NOT NULL
   AND COL_LENGTH('wf.RuleIncident', 'ResolutionCode') IS NULL
BEGIN
    ALTER TABLE wf.RuleIncident ADD ResolutionCode VARCHAR(40) NULL;
END;
GO

IF OBJECT_ID('wf.RuleIncident', 'U') IS NOT NULL
   AND COL_LENGTH('wf.RuleIncident', 'OriginSource') IS NULL
BEGIN
    ALTER TABLE wf.RuleIncident ADD OriginSource VARCHAR(30) NULL;
END;
GO

-- 2. Non-filtered nonclustered index for triage filtering & weekly rollups
IF OBJECT_ID('wf.RuleIncident', 'U') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1 FROM sys.indexes
       WHERE name = 'IX_RuleIncident_Status_Type_OccurredAt'
         AND object_id = OBJECT_ID('wf.RuleIncident')
   )
BEGIN
    CREATE NONCLUSTERED INDEX IX_RuleIncident_Status_Type_OccurredAt
        ON wf.RuleIncident (Status, IncidentType, OccurredAt);
END;
GO

-- 3. Seed auto-AI draft-promotion setting in wf.SystemSetting
IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
BEGIN
    IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'AUTO_AI_ON_DRAFT_PROMOTE_ENABLED')
    BEGIN
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (
            N'AUTO_AI_ON_DRAFT_PROMOTE_ENABLED',
            N'true',
            N'ออกใบอนุมัติสั่งจอง (AI) อัตโนมัติเมื่อระบบเลื่อนสถานะร่างที่ผ่านเกณฑ์ราคาทุกบรรทัด',
            GETUTCDATE()
        );
    END;
END;
GO

-- 4. Idempotent metadata backfill: ResolutionCode (ACK rows only, WHERE ResolutionCode IS NULL)
-- Use exact LEFT() prefix comparisons so '[' is never treated as a LIKE wildcard.
IF OBJECT_ID('wf.RuleIncident', 'U') IS NOT NULL
   AND COL_LENGTH('wf.RuleIncident', 'ResolutionCode') IS NOT NULL
BEGIN
    UPDATE wf.RuleIncident
    SET ResolutionCode = CASE
        WHEN LEFT(LTRIM(ISNULL(AckNote, N'')), 16) = N'[FALSE_POSITIVE]' THEN 'FALSE_POSITIVE'
        WHEN LEFT(LTRIM(ISNULL(AckNote, N'')), 16) = N'[CUTOVER_LEGACY]' THEN 'CUTOVER_LEGACY'
        WHEN LEFT(LTRIM(ISNULL(AckNote, N'')), 13) = N'[AUTO-VERIFY]' THEN 'AUTO_VERIFIED_DOC_FLOW'
        WHEN LEFT(LTRIM(ISNULL(AckNote, N'')), 23) = N'[RESOLVED_BEFORE_WEIGH]' THEN 'RESOLVED_BEFORE_WEIGH'
        WHEN LEFT(LTRIM(ISNULL(AckNote, N'')), 26) = N'[AUTO_CONFIRMED_VIOLATION]' THEN 'AUTO_CONFIRMED_VIOLATION'
        WHEN LEFT(LTRIM(ISNULL(AckNote, N'')), 20) = N'[AUTO_RECORDED_STAT]' THEN 'AUTO_RECORDED_STAT'
        WHEN LEFT(LTRIM(ISNULL(AckNote, N'')), 15) = N'[CANCELLED_DOC]' THEN 'CANCELLED_DOC'
        WHEN LEFT(LTRIM(ISNULL(AckNote, N'')), 19) = N'[COMPLETED_HISTORY]' THEN 'COMPLETED_HISTORY'
        ELSE 'MANUAL_ACK'
    END
    WHERE Status = 'ACK'
      AND ResolutionCode IS NULL;
END;
GO

-- 5. Idempotent metadata backfill: OriginSource (SOID IS NOT NULL AND OriginSource IS NULL)
-- Dynamically guard optional tables/columns so DBs with 0 rows or older schemas (e.g. dbwins_worldfert2) run cleanly.
IF OBJECT_ID('wf.RuleIncident', 'U') IS NOT NULL
   AND COL_LENGTH('wf.RuleIncident', 'OriginSource') IS NOT NULL
   AND OBJECT_ID('wf.SalesOrderExt', 'U') IS NOT NULL
BEGIN
    IF EXISTS (SELECT 1 FROM wf.RuleIncident WHERE SOID IS NOT NULL AND OriginSource IS NULL)
    BEGIN
        DECLARE @PickupDueExpr NVARCHAR(200);
        DECLARE @DraftExpr NVARCHAR(200);
        DECLARE @NoSnapExpr NVARCHAR(300);
        DECLARE @NoOriginExpr NVARCHAR(300);
        DECLARE @Sql NVARCHAR(MAX);

        IF COL_LENGTH('wf.SalesOrderExt', 'PickupDueType') IS NOT NULL
            SET @PickupDueExpr = N'ext.PickupDueType = ''AUTO_WINSPEED''';
        ELSE
            SET @PickupDueExpr = N'1 = 0';

        IF COL_LENGTH('wf.SalesOrderExt', 'SourceDraftId') IS NOT NULL
            SET @DraftExpr = N'ext.SourceDraftId IS NOT NULL';
        ELSE
            SET @DraftExpr = N'1 = 0';

        IF OBJECT_ID('wf.RebateBookingPriceSnapshot', 'U') IS NOT NULL
            SET @NoSnapExpr = N'NOT EXISTS (SELECT 1 FROM wf.RebateBookingPriceSnapshot s WITH (NOLOCK) WHERE s.BookingSOID = i.SOID)';
        ELSE
            SET @NoSnapExpr = N'1 = 1';

        IF OBJECT_ID('wf.NativeBookingOrigin', 'U') IS NOT NULL
            SET @NoOriginExpr = N'NOT EXISTS (SELECT 1 FROM wf.NativeBookingOrigin n WITH (NOLOCK) WHERE n.SOID = i.SOID)';
        ELSE
            SET @NoOriginExpr = N'1 = 1';

        SET @Sql = N'
            UPDATE i
            SET i.OriginSource = CASE
                WHEN ext.SOID IS NULL THEN ''WINSPEED_DIRECT''
                WHEN (' + @PickupDueExpr + N')
                     OR ((' + @DraftExpr + N') AND ' + @NoSnapExpr + N' AND ' + @NoOriginExpr + N')
                    THEN ''SALE_APP_UNCONFIRMED_DRAFT''
                ELSE ''SALE_APP_CONFIRMED''
            END
            FROM wf.RuleIncident i
            LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK)
                ON ext.SOID = CONVERT(VARCHAR(50), i.SOID)
            WHERE i.SOID IS NOT NULL
              AND i.OriginSource IS NULL;';

        EXEC sp_executesql @Sql;
    END;
END;
GO
