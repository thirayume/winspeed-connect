-- @transaction
-- Migration 321:
-- Performance Non-Clustered Indexes on hot wf.* tables (Layer 1 DB Tuning).
-- Audited against Migrations 001-320 to avoid creating any duplicate indexes:
--   Already covered (skipped to avoid duplicate index overhead):
--     - wf.SalesOrder (Status, CreatedAt DESC) -> IX_SO_Status_CreatedAt (013)
--     - wf.SalesOrderLine (SoId)               -> UQ_SOLine (001) & IX_SOLine_SoId_LineNum_RefCtrl (002)
--     - wf.SalesOrderLineExt (SOID, ListNo)    -> Clustered PK (003)
--     - wf.SalesOrderExt (SOID)                -> Clustered PK (003)
--     - wf.CouponReservation (CarrierSoId)     -> IX_CouponReservation_CarrierSo (120)
--     - wf.ControlTicketOverlay (DocuId)       -> IX_wf_ControlTicketOverlay_DocuId (114)
--     - wf.QuotationSourceSO (SoId)            -> IX_QuotationSourceSO_SoId (042)
--   Added in this migration (7 missing hot lookup indexes):
--     1. IX_wf_SalesOrder_TripId_Status        ON wf.SalesOrder (TripId, Status)
--     2. IX_wf_SalesOrderExt_TripId_WeighOut   ON wf.SalesOrderExt (TripId, WeighOutWeight) INCLUDE (SalesUserId)
--     3. IX_wf_PaperCopy_SoId_Status           ON wf.PaperCopy (SoId, Status)
--     4. IX_wf_EditRequest_TripId_Status       ON wf.EditRequest (TripId, Status)
--     5. IX_wf_EditRequest_SOID_Status         ON wf.EditRequest (SOID, Status)
--     6. IX_wf_CouponReservation_CarrierDocuNo ON wf.CouponReservation (CarrierDocuNo, Status)
--     7. IX_wf_AppUser_PositionCode            ON wf.AppUser (PositionCode) INCLUDE (Id, EmpId, IsActive)
-- SQL Server 2008 R2 compatible (compat level 80). Zero filtered indexes. Zero dbo.* DDL/DML.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ARITHABORT ON;
GO

-- 1. wf.SalesOrder (TripId, Status)
IF OBJECT_ID('wf.SalesOrder', 'U') IS NOT NULL
   AND COL_LENGTH('wf.SalesOrder', 'TripId') IS NOT NULL
   AND COL_LENGTH('wf.SalesOrder', 'Status') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.SalesOrder')
         AND name = 'IX_wf_SalesOrder_TripId_Status'
   )
BEGIN
    CREATE NONCLUSTERED INDEX IX_wf_SalesOrder_TripId_Status
        ON wf.SalesOrder (TripId, Status);
END;
GO

-- 2. wf.SalesOrderExt (TripId, WeighOutWeight) INCLUDE (SalesUserId)
IF OBJECT_ID('wf.SalesOrderExt', 'U') IS NOT NULL
   AND COL_LENGTH('wf.SalesOrderExt', 'TripId') IS NOT NULL
   AND COL_LENGTH('wf.SalesOrderExt', 'WeighOutWeight') IS NOT NULL
   AND COL_LENGTH('wf.SalesOrderExt', 'SalesUserId') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.SalesOrderExt')
         AND name = 'IX_wf_SalesOrderExt_TripId_WeighOut'
   )
BEGIN
    CREATE NONCLUSTERED INDEX IX_wf_SalesOrderExt_TripId_WeighOut
        ON wf.SalesOrderExt (TripId, WeighOutWeight)
        INCLUDE (SalesUserId);
END;
GO

-- 3. wf.PaperCopy (SoId, Status)
IF OBJECT_ID('wf.PaperCopy', 'U') IS NOT NULL
   AND COL_LENGTH('wf.PaperCopy', 'SoId') IS NOT NULL
   AND COL_LENGTH('wf.PaperCopy', 'Status') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.PaperCopy')
         AND name = 'IX_wf_PaperCopy_SoId_Status'
   )
BEGIN
    CREATE NONCLUSTERED INDEX IX_wf_PaperCopy_SoId_Status
        ON wf.PaperCopy (SoId, Status);
END;
GO

-- 4. wf.EditRequest (TripId, Status)
IF OBJECT_ID('wf.EditRequest', 'U') IS NOT NULL
   AND COL_LENGTH('wf.EditRequest', 'TripId') IS NOT NULL
   AND COL_LENGTH('wf.EditRequest', 'Status') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.EditRequest')
         AND name = 'IX_wf_EditRequest_TripId_Status'
   )
BEGIN
    CREATE NONCLUSTERED INDEX IX_wf_EditRequest_TripId_Status
        ON wf.EditRequest (TripId, Status);
END;
GO

-- 5. wf.EditRequest (SOID, Status)
IF OBJECT_ID('wf.EditRequest', 'U') IS NOT NULL
   AND COL_LENGTH('wf.EditRequest', 'SOID') IS NOT NULL
   AND COL_LENGTH('wf.EditRequest', 'Status') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.EditRequest')
         AND name = 'IX_wf_EditRequest_SOID_Status'
   )
BEGIN
    CREATE NONCLUSTERED INDEX IX_wf_EditRequest_SOID_Status
        ON wf.EditRequest (SOID, Status);
END;
GO

-- 6. wf.CouponReservation (CarrierDocuNo, Status)
IF OBJECT_ID('wf.CouponReservation', 'U') IS NOT NULL
   AND COL_LENGTH('wf.CouponReservation', 'CarrierDocuNo') IS NOT NULL
   AND COL_LENGTH('wf.CouponReservation', 'Status') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.CouponReservation')
         AND name = 'IX_wf_CouponReservation_CarrierDocuNo'
   )
BEGIN
    CREATE NONCLUSTERED INDEX IX_wf_CouponReservation_CarrierDocuNo
        ON wf.CouponReservation (CarrierDocuNo, Status);
END;
GO

-- 7. wf.AppUser (PositionCode) INCLUDE (Id, EmpId, IsActive)
IF OBJECT_ID('wf.AppUser', 'U') IS NOT NULL
   AND COL_LENGTH('wf.AppUser', 'PositionCode') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.AppUser')
         AND name = 'IX_wf_AppUser_PositionCode'
   )
BEGIN
    CREATE NONCLUSTERED INDEX IX_wf_AppUser_PositionCode
        ON wf.AppUser (PositionCode)
        INCLUDE (Id, EmpId, IsActive);
END;
GO
