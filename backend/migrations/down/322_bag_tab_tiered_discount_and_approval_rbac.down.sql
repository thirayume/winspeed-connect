-- @transaction
-- Rollback for 322_bag_tab_tiered_discount_and_approval_rbac.sql:
-- 1. Remove the 6 seeded wf.SystemSetting keys.
-- 2. Remove 'so.giveaway-fertilizer' and restore 'credit.approve-native' to ACCOUNTING/ADMIN in wf.RolePermission.
-- 3. Drop constraints and the 3 added columns on wf.PriceApproval.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL/DML.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ARITHABORT ON;
GO

-- 1. Remove seeded wf.SystemSetting keys
IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
BEGIN
    DELETE FROM wf.SystemSetting
    WHERE SettingKey IN (
        N'POS_GIVEAWAY_TAB_LABEL',
        N'POS_BAG_TAB_ENABLED',
        N'POS_BAG_TAB_LABEL',
        N'EXECUTIVE_APPROVER_POSITIONS',
        N'CREDIT_MANAGER_MAX_OVER_LIMIT_AMT',
        N'TRIP_MANAGER_MAX_CUSTOMERS'
    );
END;
GO

-- 2. Revert wf.RolePermission changes
IF OBJECT_ID('wf.RolePermission', 'U') IS NOT NULL
BEGIN
    DELETE FROM wf.RolePermission
    WHERE PermissionCode = 'so.giveaway-fertilizer';

    DELETE FROM wf.RolePermission
    WHERE PermissionCode = 'credit.approve-native'
      AND RoleCode IN ('MANAGER', 'C_LEVEL');

    IF OBJECT_ID('wf.RoleProfile', 'U') IS NOT NULL
    BEGIN
        INSERT INTO wf.RolePermission (RoleCode, PermissionCode)
        SELECT p.Code, 'credit.approve-native'
        FROM wf.RoleProfile p
        WHERE p.Code IN ('ACCOUNTING', 'ADMIN')
          AND NOT EXISTS (
              SELECT 1
              FROM wf.RolePermission rp
              WHERE rp.RoleCode = p.Code
                AND rp.PermissionCode = 'credit.approve-native'
          );
    END;
END;
GO

-- 3. Drop constraints and columns on wf.PriceApproval
IF OBJECT_ID('wf.PriceApproval', 'U') IS NOT NULL
BEGIN
    IF EXISTS (
        SELECT 1
        FROM sys.check_constraints
        WHERE parent_object_id = OBJECT_ID('wf.PriceApproval')
          AND name = 'CK_PriceApproval_ApprovalTier'
    )
        ALTER TABLE wf.PriceApproval DROP CONSTRAINT CK_PriceApproval_ApprovalTier;

    IF EXISTS (
        SELECT 1
        FROM sys.default_constraints
        WHERE parent_object_id = OBJECT_ID('wf.PriceApproval')
          AND name = 'DF_PriceApproval_ApprovalTier'
    )
        ALTER TABLE wf.PriceApproval DROP CONSTRAINT DF_PriceApproval_ApprovalTier;

    IF EXISTS (
        SELECT 1
        FROM sys.default_constraints
        WHERE parent_object_id = OBJECT_ID('wf.PriceApproval')
          AND name = 'DF_PriceApproval_MissingCostFlag'
    )
        ALTER TABLE wf.PriceApproval DROP CONSTRAINT DF_PriceApproval_MissingCostFlag;
END;
GO

IF OBJECT_ID('wf.PriceApproval', 'U') IS NOT NULL
   AND COL_LENGTH('wf.PriceApproval', 'MissingCostFlag') IS NOT NULL
    ALTER TABLE wf.PriceApproval DROP COLUMN MissingCostFlag;
GO

IF OBJECT_ID('wf.PriceApproval', 'U') IS NOT NULL
   AND COL_LENGTH('wf.PriceApproval', 'RequiredPositions') IS NOT NULL
    ALTER TABLE wf.PriceApproval DROP COLUMN RequiredPositions;
GO

IF OBJECT_ID('wf.PriceApproval', 'U') IS NOT NULL
   AND COL_LENGTH('wf.PriceApproval', 'ApprovalTier') IS NOT NULL
    ALTER TABLE wf.PriceApproval DROP COLUMN ApprovalTier;
GO
