-- @transaction
-- Reusable templates for Budget Plan Section 2 (1.1 bag sets & 1.3 customer event sets).
-- SQL Server 2008 R2 compatible.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.BudgetPromoTemplate', 'U') IS NULL
BEGIN
  CREATE TABLE wf.BudgetPromoTemplate (
    TemplateId INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_wf_BudgetPromoTemplate PRIMARY KEY,
    TemplateType VARCHAR(20) NOT NULL,
    Name NVARCHAR(200) NOT NULL,
    Region NVARCHAR(100) NULL,
    ItemsJson NVARCHAR(MAX) NOT NULL,
    Note NVARCHAR(500) NULL,
    SortOrder INT NOT NULL CONSTRAINT DF_wf_BudgetPromoTemplate_SortOrder DEFAULT (0),
    IsActive BIT NOT NULL CONSTRAINT DF_wf_BudgetPromoTemplate_IsActive DEFAULT (1),
    CreatedBy INT NULL,
    UpdatedBy INT NULL,
    CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_wf_BudgetPromoTemplate_CreatedAt DEFAULT (GETUTCDATE()),
    UpdatedAt DATETIME2 NOT NULL CONSTRAINT DF_wf_BudgetPromoTemplate_UpdatedAt DEFAULT (GETUTCDATE())
  );
END;
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_wf_BudgetPromoTemplate_TypeActive'
    AND object_id = OBJECT_ID('wf.BudgetPromoTemplate')
)
BEGIN
  CREATE INDEX IX_wf_BudgetPromoTemplate_TypeActive
    ON wf.BudgetPromoTemplate (TemplateType, IsActive, SortOrder, TemplateId);
END;
GO
