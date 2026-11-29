-- @transaction
-- Support PENDING_APPROVAL workflow on wf.PriceBook & wf.CostBook, track SubmittedBy/SubmittedAt,
-- and configure default position-based Pricing/Cost Maker (EXEC-SALE) and Approver (EXEC-PUR)
-- plus optional single assistant user IDs in wf.SystemSetting.
-- SQL Server 2008 R2 compatible. Zero real staff names hardcoded.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.PriceBook', 'U') IS NOT NULL
BEGIN
  DECLARE @ckName NVARCHAR(256);
  DECLARE @dropSql NVARCHAR(512);
  SELECT TOP 1 @ckName = cc.name
  FROM sys.check_constraints cc
  LEFT JOIN sys.columns c ON c.object_id = cc.parent_object_id AND c.column_id = cc.parent_column_id
  WHERE cc.parent_object_id = OBJECT_ID('wf.PriceBook')
    AND (c.name = N'Status' OR cc.name = N'chk_PriceBook_Status');

  WHILE @ckName IS NOT NULL
  BEGIN
    SET @dropSql = N'ALTER TABLE wf.PriceBook DROP CONSTRAINT ' + QUOTENAME(@ckName) + N';';
    EXEC sp_executesql @dropSql;
    SET @ckName = NULL;
    SELECT TOP 1 @ckName = cc.name
    FROM sys.check_constraints cc
    LEFT JOIN sys.columns c ON c.object_id = cc.parent_object_id AND c.column_id = cc.parent_column_id
    WHERE cc.parent_object_id = OBJECT_ID('wf.PriceBook')
      AND (c.name = N'Status' OR cc.name = N'chk_PriceBook_Status');
  END;

  IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE parent_object_id = OBJECT_ID('wf.PriceBook') AND name = N'chk_PriceBook_Status')
  BEGIN
    ALTER TABLE wf.PriceBook ADD CONSTRAINT chk_PriceBook_Status
      CHECK (Status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'ACTIVE', 'ARCHIVED'));
  END;

  IF COL_LENGTH('wf.PriceBook', 'SubmittedBy') IS NULL
    ALTER TABLE wf.PriceBook ADD SubmittedBy INT NULL;
  IF COL_LENGTH('wf.PriceBook', 'SubmittedAt') IS NULL
    ALTER TABLE wf.PriceBook ADD SubmittedAt DATETIME2 NULL;
END;
GO

IF OBJECT_ID('wf.CostBook', 'U') IS NOT NULL
BEGIN
  IF COL_LENGTH('wf.CostBook', 'SubmittedBy') IS NULL
    ALTER TABLE wf.CostBook ADD SubmittedBy INT NULL;
  IF COL_LENGTH('wf.CostBook', 'SubmittedAt') IS NULL
    ALTER TABLE wf.CostBook ADD SubmittedAt DATETIME2 NULL;
END;
GO

IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
BEGIN
  IF EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'PRICING_MAKER_POSITION')
    UPDATE wf.SystemSetting SET SettingValue = N'EXEC-SALE', UpdatedAt = GETUTCDATE() WHERE SettingKey = 'PRICING_MAKER_POSITION';
  ELSE
    INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description)
    VALUES ('PRICING_MAKER_POSITION', N'EXEC-SALE', N'รหัสตำแหน่งผังองค์กรผู้มีสิทธิ์จัดทำ/ส่งขออนุมัติ Pricelist และ Costlist (ค่าเริ่มต้น EXEC-SALE)');

  IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'PRICING_MAKER_ASSISTANT_USER_ID')
    INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description)
    VALUES ('PRICING_MAKER_ASSISTANT_USER_ID', N'', N'รหัสผู้ใช้งานผู้ช่วยผู้กำหนดราคา (เลือกได้ 1 คน, เว้นว่างถ้าไม่แต่งตั้ง)');

  IF EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'PRICING_APPROVER_POSITION')
    UPDATE wf.SystemSetting SET SettingValue = N'EXEC-PUR', UpdatedAt = GETUTCDATE() WHERE SettingKey = 'PRICING_APPROVER_POSITION';
  ELSE
    INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description)
    VALUES ('PRICING_APPROVER_POSITION', N'EXEC-PUR', N'รหัสตำแหน่งผังองค์กรผู้อนุมัติ/ประกาศใช้ Pricelist และ Costlist (ค่าเริ่มต้น EXEC-PUR)');

  IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = 'PRICING_APPROVER_ASSISTANT_USER_ID')
    INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description)
    VALUES ('PRICING_APPROVER_ASSISTANT_USER_ID', N'', N'รหัสผู้ใช้งานผู้ช่วยผู้อนุมัติราคา/ต้นทุน (เลือกได้ 1 คน, เว้นว่างถ้าไม่แต่งตั้ง)');
END;
GO
