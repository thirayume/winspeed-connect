-- @transaction
-- Migration 308: Explicit Master/Child trailer split flag + warehouse truck type verification
-- SQL Server 2008 R2 compatible (compat level 80).
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.SalesOrder', 'U') IS NOT NULL
BEGIN
  IF COL_LENGTH('wf.SalesOrder', 'SplitSpecified') IS NULL
  BEGIN
    ALTER TABLE wf.SalesOrder
      ADD SplitSpecified BIT NOT NULL CONSTRAINT DF_wf_SalesOrder_SplitSpecified DEFAULT 0;
  END;
END;
GO

IF OBJECT_ID('wf.SalesOrderExt', 'U') IS NOT NULL
BEGIN
  IF COL_LENGTH('wf.SalesOrderExt', 'SplitSpecified') IS NULL
  BEGIN
    ALTER TABLE wf.SalesOrderExt
      ADD SplitSpecified BIT NOT NULL CONSTRAINT DF_wf_SalesOrderExt_SplitSpecified DEFAULT 0;
  END;
END;
GO

IF OBJECT_ID('wf.SalesOrderLineExt', 'U') IS NOT NULL
BEGIN
  IF COL_LENGTH('wf.SalesOrderLineExt', 'SalesMasterQty') IS NULL
  BEGIN
    ALTER TABLE wf.SalesOrderLineExt
      ADD SalesMasterQty DECIMAL(12,3) NULL;
  END;

  IF COL_LENGTH('wf.SalesOrderLineExt', 'SalesChildQty') IS NULL
  BEGIN
    ALTER TABLE wf.SalesOrderLineExt
      ADD SalesChildQty DECIMAL(12,3) NULL;
  END;
END;
GO

IF OBJECT_ID('wf.TruckPlateProfile', 'U') IS NOT NULL
BEGIN
  DECLARE @AddedVerifiedCols BIT;
  SET @AddedVerifiedCols = 0;

  IF COL_LENGTH('wf.TruckPlateProfile', 'WarehouseVerifiedAt') IS NULL
  BEGIN
    ALTER TABLE wf.TruckPlateProfile
      ADD WarehouseVerifiedAt DATETIME2 NULL;
    SET @AddedVerifiedCols = 1;
  END;

  IF COL_LENGTH('wf.TruckPlateProfile', 'WarehouseVerifiedBy') IS NULL
  BEGIN
    ALTER TABLE wf.TruckPlateProfile
      ADD WarehouseVerifiedBy INT NULL;
    SET @AddedVerifiedCols = 1;
  END;

  IF @AddedVerifiedCols = 1
  BEGIN
    EXEC sp_executesql N'UPDATE wf.TruckPlateProfile SET WarehouseVerifiedAt = UpdatedAt, WarehouseVerifiedBy = UpdatedBy WHERE WarehouseVerifiedAt IS NULL';
  END;
END;
GO
