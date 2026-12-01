-- @transaction
-- Migration 304: Real-Time WinSpeed GL Sync Columns on wf.ProfitReportExpense
-- Adds ExpenseSource ('AUTO_GL' | 'MANUAL'), ExcludeRebateGl, and IncludeFinanceCostGl
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.ProfitReportExpense', 'U') IS NOT NULL
BEGIN
  IF COL_LENGTH('wf.ProfitReportExpense', 'ExpenseSource') IS NULL
  BEGIN
    ALTER TABLE wf.ProfitReportExpense
      ADD ExpenseSource VARCHAR(20) NOT NULL
        CONSTRAINT DF_ProfitReportExpense_ExpSrc DEFAULT ('AUTO_GL')
        CONSTRAINT CK_ProfitReportExpense_ExpSrc CHECK (ExpenseSource IN ('AUTO_GL', 'MANUAL'));
  END;

  IF COL_LENGTH('wf.ProfitReportExpense', 'ExcludeRebateGl') IS NULL
  BEGIN
    ALTER TABLE wf.ProfitReportExpense
      ADD ExcludeRebateGl BIT NOT NULL
        CONSTRAINT DF_ProfitReportExpense_ExclReb DEFAULT (1);
  END;

  IF COL_LENGTH('wf.ProfitReportExpense', 'IncludeFinanceCostGl') IS NULL
  BEGIN
    ALTER TABLE wf.ProfitReportExpense
      ADD IncludeFinanceCostGl BIT NOT NULL
        CONSTRAINT DF_ProfitReportExpense_InclFin DEFAULT (1);
  END;
END;
GO

IF OBJECT_ID('wf.ProfitReportExpense', 'U') IS NOT NULL
   AND COL_LENGTH('wf.ProfitReportExpense', 'ExpenseSource') IS NOT NULL
BEGIN
  UPDATE wf.ProfitReportExpense
  SET ExpenseSource = 'MANUAL'
  WHERE ExpenseSource = 'AUTO_GL'
    AND (SellingExpenseAmt <> 0 OR AdminExpenseAmt <> 0 OR OtherExpenseAmt <> 0);
END;
GO
