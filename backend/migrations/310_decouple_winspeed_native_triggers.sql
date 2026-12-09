-- @transaction
-- Migration 310: Decouple WinSpeed native tables from synchronous Sale-App triggers.
-- Drops all 11 custom Sale-App triggers on dbo.* (active + dormant), disables
-- NATIVE-116-DIRECT-v1 and 116-BRIDGE-v1 contracts, and bypasses bridge proof checks
-- in wf.sp_CouponBridgeAssertDocument when 116-BRIDGE-v1 is disabled.
-- Preserves wf.fn_Native116HooksReady, wf.usp_ReadNativeDocumentMetadata,
-- wf.usp_ReadInitialInvoiceMetadata, and wf.NativeWriterContract.IsEnabled.
-- SQL Server 2008 R2 compatible (compat level 80).
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF IS_SRVROLEMEMBER('sysadmin') = 1
   OR IS_MEMBER('db_owner') = 1
   OR HAS_PERMS_BY_NAME(N'dbo.WFCoupon', N'OBJECT', N'ALTER') = 1
BEGIN
    EXEC(N'
        DECLARE @stageEventId bigint;
        IF OBJECT_ID(N''wf.Native116Stage'', N''U'') IS NOT NULL AND EXISTS (SELECT 1 FROM wf.Native116Stage WHERE State = ''PENDING'')
        BEGIN
            INSERT wf.ChangeEvent (EntityType, EntityId, Action, ReasonCode, ReasonText, UserId, ActorUserId, BeforeJson, AfterJson)
            VALUES (
                ''NATIVE116_DECOUPLE'',
                ''ALL_PENDING'',
                ''DECOUPLE_STAGE_CLOSE'',
                ''ADMIN_RECOVERY'',
                N''Migration 310: retire pending Native116Stage without altering dbo.WFCoupon.RemaQty'',
                ''MIGRATION_310'',
                ''MIGRATION_310'',
                N''{"state":"PENDING"}'',
                N''{"state":"RECOVERED","nativeAuditFabricated":false,"balancePreserved":true}''
            );
            SET @stageEventId = SCOPE_IDENTITY();

            UPDATE wf.Native116Stage
            SET State = ''RECOVERED'',
                CompletedAtUtc = GETUTCDATE(),
                FinalAuditId = @stageEventId
            WHERE State = ''PENDING'';
        END;

        IF OBJECT_ID(N''wf.CouponBridgePermit'', N''U'') IS NOT NULL
        BEGIN
            UPDATE wf.CouponBridgePermit
            SET State = ''CANCELLED'',
                ReleasedAtUtc = GETUTCDATE()
            WHERE ReleasedAtUtc IS NULL
              AND State IN (''APPROVED'', ''STARTED'');

            UPDATE wf.CouponBridgePermit
            SET ReleasedAtUtc = GETUTCDATE()
            WHERE ReleasedAtUtc IS NULL
              AND State = ''COMPLETE'';
        END;

        IF OBJECT_ID(N''wf.Native116Contract'', N''U'') IS NOT NULL
            UPDATE wf.Native116Contract SET Enabled = 0 WHERE Version = ''NATIVE-116-DIRECT-v1'' AND Enabled <> 0;

        IF OBJECT_ID(N''wf.CouponBridgeContract'', N''U'') IS NOT NULL
            UPDATE wf.CouponBridgeContract SET Enabled = 0 WHERE Version = ''116-BRIDGE-v1'' AND Enabled <> 0;

        IF OBJECT_ID(N''wf.Native116HookContract'', N''U'') IS NOT NULL
            DELETE FROM wf.Native116HookContract;

        IF OBJECT_ID(N''dbo.WF_CouponNativeConsume'', N''TR'') IS NOT NULL DROP TRIGGER dbo.WF_CouponNativeConsume;
        IF OBJECT_ID(N''dbo.WF_CouponReservationGuard'', N''TR'') IS NOT NULL DROP TRIGGER dbo.WF_CouponReservationGuard;
        IF OBJECT_ID(N''dbo.WF_CouponNativeEditBalanceHook'', N''TR'') IS NOT NULL DROP TRIGGER dbo.WF_CouponNativeEditBalanceHook;
        IF OBJECT_ID(N''dbo.WF_CouponNativeEditHoldGuard'', N''TR'') IS NOT NULL DROP TRIGGER dbo.WF_CouponNativeEditHoldGuard;
        IF OBJECT_ID(N''dbo.WF_CouponNativeEditHeadHook'', N''TR'') IS NOT NULL DROP TRIGGER dbo.WF_CouponNativeEditHeadHook;
        IF OBJECT_ID(N''dbo.WF_CouponEvidenceHeaderFence'', N''TR'') IS NOT NULL DROP TRIGGER dbo.WF_CouponEvidenceHeaderFence;
        IF OBJECT_ID(N''dbo.WF_CouponNativeEditDetailHook'', N''TR'') IS NOT NULL DROP TRIGGER dbo.WF_CouponNativeEditDetailHook;
        IF OBJECT_ID(N''dbo.WF_CouponEvidenceDetailFence'', N''TR'') IS NOT NULL DROP TRIGGER dbo.WF_CouponEvidenceDetailFence;
        IF OBJECT_ID(N''dbo.WF_CouponEvidenceInsertFence'', N''TR'') IS NOT NULL DROP TRIGGER dbo.WF_CouponEvidenceInsertFence;
        IF OBJECT_ID(N''dbo.WF_CouponPrepareEvidence'', N''TR'') IS NOT NULL DROP TRIGGER dbo.WF_CouponPrepareEvidence;
        IF OBJECT_ID(N''dbo.WF_Native116AuditHook'', N''TR'') IS NOT NULL DROP TRIGGER dbo.WF_Native116AuditHook;
    ');
END
ELSE
BEGIN
    IF EXISTS (
        SELECT 1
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
        )
    )
    OR (OBJECT_ID(N'wf.Native116Contract', N'U') IS NOT NULL
        AND EXISTS (SELECT 1 FROM wf.Native116Contract WHERE Version = 'NATIVE-116-DIRECT-v1' AND Enabled <> 0))
    OR (OBJECT_ID(N'wf.CouponBridgeContract', N'U') IS NOT NULL
        AND EXISTS (SELECT 1 FROM wf.CouponBridgeContract WHERE Version = '116-BRIDGE-v1' AND Enabled <> 0))
    OR (OBJECT_ID(N'wf.Native116Stage', N'U') IS NOT NULL
        AND EXISTS (SELECT 1 FROM wf.Native116Stage WHERE State = 'PENDING'))
    OR (OBJECT_ID(N'wf.CouponBridgePermit', N'U') IS NOT NULL
        AND EXISTS (SELECT 1 FROM wf.CouponBridgePermit WHERE ReleasedAtUtc IS NULL AND State <> 'CANCELLED'))
    BEGIN
        RAISERROR('MIGRATION_310_REQUIRES_DBA_PREREQ: Run docs/deploy/r740/sql/one-off/2026-12-09-decouple-winspeed-native-triggers.sql as DBA first', 16, 1);
        RETURN;
    END;
END;
GO

IF OBJECT_ID('wf.sp_CouponBridgeAssertDocument', 'P') IS NULL
    EXEC('CREATE PROCEDURE wf.sp_CouponBridgeAssertDocument AS RETURN');
GO

ALTER PROCEDURE wf.sp_CouponBridgeAssertDocument @native int AS
BEGIN
    SET NOCOUNT ON;
    IF NOT EXISTS (
        SELECT 1
        FROM wf.CouponBridgeContract WITH (HOLDLOCK)
        WHERE Version = '116-BRIDGE-v1' AND Enabled = 1
    )
        RETURN;

    DECLARE @h nvarchar(max), @l nvarchar(max);
    EXEC wf.sp_CouponBridgePhysical @native, @h OUTPUT, @l OUTPUT;
    IF EXISTS (
        SELECT 1
        FROM wf.CouponBridgePermit WITH (UPDLOCK, HOLDLOCK)
        WHERE NativeId = @native AND ReleasedAtUtc IS NULL AND State <> 'CANCELLED'
    )
    OR NOT EXISTS (
        SELECT 1
        FROM wf.CouponBridgeDocument WITH (UPDLOCK, HOLDLOCK)
        WHERE NativeId = @native AND State = 'ACTIVE' AND HeaderProof = @h AND LineProof = @l
    )
    BEGIN
        RAISERROR('BRIDGE_CURRENT_DOCUMENT_PROOF_REQUIRED', 16, 1);
        RETURN;
    END;
END;
GO
