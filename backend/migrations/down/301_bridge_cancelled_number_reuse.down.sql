-- @transaction
-- Restore original uniqueness only if existing history is compatible.
SET NOCOUNT ON;
IF EXISTS (SELECT DocuNo FROM wf.CouponBridgeDocument GROUP BY DocuNo HAVING COUNT(*)>1)
BEGIN RAISERROR('BRIDGE_ROLLBACK_DUPLICATE_HISTORY_REQUIRES_REVIEW',16,1); RETURN; END;
IF OBJECT_ID('wf.CouponBridgeActiveDocuNoGuard','TR') IS NOT NULL DROP TRIGGER wf.CouponBridgeActiveDocuNoGuard;
IF EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID('wf.CouponBridgeDocument') AND name='IX_CouponBridgeDocuNo_State')
 DROP INDEX IX_CouponBridgeDocuNo_State ON wf.CouponBridgeDocument;
IF NOT EXISTS (SELECT 1 FROM sys.key_constraints kc WHERE kc.parent_object_id=OBJECT_ID('wf.CouponBridgeDocument')
 AND kc.type='UQ' AND EXISTS (SELECT 1 FROM sys.index_columns ic JOIN sys.columns c
 ON c.object_id=ic.object_id AND c.column_id=ic.column_id WHERE ic.object_id=kc.parent_object_id
 AND ic.index_id=kc.unique_index_id AND ic.key_ordinal=1 AND c.name='DocuNo'))
 ALTER TABLE wf.CouponBridgeDocument ADD CONSTRAINT UQ_CouponBridgeDocument_DocuNo UNIQUE (DocuNo);
