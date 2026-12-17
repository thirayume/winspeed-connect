-- @transaction
-- Rollback for 320_device_audit_trail_and_shared_alerts.sql:
-- 1. Delete DEVICE_ALERT_LINE_PUSH_ENABLED from wf.SystemSetting if present.
-- 2. Drop IX_ApiAuditLog_Device_Time and DeviceId column from wf.ApiAuditLog if present.
-- 3. Drop wf.DeviceSecurityAlert, wf.UserDeviceBinding, and wf.ClientDevice if present.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL/DML.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

-- 1. Remove seeded system setting
IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
BEGIN
    DELETE FROM wf.SystemSetting
    WHERE SettingKey = N'DEVICE_ALERT_LINE_PUSH_ENABLED';
END;
GO

-- 2. Drop index and DeviceId column on wf.ApiAuditLog
IF OBJECT_ID('wf.ApiAuditLog', 'U') IS NOT NULL
   AND EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.ApiAuditLog')
         AND name = 'IX_ApiAuditLog_Device_Time'
   )
BEGIN
    DROP INDEX IX_ApiAuditLog_Device_Time ON wf.ApiAuditLog;
END;
GO

IF OBJECT_ID('wf.ApiAuditLog', 'U') IS NOT NULL
   AND COL_LENGTH('wf.ApiAuditLog', 'DeviceId') IS NOT NULL
BEGIN
    ALTER TABLE wf.ApiAuditLog DROP COLUMN DeviceId;
END;
GO

-- 3. Drop device audit tables in reverse order
IF OBJECT_ID('wf.DeviceSecurityAlert', 'U') IS NOT NULL
    DROP TABLE wf.DeviceSecurityAlert;
GO

IF OBJECT_ID('wf.UserDeviceBinding', 'U') IS NOT NULL
    DROP TABLE wf.UserDeviceBinding;
GO

IF OBJECT_ID('wf.ClientDevice', 'U') IS NOT NULL
    DROP TABLE wf.ClientDevice;
GO
