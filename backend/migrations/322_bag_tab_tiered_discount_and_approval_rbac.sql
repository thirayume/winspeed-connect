-- @transaction
-- Migration 322:
-- Bag Tab, Tiered Price Discount Approval, and Approval RBAC Alignment:
-- 1. Add ApprovalTier, RequiredPositions, MissingCostFlag to wf.PriceApproval.
-- 2. Seed 6 wf.SystemSetting keys for POS Giveaway/Bag tab labels, executive approver positions,
--    and manager threshold defaults.
-- 3. Seed 'so.giveaway-fertilizer' for all non-SEPARATION/non-NONE roles in wf.RolePermission,
--    and re-align 'credit.approve-native' strictly to MANAGER, C_LEVEL, ADMIN.
-- SQL Server 2008 R2 compatible (compat level 80). Zero filtered indexes. Zero dbo.* DDL/DML.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ARITHABORT ON;
GO

-- 1. wf.PriceApproval columns
IF OBJECT_ID('wf.PriceApproval', 'U') IS NOT NULL
   AND COL_LENGTH('wf.PriceApproval', 'ApprovalTier') IS NULL
BEGIN
    ALTER TABLE wf.PriceApproval
        ADD ApprovalTier VARCHAR(20) NOT NULL
            CONSTRAINT DF_PriceApproval_ApprovalTier DEFAULT ('MANAGER')
            CONSTRAINT CK_PriceApproval_ApprovalTier CHECK (ApprovalTier IN ('MANAGER', 'EXECUTIVE'));
END;
GO

IF OBJECT_ID('wf.PriceApproval', 'U') IS NOT NULL
   AND COL_LENGTH('wf.PriceApproval', 'RequiredPositions') IS NULL
BEGIN
    ALTER TABLE wf.PriceApproval
        ADD RequiredPositions NVARCHAR(200) NULL;
END;
GO

IF OBJECT_ID('wf.PriceApproval', 'U') IS NOT NULL
   AND COL_LENGTH('wf.PriceApproval', 'MissingCostFlag') IS NULL
BEGIN
    ALTER TABLE wf.PriceApproval
        ADD MissingCostFlag BIT NOT NULL
            CONSTRAINT DF_PriceApproval_MissingCostFlag DEFAULT (0);
END;
GO

-- 2. wf.SystemSetting seeds
IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
BEGIN
    IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'POS_GIVEAWAY_TAB_LABEL')
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (N'POS_GIVEAWAY_TAB_LABEL', N'ของแถม', N'ชื่อแท็บของแถมในหน้าใบสั่งขาย (POS)', GETUTCDATE());

    IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'POS_BAG_TAB_ENABLED')
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (N'POS_BAG_TAB_ENABLED', N'true', N'เปิดใช้งานแท็บกระสอบ (แถม) ในหน้าใบสั่งขาย (POS)', GETUTCDATE());

    IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'POS_BAG_TAB_LABEL')
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (N'POS_BAG_TAB_LABEL', N'กระสอบ (แถม)', N'ชื่อแท็บกระสอบ (แถม) ในหน้าใบสั่งขาย (POS)', GETUTCDATE());

    IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'EXECUTIVE_APPROVER_POSITIONS')
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (N'EXECUTIVE_APPROVER_POSITIONS', N'EXEC-SALE,EXEC', N'รหัสตำแหน่งผังองค์กรระดับผู้บริหารที่มีสิทธิ์อนุมัติส่วนลดราคาชั้น EXECUTIVE (คั่นด้วยจุลภาค)', GETUTCDATE());

    IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'CREDIT_MANAGER_MAX_OVER_LIMIT_AMT')
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (N'CREDIT_MANAGER_MAX_OVER_LIMIT_AMT', N'0', N'วงเงินเกินเครดิตสูงสุดที่ผู้จัดการอนุมัติได้เอง (0 = ไม่จำกัดเพดานแยกชั้น)', GETUTCDATE());

    IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'TRIP_MANAGER_MAX_CUSTOMERS')
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (N'TRIP_MANAGER_MAX_CUSTOMERS', N'0', N'จำนวนลูกค้าต่อเที่ยวรถสูงสุดที่ผู้จัดการอนุมัติได้เอง (0 = ไม่จำกัดเพดานแยกชั้น)', GETUTCDATE());
END;
GO

-- 3. wf.RolePermission migrations
IF OBJECT_ID('wf.RolePermission', 'U') IS NOT NULL
   AND OBJECT_ID('wf.RoleProfile', 'U') IS NOT NULL
BEGIN
    -- 3a. Seed 'so.giveaway-fertilizer' for all active roles except SEPARATION / NONE
    INSERT INTO wf.RolePermission (RoleCode, PermissionCode)
    SELECT p.Code, 'so.giveaway-fertilizer'
    FROM wf.RoleProfile p
    WHERE p.Code <> 'SEPARATION'
      AND ISNULL(p.BaseRole, '') <> 'NONE'
      AND NOT EXISTS (
          SELECT 1
          FROM wf.RolePermission rp
          WHERE rp.RoleCode = p.Code
            AND rp.PermissionCode = 'so.giveaway-fertilizer'
      );

    -- 3b. Re-align 'credit.approve-native' strictly to MANAGER, C_LEVEL, ADMIN
    DELETE FROM wf.RolePermission
    WHERE PermissionCode = 'credit.approve-native'
      AND RoleCode NOT IN ('MANAGER', 'C_LEVEL', 'ADMIN');

    INSERT INTO wf.RolePermission (RoleCode, PermissionCode)
    SELECT p.Code, 'credit.approve-native'
    FROM wf.RoleProfile p
    WHERE p.Code IN ('MANAGER', 'C_LEVEL', 'ADMIN')
      AND NOT EXISTS (
          SELECT 1
          FROM wf.RolePermission rp
          WHERE rp.RoleCode = p.Code
            AND rp.PermissionCode = 'credit.approve-native'
      );
END;
GO
