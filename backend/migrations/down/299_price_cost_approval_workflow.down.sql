-- @transaction
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.PriceBook', 'U') IS NOT NULL
BEGIN
  UPDATE wf.PriceBook SET Status = 'DRAFT' WHERE Status = 'PENDING_APPROVAL';

  IF EXISTS (SELECT 1 FROM sys.check_constraints WHERE parent_object_id = OBJECT_ID('wf.PriceBook') AND name = N'chk_PriceBook_Status')
    ALTER TABLE wf.PriceBook DROP CONSTRAINT chk_PriceBook_Status;

  ALTER TABLE wf.PriceBook ADD CONSTRAINT chk_PriceBook_Status
    CHECK (Status IN ('DRAFT', 'APPROVED', 'ACTIVE', 'ARCHIVED'));

  IF COL_LENGTH('wf.PriceBook', 'SubmittedAt') IS NOT NULL
    ALTER TABLE wf.PriceBook DROP COLUMN SubmittedAt;
  IF COL_LENGTH('wf.PriceBook', 'SubmittedBy') IS NOT NULL
    ALTER TABLE wf.PriceBook DROP COLUMN SubmittedBy;
END;
GO

IF OBJECT_ID('wf.CostBook', 'U') IS NOT NULL
BEGIN
  UPDATE wf.CostBook SET Status = 'DRAFT' WHERE Status = 'PENDING_APPROVAL';

  IF COL_LENGTH('wf.CostBook', 'SubmittedAt') IS NOT NULL
    ALTER TABLE wf.CostBook DROP COLUMN SubmittedAt;
  IF COL_LENGTH('wf.CostBook', 'SubmittedBy') IS NOT NULL
    ALTER TABLE wf.CostBook DROP COLUMN SubmittedBy;
END;
GO

IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
BEGIN
  DELETE FROM wf.SystemSetting
  WHERE SettingKey IN (
    'PRICING_MAKER_POSITION',
    'PRICING_MAKER_ASSISTANT_USER_ID',
    'PRICING_APPROVER_POSITION',
    'PRICING_APPROVER_ASSISTANT_USER_ID'
  );
END;
GO
