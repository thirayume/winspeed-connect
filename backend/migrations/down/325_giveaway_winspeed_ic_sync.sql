-- @transaction
-- Rollback of 325_giveaway_winspeed_ic_sync.sql
-- Restores migration 253 wf.v_GiveawayBudgetStatus, removes seeded settings,
-- drops added indexes/columns, and restores chk_GWd_Source.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL/DML.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ARITHABORT ON;
GO

-- 1. Restore wf.v_GiveawayBudgetStatus to migration 253 definition
ALTER VIEW wf.v_GiveawayBudgetStatus AS
SELECT b.Id, b.SalesUserId, b.EmpId, b.EmpCode, b.Region, b.RegionCode, b.PeriodYear,
       b.Brand, b.ItemName, b.GoodId, b.GoodCode, b.GoodName, b.BudgetQty,
       ISNULL(w.Withdrawn, 0)                AS WithdrawnQty,
       b.BudgetQty - ISNULL(w.Withdrawn, 0)  AS RemainingQty
FROM wf.GiveawayBudget b
OUTER APPLY (
  SELECT SUM(Qty) AS Withdrawn FROM wf.GiveawayWithdrawal w
  WHERE w.Region = b.Region AND w.PeriodYear = b.PeriodYear
    AND w.CreatedAt >= ISNULL((SELECT MAX(z.ZeroAt) FROM wf.GiveawayZeroLog z), CONVERT(DATETIME2, '1900-01-01'))
    AND (
      (b.SalesUserId IS NOT NULL AND w.SalesUserId = b.SalesUserId)
      OR (b.SalesUserId IS NOT NULL AND w.SalesUserId IS NULL)
      OR (b.SalesUserId IS NULL)
    )
    AND (
      (b.GoodId IS NOT NULL AND w.GoodId IS NOT NULL
        AND (w.GoodId = b.GoodId
             OR EXISTS (SELECT 1 FROM wf.GiveawayGoodAlias ga WHERE ga.OldGoodId = w.GoodId AND ga.NewGoodId = b.GoodId)))
      OR ((b.GoodId IS NULL OR w.GoodId IS NULL) AND w.Brand = b.Brand AND w.ItemName = b.ItemName)
    )
) w;
GO

-- 2. Drop non-clustered indexes
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_GWd_WinSpeedDoc' AND object_id = OBJECT_ID('wf.GiveawayWithdrawal'))
    DROP INDEX IX_GWd_WinSpeedDoc ON wf.GiveawayWithdrawal;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_GWd_SalesGoodDate' AND object_id = OBJECT_ID('wf.GiveawayWithdrawal'))
    DROP INDEX IX_GWd_SalesGoodDate ON wf.GiveawayWithdrawal;
GO

-- 3. Remove seeded wf.SystemSetting rows
IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
BEGIN
    DELETE FROM wf.SystemSetting
    WHERE SettingKey IN (
        N'GIVEAWAY_IC_SYNC_ENABLED',
        N'GIVEAWAY_IC_SYNC_CUTOFF_DATE',
        N'GIVEAWAY_IC_SYNC_CALENDAR_CUTOFF_DATE'
    );
END;
GO

-- 4. Restore chk_GWd_Source (removes WINSPEED_IC rows only if present)
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
BEGIN
    IF EXISTS (SELECT 1 FROM wf.GiveawayWithdrawal WHERE Source = 'WINSPEED_IC')
        DELETE FROM wf.GiveawayWithdrawal WHERE Source = 'WINSPEED_IC';

    IF EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'chk_GWd_Source' AND parent_object_id = OBJECT_ID('wf.GiveawayWithdrawal'))
        ALTER TABLE wf.GiveawayWithdrawal DROP CONSTRAINT chk_GWd_Source;

    ALTER TABLE wf.GiveawayWithdrawal
        ADD CONSTRAINT chk_GWd_Source CHECK (Source IN ('APP', 'IMPORT'));
END;
GO

-- 5. Drop added columns
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL AND COL_LENGTH('wf.GiveawayWithdrawal', 'UpdatedAt') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN UpdatedAt;
GO
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL AND COL_LENGTH('wf.GiveawayWithdrawal', 'MatchedWithdrawalId') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN MatchedWithdrawalId;
GO
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL AND COL_LENGTH('wf.GiveawayWithdrawal', 'ReconciledStatus') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN ReconciledStatus;
GO
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL AND COL_LENGTH('wf.GiveawayWithdrawal', 'WinSpeedListNo') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN WinSpeedListNo;
GO
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL AND COL_LENGTH('wf.GiveawayWithdrawal', 'WinSpeedDocuType') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN WinSpeedDocuType;
GO
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL AND COL_LENGTH('wf.GiveawayWithdrawal', 'WinSpeedDocuNo') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN WinSpeedDocuNo;
GO
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL AND COL_LENGTH('wf.GiveawayWithdrawal', 'WinSpeedDocuId') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN WinSpeedDocuId;
GO
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL AND COL_LENGTH('wf.GiveawayWithdrawal', 'IssueDate') IS NOT NULL
    ALTER TABLE wf.GiveawayWithdrawal DROP COLUMN IssueDate;
GO
