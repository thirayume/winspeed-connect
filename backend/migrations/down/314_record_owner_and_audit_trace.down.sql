-- @transaction
-- Rollback for 314_record_owner_and_audit_trace.sql:
-- Drop the 14 nullable audit-trace columns added to wf.Quotation, wf.SalesOrderExt,
-- wf.SalesOrder, and wf.SalesTrip in reverse order.
-- SQL Server 2008 R2 compatible (compat level 80).
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

-- 1. wf.Quotation
IF OBJECT_ID('wf.Quotation', 'U') IS NOT NULL
BEGIN
    IF COL_LENGTH('wf.Quotation', 'UpdatedActorUserId') IS NOT NULL
        ALTER TABLE wf.Quotation DROP COLUMN UpdatedActorUserId;
    IF COL_LENGTH('wf.Quotation', 'UpdatedBy') IS NOT NULL
        ALTER TABLE wf.Quotation DROP COLUMN UpdatedBy;
    IF COL_LENGTH('wf.Quotation', 'EnteredActorUserId') IS NOT NULL
        ALTER TABLE wf.Quotation DROP COLUMN EnteredActorUserId;
    IF COL_LENGTH('wf.Quotation', 'EnteredByUserId') IS NOT NULL
        ALTER TABLE wf.Quotation DROP COLUMN EnteredByUserId;
END;
GO

-- 2. wf.SalesOrderExt
IF OBJECT_ID('wf.SalesOrderExt', 'U') IS NOT NULL
BEGIN
    IF COL_LENGTH('wf.SalesOrderExt', 'UpdatedActorUserId') IS NOT NULL
        ALTER TABLE wf.SalesOrderExt DROP COLUMN UpdatedActorUserId;
    IF COL_LENGTH('wf.SalesOrderExt', 'UpdatedBy') IS NOT NULL
        ALTER TABLE wf.SalesOrderExt DROP COLUMN UpdatedBy;
    IF COL_LENGTH('wf.SalesOrderExt', 'EnteredActorUserId') IS NOT NULL
        ALTER TABLE wf.SalesOrderExt DROP COLUMN EnteredActorUserId;
END;
GO

-- 3. wf.SalesOrder
IF OBJECT_ID('wf.SalesOrder', 'U') IS NOT NULL
BEGIN
    IF COL_LENGTH('wf.SalesOrder', 'UpdatedActorUserId') IS NOT NULL
        ALTER TABLE wf.SalesOrder DROP COLUMN UpdatedActorUserId;
    IF COL_LENGTH('wf.SalesOrder', 'UpdatedBy') IS NOT NULL
        ALTER TABLE wf.SalesOrder DROP COLUMN UpdatedBy;
    IF COL_LENGTH('wf.SalesOrder', 'EnteredActorUserId') IS NOT NULL
        ALTER TABLE wf.SalesOrder DROP COLUMN EnteredActorUserId;
END;
GO

-- 4. wf.SalesTrip
IF OBJECT_ID('wf.SalesTrip', 'U') IS NOT NULL
BEGIN
    IF COL_LENGTH('wf.SalesTrip', 'UpdatedAt') IS NOT NULL
        ALTER TABLE wf.SalesTrip DROP COLUMN UpdatedAt;
    IF COL_LENGTH('wf.SalesTrip', 'UpdatedActorUserId') IS NOT NULL
        ALTER TABLE wf.SalesTrip DROP COLUMN UpdatedActorUserId;
    IF COL_LENGTH('wf.SalesTrip', 'UpdatedBy') IS NOT NULL
        ALTER TABLE wf.SalesTrip DROP COLUMN UpdatedBy;
    IF COL_LENGTH('wf.SalesTrip', 'CreatedActorUserId') IS NOT NULL
        ALTER TABLE wf.SalesTrip DROP COLUMN CreatedActorUserId;
END;
GO
