-- @transaction
-- Rollback for 319_unified_sales_report_and_access_control.sql:
-- 1. Restore any backed-up REPORT_CFG_* rows from wf.Migration319ReportCfgBackup into wf.SystemSetting
--    (removing newly inserted remain-delivery-as-of / sales-performance if absent from backup,
--     and restoring sales-target-comparison and original order/values if present in backup).
-- 2. Revert Migration 319 sales-performance ReportTemplateAssignment if untouched by admin.
-- 3. Drop wf.Migration319ReportCfgBackup, wf.ReportAccessRule, and wf.PositionAccessPolicy.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL/DML.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

-- 1. Restore backed-up REPORT_CFG_* rows and drop backup table
IF OBJECT_ID('wf.Migration319ReportCfgBackup', 'U') IS NOT NULL
BEGIN
    IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
       AND EXISTS (SELECT 1 FROM wf.Migration319ReportCfgBackup)
    BEGIN
        -- Remove rows newly inserted by Migration 319 that were not in the pre-migration backup
        DELETE s
        FROM wf.SystemSetting s
        WHERE s.SettingKey IN (N'REPORT_CFG_remain-delivery-as-of', N'REPORT_CFG_sales-performance')
          AND NOT EXISTS (
              SELECT 1
              FROM wf.Migration319ReportCfgBackup b
              WHERE b.SettingKey = s.SettingKey
          );

        -- Restore original values for all backed-up rows still present in wf.SystemSetting
        UPDATE s
        SET s.SettingValue = b.SettingValue,
            s.Description  = b.Description,
            s.UpdatedAt    = GETUTCDATE()
        FROM wf.SystemSetting s
        JOIN wf.Migration319ReportCfgBackup b ON b.SettingKey = s.SettingKey;

        -- Re-insert any backed-up rows that were deleted (such as REPORT_CFG_sales-target-comparison)
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        SELECT b.SettingKey, b.SettingValue, b.Description, GETUTCDATE()
        FROM wf.Migration319ReportCfgBackup b
        WHERE NOT EXISTS (
            SELECT 1
            FROM wf.SystemSetting s
            WHERE s.SettingKey = b.SettingKey
        );
    END;

    DROP TABLE wf.Migration319ReportCfgBackup;
END;
GO

-- 2. Revert sales-performance template assignment only if still owned by Migration 319
IF OBJECT_ID('wf.ReportTemplateAssignment', 'U') IS NOT NULL
BEGIN
    DELETE FROM wf.ReportTemplateAssignment
    WHERE ReportKey = 'sales-performance'
      AND UpdatedBy = 'MIGRATION_319';

    UPDATE wf.ReportTemplateAssignment
    SET IsActive  = 0,
        UpdatedAt = SYSUTCDATETIME()
    WHERE ReportKey = 'sales-performance'
      AND UpdatedBy = 'MIGRATION_319_REACTIVATE';
END;
GO

-- 3. Drop wf.ReportAccessRule and wf.PositionAccessPolicy
IF OBJECT_ID('wf.ReportAccessRule', 'U') IS NOT NULL
    DROP TABLE wf.ReportAccessRule;
GO

IF OBJECT_ID('wf.PositionAccessPolicy', 'U') IS NOT NULL
    DROP TABLE wf.PositionAccessPolicy;
GO
