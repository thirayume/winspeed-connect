-- Migration 307: Add optional SoPrefix to wf.Quotation for account/bill type auto-fill & lock
IF COL_LENGTH('wf.Quotation', 'SoPrefix') IS NULL
BEGIN
  ALTER TABLE wf.Quotation ADD SoPrefix NVARCHAR(5) NULL;
END
GO
