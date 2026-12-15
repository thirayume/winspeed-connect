-- One-off Repair Script for Dec 2026 Open Sale-App Cut-Ticket 103 Bookings (dbwins_worldfert9)
-- Rewrites dbo.SOHDRemark to compact <=3-line format with grouped I/K & C/D references via
-- Migration 315 (wf.usp_WriteBookingDescription), and fixes missing '(ตัดตั๋ว)' on open
-- DraftReserved pure cut-ticket dbo.SOHD.TransRegistration (e.g. I69-05728).
-- Prerequisites: Migration 315 MUST be applied first.
-- Rehearsal: Always run first on UAT (dbwins_worldfert9_uat) with @Apply = 0 (preview),
--            then test @Apply = 1 inside a rolled-back transaction before running on PROD.
-- Example preview:
--   sqlcmd -S R740-SRV\SQL2008 -E -b -I -d dbwins_worldfert9_uat -i docs\deploy\r740\sql\one-off\20261216_repair_dec_so_remark_3lines_and_refs.sql
-- Security: Zero hardcoded staff names, customer names, or credentials.
-- SQL Server 2008 R2 compatible (compat level 80).

SET NOCOUNT ON;
SET XACT_ABORT ON;
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_PADDING ON;
SET ANSI_WARNINGS ON;
SET CONCAT_NULL_YIELDS_NULL ON;
SET ARITHABORT ON;
SET NUMERIC_ROUNDABORT OFF;
GO

DECLARE @Apply BIT;
SET @Apply = 0; -- 0 = Preview & ROLLBACK (safe dry-run); set to 1 ONLY after reviewing preview output

IF OBJECT_ID('wf.fn_ShortCutTicketGoodName', 'FN') IS NULL
 OR OBJECT_ID('wf.usp_AppendBookingTextMax', 'P') IS NULL
 OR OBJECT_ID('wf.fn_BookingNoteRowsMax', 'TF') IS NULL
 OR OBJECT_ID('wf.usp_WriteBookingDescription', 'P') IS NULL
 OR OBJECT_ID('wf.sp_SyncDraftNative103', 'P') IS NULL
 OR OBJECT_ID('wf.fn_IsNativeDocumentTarget', 'FN') IS NULL
BEGIN
    RAISERROR('REPAIR_PREREQUISITE_MISSING: Apply migration 315 first.', 16, 1);
    RETURN;
END;

IF wf.fn_IsNativeDocumentTarget() <> 1
BEGIN
    PRINT 'Skipping repair: wf.fn_IsNativeDocumentTarget() <> 1 (database: ' + DB_NAME() + ').';
    RETURN;
END;

BEGIN TRY
    BEGIN TRANSACTION;

    PRINT 'DB=' + DB_NAME() + ' Apply=' + CONVERT(varchar(1), @Apply);

    DECLARE @Targets TABLE (
        SOID INT PRIMARY KEY,
        DocuNo VARCHAR(30),
        DocuDate DATE,
        Kind VARCHAR(20),
        DraftId INT NULL,
        IsMixed BIT,
        IsPureCut BIT,
        BeforeTransReg NVARCHAR(60),
        AfterTransReg NVARCHAR(60),
        BeforeLines INT,
        AfterLines INT,
        BeforeL1 NVARCHAR(255),
        BeforeL2 NVARCHAR(255),
        BeforeL3 NVARCHAR(255),
        BeforeL4Plus NVARCHAR(MAX),
        AfterL1 NVARCHAR(255),
        AfterL2 NVARCHAR(255),
        AfterL3 NVARCHAR(255),
        AfterL4Plus NVARCHAR(MAX),
        Changed BIT
    );

    INSERT INTO @Targets (
        SOID, DocuNo, DocuDate, Kind, DraftId, IsMixed, IsPureCut,
        BeforeTransReg, AfterTransReg, BeforeLines, AfterLines,
        BeforeL1, BeforeL2, BeforeL3, BeforeL4Plus,
        AfterL1, AfterL2, AfterL3, AfterL4Plus, Changed
    )
    SELECT
        h.SOID,
        RTRIM(h.DocuNo),
        CAST(h.DocuDate AS DATE),
        CASE WHEN ext.SOID IS NOT NULL THEN 'Confirmed' ELSE 'DraftReserved' END,
        CASE WHEN ext.SOID IS NOT NULL THEN NULL ELSE so.Id END,
        0,
        0,
        LTRIM(RTRIM(ISNULL(h.TransRegistration, N''))),
        LTRIM(RTRIM(ISNULL(h.TransRegistration, N''))),
        (SELECT COUNT(*) FROM dbo.SOHDRemark r WHERE r.SOID = h.SOID),
        0,
        (SELECT TOP 1 r.Remark FROM dbo.SOHDRemark r WHERE r.SOID = h.SOID AND r.ListNo = 1),
        (SELECT TOP 1 r.Remark FROM dbo.SOHDRemark r WHERE r.SOID = h.SOID AND r.ListNo = 2),
        (SELECT TOP 1 r.Remark FROM dbo.SOHDRemark r WHERE r.SOID = h.SOID AND r.ListNo = 3),
        STUFF((
            SELECT N' | ' + r.Remark
            FROM dbo.SOHDRemark r
            WHERE r.SOID = h.SOID AND r.ListNo >= 4
            ORDER BY r.ListNo
            FOR XML PATH(''), TYPE
        ).value('.', 'NVARCHAR(MAX)'), 1, 3, N''),
        NULL, NULL, NULL, NULL,
        0
    FROM dbo.SOHD h WITH (UPDLOCK, HOLDLOCK)
    LEFT JOIN wf.SalesOrderExt ext WITH (UPDLOCK, HOLDLOCK)
        ON ext.SOID = CONVERT(VARCHAR(50), h.SOID)
    OUTER APPLY (
        SELECT TOP 1 o.Id
        FROM wf.SalesOrder o WITH (UPDLOCK, HOLDLOCK)
        WHERE o.ReservedSOID = h.SOID
          AND o.Status = 'DRAFT'
        ORDER BY o.Id DESC
    ) so
    WHERE h.DocuType = 103
      AND h.DocuDate >= '2026-12-01'
      AND ISNULL(h.DocuStatus, 'N') <> 'C'
      AND (ext.SOID IS NOT NULL OR so.Id IS NOT NULL)
      AND NOT EXISTS (
          SELECT 1
          FROM dbo.SODT d104 WITH (NOLOCK)
          JOIN dbo.SOHD h104 WITH (NOLOCK) ON h104.SOID = d104.SOID
          WHERE d104.RefSOID = h.SOID
            AND h104.DocuType = 104
            AND ISNULL(h104.DocuStatus, 'N') <> 'C'
      )
      AND NOT EXISTS (
          SELECT 1
          FROM dbo.SOHD h104 WITH (NOLOCK)
          WHERE h104.DocuType = 104
            AND ISNULL(h104.DocuStatus, 'N') <> 'C'
            AND h104.CustID = h.CustID
            AND h104.BrchID = h.BrchID
            AND h104.RefNo = COALESCE(NULLIF(RTRIM(ISNULL(h.AppvDocuNo, '')), ''), RTRIM(h.DocuNo))
      )
      AND (
          (
              ext.SOID IS NOT NULL
              AND (
                  EXISTS (
                      SELECT 1
                      FROM wf.SalesOrderLineExt le WITH (NOLOCK)
                      WHERE le.SOID = CONVERT(VARCHAR(50), h.SOID)
                        AND ISNULL(le.IsGiveaway, 0) = 0
                        AND (
                            ISNULL(le.IsCouponDrawn, 0) = 1
                            OR ISNULL(le.IsControlTicketDrawn, 0) = 1
                            OR le.CouponReservationId IS NOT NULL
                            OR le.ExcludedGoodId IS NOT NULL
                        )
                  )
                  OR EXISTS (
                      SELECT 1
                      FROM wf.CouponReservation cr WITH (NOLOCK)
                      WHERE cr.CarrierSoId = CONVERT(VARCHAR(50), h.SOID)
                        AND cr.Status IN ('RESERVED', 'COMMITTED', 'REDEEMED')
                  )
              )
          )
          OR (
              ext.SOID IS NULL AND so.Id IS NOT NULL
              AND (
                  EXISTS (
                      SELECT 1
                      FROM wf.SalesOrderLine sol WITH (NOLOCK)
                      WHERE sol.SoId = so.Id
                        AND ISNULL(sol.IsGiveaway, 0) = 0
                        AND (
                            ISNULL(sol.IsCouponDrawn, 0) = 1
                            OR ISNULL(sol.IsControlTicketDrawn, 0) = 1
                            OR sol.CouponReservationId IS NOT NULL
                        )
                  )
                  OR EXISTS (
                      SELECT 1
                      FROM wf.CouponReservation cr WITH (NOLOCK)
                      WHERE cr.Status IN ('RESERVED', 'COMMITTED', 'REDEEMED')
                        AND (
                            cr.CarrierSoId = CONVERT(VARCHAR(50), so.Id)
                            OR cr.CarrierSoId = CONVERT(VARCHAR(50), h.SOID)
                        )
                  )
              )
          )
      );

    DECLARE @CurSoid INT, @CurKind VARCHAR(20), @CurDraftId INT, @CurBeforePlate NVARCHAR(60),
            @CurSoidStr VARCHAR(50), @CurPurchased INT, @CurCut INT, @CurHasActiveRes BIT,
            @CurIsMixed BIT, @CurIsPureCut BIT, @CurEffectivePlate NVARCHAR(30);

    DECLARE cur_targets CURSOR LOCAL FAST_FORWARD FOR
        SELECT SOID, Kind, DraftId, BeforeTransReg
        FROM @Targets
        ORDER BY SOID;

    OPEN cur_targets;
    FETCH NEXT FROM cur_targets INTO @CurSoid, @CurKind, @CurDraftId, @CurBeforePlate;

    WHILE @@FETCH_STATUS = 0
    BEGIN
        SET @CurSoidStr = CONVERT(VARCHAR(50), @CurSoid);
        SET @CurIsMixed = 0;
        SET @CurIsPureCut = 0;

        IF @CurKind = 'DraftReserved' AND @CurDraftId IS NOT NULL
        BEGIN
            SET @CurHasActiveRes = CASE
                WHEN EXISTS (
                    SELECT 1 FROM wf.CouponReservation cr WITH (NOLOCK)
                    WHERE cr.Status IN ('RESERVED', 'COMMITTED', 'REDEEMED')
                      AND (cr.CarrierSoId = @CurSoidStr OR cr.CarrierSoId = CONVERT(VARCHAR(50), @CurDraftId))
                ) THEN 1 ELSE 0
            END;

            SELECT @CurPurchased = COUNT(*)
            FROM wf.SalesOrderLine sol WITH (NOLOCK)
            WHERE sol.SoId = @CurDraftId
              AND ISNULL(sol.IsGiveaway, 0) = 0
              AND ISNULL(sol.IsCouponDrawn, 0) = 0
              AND ISNULL(sol.IsControlTicketDrawn, 0) = 0
              AND sol.CouponReservationId IS NULL;

            SELECT @CurCut = COUNT(*)
            FROM wf.SalesOrderLine sol WITH (NOLOCK)
            WHERE sol.SoId = @CurDraftId
              AND ISNULL(sol.IsGiveaway, 0) = 0
              AND (ISNULL(sol.IsCouponDrawn, 0) = 1 OR ISNULL(sol.IsControlTicketDrawn, 0) = 1 OR sol.CouponReservationId IS NOT NULL);

            IF @CurPurchased = 0 AND (@CurCut > 0 OR @CurHasActiveRes = 1)
                SET @CurIsPureCut = 1;
            IF @CurPurchased > 0 AND @CurCut > 0
                SET @CurIsMixed = 1;

            SET @CurEffectivePlate = LTRIM(RTRIM(ISNULL(@CurBeforePlate, N'')));
            IF @CurIsMixed = 1
            BEGIN
                SET @CurEffectivePlate = LTRIM(RTRIM(REPLACE(REPLACE(@CurEffectivePlate, N' (ตัดตั๋ว)', N''), N'(ตัดตั๋ว)', N'')));
                WHILE CHARINDEX(N'  ', @CurEffectivePlate) > 0
                    SET @CurEffectivePlate = REPLACE(@CurEffectivePlate, N'  ', N' ');
            END
            ELSE IF @CurIsPureCut = 1
                 AND @CurEffectivePlate <> N''
                 AND @CurEffectivePlate NOT IN (N'ยังไม่ระบุรถ', N'ไม่ระบุทะเบียนรถ', N'ไม่ต้องระบุรถ', N'ตั๋วคุม')
                 AND @CurEffectivePlate NOT LIKE N'ตั๋วคุม%'
                 AND CHARINDEX(N'ตัดตั๋ว', @CurEffectivePlate) = 0
                 AND LEN(@CurEffectivePlate) <= 20
            BEGIN
                SET @CurEffectivePlate = @CurEffectivePlate + N' (ตัดตั๋ว)';
            END;

            IF @CurEffectivePlate <> LTRIM(RTRIM(ISNULL(@CurBeforePlate, N'')))
            BEGIN
                UPDATE dbo.SOHD
                SET TransRegistration = @CurEffectivePlate
                WHERE SOID = @CurSoid AND DocuType = 103;
            END;

            EXEC wf.usp_WriteBookingDescription @CurSoidStr, @CurDraftId;
        END
        ELSE
        BEGIN
            EXEC wf.usp_WriteBookingDescription @CurSoidStr, NULL;
        END;

        UPDATE t
        SET t.IsMixed = @CurIsMixed,
            t.IsPureCut = @CurIsPureCut,
            t.AfterTransReg = LTRIM(RTRIM(ISNULL(h.TransRegistration, N''))),
            t.AfterLines = (SELECT COUNT(*) FROM dbo.SOHDRemark r WHERE r.SOID = @CurSoid),
            t.AfterL1 = (SELECT TOP 1 r.Remark FROM dbo.SOHDRemark r WHERE r.SOID = @CurSoid AND r.ListNo = 1),
            t.AfterL2 = (SELECT TOP 1 r.Remark FROM dbo.SOHDRemark r WHERE r.SOID = @CurSoid AND r.ListNo = 2),
            t.AfterL3 = (SELECT TOP 1 r.Remark FROM dbo.SOHDRemark r WHERE r.SOID = @CurSoid AND r.ListNo = 3),
            t.AfterL4Plus = STUFF((
                SELECT N' | ' + r.Remark
                FROM dbo.SOHDRemark r
                WHERE r.SOID = @CurSoid AND r.ListNo >= 4
                ORDER BY r.ListNo
                FOR XML PATH(''), TYPE
            ).value('.', 'NVARCHAR(MAX)'), 1, 3, N'')
        FROM @Targets t
        JOIN dbo.SOHD h ON h.SOID = t.SOID
        WHERE t.SOID = @CurSoid;

        FETCH NEXT FROM cur_targets INTO @CurSoid, @CurKind, @CurDraftId, @CurBeforePlate;
    END;

    CLOSE cur_targets;
    DEALLOCATE cur_targets;

    UPDATE @Targets
    SET Changed = CASE
        WHEN ISNULL(BeforeTransReg, N'') <> ISNULL(AfterTransReg, N'')
          OR BeforeLines <> AfterLines
          OR ISNULL(BeforeL1, N'') <> ISNULL(AfterL1, N'')
          OR ISNULL(BeforeL2, N'') <> ISNULL(AfterL2, N'')
          OR ISNULL(BeforeL3, N'') <> ISNULL(AfterL3, N'')
          OR ISNULL(BeforeL4Plus, N'') <> ISNULL(AfterL4Plus, N'')
        THEN 1 ELSE 0
    END;

    IF @Apply = 1
    BEGIN
        INSERT INTO wf.ChangeEvent (EntityType, EntityId, Action, BeforeJson, AfterJson, ReasonCode, ReasonText, UserId, ActorUserId)
        SELECT
            'ONE_OFF_REPAIR_103_REMARK_3LINES',
            CONVERT(VARCHAR(50), SOID),
            'REWRITE_REMARK_3LINES_AND_REFS',
            N'{"docuNo":"' + REPLACE(REPLACE(ISNULL(DocuNo, ''), N'\', N'\\'), N'"', N'\"')
                + N'","kind":"' + Kind
                + N'","transReg":"' + REPLACE(REPLACE(ISNULL(BeforeTransReg, N''), N'\', N'\\'), N'"', N'\"')
                + N'","lines":' + CONVERT(NVARCHAR(10), BeforeLines) + N'}',
            N'{"docuNo":"' + REPLACE(REPLACE(ISNULL(DocuNo, ''), N'\', N'\\'), N'"', N'\"')
                + N'","kind":"' + Kind
                + N'","transReg":"' + REPLACE(REPLACE(ISNULL(AfterTransReg, N''), N'\', N'\\'), N'"', N'\"')
                + N'","lines":' + CONVERT(NVARCHAR(10), AfterLines) + N'}',
            'REPAIR_20261216',
            N'Compact open Dec 2026 cut-ticket 103 SOHDRemark to <=3 lines with I/K and C/D refs',
            'DBA',
            'DBA'
        FROM @Targets
        WHERE Changed = 1;
    END;

    SELECT
        SOID, DocuNo, DocuDate, Kind,
        BeforeTransReg, AfterTransReg,
        BeforeLines, AfterLines,
        BeforeL1, BeforeL2, BeforeL3, BeforeL4Plus,
        AfterL1, AfterL2, AfterL3, AfterL4Plus,
        Changed
    FROM @Targets
    ORDER BY SOID;

    IF @Apply = 1
    BEGIN
        COMMIT TRANSACTION;
        PRINT 'REPAIR COMMITTED SUCCESSFULLY.';
    END
    ELSE
    BEGIN
        ROLLBACK TRANSACTION;
        PRINT 'PREVIEW COMPLETE (ROLLED BACK). Set @Apply = 1 to apply.';
    END;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    DECLARE @ErrMsg NVARCHAR(4000), @ErrSev INT, @ErrState INT;
    SELECT @ErrMsg = ERROR_MESSAGE(), @ErrSev = ERROR_SEVERITY(), @ErrState = ERROR_STATE();
    IF @ErrSev < 16 SET @ErrSev = 16;
    IF @ErrState < 1 SET @ErrState = 1;
    RAISERROR('%s', @ErrSev, @ErrState, @ErrMsg);
END CATCH;
GO
