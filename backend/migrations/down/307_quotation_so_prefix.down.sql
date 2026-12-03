-- Rollback Migration 307
IF COL_LENGTH('wf.Quotation', 'SoPrefix') IS NOT NULL
BEGIN
  ALTER TABLE wf.Quotation DROP COLUMN SoPrefix;
END
GO
