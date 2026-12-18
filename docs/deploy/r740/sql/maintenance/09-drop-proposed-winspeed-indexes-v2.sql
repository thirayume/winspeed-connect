-- Removes the 8 non-clustered indexes of 08-proposed-winspeed-indexes-v2.sql (IX_wf_* only).
-- All WinSpeed objects and 06-proposed-winspeed-indexes.sql indexes remain untouched.
--
-- Usage (run as Windows sysadmin via sqlcmd, specifying the target database explicitly):
--   sqlcmd -S R740-SRV\SQL2008 -E -d dbwins_worldfert9_uat -i 09-drop-proposed-winspeed-indexes-v2.sql
--   sqlcmd -S R740-SRV\SQL2008 -E -d dbwins_worldfert9     -i 09-drop-proposed-winspeed-indexes-v2.sql
--   sqlcmd -S R740-SRV\SQL2008 -E -d dbwins_worldfert2     -i 09-drop-proposed-winspeed-indexes-v2.sql
--
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ARITHABORT ON;
SET NOCOUNT ON;
IF IS_SRVROLEMEMBER(N'sysadmin') <> 1
BEGIN
    RAISERROR(N'STOP: run as a SQL Server administrator.', 16, 1);
    RETURN;
END;
IF DB_NAME() NOT IN (N'dbwins_worldfert9', N'dbwins_worldfert9_uat', N'dbwins_worldfert2')
BEGIN
    RAISERROR(N'STOP: select dbwins_worldfert9, dbwins_worldfert9_uat, or dbwins_worldfert2 via -d before running.', 16, 1);
    RETURN;
END;

IF OBJECT_ID(N'dbo.WGDT', N'U') IS NOT NULL
   AND EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.WGDT') AND name = N'IX_wf_WGDT_SPID')
    DROP INDEX IX_wf_WGDT_SPID ON dbo.WGDT;

IF OBJECT_ID(N'dbo.WGHD', N'U') IS NOT NULL
   AND EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.WGHD') AND name = N'IX_wf_WGHD_WGType_Status_DateOut')
    DROP INDEX IX_wf_WGHD_WGType_Status_DateOut ON dbo.WGHD;

IF OBJECT_ID(N'dbo.SODT', N'U') IS NOT NULL
   AND EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.SODT') AND name = N'IX_wf_SODT_RefSOID_RefListNo')
    DROP INDEX IX_wf_SODT_RefSOID_RefListNo ON dbo.SODT;

IF OBJECT_ID(N'dbo.ICStockDetail', N'U') IS NOT NULL
   AND EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.ICStockDetail') AND name = N'IX_wf_ICStockDetail_GoodID_StockFlag')
    DROP INDEX IX_wf_ICStockDetail_GoodID_StockFlag ON dbo.ICStockDetail;

IF OBJECT_ID(N'dbo.SOInvHD', N'U') IS NOT NULL
   AND EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.SOInvHD') AND name = N'IX_wf_SOInvHD_RefNo_Docutype')
    DROP INDEX IX_wf_SOInvHD_RefNo_Docutype ON dbo.SOInvHD;

IF OBJECT_ID(N'dbo.SOInvHD', N'U') IS NOT NULL
   AND EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.SOInvHD') AND name = N'IX_wf_SOInvHD_ARID_Docutype_Status')
    DROP INDEX IX_wf_SOInvHD_ARID_Docutype_Status ON dbo.SOInvHD;

IF OBJECT_ID(N'dbo.SOInvHD', N'U') IS NOT NULL
   AND EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.SOInvHD') AND name = N'IX_wf_SOInvHD_Docutype_DocuDate')
    DROP INDEX IX_wf_SOInvHD_Docutype_DocuDate ON dbo.SOInvHD;

IF OBJECT_ID(N'dbo.SOHD', N'U') IS NOT NULL
   AND EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.SOHD') AND name = N'IX_wf_SOHD_DocuType_DocuStatus')
    DROP INDEX IX_wf_SOHD_DocuType_DocuStatus ON dbo.SOHD;

SELECT DB_NAME() AS DatabaseName, OBJECT_NAME(object_id) AS TableName, name AS IndexName
FROM sys.indexes
WHERE name LIKE N'IX[_]wf[_]%'
ORDER BY 2, 3;
