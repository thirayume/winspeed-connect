-- @transaction
-- ============================================================================
-- 327_giveaway_strict_zero_negative_and_ic_quarantine.down.sql
-- Cleanly reverts Migration 327 without data loss.
-- Refuses rollback if quarantined withdrawals, NULL BorrowerBudgetId loans,
-- or ReconciledStatus values longer than 20 chars exist.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL/DML.
-- ============================================================================
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ARITHABORT ON;
GO

-- Safety checks before dropping/shrinking columns
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantinedQty') IS NOT NULL
BEGIN
    DECLARE @QCount INT;
    EXEC sp_executesql
        N'SELECT @c = COUNT(*) FROM wf.GiveawayWithdrawal WHERE ISNULL(QuarantinedQty, 0) <> 0 OR QuarantineStatus IS NOT NULL',
        N'@c INT OUTPUT',
        @c = @QCount OUTPUT;
    IF @QCount > 0
        RAISERROR('CANNOT_ROLLBACK_327_QUARANTINED_ROWS_EXIST', 16, 1);
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'ReconciledStatus') IS NOT NULL
BEGIN
    IF EXISTS (SELECT 1 FROM wf.GiveawayWithdrawal WHERE LEN(ISNULL(ReconciledStatus, N'')) > 20)
        RAISERROR('CANNOT_ROLLBACK_327_RECONCILED_STATUS_TOO_LONG', 16, 1);
END;
GO

IF OBJECT_ID('wf.GiveawayQuotaLoan', 'U') IS NOT NULL
BEGIN
    IF EXISTS (SELECT 1 FROM wf.GiveawayQuotaLoan WHERE BorrowerBudgetId IS NULL)
        RAISERROR('CANNOT_ROLLBACK_327_NULL_BORROWER_BUDGET_EXISTS', 16, 1);
END;
GO

-- 1. Revert wf.v_GiveawayBudgetStatus to Migration 325 definition
IF OBJECT_ID('wf.v_GiveawayBudgetStatus', 'V') IS NOT NULL
   AND OBJECT_ID('wf.GiveawayBudget', 'U') IS NOT NULL
   AND OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
BEGIN
    EXEC(N'ALTER VIEW wf.v_GiveawayBudgetStatus AS
SELECT b.Id, b.SalesUserId, b.EmpId, b.EmpCode, b.Region, b.RegionCode, b.PeriodYear,
       b.Brand, b.ItemName, b.GoodId, b.GoodCode, b.GoodName, b.BudgetQty,
       ISNULL(w.Withdrawn, 0)                AS WithdrawnQty,
       b.BudgetQty - ISNULL(w.Withdrawn, 0)  AS RemainingQty
FROM wf.GiveawayBudget b
OUTER APPLY (
  SELECT SUM(Qty) AS Withdrawn FROM wf.GiveawayWithdrawal w
  WHERE w.PeriodYear = b.PeriodYear
    AND w.CreatedAt >= ISNULL((SELECT MAX(z.ZeroAt) FROM wf.GiveawayZeroLog z), CONVERT(DATETIME2, ''1900-01-01''))
    AND ISNULL(w.ReconciledStatus, '''') NOT IN (''SETTLED'', ''CANCELLED_IN_WS'')
    AND (
      (b.SalesUserId IS NOT NULL AND w.SalesUserId = b.SalesUserId)
      OR (b.SalesUserId IS NOT NULL AND w.SalesUserId IS NULL AND w.Region = b.Region)
      OR (b.SalesUserId IS NULL AND w.Region = b.Region)
    )
    AND (
      (b.GoodId IS NOT NULL AND w.GoodId IS NOT NULL
        AND (w.GoodId = b.GoodId
             OR EXISTS (SELECT 1 FROM wf.GiveawayGoodAlias ga WHERE ga.OldGoodId = w.GoodId AND ga.NewGoodId = b.GoodId)))
      OR ((b.GoodId IS NULL OR w.GoodId IS NULL) AND w.Brand = b.Brand AND w.ItemName = b.ItemName)
    )
) w;');
END;
GO

-- 2. Drop quarantine index, default constraint, and columns on wf.GiveawayWithdrawal
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND EXISTS (
       SELECT 1 FROM sys.indexes
       WHERE name = 'IX_GWd_QuarantineStatus'
         AND object_id = OBJECT_ID('wf.GiveawayWithdrawal')
   )
BEGIN
    DROP INDEX IX_GWd_QuarantineStatus ON wf.GiveawayWithdrawal;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND EXISTS (
       SELECT 1 FROM sys.default_constraints
       WHERE name = 'DF_GWd_QuarantinedQty'
         AND parent_object_id = OBJECT_ID('wf.GiveawayWithdrawal')
   )
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal DROP CONSTRAINT DF_GWd_QuarantinedQty;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantineResolutionNote') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN QuarantineResolutionNote;
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantineResolvedActorId') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN QuarantineResolvedActorId;
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantineResolvedBy') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN QuarantineResolvedBy;
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantineResolvedAt') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN QuarantineResolvedAt;
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantineIncidentId') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN QuarantineIncidentId;
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantineStatus') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN QuarantineStatus;
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantinedQty') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN QuarantinedQty;
GO

-- 3. Narrow ReconciledStatus back to NVARCHAR(20) NULL
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'ReconciledStatus') IS NOT NULL
BEGIN
    IF EXISTS (
        SELECT 1 FROM sys.indexes
        WHERE name = 'IX_GWd_SalesGoodDate'
          AND object_id = OBJECT_ID('wf.GiveawayWithdrawal')
    )
    BEGIN
        DROP INDEX IX_GWd_SalesGoodDate ON wf.GiveawayWithdrawal;
    END;

    ALTER TABLE wf.GiveawayWithdrawal ALTER COLUMN ReconciledStatus NVARCHAR(20) NULL;

    IF COL_LENGTH('wf.GiveawayWithdrawal', 'SalesUserId') IS NOT NULL
       AND COL_LENGTH('wf.GiveawayWithdrawal', 'GoodId') IS NOT NULL
       AND COL_LENGTH('wf.GiveawayWithdrawal', 'IssueDate') IS NOT NULL
    BEGIN
        CREATE NONCLUSTERED INDEX IX_GWd_SalesGoodDate
            ON wf.GiveawayWithdrawal (SalesUserId, GoodId, IssueDate, ReconciledStatus);
    END;
END;
GO

-- 4. Revert wf.GiveawayQuotaLoan
IF OBJECT_ID('wf.GiveawayQuotaLoan', 'U') IS NOT NULL
BEGIN
    IF EXISTS (
        SELECT 1 FROM sys.check_constraints
        WHERE name = 'CK_GiveawayQuotaLoan_Parties'
          AND parent_object_id = OBJECT_ID('wf.GiveawayQuotaLoan')
    )
        ALTER TABLE wf.GiveawayQuotaLoan DROP CONSTRAINT CK_GiveawayQuotaLoan_Parties;

    IF EXISTS (
        SELECT 1 FROM sys.foreign_keys
        WHERE name = 'FK_GiveawayQuotaLoan_BorrowerBudget'
          AND parent_object_id = OBJECT_ID('wf.GiveawayQuotaLoan')
    )
        ALTER TABLE wf.GiveawayQuotaLoan DROP CONSTRAINT FK_GiveawayQuotaLoan_BorrowerBudget;

    ALTER TABLE wf.GiveawayQuotaLoan ALTER COLUMN BorrowerBudgetId INT NOT NULL;

    IF OBJECT_ID('wf.GiveawayBudget', 'U') IS NOT NULL
        ALTER TABLE wf.GiveawayQuotaLoan
            ADD CONSTRAINT FK_GiveawayQuotaLoan_BorrowerBudget
                FOREIGN KEY (BorrowerBudgetId) REFERENCES wf.GiveawayBudget(Id);

    ALTER TABLE wf.GiveawayQuotaLoan
        ADD CONSTRAINT CK_GiveawayQuotaLoan_Parties
            CHECK (LenderUserId <> BorrowerUserId AND LenderBudgetId <> BorrowerBudgetId);

    IF COL_LENGTH('wf.GiveawayQuotaLoan', 'GoodId') IS NOT NULL
        ALTER TABLE wf.GiveawayQuotaLoan DROP COLUMN GoodId;

    IF COL_LENGTH('wf.GiveawayQuotaLoan', 'PeriodYear') IS NOT NULL
        ALTER TABLE wf.GiveawayQuotaLoan DROP COLUMN PeriodYear;
END;
GO

-- 5. Revert APPROVER giveaway.borrow grant & effective date setting
--    (GIVEAWAY_ALLOW_NEGATIVE_QUOTA intentionally stays 'false' for safety)
IF OBJECT_ID('wf.RoleProfile', 'U') IS NOT NULL
   AND OBJECT_ID('wf.RolePermission', 'U') IS NOT NULL
BEGIN
    DELETE rp
    FROM wf.RolePermission rp
    JOIN wf.RoleProfile p ON p.Code = rp.RoleCode
    WHERE p.BaseRole = 'APPROVER'
      AND rp.PermissionCode = 'giveaway.borrow';
END;
GO

IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
BEGIN
    DELETE FROM wf.SystemSetting
    WHERE SettingKey = N'GIVEAWAY_IC_STRICT_EFFECTIVE_DATE';
END;
GO
