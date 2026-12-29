-- @transaction
-- ============================================================================
-- 327_giveaway_strict_zero_negative_and_ic_quarantine.sql
-- Permanent zero-negative giveaway quota policy, WinSpeed IC over-quota
-- quarantine columns, unified cross-branch Sale/Promo quota loans, and
-- APPROVER giveaway.borrow grant.
--
-- SQL Server 2008 R2 compatible (compat level 80).
-- Zero filtered indexes. Zero dbo.* DDL/DML.
-- Optional objects guarded for minimal databases (e.g. dbwins_worldfert2).
-- ============================================================================
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ARITHABORT ON;
GO

-- 1. Widen wf.GiveawayWithdrawal.ReconciledStatus from NVARCHAR(20) to NVARCHAR(32) NULL
--    (drop IX_GWd_SalesGoodDate first because it includes ReconciledStatus).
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

    ALTER TABLE wf.GiveawayWithdrawal ALTER COLUMN ReconciledStatus NVARCHAR(32) NULL;

    IF COL_LENGTH('wf.GiveawayWithdrawal', 'SalesUserId') IS NOT NULL
       AND COL_LENGTH('wf.GiveawayWithdrawal', 'GoodId') IS NOT NULL
       AND COL_LENGTH('wf.GiveawayWithdrawal', 'IssueDate') IS NOT NULL
    BEGIN
        CREATE NONCLUSTERED INDEX IX_GWd_SalesGoodDate
            ON wf.GiveawayWithdrawal (SalesUserId, GoodId, IssueDate, ReconciledStatus);
    END;
END;
GO

-- 2. Add Quarantine columns to wf.GiveawayWithdrawal (idempotent)
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantinedQty') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal
        ADD QuarantinedQty DECIMAL(12,2) NOT NULL CONSTRAINT DF_GWd_QuarantinedQty DEFAULT (0);
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantineStatus') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal ADD QuarantineStatus NVARCHAR(24) NULL;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantineIncidentId') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal ADD QuarantineIncidentId INT NULL;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantineResolvedAt') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal ADD QuarantineResolvedAt DATETIME2 NULL;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantineResolvedBy') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal ADD QuarantineResolvedBy INT NULL;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantineResolvedActorId') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal ADD QuarantineResolvedActorId INT NULL;
END;
GO

IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantineResolutionNote') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayWithdrawal ADD QuarantineResolutionNote NVARCHAR(500) NULL;
END;
GO

-- Non-filtered nonclustered index for quarantine dashboard & triage
IF OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantineStatus') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1 FROM sys.indexes
       WHERE name = 'IX_GWd_QuarantineStatus'
         AND object_id = OBJECT_ID('wf.GiveawayWithdrawal')
   )
BEGIN
    CREATE NONCLUSTERED INDEX IX_GWd_QuarantineStatus
        ON wf.GiveawayWithdrawal (QuarantineStatus, PeriodYear, SalesUserId);
END;
GO

-- 3. Extend wf.GiveawayQuotaLoan so borrowers without an existing budget row can request loans
IF OBJECT_ID('wf.GiveawayQuotaLoan', 'U') IS NOT NULL
BEGIN
    IF EXISTS (
        SELECT 1 FROM sys.check_constraints
        WHERE name = 'CK_GiveawayQuotaLoan_Parties'
          AND parent_object_id = OBJECT_ID('wf.GiveawayQuotaLoan')
    )
    BEGIN
        ALTER TABLE wf.GiveawayQuotaLoan DROP CONSTRAINT CK_GiveawayQuotaLoan_Parties;
    END;

    IF EXISTS (
        SELECT 1 FROM sys.foreign_keys
        WHERE name = 'FK_GiveawayQuotaLoan_BorrowerBudget'
          AND parent_object_id = OBJECT_ID('wf.GiveawayQuotaLoan')
    )
    BEGIN
        ALTER TABLE wf.GiveawayQuotaLoan DROP CONSTRAINT FK_GiveawayQuotaLoan_BorrowerBudget;
    END;

    ALTER TABLE wf.GiveawayQuotaLoan ALTER COLUMN BorrowerBudgetId INT NULL;

    IF OBJECT_ID('wf.GiveawayBudget', 'U') IS NOT NULL
    BEGIN
        ALTER TABLE wf.GiveawayQuotaLoan
            ADD CONSTRAINT FK_GiveawayQuotaLoan_BorrowerBudget
                FOREIGN KEY (BorrowerBudgetId) REFERENCES wf.GiveawayBudget(Id);
    END;

    ALTER TABLE wf.GiveawayQuotaLoan
        ADD CONSTRAINT CK_GiveawayQuotaLoan_Parties
            CHECK (LenderUserId <> BorrowerUserId AND (BorrowerBudgetId IS NULL OR LenderBudgetId <> BorrowerBudgetId));
END;
GO

IF OBJECT_ID('wf.GiveawayQuotaLoan', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayQuotaLoan', 'GoodId') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayQuotaLoan ADD GoodId VARCHAR(50) NULL;
END;
GO

IF OBJECT_ID('wf.GiveawayQuotaLoan', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayQuotaLoan', 'PeriodYear') IS NULL
BEGIN
    ALTER TABLE wf.GiveawayQuotaLoan ADD PeriodYear INT NULL;
END;
GO

-- Backfill GoodId and PeriodYear on existing loan rows from LenderBudgetId
IF OBJECT_ID('wf.GiveawayQuotaLoan', 'U') IS NOT NULL
   AND OBJECT_ID('wf.GiveawayBudget', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayQuotaLoan', 'GoodId') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayQuotaLoan', 'PeriodYear') IS NOT NULL
BEGIN
    EXEC sp_executesql N'
        UPDATE l
        SET l.GoodId = COALESCE(l.GoodId, b.GoodId),
            l.PeriodYear = COALESCE(l.PeriodYear, b.PeriodYear)
        FROM wf.GiveawayQuotaLoan l
        JOIN wf.GiveawayBudget b ON b.Id = l.LenderBudgetId
        WHERE l.GoodId IS NULL OR l.PeriodYear IS NULL;
    ';
END;
GO

-- 4. Alter wf.v_GiveawayBudgetStatus:
--    - preserves wf.GiveawayZeroLog (MAX(ZeroAt))
--    - excludes SETTLED, CANCELLED_IN_WS, DELETED_IN_WS
--    - deducts only non-quarantined qty so quarantined excess never makes RemainingQty negative
--    - exposes QuarantinedQty alongside all existing columns
IF OBJECT_ID('wf.v_GiveawayBudgetStatus', 'V') IS NOT NULL
   AND OBJECT_ID('wf.GiveawayBudget', 'U') IS NOT NULL
   AND OBJECT_ID('wf.GiveawayWithdrawal', 'U') IS NOT NULL
   AND COL_LENGTH('wf.GiveawayWithdrawal', 'QuarantinedQty') IS NOT NULL
BEGIN
    EXEC(N'ALTER VIEW wf.v_GiveawayBudgetStatus AS
SELECT b.Id, b.SalesUserId, b.EmpId, b.EmpCode, b.Region, b.RegionCode, b.PeriodYear,
       b.Brand, b.ItemName, b.GoodId, b.GoodCode, b.GoodName, b.BudgetQty,
       ISNULL(w.Withdrawn, 0)                AS WithdrawnQty,
       b.BudgetQty - ISNULL(w.Withdrawn, 0)  AS RemainingQty,
       ISNULL(w.QuarantinedQtySum, 0)        AS QuarantinedQty
FROM wf.GiveawayBudget b
OUTER APPLY (
  SELECT
    SUM(CASE
      WHEN w.Qty > 0 THEN
        CASE
          WHEN w.Qty - ISNULL(w.QuarantinedQty, 0) > 0 THEN w.Qty - ISNULL(w.QuarantinedQty, 0)
          ELSE 0
        END
      ELSE w.Qty
    END) AS Withdrawn,
    SUM(ISNULL(w.QuarantinedQty, 0)) AS QuarantinedQtySum
  FROM wf.GiveawayWithdrawal w
  WHERE w.PeriodYear = b.PeriodYear
    AND w.CreatedAt >= ISNULL((SELECT MAX(z.ZeroAt) FROM wf.GiveawayZeroLog z), CONVERT(DATETIME2, ''1900-01-01''))
    AND ISNULL(w.ReconciledStatus, N'''') NOT IN (N''SETTLED'', N''CANCELLED_IN_WS'', N''DELETED_IN_WS'')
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

-- 5. Lock permanent zero-negative policy settings in wf.SystemSetting
IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
BEGIN
    IF EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'GIVEAWAY_ALLOW_NEGATIVE_QUOTA')
        UPDATE wf.SystemSetting
        SET SettingValue = N'false',
            Description = N'ปิดถาวร: ห้ามเบิก/ออกบิลของแถมจนโควต้าติดลบ (นโยบาย zero-negative)',
            UpdatedAt = GETUTCDATE()
        WHERE SettingKey = N'GIVEAWAY_ALLOW_NEGATIVE_QUOTA';
    ELSE
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (
            N'GIVEAWAY_ALLOW_NEGATIVE_QUOTA',
            N'false',
            N'ปิดถาวร: ห้ามเบิก/ออกบิลของแถมจนโควต้าติดลบ (นโยบาย zero-negative)',
            GETUTCDATE()
        );

    IF EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'GIVEAWAY_IC_STRICT_EFFECTIVE_DATE')
        UPDATE wf.SystemSetting
        SET SettingValue = N'2026-12-30',
            UpdatedAt = GETUTCDATE()
        WHERE SettingKey = N'GIVEAWAY_IC_STRICT_EFFECTIVE_DATE';
    ELSE
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (
            N'GIVEAWAY_IC_STRICT_EFFECTIVE_DATE',
            N'2026-12-30',
            N'วันเริ่มบังคับใช้การพักยอดเกินโควต้าและแจ้งเตือน GIVEAWAY_IC_OVER_QUOTA สำหรับใบเบิก WinSpeed 703 (YYYY-MM-DD)',
            GETUTCDATE()
        );
END;
GO

-- 6. Grant giveaway.borrow to APPROVER role profiles (passes wf.fn_UserHasPermission)
IF OBJECT_ID('wf.RoleProfile', 'U') IS NOT NULL
   AND OBJECT_ID('wf.RolePermission', 'U') IS NOT NULL
BEGIN
    INSERT INTO wf.RolePermission (RoleCode, PermissionCode)
    SELECT p.Code, 'giveaway.borrow'
    FROM wf.RoleProfile p
    WHERE p.BaseRole = 'APPROVER'
      AND CHARINDEX('"giveaway.borrow"', ISNULL(p.DisabledActions, N'')) = 0
      AND NOT EXISTS (
          SELECT 1 FROM wf.RolePermission rp
          WHERE rp.RoleCode = p.Code AND rp.PermissionCode = 'giveaway.borrow'
      );
END;
GO
