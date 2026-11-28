-- @transaction
-- Widen wf.SystemSetting.SettingValue/Description to NVARCHAR(500), unify Go-Live / Data Window /
-- Legacy Doc cutoff to 2026-01-01 (01/01/2569), update CREDIT_AGING_MAX_DAYS = 120,
-- and apply approved Budget Plan Policy defaults.
-- SQL Server 2008 R2 compatible (compat level 80). Zero real staff names hardcoded (looks up wf.AppUser by Username).
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
BEGIN
  ALTER TABLE wf.SystemSetting ALTER COLUMN SettingValue NVARCHAR(500) NOT NULL;
  ALTER TABLE wf.SystemSetting ALTER COLUMN Description NVARCHAR(500) NULL;
END;
GO

IF EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'GLOBAL_DATA_START_DATE')
  UPDATE wf.SystemSetting SET SettingValue = N'2026-01-01', UpdatedAt = GETUTCDATE() WHERE SettingKey = 'GLOBAL_DATA_START_DATE';
ELSE
  INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description) VALUES ('GLOBAL_DATA_START_DATE', N'2026-01-01', N'Global data start date, Bangkok (Go-Live 01/01/2569)');

IF EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'COUPON_GOLIVE_CUTOFF_DATE')
  UPDATE wf.SystemSetting SET SettingValue = N'2026-01-01', UpdatedAt = GETUTCDATE() WHERE SettingKey = 'COUPON_GOLIVE_CUTOFF_DATE';
ELSE
  INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description) VALUES ('COUPON_GOLIVE_CUTOFF_DATE', N'2026-01-01', N'วันเริ่มใช้งานระบบ (YYYY-MM-DD) — ใบตัดตั๋วที่ลงวันที่ก่อนวันนี้จะไม่ถูกแสดงหรือจับคู่');

IF EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'LEGACY_DOC_CUTOFF_DATE')
  UPDATE wf.SystemSetting SET SettingValue = N'2026-01-01', UpdatedAt = GETUTCDATE() WHERE SettingKey = 'LEGACY_DOC_CUTOFF_DATE';
ELSE
  INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description) VALUES ('LEGACY_DOC_CUTOFF_DATE', N'2026-01-01', N'ซ่อนใบสั่งจองของ WinSpeed ที่ลงวันที่ก่อนวันนี้ออกจากกระดาน รายการบิล และรายงาน');

IF EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'CREDIT_AGING_MAX_DAYS')
  UPDATE wf.SystemSetting SET SettingValue = N'120', UpdatedAt = GETUTCDATE() WHERE SettingKey = 'CREDIT_AGING_MAX_DAYS';
ELSE
  INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description) VALUES ('CREDIT_AGING_MAX_DAYS', N'120', N'เกณฑ์ Aging สูงสุดตามนโยบายบริษัท (วัน)');

IF EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'BUDGET_INSPECTOR_MONTHLY_LIMIT')
  UPDATE wf.SystemSetting SET SettingValue = N'30000', UpdatedAt = GETUTCDATE() WHERE SettingKey = 'BUDGET_INSPECTOR_MONTHLY_LIMIT';
ELSE
  INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description) VALUES ('BUDGET_INSPECTOR_MONTHLY_LIMIT', N'30000', N'วงเงินลิมิตงานรับรองดูแลสารวัตรประจำเขตต่างๆ (บาท/เดือน)');

IF EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'BUDGET_LOCAL_POLICE_DEFAULT')
  UPDATE wf.SystemSetting SET SettingValue = N'10000', UpdatedAt = GETUTCDATE() WHERE SettingKey = 'BUDGET_LOCAL_POLICE_DEFAULT';
ELSE
  INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description) VALUES ('BUDGET_LOCAL_POLICE_DEFAULT', N'10000', N'ตัวเลขตั้งต้นเงินดูแลตำรวจในท้องที่ (**, บาท/ปี)');

IF EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'BUDGET_SIGNER_REQUESTER_POSITION')
  UPDATE wf.SystemSetting SET SettingValue = N'AMD-MKT', UpdatedAt = GETUTCDATE() WHERE SettingKey = 'BUDGET_SIGNER_REQUESTER_POSITION';
ELSE
  INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description) VALUES ('BUDGET_SIGNER_REQUESTER_POSITION', N'AMD-MKT', N'รหัสตำแหน่งผังองค์กรของ ผู้ขอพิจารณาอนุมัติ');

IF EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'BUDGET_SIGNER_APPROVER_POSITION')
  UPDATE wf.SystemSetting SET SettingValue = N'EXEC-SALE', UpdatedAt = GETUTCDATE() WHERE SettingKey = 'BUDGET_SIGNER_APPROVER_POSITION';
ELSE
  INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description) VALUES ('BUDGET_SIGNER_APPROVER_POSITION', N'EXEC-SALE', N'รหัสตำแหน่งผังองค์กรของ ผู้อนุมัติ');

IF EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'BUDGET_SIGNER_ACKNOWLEDGER_POSITION')
  UPDATE wf.SystemSetting SET SettingValue = N'EXEC', UpdatedAt = GETUTCDATE() WHERE SettingKey = 'BUDGET_SIGNER_ACKNOWLEDGER_POSITION';
ELSE
  INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description) VALUES ('BUDGET_SIGNER_ACKNOWLEDGER_POSITION', N'EXEC', N'รหัสตำแหน่งผังองค์กรของ ผู้รับทราบ');

IF EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'BUDGET_SIGNER_ACKNOWLEDGER_FALLBACK_POSITION')
  UPDATE wf.SystemSetting SET SettingValue = N'EXEC-FIN-HR', UpdatedAt = GETUTCDATE() WHERE SettingKey = 'BUDGET_SIGNER_ACKNOWLEDGER_FALLBACK_POSITION';
ELSE
  INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description) VALUES ('BUDGET_SIGNER_ACKNOWLEDGER_FALLBACK_POSITION', N'EXEC-FIN-HR', N'รหัสตำแหน่งสำรองลำดับถัดมาของ ผู้รับทราบ');
GO

-- Dynamically compose BUDGET_SECTION_SUPERVISORS_JSON from wf.AppUser display names (by Username code)
DECLARE @u19 NVARCHAR(150);
DECLARE @u21 NVARCHAR(150);
DECLARE @u08 NVARCHAR(150);
SET @u19 = NULL;
SET @u21 = NULL;
SET @u08 = NULL;

SELECT TOP 1 @u19 = RTRIM(DisplayName) FROM wf.AppUser WHERE Username = N'emp-00019' AND IsActive = 1;
SELECT TOP 1 @u21 = RTRIM(DisplayName) FROM wf.AppUser WHERE Username = N'emp-00021' AND IsActive = 1;
SELECT TOP 1 @u08 = RTRIM(DisplayName) FROM wf.AppUser WHERE Username = N'emp-00008' AND IsActive = 1;

IF (@u19 IS NOT NULL OR @u21 IS NOT NULL OR @u08 IS NOT NULL)
BEGIN
  DECLARE @coord NVARCHAR(310);
  IF (@u19 IS NOT NULL AND @u21 IS NOT NULL)
    SET @coord = @u19 + N' / ' + @u21;
  ELSE
    SET @coord = COALESCE(@u19, @u21, N'');

  DECLARE @esc19 NVARCHAR(200);
  DECLARE @esc21 NVARCHAR(200);
  DECLARE @esc08 NVARCHAR(200);
  DECLARE @escCoord NVARCHAR(350);
  DECLARE @supJson NVARCHAR(500);

  SET @esc19 = REPLACE(REPLACE(COALESCE(@u19, N''), N'\', N'\\'), N'"', N'\"');
  SET @esc21 = REPLACE(REPLACE(COALESCE(@u21, N''), N'\', N'\\'), N'"', N'\"');
  SET @esc08 = REPLACE(REPLACE(COALESCE(@u08, N''), N'\', N'\\'), N'"', N'\"');
  SET @escCoord = REPLACE(REPLACE(COALESCE(@coord, N''), N'\', N'\\'), N'"', N'\"');

  SET @supJson =
    N'{"central_media":"' + @esc19 +
    N'","inspector_coord":"' + @escCoord +
    N'","inspector_hospitality":"' + @esc21 +
    N'","local_police":"","calendar_newyear":"' + @esc08 +
    N'","factory_visit":"' + @esc08 +
    N'","urgent_entertain":"' + @esc08 + N'"}';

  IF EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'BUDGET_SECTION_SUPERVISORS_JSON')
    UPDATE wf.SystemSetting SET SettingValue = @supJson, UpdatedAt = GETUTCDATE() WHERE SettingKey = 'BUDGET_SECTION_SUPERVISORS_JSON';
  ELSE
    INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description)
    VALUES ('BUDGET_SECTION_SUPERVISORS_JSON', @supJson, N'รายชื่อผู้กำกับดูแลค่าเริ่มต้นของหมวดงบประมาณ 2–8 (JSON)');
END;
GO
