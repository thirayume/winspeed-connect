-- Proposed WinSpeed non-clustered performance indexes v2 (idempotent, SQL Server 2008 R2 compat 80).
--
-- Adds non-clustered IX_wf_* indexes ONLY: zero column, key, trigger, or stored procedure changes.
-- WinSpeed screens keep working unchanged, and 09-drop-proposed-winspeed-indexes-v2.sql removes them cleanly.
-- Zero filtered indexes (compat-80 safe).
--
-- Usage (run as Windows sysadmin via sqlcmd, specifying the target database explicitly):
--   sqlcmd -S R740-SRV\SQL2008 -E -d dbwins_worldfert9_uat -i 08-proposed-winspeed-indexes-v2.sql
--   sqlcmd -S R740-SRV\SQL2008 -E -d dbwins_worldfert9     -i 08-proposed-winspeed-indexes-v2.sql
--   sqlcmd -S R740-SRV\SQL2008 -E -d dbwins_worldfert2     -i 08-proposed-winspeed-indexes-v2.sql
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

-- 1. dbo.SOHD (DocuType, DocuStatus) INCLUDE (SOID)
IF OBJECT_ID(N'dbo.SOHD', N'U') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.SOHD') AND name = N'IX_wf_SOHD_DocuType_DocuStatus')
    CREATE NONCLUSTERED INDEX IX_wf_SOHD_DocuType_DocuStatus
        ON dbo.SOHD (DocuType, DocuStatus)
        INCLUDE (SOID);

-- 2. dbo.SOInvHD (Docutype, DocuDate) INCLUDE (...)
IF OBJECT_ID(N'dbo.SOInvHD', N'U') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.SOInvHD') AND name = N'IX_wf_SOInvHD_Docutype_DocuDate')
    CREATE NONCLUSTERED INDEX IX_wf_SOInvHD_Docutype_DocuDate
        ON dbo.SOInvHD (Docutype, DocuDate)
        INCLUDE (SOInvID, DocuNo, SONo, CustID, ARID, DocuStatus, NetAmnt, RemaAmnt);

-- 3. dbo.SOInvHD (ARID, Docutype, DocuStatus) INCLUDE (...)
IF OBJECT_ID(N'dbo.SOInvHD', N'U') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.SOInvHD') AND name = N'IX_wf_SOInvHD_ARID_Docutype_Status')
    CREATE NONCLUSTERED INDEX IX_wf_SOInvHD_ARID_Docutype_Status
        ON dbo.SOInvHD (ARID, Docutype, DocuStatus)
        INCLUDE (SOInvID, DocuDate, DocuNo, MultiCurrency, RemaAmnt, ReplaceFlag, CouponFlag, Sign, CkCreditTerm);

-- 4. dbo.SOInvHD (RefNo, Docutype, RefeAdvnFlag) INCLUDE (...)
IF OBJECT_ID(N'dbo.SOInvHD', N'U') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.SOInvHD') AND name = N'IX_wf_SOInvHD_RefNo_Docutype')
    CREATE NONCLUSTERED INDEX IX_wf_SOInvHD_RefNo_Docutype
        ON dbo.SOInvHD (RefNo, Docutype, RefeAdvnFlag)
        INCLUDE (SOInvID, DocuNo, DocuDate);

-- 5. dbo.ICStockDetail (GoodID, StockFlag) INCLUDE (BrchID, RemaQty, GoodStockQty)
IF OBJECT_ID(N'dbo.ICStockDetail', N'U') IS NOT NULL
BEGIN
    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.ICStockDetail') AND name = N'IX_wf_ICStockDetail_GoodID_StockFlag')
        CREATE NONCLUSTERED INDEX IX_wf_ICStockDetail_GoodID_StockFlag
            ON dbo.ICStockDetail (GoodID, StockFlag)
            INCLUDE (BrchID, RemaQty, GoodStockQty);
    ELSE IF NOT EXISTS (
        SELECT 1
        FROM sys.indexes i
        JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
        JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
        WHERE i.object_id = OBJECT_ID(N'dbo.ICStockDetail')
          AND i.name = N'IX_wf_ICStockDetail_GoodID_StockFlag'
          AND c.name = N'GoodStockQty'
    )
        CREATE NONCLUSTERED INDEX IX_wf_ICStockDetail_GoodID_StockFlag
            ON dbo.ICStockDetail (GoodID, StockFlag)
            INCLUDE (BrchID, RemaQty, GoodStockQty)
            WITH (DROP_EXISTING = ON);
END;

-- 6. dbo.SODT (RefSOID, RefListNo) INCLUDE (SOID, GoodID, GoodQty2, RemaQty)
IF OBJECT_ID(N'dbo.SODT', N'U') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.SODT') AND name = N'IX_wf_SODT_RefSOID_RefListNo')
    CREATE NONCLUSTERED INDEX IX_wf_SODT_RefSOID_RefListNo
        ON dbo.SODT (RefSOID, RefListNo)
        INCLUDE (SOID, GoodID, GoodQty2, RemaQty);

-- 7. dbo.WGHD (WGType, Status, DateOut) INCLUDE (...)
IF OBJECT_ID(N'dbo.WGHD', N'U') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.WGHD') AND name = N'IX_wf_WGHD_WGType_Status_DateOut')
    CREATE NONCLUSTERED INDEX IX_wf_WGHD_WGType_Status_DateOut
        ON dbo.WGHD (WGType, Status, DateOut)
        INCLUDE (Id, SPID, MoveBill, CarNo, WeightIn, WeightOut, WeightNet, TotalTon, DateIn, LocationName);

-- 8. dbo.WGDT (SPID) INCLUDE (WGHDId)
IF OBJECT_ID(N'dbo.WGDT', N'U') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.WGDT') AND name = N'IX_wf_WGDT_SPID')
    CREATE NONCLUSTERED INDEX IX_wf_WGDT_SPID
        ON dbo.WGDT (SPID)
        INCLUDE (WGHDId);

SELECT DB_NAME() AS DatabaseName, OBJECT_NAME(object_id) AS TableName, name AS IndexName
FROM sys.indexes
WHERE name LIKE N'IX[_]wf[_]%'
ORDER BY 2, 3;
