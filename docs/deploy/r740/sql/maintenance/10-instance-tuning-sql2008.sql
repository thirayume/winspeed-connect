-- Zero-downtime SQL Server 2008 R2 instance-level tuning (idempotent, sysadmin required).
--
-- 1. Enable "optimize for ad hoc workloads = 1" so single-use ad-hoc plans store a small stub instead of
--    consuming scarce 1 GB Express plan cache memory.
-- 2. Configure tempdb file growth to predictable fixed increments (avoiding tiny 10% / 1 MB autogrowth stalls):
--    - templog: SIZE >= 64 MB, fixed FILEGROWTH = 64 MB
--    - tempdev: fixed FILEGROWTH >= 128 MB
--
-- Usage:
--   sqlcmd -S R740-SRV\SQL2008 -E -d master -i 10-instance-tuning-sql2008.sql
--
USE [master];
SET NOCOUNT ON;

IF IS_SRVROLEMEMBER(N'sysadmin') <> 1
BEGIN
    RAISERROR(N'STOP: run as a SQL Server administrator.', 16, 1);
    RETURN;
END;

-- 1. Enable show advanced options and optimize for ad hoc workloads
IF NOT EXISTS (
    SELECT 1
    FROM sys.configurations
    WHERE name = N'show advanced options'
      AND CAST(value_in_use AS INT) = 1
)
BEGIN
    EXEC sp_configure N'show advanced options', 1;
    RECONFIGURE;
END;

IF NOT EXISTS (
    SELECT 1
    FROM sys.configurations
    WHERE name = N'optimize for ad hoc workloads'
      AND CAST(value_in_use AS INT) = 1
)
BEGIN
    EXEC sp_configure N'optimize for ad hoc workloads', 1;
    RECONFIGURE;
END;

-- 2. Tune tempdb templog (64 MB = 8192 x 8KB pages)
DECLARE @LogSizePages INT, @LogGrowthPages INT, @LogIsPct BIT;
SELECT
    @LogSizePages   = f.size,
    @LogGrowthPages = f.growth,
    @LogIsPct       = f.is_percent_growth
FROM sys.master_files f
WHERE f.database_id = DB_ID(N'tempdb')
  AND f.name = N'templog';

IF @LogSizePages IS NOT NULL
BEGIN
    IF @LogSizePages < 8192
    BEGIN
        ALTER DATABASE [tempdb] MODIFY FILE (NAME = N'templog', SIZE = 64MB, FILEGROWTH = 64MB);
    END
    ELSE IF @LogIsPct = 1 OR @LogGrowthPages < 8192
    BEGIN
        ALTER DATABASE [tempdb] MODIFY FILE (NAME = N'templog', FILEGROWTH = 64MB);
    END;
END;

-- 3. Tune tempdb tempdev (128 MB = 16384 x 8KB pages)
DECLARE @DevGrowthPages INT, @DevIsPct BIT;
SELECT
    @DevGrowthPages = f.growth,
    @DevIsPct       = f.is_percent_growth
FROM sys.master_files f
WHERE f.database_id = DB_ID(N'tempdb')
  AND f.name = N'tempdev';

IF @DevGrowthPages IS NOT NULL
BEGIN
    IF @DevIsPct = 1 OR @DevGrowthPages < 16384
    BEGIN
        ALTER DATABASE [tempdb] MODIFY FILE (NAME = N'tempdev', FILEGROWTH = 128MB);
    END;
END;

-- Report resulting configuration
SELECT name, CAST(value AS INT) AS ConfiguredValue, CAST(value_in_use AS INT) AS RunValue
FROM sys.configurations
WHERE name IN (N'show advanced options', N'optimize for ad hoc workloads')
ORDER BY name;

SELECT
    f.name AS LogicalName,
    f.type_desc AS FileType,
    CAST(f.size / 128.0 AS DECIMAL(12,1)) AS SizeMB,
    f.is_percent_growth AS IsPercentGrowth,
    CASE WHEN f.is_percent_growth = 1 THEN f.growth ELSE CAST(f.growth / 128 AS INT) END AS GrowthValue
FROM sys.master_files f
WHERE f.database_id = DB_ID(N'tempdb')
ORDER BY f.type, f.file_id;
