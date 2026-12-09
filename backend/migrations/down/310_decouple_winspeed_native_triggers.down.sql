-- @transaction
-- Rollback for migration 310: restores wf.sp_CouponBridgeAssertDocument to its migration 270 definition.
-- Note: Re-installing custom triggers on dbo.* is an explicit DBA action via migrations 224/230/234 and native-writer-release.ps1.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.sp_CouponBridgeAssertDocument', 'P') IS NULL
    EXEC('CREATE PROCEDURE wf.sp_CouponBridgeAssertDocument AS RETURN');
GO

ALTER PROCEDURE wf.sp_CouponBridgeAssertDocument @native int AS
BEGIN
    SET NOCOUNT ON;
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
