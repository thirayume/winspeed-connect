-- @transaction
-- Migration 317:
-- Update wf.SalesOrder CHECK constraint chk_SO_Status to include 'DELETED'
-- alongside ('DRAFT', 'CONFIRMED', 'PICKING', 'LOADED', 'SHIPPED', 'IMPORTED',
-- 'CANCELLED', 'QUOTATION'), matching soft-delete flows across backend/routes/so.js.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.SalesOrder', 'U') IS NULL
    RAISERROR('MIGRATION_317_PREREQUISITE_REQUIRED', 16, 1);
GO

IF OBJECT_ID('wf.chk_SO_Status', 'C') IS NOT NULL
    ALTER TABLE wf.SalesOrder DROP CONSTRAINT chk_SO_Status;
GO

DECLARE @DropSql NVARCHAR(MAX);
SET @DropSql = N'';

SELECT @DropSql = @DropSql + N'ALTER TABLE wf.SalesOrder DROP CONSTRAINT ' + QUOTENAME(cc.name) + N';' + CHAR(10)
FROM sys.check_constraints cc
WHERE cc.parent_object_id = OBJECT_ID('wf.SalesOrder')
  AND (
      cc.name = N'chk_SO_Status'
      OR cc.parent_column_id = COLUMNPROPERTY(OBJECT_ID('wf.SalesOrder'), 'Status', 'ColumnId')
      OR cc.definition LIKE N'%Status%'
  );

IF @DropSql <> N''
    EXEC sp_executesql @DropSql;
GO

ALTER TABLE wf.SalesOrder
    ADD CONSTRAINT chk_SO_Status
    CHECK (Status IN ('DRAFT', 'CONFIRMED', 'PICKING', 'LOADED', 'SHIPPED', 'IMPORTED', 'CANCELLED', 'QUOTATION', 'DELETED'));
GO
