-- @transaction
-- Owner 27 Nov 2026: DocuType 103 documents remain directly cancellable without unlock approval;
-- grant so.cancel to MANAGER and COUNTER_SALES. Logged in wf.RolePermissionGrant293 for exact rollback; no dbo changes.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO
IF OBJECT_ID('wf.RoleProfile','U') IS NOT NULL AND OBJECT_ID('wf.RolePermission','U') IS NOT NULL
BEGIN
 IF OBJECT_ID('wf.RolePermissionGrant293','U') IS NULL
  CREATE TABLE wf.RolePermissionGrant293(
   RoleCode varchar(30) NOT NULL,
   PermissionCode varchar(80) NOT NULL,
   CONSTRAINT PK_RolePermissionGrant293 PRIMARY KEY(RoleCode,PermissionCode)
  );
 INSERT INTO wf.RolePermissionGrant293(RoleCode,PermissionCode)
 SELECT p.Code,g.PermissionCode
 FROM wf.RoleProfile p
 JOIN (
  SELECT 'MANAGER' AS BaseRole,'so.cancel' AS PermissionCode
  UNION ALL SELECT 'COUNTER_SALES','so.cancel'
 ) g ON g.BaseRole=p.BaseRole
 WHERE p.Code=p.BaseRole
   AND NOT EXISTS(SELECT 1 FROM wf.RolePermission r WHERE r.RoleCode=p.Code AND r.PermissionCode=g.PermissionCode)
   AND NOT EXISTS(SELECT 1 FROM wf.RolePermissionGrant293 s WHERE s.RoleCode=p.Code AND s.PermissionCode=g.PermissionCode);
 INSERT INTO wf.RolePermission(RoleCode,PermissionCode)
 SELECT s.RoleCode,s.PermissionCode
 FROM wf.RolePermissionGrant293 s
 WHERE NOT EXISTS(SELECT 1 FROM wf.RolePermission r WHERE r.RoleCode=s.RoleCode AND r.PermissionCode=s.PermissionCode);
END
GO
