-- @transaction
-- Rollback Migration 308: Explicit Master/Child trailer split flag + warehouse truck type verification
-- SQL Server 2008 R2 compatible (compat level 80).
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.TruckPlateProfile', 'U') IS NOT NULL
BEGIN
  IF COL_LENGTH('wf.TruckPlateProfile', 'WarehouseVerifiedBy') IS NOT NULL
    ALTER TABLE wf.TruckPlateProfile DROP COLUMN WarehouseVerifiedBy;

  IF COL_LENGTH('wf.TruckPlateProfile', 'WarehouseVerifiedAt') IS NOT NULL
    ALTER TABLE wf.TruckPlateProfile DROP COLUMN WarehouseVerifiedAt;
END;
GO

IF OBJECT_ID('wf.SalesOrderLineExt', 'U') IS NOT NULL
BEGIN
  IF COL_LENGTH('wf.SalesOrderLineExt', 'SalesChildQty') IS NOT NULL
    ALTER TABLE wf.SalesOrderLineExt DROP COLUMN SalesChildQty;

  IF COL_LENGTH('wf.SalesOrderLineExt', 'SalesMasterQty') IS NOT NULL
    ALTER TABLE wf.SalesOrderLineExt DROP COLUMN SalesMasterQty;
END;
GO

IF OBJECT_ID('wf.SalesOrderExt', 'U') IS NOT NULL
BEGIN
  IF EXISTS (
    SELECT 1 FROM sys.default_constraints
    WHERE name = N'DF_wf_SalesOrderExt_SplitSpecified'
      AND parent_object_id = OBJECT_ID('wf.SalesOrderExt')
  )
    ALTER TABLE wf.SalesOrderExt DROP CONSTRAINT DF_wf_SalesOrderExt_SplitSpecified;

  IF COL_LENGTH('wf.SalesOrderExt', 'SplitSpecified') IS NOT NULL
    ALTER TABLE wf.SalesOrderExt DROP COLUMN SplitSpecified;
END;
GO

IF OBJECT_ID('wf.SalesOrder', 'U') IS NOT NULL
BEGIN
  IF EXISTS (
    SELECT 1 FROM sys.default_constraints
    WHERE name = N'DF_wf_SalesOrder_SplitSpecified'
      AND parent_object_id = OBJECT_ID('wf.SalesOrder')
  )
    ALTER TABLE wf.SalesOrder DROP CONSTRAINT DF_wf_SalesOrder_SplitSpecified;

  IF COL_LENGTH('wf.SalesOrder', 'SplitSpecified') IS NOT NULL
    ALTER TABLE wf.SalesOrder DROP COLUMN SplitSpecified;
END;
GO
