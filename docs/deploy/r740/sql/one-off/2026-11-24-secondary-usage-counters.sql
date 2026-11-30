/* Owner-authorized metadata-only repair, 24 November 2026.
   Run only through the backup/invariant wrapper after a fresh verified backup.
   The eight empty service tables have erroneous USED/RSVD counters (16 errors).
   No business DML, trigger bypass, schema change, Reset or writer activation.
   Rehearsal: restored company-2 copy, UPDATEUSAGE + full CHECKDB passed.
   A standalone execution is refused unless the wrapper set this connection token.
*/
SET NOCOUNT ON;
SET LOCK_TIMEOUT 10000;
IF @@SERVERNAME <> N'R740-SRV\SQL2008'
 OR DB_NAME() <> N'dbwins_worldfert2' OR DB_ID() <> 9
 OR DB_ID(N'dbwins_worldfert9') <> 7 OR DB_ID(N'dbwins_worldfert9_uat') <> 10
 OR IS_SRVROLEMEMBER(N'sysadmin') <> 1
 OR CONVERT(varbinary(128), CONTEXT_INFO()) <> CONVERT(varbinary(128), N'VERIFIED_BACKUP_USAGE_20261124')
BEGIN RAISERROR('SECONDARY_USAGE_REPAIR_CONTEXT_REJECTED',16,1); RETURN; END;
IF EXISTS(SELECT 1 FROM sys.dm_tran_database_transactions
 WHERE database_id=9 AND database_transaction_log_bytes_used>0)
BEGIN RAISERROR('SECONDARY_ACTIVE_WRITE_REPAIR_REFUSED',16,1); RETURN; END;
IF wf.fn_IsNativeDocumentTarget() <> 0
BEGIN RAISERROR('SECONDARY_NATIVE_SCOPE_CHANGED',16,1); RETURN; END;
IF EXISTS(SELECT 1 FROM dbo.SCCommandJobDesc)
 OR EXISTS(SELECT 1 FROM dbo.SCDamage)
 OR EXISTS(SELECT 1 FROM dbo.SCEstimatePart)
 OR EXISTS(SELECT 1 FROM dbo.SCORPart)
 OR EXISTS(SELECT 1 FROM dbo.SCCustRelGood)
 OR EXISTS(SELECT 1 FROM dbo.SCEstimate)
 OR EXISTS(SELECT 1 FROM dbo.SCOR)
 OR EXISTS(SELECT 1 FROM dbo.SCCommand)
BEGIN RAISERROR('REHEARSED_EMPTY_TABLE_BASELINE_CHANGED',16,1); RETURN; END;
DBCC UPDATEUSAGE(N'dbwins_worldfert2', N'dbo.SCCommandJobDesc') WITH NO_INFOMSGS;
DBCC UPDATEUSAGE(N'dbwins_worldfert2', N'dbo.SCDamage') WITH NO_INFOMSGS;
DBCC UPDATEUSAGE(N'dbwins_worldfert2', N'dbo.SCEstimatePart') WITH NO_INFOMSGS;
DBCC UPDATEUSAGE(N'dbwins_worldfert2', N'dbo.SCORPart') WITH NO_INFOMSGS;
DBCC UPDATEUSAGE(N'dbwins_worldfert2', N'dbo.SCCustRelGood') WITH NO_INFOMSGS;
DBCC UPDATEUSAGE(N'dbwins_worldfert2', N'dbo.SCEstimate') WITH NO_INFOMSGS;
DBCC UPDATEUSAGE(N'dbwins_worldfert2', N'dbo.SCOR') WITH NO_INFOMSGS;
DBCC UPDATEUSAGE(N'dbwins_worldfert2', N'dbo.SCCommand') WITH NO_INFOMSGS;
