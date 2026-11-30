-- @transaction
IF OBJECT_ID('wf.ApiClientAuditLog', 'U') IS NOT NULL
BEGIN
  DROP TABLE wf.ApiClientAuditLog;
END;
GO

IF OBJECT_ID('wf.ApiClientKey', 'U') IS NOT NULL
BEGIN
  DROP TABLE wf.ApiClientKey;
END;
GO
