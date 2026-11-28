-- @transaction
-- Persist license plate -> configured legal TruckType mapping in wf schema.
-- SQL Server 2008 R2 compatible (compat level 80).
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.TruckPlateProfile', 'U') IS NULL
BEGIN
  CREATE TABLE wf.TruckPlateProfile (
    PlateKey NVARCHAR(50) NOT NULL CONSTRAINT PK_wf_TruckPlateProfile PRIMARY KEY,
    TruckPlate NVARCHAR(50) NOT NULL,
    TruckTypeId NVARCHAR(50) NOT NULL,
    UpdatedBy INT NULL,
    UpdatedAt DATETIME2 NOT NULL CONSTRAINT DF_wf_TruckPlateProfile_UpdatedAt DEFAULT (GETUTCDATE())
  );
END;
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_wf_TruckPlateProfile_TruckTypeId'
    AND object_id = OBJECT_ID('wf.TruckPlateProfile')
)
BEGIN
  CREATE INDEX IX_wf_TruckPlateProfile_TruckTypeId ON wf.TruckPlateProfile (TruckTypeId);
END;
GO
