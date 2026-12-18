-- @transaction
-- Rollback for 321_performance_wf_indexes.sql:
-- Drop every non-clustered index created by Migration 321 if it exists.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL/DML.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ARITHABORT ON;
GO

IF OBJECT_ID('wf.AppUser', 'U') IS NOT NULL
   AND EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.AppUser')
         AND name = 'IX_wf_AppUser_PositionCode'
   )
    DROP INDEX IX_wf_AppUser_PositionCode ON wf.AppUser;
GO

IF OBJECT_ID('wf.CouponReservation', 'U') IS NOT NULL
   AND EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.CouponReservation')
         AND name = 'IX_wf_CouponReservation_CarrierDocuNo'
   )
    DROP INDEX IX_wf_CouponReservation_CarrierDocuNo ON wf.CouponReservation;
GO

IF OBJECT_ID('wf.EditRequest', 'U') IS NOT NULL
   AND EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.EditRequest')
         AND name = 'IX_wf_EditRequest_SOID_Status'
   )
    DROP INDEX IX_wf_EditRequest_SOID_Status ON wf.EditRequest;
GO

IF OBJECT_ID('wf.EditRequest', 'U') IS NOT NULL
   AND EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.EditRequest')
         AND name = 'IX_wf_EditRequest_TripId_Status'
   )
    DROP INDEX IX_wf_EditRequest_TripId_Status ON wf.EditRequest;
GO

IF OBJECT_ID('wf.PaperCopy', 'U') IS NOT NULL
   AND EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.PaperCopy')
         AND name = 'IX_wf_PaperCopy_SoId_Status'
   )
    DROP INDEX IX_wf_PaperCopy_SoId_Status ON wf.PaperCopy;
GO

IF OBJECT_ID('wf.SalesOrderExt', 'U') IS NOT NULL
   AND EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.SalesOrderExt')
         AND name = 'IX_wf_SalesOrderExt_TripId_WeighOut'
   )
    DROP INDEX IX_wf_SalesOrderExt_TripId_WeighOut ON wf.SalesOrderExt;
GO

IF OBJECT_ID('wf.SalesOrder', 'U') IS NOT NULL
   AND EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.SalesOrder')
         AND name = 'IX_wf_SalesOrder_TripId_Status'
   )
    DROP INDEX IX_wf_SalesOrder_TripId_Status ON wf.SalesOrder;
GO
