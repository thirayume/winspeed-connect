-- @transaction
-- ============================================================================
-- Rollback of 326_rule_incident_triage_and_automation.sql
-- Drops IX_RuleIncident_Status_Type_OccurredAt, removes OriginSource &
-- ResolutionCode columns from wf.RuleIncident, and deletes the seeded
-- AUTO_AI_ON_DRAFT_PROMOTE_ENABLED row from wf.SystemSetting.
-- Keeps CK_RuleIncident_Status IN ('OPEN','ACK') intact.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL/DML.
-- ============================================================================
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ARITHABORT ON;
GO

-- 1. Drop nonclustered index
IF OBJECT_ID('wf.RuleIncident', 'U') IS NOT NULL
   AND EXISTS (
       SELECT 1 FROM sys.indexes
       WHERE name = 'IX_RuleIncident_Status_Type_OccurredAt'
         AND object_id = OBJECT_ID('wf.RuleIncident')
   )
BEGIN
    DROP INDEX IX_RuleIncident_Status_Type_OccurredAt ON wf.RuleIncident;
END;
GO

-- 2. Drop added columns from wf.RuleIncident
IF OBJECT_ID('wf.RuleIncident', 'U') IS NOT NULL
   AND COL_LENGTH('wf.RuleIncident', 'OriginSource') IS NOT NULL
BEGIN
    ALTER TABLE wf.RuleIncident DROP COLUMN OriginSource;
END;
GO

IF OBJECT_ID('wf.RuleIncident', 'U') IS NOT NULL
   AND COL_LENGTH('wf.RuleIncident', 'ResolutionCode') IS NOT NULL
BEGIN
    ALTER TABLE wf.RuleIncident DROP COLUMN ResolutionCode;
END;
GO

-- 3. Remove seeded wf.SystemSetting row
IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
BEGIN
    DELETE FROM wf.SystemSetting
    WHERE SettingKey = N'AUTO_AI_ON_DRAFT_PROMOTE_ENABLED';
END;
GO
