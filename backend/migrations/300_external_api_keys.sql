-- @transaction
-- External Read-Only Orders API v1: API Client Keys (endpoint allowlist, scopes, rate limits)
-- and External API Client Audit Log in wf schema.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* schema changes.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.ApiClientKey', 'U') IS NULL
BEGIN
  CREATE TABLE wf.ApiClientKey (
    Id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_wf_ApiClientKey PRIMARY KEY,
    KeyPrefix NVARCHAR(32) NOT NULL,
    KeyHash CHAR(64) NOT NULL,
    ClientName NVARCHAR(150) NOT NULL,
    Description NVARCHAR(500) NULL,
    AllowedEndpoints NVARCHAR(MAX) NOT NULL,
    Scopes NVARCHAR(MAX) NOT NULL,
    BoundDatabase NVARCHAR(128) NOT NULL,
    AllowedIps NVARCHAR(1000) NULL,
    RateLimitPerMin INT NOT NULL CONSTRAINT DF_wf_ApiClientKey_Rpm DEFAULT (60),
    DailyQuota INT NOT NULL CONSTRAINT DF_wf_ApiClientKey_Daily DEFAULT (5000),
    MaxConcurrency INT NOT NULL CONSTRAINT DF_wf_ApiClientKey_Conc DEFAULT (3),
    MaxPageSize INT NOT NULL CONSTRAINT DF_wf_ApiClientKey_Page DEFAULT (100),
    MaxDateRangeDays INT NOT NULL CONSTRAINT DF_wf_ApiClientKey_DateRange DEFAULT (90),
    MinDocuDate DATE NULL,
    IsActive BIT NOT NULL CONSTRAINT DF_wf_ApiClientKey_IsActive DEFAULT (1),
    ExpiresAt DATETIME2 NULL,
    LastUsedAt DATETIME2 NULL,
    LastUsedIp NVARCHAR(80) NULL,
    RevokedAt DATETIME2 NULL,
    RevokedBy INT NULL,
    RevokedReason NVARCHAR(300) NULL,
    RotatedFromId INT NULL,
    CreatedBy INT NULL,
    CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_wf_ApiClientKey_CreatedAt DEFAULT (SYSUTCDATETIME()),
    UpdatedBy INT NULL,
    UpdatedAt DATETIME2 NULL,
    CONSTRAINT CK_wf_ApiClientKey_Rpm CHECK (RateLimitPerMin BETWEEN 1 AND 600),
    CONSTRAINT CK_wf_ApiClientKey_Daily CHECK (DailyQuota BETWEEN 1 AND 1000000),
    CONSTRAINT CK_wf_ApiClientKey_Conc CHECK (MaxConcurrency BETWEEN 1 AND 20),
    CONSTRAINT CK_wf_ApiClientKey_Page CHECK (MaxPageSize BETWEEN 1 AND 100),
    CONSTRAINT CK_wf_ApiClientKey_DateRange CHECK (MaxDateRangeDays BETWEEN 1 AND 366)
  );
END;
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'UQ_wf_ApiClientKey_KeyPrefix'
    AND object_id = OBJECT_ID('wf.ApiClientKey')
)
BEGIN
  CREATE UNIQUE INDEX UQ_wf_ApiClientKey_KeyPrefix ON wf.ApiClientKey (KeyPrefix);
END;
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_wf_ApiClientKey_Active'
    AND object_id = OBJECT_ID('wf.ApiClientKey')
)
BEGIN
  CREATE INDEX IX_wf_ApiClientKey_Active ON wf.ApiClientKey (IsActive, RevokedAt, ExpiresAt);
END;
GO

IF OBJECT_ID('wf.ApiClientAuditLog', 'U') IS NULL
BEGIN
  CREATE TABLE wf.ApiClientAuditLog (
    Id BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_wf_ApiClientAuditLog PRIMARY KEY,
    KeyId INT NULL,
    KeyPrefix NVARCHAR(32) NULL,
    EndpointCode NVARCHAR(64) NULL,
    Method NVARCHAR(12) NOT NULL,
    Path NVARCHAR(500) NOT NULL,
    BoundDatabase NVARCHAR(128) NULL,
    StatusCode INT NOT NULL,
    ResultRows INT NULL,
    DurationMs INT NOT NULL,
    IpAddress NVARCHAR(80) NULL,
    UserAgent NVARCHAR(300) NULL,
    DeniedReason NVARCHAR(100) NULL,
    CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_wf_ApiClientAuditLog_CreatedAt DEFAULT (SYSUTCDATETIME())
  );
END;
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_wf_ApiClientAuditLog_KeyId_CreatedAt'
    AND object_id = OBJECT_ID('wf.ApiClientAuditLog')
)
BEGIN
  CREATE INDEX IX_wf_ApiClientAuditLog_KeyId_CreatedAt ON wf.ApiClientAuditLog (KeyId, CreatedAt DESC);
END;
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_wf_ApiClientAuditLog_CreatedAt'
    AND object_id = OBJECT_ID('wf.ApiClientAuditLog')
)
BEGIN
  CREATE INDEX IX_wf_ApiClientAuditLog_CreatedAt ON wf.ApiClientAuditLog (CreatedAt DESC);
END;
GO
