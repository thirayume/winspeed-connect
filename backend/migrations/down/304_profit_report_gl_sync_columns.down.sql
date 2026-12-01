-- @transaction
-- Rollback Migration 304: Drop GL Sync Columns & Constraints on wf.ProfitReportExpense
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.ProfitReportExpense', 'U') IS NOT NULL
BEGIN
  IF EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_ProfitReportExpense_ExpSrc' AND parent_object_id = OBJECT_ID('wf.ProfitReportExpense'))
    ALTER TABLE wf.ProfitReportExpense DROP CONSTRAINT CK_ProfitReportExpense_ExpSrc;

  IF EXISTS (SELECT 1 FROM sys.default_constraints WHERE name = N'DF_ProfitReportExpense_ExpSrc' AND parent_object_id = OBJECT_ID('wf.ProfitReportExpense'))
    ALTER TABLE wf.ProfitReportExpense DROP CONSTRAINT DF_ProfitReportExpense_ExpSrc;

  IF EXISTS (SELECT 1 FROM sys.default_constraints WHERE name = N'DF_ProfitReportExpense_ExclReb' AND parent_object_id = OBJECT_ID('wf.ProfitReportExpense'))
    ALTER TABLE wf.ProfitReportExpense DROP CONSTRAINT DF_ProfitReportExpense_ExclReb;

  IF EXISTS (SELECT 1 FROM sys.default_constraints WHERE name = N'DF_ProfitReportExpense_InclFin' AND parent_object_id = OBJECT_ID('wf.ProfitReportExpense'))
    ALTER TABLE wf.ProfitReportExpense DROP CONSTRAINT DF_ProfitReportExpense_InclFin;

  IF COL_LENGTH('wf.ProfitReportExpense', 'ExpenseSource') IS NOT NULL
    ALTER TABLE wf.ProfitReportExpense DROP COLUMN ExpenseSource;

  IF COL_LENGTH('wf.ProfitReportExpense', 'ExcludeRebateGl') IS NOT NULL
    ALTER TABLE wf.ProfitReportExpense DROP COLUMN ExcludeRebateGl;

  IF COL_LENGTH('wf.ProfitReportExpense', 'IncludeFinanceCostGl') IS NOT NULL
    ALTER TABLE wf.ProfitReportExpense DROP COLUMN IncludeFinanceCostGl;
END;
GO
