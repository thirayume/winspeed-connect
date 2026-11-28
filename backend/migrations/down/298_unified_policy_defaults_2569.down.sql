-- @transaction
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

-- Policy data updates are non-structural; down script restores prior numeric policy bounds if needed.
UPDATE wf.SystemSetting SET SettingValue = N'90', UpdatedAt = GETUTCDATE() WHERE SettingKey = 'CREDIT_AGING_MAX_DAYS' AND SettingValue = N'120';
GO
