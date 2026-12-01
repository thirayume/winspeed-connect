-- @transaction
-- Retain cancelled bridge history while protecting active document numbers.
-- An ordinary index and locking trigger work with legacy ARITHABORT OFF clients.
SET NOCOUNT ON;
SET LOCK_TIMEOUT 5000;
IF OBJECT_ID('wf.CouponBridgeDocument','U') IS NULL OR OBJECT_ID('wf.Native116Stage','U') IS NULL
BEGIN RAISERROR('BRIDGE_FIX_REQUIRED_OBJECT_MISSING',16,1); RETURN; END;
DECLARE @lock int, @constraint sysname, @sql nvarchar(max), @installed bit;
EXEC @lock=sp_getapplock @Resource='WF_NATIVE_DOCUMENTS_V3', @LockMode='Exclusive',
 @LockOwner='Transaction', @LockTimeout=5000;
IF @lock<0 BEGIN RAISERROR('BRIDGE_FIX_BUSY',16,1); RETURN; END;
IF EXISTS (SELECT 1 FROM wf.Native116Stage WHERE State='PENDING')
BEGIN RAISERROR('BRIDGE_FIX_PENDING_NATIVE_STAGE',16,1); RETURN; END;
IF EXISTS (SELECT DocuNo FROM wf.CouponBridgeDocument WHERE State='ACTIVE' GROUP BY DocuNo HAVING COUNT(*)>1)
BEGIN RAISERROR('BRIDGE_FIX_ACTIVE_DUPLICATES_EXIST',16,1); RETURN; END;
SELECT @constraint=kc.name FROM sys.key_constraints kc
 WHERE kc.parent_object_id=OBJECT_ID('wf.CouponBridgeDocument') AND kc.type='UQ'
 AND 1=(SELECT COUNT(*) FROM sys.index_columns ic WHERE ic.object_id=kc.parent_object_id
   AND ic.index_id=kc.unique_index_id AND ic.key_ordinal>0)
 AND EXISTS (SELECT 1 FROM sys.index_columns ic JOIN sys.columns c
   ON c.object_id=ic.object_id AND c.column_id=ic.column_id
   WHERE ic.object_id=kc.parent_object_id AND ic.index_id=kc.unique_index_id
   AND ic.key_ordinal=1 AND c.name='DocuNo');
SET @installed=CASE WHEN EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID('wf.CouponBridgeDocument')
 AND name='IX_CouponBridgeDocuNo_State') OR OBJECT_ID('wf.CouponBridgeActiveDocuNoGuard','TR') IS NOT NULL THEN 1 ELSE 0 END;
IF @constraint IS NOT NULL AND @installed=1
BEGIN RAISERROR('BRIDGE_FIX_PARTIAL_INSTALL',16,1); RETURN; END;
IF @constraint IS NULL AND @installed=0
BEGIN RAISERROR('BRIDGE_FIX_EXPECTED_CONSTRAINT_MISSING',16,1); RETURN; END;
IF @constraint IS NOT NULL
BEGIN
 SET @sql=N'ALTER TABLE wf.CouponBridgeDocument DROP CONSTRAINT '+QUOTENAME(@constraint);
 EXEC sp_executesql @sql;
 CREATE INDEX IX_CouponBridgeDocuNo_State ON wf.CouponBridgeDocument(DocuNo,State);
 EXEC(N'CREATE TRIGGER wf.CouponBridgeActiveDocuNoGuard ON wf.CouponBridgeDocument AFTER INSERT, UPDATE AS
 BEGIN SET NOCOUNT ON;
  IF EXISTS (SELECT 1 FROM inserted i JOIN wf.CouponBridgeDocument b WITH(UPDLOCK,HOLDLOCK)
    ON b.DocuNo=i.DocuNo AND b.State=''ACTIVE'' AND b.NativeId<>i.NativeId WHERE i.State=''ACTIVE'')
  BEGIN RAISERROR(''BRIDGE_ACTIVE_DOCUMENT_NUMBER_DUPLICATE'',16,1); ROLLBACK TRANSACTION; RETURN; END
 END');
END
ELSE
BEGIN
 -- Adopt the UAT emergency repair only when both objects are enabled and match.
 IF NOT EXISTS (SELECT 1 FROM sys.indexes ix WHERE ix.object_id=OBJECT_ID('wf.CouponBridgeDocument')
   AND ix.name='IX_CouponBridgeDocuNo_State' AND ix.is_disabled=0 AND ix.is_unique=0
   AND (SELECT COUNT(*) FROM sys.index_columns ic WHERE ic.object_id=ix.object_id AND ic.index_id=ix.index_id AND ic.key_ordinal>0)=2
   AND EXISTS (SELECT 1 FROM sys.index_columns ic JOIN sys.columns c ON c.object_id=ic.object_id AND c.column_id=ic.column_id
    WHERE ic.object_id=ix.object_id AND ic.index_id=ix.index_id AND ic.key_ordinal=1 AND c.name='DocuNo')
   AND EXISTS (SELECT 1 FROM sys.index_columns ic JOIN sys.columns c ON c.object_id=ic.object_id AND c.column_id=ic.column_id
    WHERE ic.object_id=ix.object_id AND ic.index_id=ix.index_id AND ic.key_ordinal=2 AND c.name='State'))
  OR NOT EXISTS (SELECT 1 FROM sys.triggers t JOIN sys.sql_modules m ON m.object_id=t.object_id
   WHERE t.object_id=OBJECT_ID('wf.CouponBridgeActiveDocuNoGuard','TR') AND t.parent_id=OBJECT_ID('wf.CouponBridgeDocument')
   AND t.is_disabled=0 AND m.definition LIKE '%WITH(UPDLOCK,HOLDLOCK)%'
   AND m.definition LIKE '%BRIDGE_ACTIVE_DOCUMENT_NUMBER_DUPLICATE%')
 BEGIN RAISERROR('BRIDGE_FIX_EXISTING_OBJECT_MISMATCH',16,1); RETURN; END;
END;
