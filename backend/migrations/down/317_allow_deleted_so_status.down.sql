-- @transaction
-- Rollback for 317_allow_deleted_so_status.sql:
-- Safeguard against rolling back while DELETED rows exist, then restore
-- Migration 051 chk_SO_Status constraint on wf.SalesOrder.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.SalesOrder', 'U') IS NULL
    RAISERROR('MIGRATION_317_ROLLBACK_PREREQUISITE_REQUIRED', 16, 1);
GO

IF EXISTS (SELECT 1 FROM wf.SalesOrder WHERE Status = 'DELETED')
    RAISERROR('Cannot rollback 317 while DELETED rows exist in wf.SalesOrder', 16, 1);
GO

IF OBJECT_ID('wf.chk_SO_Status', 'C') IS NOT NULL
    ALTER TABLE wf.SalesOrder DROP CONSTRAINT chk_SO_Status;
GO

ALTER TABLE wf.SalesOrder
    ADD CONSTRAINT chk_SO_Status
    CHECK (Status IN ('DRAFT', 'CONFIRMED', 'PICKING', 'LOADED', 'SHIPPED', 'IMPORTED', 'CANCELLED', 'QUOTATION'));
GO
