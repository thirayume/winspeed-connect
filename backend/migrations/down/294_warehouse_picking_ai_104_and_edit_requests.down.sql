-- @transaction
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.usp_WarehouseStartPickingIssue104', 'P') IS NOT NULL
  DROP PROCEDURE wf.usp_WarehouseStartPickingIssue104;
GO

UPDATE wf.EditReason
SET AppliesTo = 'SO_CANCEL,SO_DELETE',
    RequiresHold = 0
WHERE ReasonCode = 'SO_CANCELLED';
GO

IF OBJECT_ID('wf.CK_EditRequest_RequestType', 'C') IS NOT NULL
  ALTER TABLE wf.EditRequest DROP CONSTRAINT CK_EditRequest_RequestType;
GO

IF OBJECT_ID('wf.DF_EditRequest_RequestType', 'D') IS NOT NULL
  ALTER TABLE wf.EditRequest DROP CONSTRAINT DF_EditRequest_RequestType;
GO

IF COL_LENGTH('wf.EditRequest', 'RequestType') IS NOT NULL
  ALTER TABLE wf.EditRequest DROP COLUMN RequestType;
GO
