-- @transaction
IF OBJECT_ID('wf.BudgetPromoTemplate', 'U') IS NOT NULL
BEGIN
  DROP TABLE wf.BudgetPromoTemplate;
END;
GO
