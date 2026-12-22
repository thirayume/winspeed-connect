-- @transaction
-- ============================================================================
-- 325_giveaway_winspeed_ic_sync.sql
-- Promotional Giveaway WinSpeed IC Sync (DocuType 703 Issue / 704 Return)
-- Reconciled Hybrid model (schema-only; safe for UAT, PROD, and CO2):
--  1. Add nullable IC sync & reconciliation tracking columns to wf.GiveawayWithdrawal.
--  2. Extend chk_GWd_Source CHECK constraint to allow 'WINSPEED_IC'.
--  3. Add non-filtered non-clustered indexes for idempotent IC sync & matching.
--  4. Alter wf.v_GiveawayBudgetStatus to:
--     - keep wf.GiveawayZeroLog (Set Zero, migration 253) intact,
--     - exclude SETTLED (matched to WINSPEED_IC) and CANCELLED_IN_WS rows,
--     - match by SalesUserId + PeriodYear without breaking on Region alias diffs
--       (e.g. 'ภาคกลาง' vs 'ภาคกลาง-ตะวันตก') while preserving region-shared rows.
--  5. Seed 3 wf.SystemSetting keys for WinSpeed IC sync control.
-- SQL Server 2008 R2 compatible (compat level 80). Zero filtered indexes. Zero dbo.* DDL/DML.
-- ============================================================================
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ARITHABORT ON;
GO

-- 1. Extend wf.GiveawayWithdrawal with nullable sync & reconciliation columns
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'IssueDate') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal ADD IssueDate DATE NULL;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'WinSpeedDocuId') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal ADD WinSpeedDocuId INT NULL;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'WinSpeedDocuNo') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal ADD WinSpeedDocuNo NVARCHAR(50) NULL;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'WinSpeedDocuType') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal ADD WinSpeedDocuType INT NULL;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'WinSpeedListNo') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal ADD WinSpeedListNo INT NULL;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'ReconciledStatus') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal ADD ReconciledStatus NVARCHAR(20) NULL;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'MatchedWithdrawalId') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal ADD MatchedWithdrawalId INT NULL;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'UpdatedAt') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal ADD UpdatedAt DATETIME2 NULL;
END;
GO

-- 2. Extend Source CHECK constraint to allow 'WINSPEED_IC'
IF EXISTS (
    SELECT 1 FROM sys.check_constraints
    WHERE name = 'chk_GWd_Source'
      AND parent_object_id = OBJECT_ID('wf.GiveawayWithdrawal')
)
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal DROP CONSTRAINT chk_GWd_Source;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal
        ADD CONSTRAINT chk_GWd_Source CHECK (Source IN ('APP', 'IMPORT', 'WINSPEED_IC'));
END;
GO

-- 3. Non-filtered non-clustered indexes (SQL Server 2008 R2 compat 80)
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1 FROM sys.indexes
       WHERE name = 'IX_GWd_WinSpeedDoc'
         AND object_id = OBJECT_ID('wf.GiveawayWithdrawal')
   )
BEGIN
    CREATE NONCLUSTERED INDEX IX_GWd_WinSpeedDoc
        ON wf.GiveawayWithdrawal (Source, WinSpeedDocuId, WinSpeedListNo);
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1 FROM sys.indexes
       WHERE name = 'IX_GWd_SalesGoodDate'
         AND object_id = OBJECT_ID('wf.GiveawayWithdrawal')
   )
BEGIN
    CREATE NONCLUSTERED INDEX IX_GWd_SalesGoodDate
        ON wf.GiveawayWithdrawal (SalesUserId, GoodId, IssueDate, ReconciledStatus);
END;
GO

-- 4. Update wf.v_GiveawayBudgetStatus
--    Preserves wf.GiveawayZeroLog (Set Zero), excludes SETTLED / CANCELLED_IN_WS,
--    and matches SalesUserId rows cleanly even when Region label differs slightly.
ALTER VIEW wf.v_GiveawayBudgetStatus AS
SELECT b.Id, b.SalesUserId, b.EmpId, b.EmpCode, b.Region, b.RegionCode, b.PeriodYear,
       b.Brand, b.ItemName, b.GoodId, b.GoodCode, b.GoodName, b.BudgetQty,
       ISNULL(w.Withdrawn, 0)                AS WithdrawnQty,
       b.BudgetQty - ISNULL(w.Withdrawn, 0)  AS RemainingQty
FROM wf.GiveawayBudget b
OUTER APPLY (
  SELECT SUM(Qty) AS Withdrawn FROM wf.GiveawayWithdrawal w
  WHERE w.PeriodYear = b.PeriodYear
    AND w.CreatedAt >= ISNULL((SELECT MAX(z.ZeroAt) FROM wf.GiveawayZeroLog z), CONVERT(DATETIME2, '1900-01-01'))
    AND ISNULL(w.ReconciledStatus, '') NOT IN ('SETTLED', 'CANCELLED_IN_WS')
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
) w;
GO

-- 5. Seed WinSpeed IC sync settings in wf.SystemSetting
IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
BEGIN
    IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'GIVEAWAY_IC_SYNC_ENABLED')
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (N'GIVEAWAY_IC_SYNC_ENABLED', N'true', N'เปิดการซิงค์ใบเบิก/รับคืนของแถม WinSpeed (DocuType 703/704) อัตโนมัติ', GETUTCDATE());

    IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'GIVEAWAY_IC_SYNC_CUTOFF_DATE')
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (N'GIVEAWAY_IC_SYNC_CUTOFF_DATE', N'2026-12-03', N'วันเริ่มต้นดึงใบเบิก WinSpeed 703/704 สำหรับของแถมทั่วไป (YYYY-MM-DD)', GETUTCDATE());

    IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'GIVEAWAY_IC_SYNC_CALENDAR_CUTOFF_DATE')
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (N'GIVEAWAY_IC_SYNC_CALENDAR_CUTOFF_DATE', N'2026-11-30', N'วันเริ่มต้นดึงใบเบิก WinSpeed 703/704 สำหรับปฏิทิน PM00015 (YYYY-MM-DD)', GETUTCDATE());
END;
GO
