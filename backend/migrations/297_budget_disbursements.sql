-- @transaction
-- Monthly Budget Control & PV Disbursements (Section 3 of Budget Plan).
-- SQL Server 2008 R2 compatible.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.BudgetDisbursement', 'U') IS NULL
BEGIN
  CREATE TABLE wf.BudgetDisbursement (
    DisbursementId INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_wf_BudgetDisbursement PRIMARY KEY,
    PlanId INT NOT NULL,
    DisburseMonth TINYINT NOT NULL,
    DisburseDate VARCHAR(10) NULL,
    PvNumber NVARCHAR(100) NULL,
    ScopeType VARCHAR(30) NOT NULL,
    SectionKey VARCHAR(60) NULL,
    Region NVARCHAR(100) NULL,
    Description NVARCHAR(300) NOT NULL,
    Remark NVARCHAR(500) NULL,
    TotalAmount DECIMAL(18,2) NOT NULL CONSTRAINT DF_wf_BudgetDisbursement_TotalAmount DEFAULT (0),
    IsVoided BIT NOT NULL CONSTRAINT DF_wf_BudgetDisbursement_IsVoided DEFAULT (0),
    CreatedBy INT NULL,
    CreatedActorId INT NULL,
    UpdatedBy INT NULL,
    VoidedBy INT NULL,
    VoidedAt DATETIME2 NULL,
    CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_wf_BudgetDisbursement_CreatedAt DEFAULT (GETUTCDATE()),
    UpdatedAt DATETIME2 NOT NULL CONSTRAINT DF_wf_BudgetDisbursement_UpdatedAt DEFAULT (GETUTCDATE()),
    CONSTRAINT FK_wf_BudgetDisbursement_Plan FOREIGN KEY (PlanId) REFERENCES wf.BudgetPlan(PlanId)
  );
END;
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_wf_BudgetDisbursement_PlanMonth'
    AND object_id = OBJECT_ID('wf.BudgetDisbursement')
)
BEGIN
  CREATE INDEX IX_wf_BudgetDisbursement_PlanMonth
    ON wf.BudgetDisbursement (PlanId, IsVoided, DisburseMonth, DisbursementId);
END;
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_wf_BudgetDisbursement_Pv'
    AND object_id = OBJECT_ID('wf.BudgetDisbursement')
)
BEGIN
  CREATE INDEX IX_wf_BudgetDisbursement_Pv
    ON wf.BudgetDisbursement (PlanId, PvNumber);
END;
GO

IF OBJECT_ID('wf.BudgetDisbursementItem', 'U') IS NULL
BEGIN
  CREATE TABLE wf.BudgetDisbursementItem (
    ItemId INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_wf_BudgetDisbursementItem PRIMARY KEY,
    DisbursementId INT NOT NULL,
    SortOrder INT NOT NULL CONSTRAINT DF_wf_BudgetDisbursementItem_SortOrder DEFAULT (0),
    TargetKey NVARCHAR(120) NOT NULL,
    TargetLabel NVARCHAR(200) NOT NULL,
    Region NVARCHAR(100) NULL,
    CustId INT NULL,
    CustCode NVARCHAR(50) NULL,
    GoodId INT NULL,
    Quantity DECIMAL(18,4) NULL,
    Amount DECIMAL(18,2) NOT NULL,
    Note NVARCHAR(300) NULL,
    CONSTRAINT FK_wf_BudgetDisbursementItem_Header FOREIGN KEY (DisbursementId) REFERENCES wf.BudgetDisbursement(DisbursementId) ON DELETE CASCADE
  );
END;
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_wf_BudgetDisbursementItem_Header'
    AND object_id = OBJECT_ID('wf.BudgetDisbursementItem')
)
BEGIN
  CREATE INDEX IX_wf_BudgetDisbursementItem_Header
    ON wf.BudgetDisbursementItem (DisbursementId, SortOrder, ItemId);
END;
GO
