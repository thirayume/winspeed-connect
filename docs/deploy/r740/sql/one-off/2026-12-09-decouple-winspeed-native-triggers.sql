-- R740 DBA prerequisite for migration 310 (least-privilege migrator cannot DROP TRIGGER on dbo.* or UPDATE DENY-protected wf.* tables).
-- Run as sysadmin / db_owner in each database (dbwins_worldfert9_uat, dbwins_worldfert2, dbwins_worldfert9) BEFORE deploy-r740.ps1 / migrate-company.sh:
--   sqlcmd -S R740-SRV\SQL2008 -E -b -I -d <db> -i docs\deploy\r740\sql\one-off\2026-12-09-decouple-winspeed-native-triggers.sql
-- Safe and idempotent; preserves wf.NativeWriterContract.IsEnabled and live dbo.WFCoupon.RemaQty.
SET NOCOUNT ON;
SET XACT_ABORT ON;
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO
IF IS_SRVROLEMEMBER('sysadmin') <> 1 AND IS_MEMBER('db_owner') <> 1
BEGIN
    RAISERROR('DBA_PERMISSION_REQUIRED', 16, 1);
    RETURN;
END;

DECLARE @pendingStages int = 0;
DECLARE @unreleasedPermits int = 0;
DECLARE @remainingTriggers int = 0;
DECLARE @stageEventId bigint = NULL;

IF OBJECT_ID(N'wf.Native116Stage', N'U') IS NOT NULL
    SELECT @pendingStages = COUNT(*) FROM wf.Native116Stage WHERE State = 'PENDING';
IF OBJECT_ID(N'wf.CouponBridgePermit', N'U') IS NOT NULL
    SELECT @unreleasedPermits = COUNT(*) FROM wf.CouponBridgePermit WHERE ReleasedAtUtc IS NULL AND State <> 'CANCELLED';

PRINT 'DB=' + DB_NAME() + ' PendingNative116Stages=' + CONVERT(varchar(20), @pendingStages) + ' UnreleasedPermits=' + CONVERT(varchar(20), @unreleasedPermits);

BEGIN TRY
    BEGIN TRANSACTION;

    IF OBJECT_ID(N'wf.Native116Stage', N'U') IS NOT NULL AND EXISTS (SELECT 1 FROM wf.Native116Stage WHERE State = 'PENDING')
    BEGIN
        INSERT wf.ChangeEvent (EntityType, EntityId, Action, ReasonCode, ReasonText, UserId, ActorUserId, BeforeJson, AfterJson)
        VALUES (
            'NATIVE116_DECOUPLE',
            'ALL_PENDING',
            'DECOUPLE_STAGE_CLOSE',
            'ADMIN_RECOVERY',
            N'Decouple WinSpeed triggers: retire pending Native116Stage without altering dbo.WFCoupon.RemaQty',
            'DBA',
            'DBA',
            N'{"state":"PENDING"}',
            N'{"state":"RECOVERED","nativeAuditFabricated":false,"balancePreserved":true}'
        );
        SET @stageEventId = SCOPE_IDENTITY();

        -- Never transition to COMPLETE (which fires wf.Native116CounterOnComplete) and never call sp_Native116RecoverBefore.
        UPDATE wf.Native116Stage
        SET State = 'RECOVERED',
            CompletedAtUtc = GETUTCDATE(),
            FinalAuditId = @stageEventId
        WHERE State = 'PENDING';
    END;

    IF OBJECT_ID(N'wf.CouponBridgePermit', N'U') IS NOT NULL
    BEGIN
        UPDATE wf.CouponBridgePermit
        SET State = 'CANCELLED',
            ReleasedAtUtc = GETUTCDATE()
        WHERE ReleasedAtUtc IS NULL
          AND State IN ('APPROVED', 'STARTED');

        UPDATE wf.CouponBridgePermit
        SET ReleasedAtUtc = GETUTCDATE()
        WHERE ReleasedAtUtc IS NULL
          AND State = 'COMPLETE';
    END;

    IF OBJECT_ID(N'wf.Native116Contract', N'U') IS NOT NULL
        UPDATE wf.Native116Contract SET Enabled = 0 WHERE Version = 'NATIVE-116-DIRECT-v1' AND Enabled <> 0;

    IF OBJECT_ID(N'wf.CouponBridgeContract', N'U') IS NOT NULL
        UPDATE wf.CouponBridgeContract SET Enabled = 0 WHERE Version = '116-BRIDGE-v1' AND Enabled <> 0;

    IF OBJECT_ID(N'wf.Native116HookContract', N'U') IS NOT NULL
        DELETE FROM wf.Native116HookContract;

    -- Drop all 11 custom Sale-App triggers on dbo.* (active + dormant). Vendor WinSpeed triggers remain untouched.
    IF OBJECT_ID(N'dbo.WF_CouponNativeConsume', N'TR') IS NOT NULL DROP TRIGGER dbo.WF_CouponNativeConsume;
    IF OBJECT_ID(N'dbo.WF_CouponReservationGuard', N'TR') IS NOT NULL DROP TRIGGER dbo.WF_CouponReservationGuard;
    IF OBJECT_ID(N'dbo.WF_CouponNativeEditBalanceHook', N'TR') IS NOT NULL DROP TRIGGER dbo.WF_CouponNativeEditBalanceHook;
    IF OBJECT_ID(N'dbo.WF_CouponNativeEditHoldGuard', N'TR') IS NOT NULL DROP TRIGGER dbo.WF_CouponNativeEditHoldGuard;
    IF OBJECT_ID(N'dbo.WF_CouponNativeEditHeadHook', N'TR') IS NOT NULL DROP TRIGGER dbo.WF_CouponNativeEditHeadHook;
    IF OBJECT_ID(N'dbo.WF_CouponEvidenceHeaderFence', N'TR') IS NOT NULL DROP TRIGGER dbo.WF_CouponEvidenceHeaderFence;
    IF OBJECT_ID(N'dbo.WF_CouponNativeEditDetailHook', N'TR') IS NOT NULL DROP TRIGGER dbo.WF_CouponNativeEditDetailHook;
    IF OBJECT_ID(N'dbo.WF_CouponEvidenceDetailFence', N'TR') IS NOT NULL DROP TRIGGER dbo.WF_CouponEvidenceDetailFence;
    IF OBJECT_ID(N'dbo.WF_CouponEvidenceInsertFence', N'TR') IS NOT NULL DROP TRIGGER dbo.WF_CouponEvidenceInsertFence;
    IF OBJECT_ID(N'dbo.WF_CouponPrepareEvidence', N'TR') IS NOT NULL DROP TRIGGER dbo.WF_CouponPrepareEvidence;
    IF OBJECT_ID(N'dbo.WF_Native116AuditHook', N'TR') IS NOT NULL DROP TRIGGER dbo.WF_Native116AuditHook;

    SELECT @remainingTriggers = COUNT(*)
    FROM sys.triggers
    WHERE name IN (
        N'WF_CouponNativeConsume',
        N'WF_CouponReservationGuard',
        N'WF_CouponNativeEditBalanceHook',
        N'WF_CouponNativeEditHoldGuard',
        N'WF_CouponNativeEditHeadHook',
        N'WF_CouponEvidenceHeaderFence',
        N'WF_CouponNativeEditDetailHook',
        N'WF_CouponEvidenceDetailFence',
        N'WF_CouponEvidenceInsertFence',
        N'WF_CouponPrepareEvidence',
        N'WF_Native116AuditHook'
    );

    IF @remainingTriggers <> 0
    BEGIN
        RAISERROR('DECOUPLE_CUSTOM_DBO_TRIGGERS_REMAINING', 16, 1);
        RETURN;
    END;

    IF OBJECT_ID(N'wf.ChangeEvent', N'U') IS NOT NULL
        INSERT wf.ChangeEvent (EntityType, EntityId, Action, ReasonCode, ReasonText, UserId, ActorUserId, BeforeJson, AfterJson)
        VALUES (
            'NATIVE_TRIGGER_DECOUPLE',
            DB_NAME(),
            'DROP_CUSTOM_DBO_TRIGGERS',
            'DECOUPLE_HOTFIX',
            N'Dropped all 11 custom Sale-App triggers on dbo.* and disabled Native116/CouponBridge contracts',
            'DBA',
            'DBA',
            N'{"customTriggers":11}',
            N'{"customTriggers":0,"native116Enabled":false,"bridgeEnabled":false}'
        );

    COMMIT TRANSACTION;

    SELECT
        'DECOUPLE_DBA_PREREQ_OK' AS Result,
        DB_NAME() AS DatabaseName,
        @pendingStages AS RetiredPendingStages,
        @unreleasedPermits AS ClosedUnreleasedPermits,
        @remainingTriggers AS RemainingCustomTriggers;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    DECLARE @err nvarchar(2048);
    SET @err = ERROR_MESSAGE();
    RAISERROR('%s', 16, 1, @err);
END CATCH;
GO
