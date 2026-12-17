-- @transaction
-- Migration 320:
-- Device Audit Trail & Shared-Device Security Alerts:
-- 1. Create wf.ClientDevice with non-clustered indexes on SignatureHash, LastSeenAt, AssignedOwnerUserId.
-- 2. Create wf.UserDeviceBinding with composite PK (UserId, DeviceId) and non-clustered indexes.
-- 3. Create wf.DeviceSecurityAlert with status CHECK constraint and non-clustered indexes.
-- 4. Add DeviceId column and non-clustered index IX_ApiAuditLog_Device_Time to wf.ApiAuditLog.
-- 5. Seed DEVICE_ALERT_LINE_PUSH_ENABLED = 'false' in wf.SystemSetting.
-- SQL Server 2008 R2 compatible (compat level 80). Zero filtered indexes. Zero dbo.* DDL/DML.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

-- 1. wf.ClientDevice
IF OBJECT_ID('wf.ClientDevice', 'U') IS NULL
BEGIN
    CREATE TABLE wf.ClientDevice (
        DeviceId            NVARCHAR(64)  NOT NULL CONSTRAINT PK_ClientDevice PRIMARY KEY,
        SignatureHash       NVARCHAR(64)  NULL,
        DeviceType          VARCHAR(20)   NOT NULL CONSTRAINT DF_ClientDevice_DeviceType DEFAULT ('UNKNOWN'),
        DeviceModel         NVARCHAR(120) NULL,
        OsName              NVARCHAR(80)  NULL,
        BrowserName         NVARCHAR(80)  NULL,
        GpuRenderer         NVARCHAR(160) NULL,
        ScreenSpec          NVARCHAR(40)  NULL,
        PlatformMetaJson    NVARCHAR(MAX) NULL,
        LastIpAddress       NVARCHAR(80)  NULL,
        LastUserAgent       NVARCHAR(500) NULL,
        DeviceLabel         NVARCHAR(120) NULL,
        AssignedOwnerUserId INT           NULL,
        AssetTag            NVARCHAR(60)  NULL,
        CompanySimPhone     NVARCHAR(40)  NULL,
        IsAllowedShared     BIT           NOT NULL CONSTRAINT DF_ClientDevice_IsAllowedShared DEFAULT (0),
        SharedReason        NVARCHAR(250) NULL,
        AdminNotes          NVARCHAR(500) NULL,
        UpdatedBy           INT           NULL,
        UpdatedAt           DATETIME2     NULL,
        FirstSeenAt         DATETIME2     NOT NULL CONSTRAINT DF_ClientDevice_FirstSeenAt DEFAULT (GETUTCDATE()),
        LastSeenAt          DATETIME2     NOT NULL CONSTRAINT DF_ClientDevice_LastSeenAt DEFAULT (GETUTCDATE()),
        TotalRequests       BIGINT        NOT NULL CONSTRAINT DF_ClientDevice_TotalRequests DEFAULT (0)
    );
END;
GO

IF NOT EXISTS (
    SELECT 1
    FROM sys.indexes
    WHERE object_id = OBJECT_ID('wf.ClientDevice')
      AND name = 'IX_ClientDevice_SignatureHash'
)
    CREATE NONCLUSTERED INDEX IX_ClientDevice_SignatureHash
        ON wf.ClientDevice (SignatureHash);
GO

IF NOT EXISTS (
    SELECT 1
    FROM sys.indexes
    WHERE object_id = OBJECT_ID('wf.ClientDevice')
      AND name = 'IX_ClientDevice_LastSeenAt'
)
    CREATE NONCLUSTERED INDEX IX_ClientDevice_LastSeenAt
        ON wf.ClientDevice (LastSeenAt DESC);
GO

IF NOT EXISTS (
    SELECT 1
    FROM sys.indexes
    WHERE object_id = OBJECT_ID('wf.ClientDevice')
      AND name = 'IX_ClientDevice_AssignedOwner'
)
    CREATE NONCLUSTERED INDEX IX_ClientDevice_AssignedOwner
        ON wf.ClientDevice (AssignedOwnerUserId);
GO

-- 2. wf.UserDeviceBinding
IF OBJECT_ID('wf.UserDeviceBinding', 'U') IS NULL
BEGIN
    CREATE TABLE wf.UserDeviceBinding (
        UserId         INT          NOT NULL,
        DeviceId       NVARCHAR(64) NOT NULL,
        FirstSeenAt    DATETIME2    NOT NULL CONSTRAINT DF_UserDeviceBinding_FirstSeenAt DEFAULT (GETUTCDATE()),
        LastSeenAt     DATETIME2    NOT NULL CONSTRAINT DF_UserDeviceBinding_LastSeenAt DEFAULT (GETUTCDATE()),
        LastLoginAt    DATETIME2    NULL,
        LoginCount     INT          NOT NULL CONSTRAINT DF_UserDeviceBinding_LoginCount DEFAULT (0),
        RequestCount   BIGINT       NOT NULL CONSTRAINT DF_UserDeviceBinding_RequestCount DEFAULT (0),
        LastIpAddress  NVARCHAR(80) NULL,
        LastAuthMethod VARCHAR(20)  NULL,
        CONSTRAINT PK_UserDeviceBinding PRIMARY KEY (UserId, DeviceId)
    );
END;
GO

IF NOT EXISTS (
    SELECT 1
    FROM sys.indexes
    WHERE object_id = OBJECT_ID('wf.UserDeviceBinding')
      AND name = 'IX_UserDeviceBinding_Device_LastSeen'
)
    CREATE NONCLUSTERED INDEX IX_UserDeviceBinding_Device_LastSeen
        ON wf.UserDeviceBinding (DeviceId, LastSeenAt DESC);
GO

IF NOT EXISTS (
    SELECT 1
    FROM sys.indexes
    WHERE object_id = OBJECT_ID('wf.UserDeviceBinding')
      AND name = 'IX_UserDeviceBinding_User_Req'
)
    CREATE NONCLUSTERED INDEX IX_UserDeviceBinding_User_Req
        ON wf.UserDeviceBinding (UserId, RequestCount DESC);
GO

-- 3. wf.DeviceSecurityAlert
IF OBJECT_ID('wf.DeviceSecurityAlert', 'U') IS NULL
BEGIN
    CREATE TABLE wf.DeviceSecurityAlert (
        AlertId         BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_DeviceSecurityAlert PRIMARY KEY,
        DeviceId        NVARCHAR(64)  NOT NULL,
        Severity        VARCHAR(16)   NOT NULL CONSTRAINT DF_DeviceSecurityAlert_Severity DEFAULT ('CRITICAL'),
        AlertType       VARCHAR(40)   NOT NULL CONSTRAINT DF_DeviceSecurityAlert_Type DEFAULT ('SHARED_DEVICE_MULTI_USER'),
        Status          VARCHAR(20)   NOT NULL CONSTRAINT DF_DeviceSecurityAlert_Status DEFAULT ('OPEN')
                        CONSTRAINT CK_DeviceSecurityAlert_Status CHECK (Status IN ('OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'DISMISSED_KIOSK')),
        UserIdsCsv      NVARCHAR(500) NOT NULL,
        UserCount       INT           NOT NULL,
        TriggerUserId   INT           NOT NULL,
        PreviousUserId  INT           NULL,
        Summary         NVARCHAR(500) NOT NULL,
        DetailsJson     NVARCHAR(MAX) NULL,
        FirstDetectedAt DATETIME2     NOT NULL CONSTRAINT DF_DeviceSecurityAlert_FirstDetected DEFAULT (GETUTCDATE()),
        LastDetectedAt  DATETIME2     NOT NULL CONSTRAINT DF_DeviceSecurityAlert_LastDetected DEFAULT (GETUTCDATE()),
        OccurrenceCount INT           NOT NULL CONSTRAINT DF_DeviceSecurityAlert_OccurrenceCount DEFAULT (1),
        LastNotifiedAt  DATETIME2     NULL,
        ResolvedBy      INT           NULL,
        ResolvedAt      DATETIME2     NULL,
        ResolutionNote  NVARCHAR(500) NULL
    );
END;
GO

IF NOT EXISTS (
    SELECT 1
    FROM sys.indexes
    WHERE object_id = OBJECT_ID('wf.DeviceSecurityAlert')
      AND name = 'IX_DeviceSecurityAlert_Status_LastDetected'
)
    CREATE NONCLUSTERED INDEX IX_DeviceSecurityAlert_Status_LastDetected
        ON wf.DeviceSecurityAlert (Status, LastDetectedAt DESC);
GO

IF NOT EXISTS (
    SELECT 1
    FROM sys.indexes
    WHERE object_id = OBJECT_ID('wf.DeviceSecurityAlert')
      AND name = 'IX_DeviceSecurityAlert_Device_Status'
)
    CREATE NONCLUSTERED INDEX IX_DeviceSecurityAlert_Device_Status
        ON wf.DeviceSecurityAlert (DeviceId, Status);
GO

-- 4. wf.ApiAuditLog.DeviceId column + index
IF OBJECT_ID('wf.ApiAuditLog', 'U') IS NOT NULL
   AND COL_LENGTH('wf.ApiAuditLog', 'DeviceId') IS NULL
BEGIN
    ALTER TABLE wf.ApiAuditLog ADD DeviceId NVARCHAR(64) NULL;
END;
GO

IF OBJECT_ID('wf.ApiAuditLog', 'U') IS NOT NULL
   AND COL_LENGTH('wf.ApiAuditLog', 'DeviceId') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1
       FROM sys.indexes
       WHERE object_id = OBJECT_ID('wf.ApiAuditLog')
         AND name = 'IX_ApiAuditLog_Device_Time'
   )
BEGIN
    CREATE NONCLUSTERED INDEX IX_ApiAuditLog_Device_Time
        ON wf.ApiAuditLog (DeviceId, CreatedAt DESC);
END;
GO

-- 5. Seed wf.SystemSetting
IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
   AND NOT EXISTS (
       SELECT 1
       FROM wf.SystemSetting
       WHERE SettingKey = N'DEVICE_ALERT_LINE_PUSH_ENABLED'
   )
BEGIN
    INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
    VALUES (
        N'DEVICE_ALERT_LINE_PUSH_ENABLED',
        N'false',
        N'Enable LINE OA push alert to ADMIN when shared-device CRITICAL alert triggers',
        GETUTCDATE()
    );
END;
GO
