-- @transaction
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.BudgetDisbursementItem', 'U') IS NOT NULL
BEGIN
  DROP TABLE wf.BudgetDisbursementItem;
END;
GO

IF OBJECT_ID('wf.BudgetDisbursement', 'U') IS NOT NULL
BEGIN
  DROP TABLE wf.BudgetDisbursement;
END;
GO
