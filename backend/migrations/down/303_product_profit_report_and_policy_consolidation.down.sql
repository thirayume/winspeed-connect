-- @transaction
-- Rollback Migration 303
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.RolePermissionGrant303', 'U') IS NOT NULL
BEGIN
  IF OBJECT_ID('wf.RolePermission', 'U') IS NOT NULL
    DELETE p FROM wf.RolePermission p
    JOIN wf.RolePermissionGrant303 g ON g.RoleCode = p.RoleCode AND g.PermissionCode = p.PermissionCode;
  DROP TABLE wf.RolePermissionGrant303;
END;
GO

IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
  DELETE FROM wf.SystemSetting WHERE SettingKey = 'REPORT_CFG_product-profit-analysis';
GO

IF OBJECT_ID('wf.ReportTemplateAssignment', 'U') IS NOT NULL
  DELETE FROM wf.ReportTemplateAssignment WHERE ReportKey = 'product-profit-analysis' AND UpdatedBy = 'SYSTEM';
GO

IF OBJECT_ID('wf.ReportTemplate', 'U') IS NOT NULL AND OBJECT_ID('wf.ReportTemplateAssignment', 'U') IS NOT NULL
BEGIN
  DELETE FROM wf.ReportTemplate
  WHERE TemplateCode = 'TPL_PROFIT_ANALYSIS'
    AND NOT EXISTS (SELECT 1 FROM wf.ReportTemplateAssignment a JOIN wf.ReportTemplate t ON t.TemplateId = a.TemplateId WHERE t.TemplateCode = 'TPL_PROFIT_ANALYSIS');
END;
GO

IF OBJECT_ID('wf.ProfitReportExpense', 'U') IS NOT NULL
  DROP TABLE wf.ProfitReportExpense;
GO
