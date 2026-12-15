-- @transaction
-- Migration 315:
-- Compact WinSpeed 103/104 booking descriptions (dbo.SOHDRemark) to fit within the
-- 3-line print ceiling (120 chars/line via wf.fn_BookingNoteRowsMax / wf.usp_AppendBookingTextMax),
-- shorten mixed cut-ticket product names via wf.fn_ShortCutTicketGoodName, append grouped
-- source I/K and coupon C/D references ('อ้างอิง ...'), greedily pack secondary lines with ' / ',
-- and ensure wf.sp_SyncDraftNative103 maintains '(ตัดตั๋ว)' on pure cut-ticket TransRegistration
-- and strips it on mixed bills.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.SalesOrder', 'U') IS NULL
 OR OBJECT_ID('wf.SalesOrderLine', 'U') IS NULL
 OR OBJECT_ID('wf.SalesOrderExt', 'U') IS NULL
 OR OBJECT_ID('wf.SalesOrderLineExt', 'U') IS NULL
 OR OBJECT_ID('wf.CouponReservation', 'U') IS NULL
 OR OBJECT_ID('wf.fn_BookingNoteRows', 'TF') IS NULL
 OR OBJECT_ID('wf.usp_ValidateBookingNote', 'P') IS NULL
 OR OBJECT_ID('wf.usp_AppendBookingText', 'P') IS NULL
 OR OBJECT_ID('wf.usp_WriteControlTicketRemark', 'P') IS NULL
 OR OBJECT_ID('wf.fn_ExtractFormulaName', 'FN') IS NULL
 OR OBJECT_ID('wf.usp_WriteBookingDescription', 'P') IS NULL
 OR OBJECT_ID('wf.sp_SyncDraftNative103', 'P') IS NULL
    RAISERROR('MIGRATION_315_PREREQUISITE_REQUIRED', 16, 1);
GO

IF OBJECT_ID('wf.fn_BookingNoteRowsMax', 'TF') IS NULL
    EXEC('CREATE FUNCTION wf.fn_BookingNoteRowsMax(@Text NVARCHAR(MAX), @MaxLen INT) RETURNS @Rows TABLE(Seq INT, Line NVARCHAR(255)) AS BEGIN RETURN END');
GO

ALTER FUNCTION wf.fn_BookingNoteRowsMax(@Text NVARCHAR(MAX), @MaxLen INT)
RETURNS @Rows TABLE(Seq INT, Line NVARCHAR(255))
AS
BEGIN
    DECLARE @Limit INT, @textLeft NVARCHAR(MAX), @part NVARCHAR(MAX), @nl INT, @cut INT, @space INT, @seq INT;
    SET @Limit = CASE
        WHEN ISNULL(@MaxLen, 100) < 1 THEN 1
        WHEN @MaxLen > 255 THEN 255
        ELSE @MaxLen
    END;
    SET @textLeft = REPLACE(REPLACE(REPLACE(ISNULL(@Text, N''), CHAR(13) + CHAR(10), CHAR(10)), CHAR(13), CHAR(10)), CHAR(9), N' ');
    SET @seq = 0;

    WHILE LEN(@textLeft) > 0
    BEGIN
        SET @nl = CHARINDEX(CHAR(10), @textLeft);
        IF @nl = 0
        BEGIN
            SET @part = @textLeft;
            SET @textLeft = N'';
        END
        ELSE
        BEGIN
            SET @part = SUBSTRING(@textLeft, 1, @nl - 1);
            SET @textLeft = SUBSTRING(@textLeft, @nl + 1, LEN(@textLeft));
        END;

        SET @part = LTRIM(RTRIM(@part));
        WHILE LEN(@part) > 0
        BEGIN
            SET @cut = LEN(@part);
            IF @cut > @Limit
            BEGIN
                SET @space = CHARINDEX(N' ', REVERSE(LEFT(@part, @Limit + 1)));
                SET @cut = CASE WHEN @space BETWEEN 1 AND @Limit THEN (@Limit + 1) - @space ELSE @Limit END;
            END;
            SET @seq = @seq + 1;
            INSERT @Rows VALUES (@seq, RTRIM(LEFT(@part, @cut)));
            SET @part = LTRIM(SUBSTRING(@part, @cut + 1, LEN(@part)));
        END;
    END;

    RETURN;
END;
GO

IF OBJECT_ID('wf.usp_AppendBookingTextMax', 'P') IS NULL
    EXEC('CREATE PROCEDURE wf.usp_AppendBookingTextMax AS RETURN 0');
GO

ALTER PROCEDURE wf.usp_AppendBookingTextMax
    @SOID VARCHAR(50),
    @Text NVARCHAR(MAX),
    @MaxLen INT = 120
AS
BEGIN
    SET NOCOUNT ON;

    IF NULLIF(LTRIM(RTRIM(ISNULL(@Text, N''))), N'') IS NULL
        RETURN;

    IF LEN(LTRIM(RTRIM(@Text))) <= 255
    BEGIN
        EXEC wf.usp_ValidateBookingNote @Text;
    END
    ELSE IF CONVERT(VARBINARY(MAX), @Text) <> CONVERT(VARBINARY(MAX), CONVERT(NVARCHAR(MAX), CONVERT(VARCHAR(MAX), @Text COLLATE Thai_CI_AS)))
    BEGIN
        RAISERROR(N'ข้อความ Description มีอักขระที่ WinSpeed ไม่รองรับ (code page 874)', 16, 1);
    END;

    DECLARE @Base INT;
    SELECT @Base = ISNULL(MAX(ListNo), 0) FROM dbo.SOHDRemark WHERE SOID = @SOID;

    INSERT dbo.SOHDRemark (SOID, ListNo, Remark)
    SELECT @SOID, @Base + Seq, Line
    FROM wf.fn_BookingNoteRowsMax(@Text, @MaxLen);
END;
GO

IF OBJECT_ID('wf.fn_ShortCutTicketGoodName', 'FN') IS NULL
    EXEC('CREATE FUNCTION wf.fn_ShortCutTicketGoodName(@GoodName NVARCHAR(255)) RETURNS NVARCHAR(255) AS BEGIN RETURN NULL END');
GO

ALTER FUNCTION wf.fn_ShortCutTicketGoodName(@GoodName NVARCHAR(255))
RETURNS NVARCHAR(255)
AS
BEGIN
    DECLARE @Orig NVARCHAR(255), @Out NVARCHAR(255);
    SET @Orig = LTRIM(RTRIM(ISNULL(@GoodName, N'')));
    IF @Orig = N''
        RETURN N'';

    SET @Out = @Orig;
    SET @Out = REPLACE(@Out, N'ปุ๋ยเคมีเชิงผสม', N'');
    SET @Out = REPLACE(@Out, N'ปุ๋ยเคมี', N'');
    SET @Out = REPLACE(@Out, N'เชิงผสม', N'');
    SET @Out = REPLACE(@Out, N'เชิงประกอบ', N'');
    SET @Out = REPLACE(@Out, N'สูตร ', N'');
    SET @Out = REPLACE(@Out, N'ตรา', N'');

    WHILE CHARINDEX(N'  ', @Out) > 0
        SET @Out = REPLACE(@Out, N'  ', N' ');

    SET @Out = LTRIM(RTRIM(@Out));
    IF @Out = N''
        RETURN @Orig;

    RETURN @Out;
END;
GO

ALTER PROCEDURE wf.usp_WriteBookingDescription @SOID VARCHAR(50), @DraftId INT = NULL
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @Bill NVARCHAR(MAX), @Trip NVARCHAR(MAX), @TruckLegacy NVARCHAR(MAX), @BillLegacy NVARCHAR(MAX),
            @Plate NVARCHAR(MAX), @Flags NVARCHAR(MAX), @Seq NVARCHAR(MAX), @Ticket NVARCHAR(20),
            @Rebate DECIMAL(18,2), @Full DECIMAL(18,2);
    DECLARE @ResolvedDraftId INT, @FoundConfirmed BIT, @FoundDraft BIT, @IsMixed BIT, @IsPureCut BIT;
    DECLARE @PurchasedCount INT, @CutTicketCount INT, @HasActiveCouponRes BIT;
    DECLARE @Line1 NVARCHAR(MAX), @Line2 NVARCHAR(MAX), @MixedText NVARCHAR(MAX), @RefText NVARCHAR(MAX),
            @RefPlaced BIT, @GiftBuf NVARCHAR(MAX), @Token NVARCHAR(MAX), @PackBuf NVARCHAR(MAX), @Part NVARCHAR(MAX), @Row NVARCHAR(MAX);

    SET @FoundConfirmed = 0;
    SET @FoundDraft = 0;
    SET @IsMixed = 0;
    SET @IsPureCut = 0;
    SET @PurchasedCount = 0;
    SET @CutTicketCount = 0;
    SET @HasActiveCouponRes = 0;
    SET @MixedText = N'';
    SET @RefText = N'';
    SET @RefPlaced = 0;
    SET @ResolvedDraftId = @DraftId;

    IF @SOID IS NOT NULL
       AND @SOID <> ''
       AND @SOID NOT LIKE '%[^0-9]%'
       AND LEN(@SOID) <= 10
       AND CONVERT(BIGINT, @SOID) <= 2147483647
    BEGIN
        SELECT @Bill = h.Remark,
               @Plate = h.TransRegistration,
               @TruckLegacy = e.TruckRemark,
               @BillLegacy = e.BillRemark,
               @Trip = t.TripRemark,
               @Ticket = e.ControlTicketNo,
               @Rebate = e.RebateDiscountAmt,
               @Full = h.NetAmnt,
               @Flags = LTRIM(RTRIM(
                        CASE WHEN e.PSling = 1 THEN N'ขึ้นพีสลิง ' ELSE N'' END +
                        CASE WHEN e.IsOwnTruck = 1 THEN N'ลูกค้าติดรถมาเอง ' ELSE N'' END +
                        CASE WHEN e.NoTruckRequired = 1 THEN N'ไม่ใช้รถบรรทุก ' ELSE N'' END)),
               @FoundConfirmed = 1
        FROM dbo.SOHD h
        JOIN wf.SalesOrderExt e ON e.SOID = CONVERT(VARCHAR(50), h.SOID)
        LEFT JOIN wf.SalesTrip t ON t.TripId = e.TripId
        WHERE h.SOID = CONVERT(INT, @SOID);
    END;

    IF @FoundConfirmed = 0
    BEGIN
        IF @ResolvedDraftId IS NULL
           AND ISNUMERIC(@SOID) = 1
           AND @SOID NOT LIKE '%[^0-9]%'
           AND LEN(@SOID) <= 10
           AND CONVERT(BIGINT, @SOID) <= 2147483647
        BEGIN
            SELECT TOP 1 @ResolvedDraftId = Id
            FROM wf.SalesOrder
            WHERE ReservedSOID = CONVERT(INT, @SOID)
            ORDER BY Id DESC;
        END;

        IF @ResolvedDraftId IS NOT NULL
        BEGIN
            SELECT @Bill = o.Remark,
                   @Plate = COALESCE(NULLIF(LTRIM(RTRIM(h.TransRegistration)), N''), o.TruckPlate),
                   @TruckLegacy = o.TruckRemark,
                   @BillLegacy = o.BillRemark,
                   @Trip = t.TripRemark,
                   @Ticket = o.ControlTicketNo,
                   @Rebate = o.RebateDiscountAmt,
                   @Full = COALESCE(
                               h.NetAmnt,
                               (SELECT SUM(CAST(ROUND(sol.QtyTon * sol.PricePerTon, 2) AS DECIMAL(18,2)))
                                FROM wf.SalesOrderLine sol
                                WHERE sol.SoId = o.Id AND ISNULL(sol.IsGiveaway, 0) = 0),
                               0
                           ),
                   @Flags = LTRIM(RTRIM(
                            CASE WHEN o.PSling = 1 THEN N'ขึ้นพีสลิง ' ELSE N'' END +
                            CASE WHEN o.IsOwnTruck = 1 THEN N'ลูกค้าติดรถมาเอง ' ELSE N'' END +
                            CASE WHEN o.NoTruckRequired = 1 THEN N'ไม่ใช้รถบรรทุก ' ELSE N'' END)),
                   @FoundDraft = 1
            FROM wf.SalesOrder o
            LEFT JOIN dbo.SOHD h ON h.SOID = o.ReservedSOID AND h.DocuType = 103
            LEFT JOIN wf.SalesTrip t ON t.TripId = o.TripId
            WHERE o.Id = @ResolvedDraftId;
        END;
    END;

    IF @FoundConfirmed = 0 AND @FoundDraft = 0
        RETURN;

    EXEC wf.usp_ValidateBookingNote @Bill;
    EXEC wf.usp_ValidateBookingNote @Trip;
    EXEC wf.usp_ValidateBookingNote @TruckLegacy;
    EXEC wf.usp_ValidateBookingNote @BillLegacy;

    DELETE dbo.SOHDRemark WHERE SOID = @SOID;

    -- Detect active wf.CouponReservation fallback (covers pre-312 SOs where SalesOrderLineExt.CouponReservationId is NULL)
    IF EXISTS (
        SELECT 1
        FROM wf.CouponReservation cr
        WHERE cr.Status IN ('RESERVED', 'COMMITTED', 'REDEEMED')
          AND (
              cr.CarrierSoId = @SOID
              OR (@ResolvedDraftId IS NOT NULL AND cr.CarrierSoId = CONVERT(VARCHAR(50), @ResolvedDraftId))
          )
    )
        SET @HasActiveCouponRes = 1;

    -- Classify order (pure cut-ticket vs mixed purchase + cut-ticket vs normal purchase)
    IF @FoundConfirmed = 1
    BEGIN
        SELECT @PurchasedCount = COUNT(*)
        FROM dbo.SODT d
        LEFT JOIN wf.SalesOrderLineExt le
            ON le.SOID = CONVERT(VARCHAR(50), d.SOID) AND le.ListNo = d.ListNo
        WHERE d.SOID = CONVERT(INT, @SOID)
          AND ISNULL(le.IsGiveaway, CASE WHEN d.FreeFlag = 'Y' THEN 1 ELSE 0 END) = 0
          AND ISNULL(le.IsCouponDrawn, 0) = 0
          AND ISNULL(le.IsControlTicketDrawn, 0) = 0
          AND le.CouponReservationId IS NULL
          AND NOT (d.GoodPrice2 = 0 AND @HasActiveCouponRes = 1);

        SELECT @CutTicketCount = COUNT(*)
        FROM wf.SalesOrderLineExt le
        WHERE le.SOID = @SOID
          AND ISNULL(le.IsGiveaway, 0) = 0
          AND (
              ISNULL(le.IsCouponDrawn, 0) = 1
              OR ISNULL(le.IsControlTicketDrawn, 0) = 1
              OR le.CouponReservationId IS NOT NULL
          );

        IF @PurchasedCount = 0 AND (@CutTicketCount > 0 OR @HasActiveCouponRes = 1)
            SET @IsPureCut = 1;

        IF @PurchasedCount > 0 AND EXISTS (
            SELECT 1
            FROM wf.SalesOrderLineExt le
            WHERE le.SOID = @SOID
              AND ISNULL(le.IsGiveaway, 0) = 0
              AND (ISNULL(le.IsCouponDrawn, 0) = 1 OR ISNULL(le.IsControlTicketDrawn, 0) = 1 OR le.CouponReservationId IS NOT NULL)
              AND le.ExcludedGoodId IS NOT NULL
        )
            SET @IsMixed = 1;
    END
    ELSE
    BEGIN
        SELECT @PurchasedCount = COUNT(*)
        FROM wf.SalesOrderLine sol
        WHERE sol.SoId = @ResolvedDraftId
          AND ISNULL(sol.IsGiveaway, 0) = 0
          AND ISNULL(sol.IsCouponDrawn, 0) = 0
          AND ISNULL(sol.IsControlTicketDrawn, 0) = 0
          AND sol.CouponReservationId IS NULL;

        SELECT @CutTicketCount = COUNT(*)
        FROM wf.SalesOrderLine sol
        WHERE sol.SoId = @ResolvedDraftId
          AND ISNULL(sol.IsGiveaway, 0) = 0
          AND (
              ISNULL(sol.IsCouponDrawn, 0) = 1
              OR ISNULL(sol.IsControlTicketDrawn, 0) = 1
              OR sol.CouponReservationId IS NOT NULL
          );

        IF @PurchasedCount = 0 AND (@CutTicketCount > 0 OR @HasActiveCouponRes = 1)
            SET @IsPureCut = 1;

        IF @PurchasedCount > 0 AND @CutTicketCount > 0
            SET @IsMixed = 1;
    END;

    -- Collect coupon and source I/K references (primary via CouponReservationId, fallback via CarrierSoId)
    DECLARE @CouponRefs TABLE (Seq INT IDENTITY(1, 1), SourceDocuNo NVARCHAR(50), CouponNo NVARCHAR(50));

    IF @FoundConfirmed = 1
    BEGIN
        INSERT INTO @CouponRefs (SourceDocuNo, CouponNo)
        SELECT
            ISNULL(COALESCE(NULLIF(LTRIM(RTRIM(c.SONo)), N''), NULLIF(LTRIM(RTRIM(h104.DocuNo)), N''), NULLIF(LTRIM(RTRIM(h103.DocuNo)), N'')), N''),
            ISNULL(COALESCE(NULLIF(LTRIM(RTRIM(c.CouponNo)), N''), NULLIF(LTRIM(RTRIM(cr.CouponNo)), N''), NULLIF(LTRIM(RTRIM(e.RefCouponDocuNo)), N'')), N'')
        FROM wf.SalesOrderLineExt e
        LEFT JOIN wf.CouponReservation cr
            ON cr.Id = e.CouponReservationId
           AND cr.Status IN ('RESERVED', 'COMMITTED', 'REDEEMED')
        LEFT JOIN dbo.WFCoupon c
            ON c.CouponID = cr.CouponId
        LEFT JOIN dbo.SOHD h104
            ON h104.SOID = c.DocuID AND h104.DocuType = 104
        LEFT JOIN dbo.SODT d104
            ON d104.SOID = c.DocuID AND d104.ListNo = c.RefListNo
        LEFT JOIN dbo.SOHD h103
            ON h103.SOID = d104.RefSOID AND h103.DocuType = 103
        WHERE e.SOID = @SOID
          AND ISNULL(e.IsGiveaway, 0) = 0
          AND (
              ISNULL(e.IsCouponDrawn, 0) = 1
              OR e.CouponReservationId IS NOT NULL
              OR NULLIF(LTRIM(RTRIM(e.RefCouponDocuNo)), N'') IS NOT NULL
          )
        ORDER BY e.ListNo;
    END
    ELSE
    BEGIN
        INSERT INTO @CouponRefs (SourceDocuNo, CouponNo)
        SELECT
            ISNULL(COALESCE(NULLIF(LTRIM(RTRIM(c.SONo)), N''), NULLIF(LTRIM(RTRIM(h104.DocuNo)), N''), NULLIF(LTRIM(RTRIM(h103.DocuNo)), N'')), N''),
            ISNULL(COALESCE(NULLIF(LTRIM(RTRIM(c.CouponNo)), N''), NULLIF(LTRIM(RTRIM(cr.CouponNo)), N''), NULLIF(LTRIM(RTRIM(sol.RefCouponDocuNo)), N'')), N'')
        FROM wf.SalesOrderLine sol
        LEFT JOIN wf.CouponReservation cr
            ON cr.Id = sol.CouponReservationId
           AND cr.Status IN ('RESERVED', 'COMMITTED', 'REDEEMED')
        LEFT JOIN dbo.WFCoupon c
            ON c.CouponID = cr.CouponId
        LEFT JOIN dbo.SOHD h104
            ON h104.SOID = c.DocuID AND h104.DocuType = 104
        LEFT JOIN dbo.SODT d104
            ON d104.SOID = c.DocuID AND d104.ListNo = c.RefListNo
        LEFT JOIN dbo.SOHD h103
            ON h103.SOID = d104.RefSOID AND h103.DocuType = 103
        WHERE sol.SoId = @ResolvedDraftId
          AND ISNULL(sol.IsGiveaway, 0) = 0
          AND (
              ISNULL(sol.IsCouponDrawn, 0) = 1
              OR sol.CouponReservationId IS NOT NULL
              OR NULLIF(LTRIM(RTRIM(sol.RefCouponDocuNo)), N'') IS NOT NULL
          )
        ORDER BY sol.LineNum;
    END;

    IF NOT EXISTS (SELECT 1 FROM @CouponRefs WHERE SourceDocuNo <> N'' OR CouponNo <> N'')
    BEGIN
        DELETE FROM @CouponRefs;
        INSERT INTO @CouponRefs (SourceDocuNo, CouponNo)
        SELECT
            ISNULL(COALESCE(NULLIF(LTRIM(RTRIM(c.SONo)), N''), NULLIF(LTRIM(RTRIM(h104.DocuNo)), N''), NULLIF(LTRIM(RTRIM(h103.DocuNo)), N'')), N''),
            ISNULL(COALESCE(NULLIF(LTRIM(RTRIM(c.CouponNo)), N''), NULLIF(LTRIM(RTRIM(cr.CouponNo)), N'')), N'')
        FROM wf.CouponReservation cr
        LEFT JOIN dbo.WFCoupon c
            ON c.CouponID = cr.CouponId
        LEFT JOIN dbo.SOHD h104
            ON h104.SOID = c.DocuID AND h104.DocuType = 104
        LEFT JOIN dbo.SODT d104
            ON d104.SOID = c.DocuID AND d104.ListNo = c.RefListNo
        LEFT JOIN dbo.SOHD h103
            ON h103.SOID = d104.RefSOID AND h103.DocuType = 103
        WHERE cr.Status IN ('RESERVED', 'COMMITTED', 'REDEEMED')
          AND (
              cr.CarrierSoId = @SOID
              OR (@ResolvedDraftId IS NOT NULL AND cr.CarrierSoId = CONVERT(VARCHAR(50), @ResolvedDraftId))
          )
        ORDER BY ISNULL(cr.LineNum, 2147483647), cr.Id;
    END;

    -- Build grouped & deduplicated @RefText preserving first-seen order
    DECLARE @RefGroups TABLE (Seq INT IDENTITY(1, 1), SourceDocuNo NVARCHAR(50));
    DECLARE @RefGroupCoupons TABLE (Seq INT IDENTITY(1, 1), SourceDocuNo NVARCHAR(50), CouponNo NVARCHAR(50));
    DECLARE @OrphanCoupons TABLE (Seq INT IDENTITY(1, 1), CouponNo NVARCHAR(50));
    DECLARE @RefTokens TABLE (Seq INT IDENTITY(1, 1), Token NVARCHAR(MAX));

    INSERT INTO @RefGroups (SourceDocuNo)
    SELECT g.SourceDocuNo
    FROM (
        SELECT SourceDocuNo, MIN(Seq) AS FirstSeq
        FROM @CouponRefs
        WHERE SourceDocuNo <> N''
        GROUP BY SourceDocuNo
    ) g
    ORDER BY g.FirstSeq;

    INSERT INTO @RefGroupCoupons (SourceDocuNo, CouponNo)
    SELECT gc.SourceDocuNo, gc.CouponNo
    FROM (
        SELECT SourceDocuNo, CouponNo, MIN(Seq) AS FirstSeq
        FROM @CouponRefs
        WHERE SourceDocuNo <> N'' AND CouponNo <> N''
        GROUP BY SourceDocuNo, CouponNo
    ) gc
    ORDER BY gc.FirstSeq;

    INSERT INTO @OrphanCoupons (CouponNo)
    SELECT oc.CouponNo
    FROM (
        SELECT CouponNo, MIN(Seq) AS FirstSeq
        FROM @CouponRefs
        WHERE SourceDocuNo = N'' AND CouponNo <> N''
        GROUP BY CouponNo
    ) oc
    ORDER BY oc.FirstSeq;

    INSERT INTO @RefTokens (Token)
    SELECT rg.SourceDocuNo + CASE
        WHEN EXISTS (SELECT 1 FROM @RefGroupCoupons gc WHERE gc.SourceDocuNo = rg.SourceDocuNo)
        THEN N' (' + STUFF((
            SELECT N', ' + gc.CouponNo
            FROM @RefGroupCoupons gc
            WHERE gc.SourceDocuNo = rg.SourceDocuNo
            ORDER BY gc.Seq
            FOR XML PATH(''), TYPE
        ).value('.', 'NVARCHAR(MAX)'), 1, 2, N'') + N')'
        ELSE N''
    END
    FROM @RefGroups rg
    ORDER BY rg.Seq;

    INSERT INTO @RefTokens (Token)
    SELECT oc.CouponNo
    FROM @OrphanCoupons oc
    ORDER BY oc.Seq;

    SET @RefText = ISNULL(STUFF((
        SELECT N', ' + rt.Token
        FROM @RefTokens rt
        ORDER BY rt.Seq
        FOR XML PATH(''), TYPE
    ).value('.', 'NVARCHAR(MAX)'), 1, 2, N''), N'');

    IF @RefText <> N''
        SET @RefText = N'อ้างอิง ' + @RefText;

    -- Build compact @MixedText when @IsMixed = 1
    IF @IsMixed = 1
    BEGIN
        DECLARE @MixedJoined NVARCHAR(MAX);
        IF @FoundConfirmed = 1
        BEGIN
            SELECT @MixedJoined = STUFF((
                SELECT N', ' + wf.fn_ShortCutTicketGoodName(COALESCE(NULLIF(LTRIM(RTRIM(e.ExcludedGoodName)), N''), g.GoodName1, NULLIF(LTRIM(RTRIM(e.ExcludedGoodCode)), N''), N''))
                     + N' '
                     + CASE
                           WHEN RIGHT(CONVERT(NVARCHAR(30), CAST(ISNULL(e.ExcludedQtyTon, 0) AS DECIMAL(12,3))), 4) = N'.000'
                             THEN LEFT(CONVERT(NVARCHAR(30), CAST(ISNULL(e.ExcludedQtyTon, 0) AS DECIMAL(12,3))), LEN(CONVERT(NVARCHAR(30), CAST(ISNULL(e.ExcludedQtyTon, 0) AS DECIMAL(12,3)))) - 4)
                           WHEN RIGHT(CONVERT(NVARCHAR(30), CAST(ISNULL(e.ExcludedQtyTon, 0) AS DECIMAL(12,3))), 2) = N'00'
                             THEN LEFT(CONVERT(NVARCHAR(30), CAST(ISNULL(e.ExcludedQtyTon, 0) AS DECIMAL(12,3))), LEN(CONVERT(NVARCHAR(30), CAST(ISNULL(e.ExcludedQtyTon, 0) AS DECIMAL(12,3)))) - 2)
                           WHEN RIGHT(CONVERT(NVARCHAR(30), CAST(ISNULL(e.ExcludedQtyTon, 0) AS DECIMAL(12,3))), 1) = N'0'
                             THEN LEFT(CONVERT(NVARCHAR(30), CAST(ISNULL(e.ExcludedQtyTon, 0) AS DECIMAL(12,3))), LEN(CONVERT(NVARCHAR(30), CAST(ISNULL(e.ExcludedQtyTon, 0) AS DECIMAL(12,3)))) - 1)
                           ELSE CONVERT(NVARCHAR(30), CAST(ISNULL(e.ExcludedQtyTon, 0) AS DECIMAL(12,3)))
                       END
                     + N' ตัน'
                FROM wf.SalesOrderLineExt e
                LEFT JOIN dbo.EMGood g ON g.GoodID = CASE WHEN ISNUMERIC(e.ExcludedGoodId) = 1 AND e.ExcludedGoodId NOT LIKE '%[^0-9]%' AND LEN(e.ExcludedGoodId) <= 10 THEN CONVERT(INT, e.ExcludedGoodId) END
                WHERE e.SOID = @SOID
                  AND ISNULL(e.IsGiveaway, 0) = 0
                  AND (ISNULL(e.IsCouponDrawn, 0) = 1 OR ISNULL(e.IsControlTicketDrawn, 0) = 1 OR e.CouponReservationId IS NOT NULL)
                  AND e.ExcludedGoodId IS NOT NULL
                  AND wf.fn_ShortCutTicketGoodName(COALESCE(NULLIF(LTRIM(RTRIM(e.ExcludedGoodName)), N''), g.GoodName1, NULLIF(LTRIM(RTRIM(e.ExcludedGoodCode)), N''), N'')) <> N''
                ORDER BY e.ListNo
                FOR XML PATH(''), TYPE
            ).value('.', 'NVARCHAR(MAX)'), 1, 2, N'');
        END
        ELSE
        BEGIN
            SELECT @MixedJoined = STUFF((
                SELECT N', ' + wf.fn_ShortCutTicketGoodName(COALESCE(NULLIF(LTRIM(RTRIM(sol.GoodName)), N''), g.GoodName1, NULLIF(LTRIM(RTRIM(sol.GoodCode)), N''), N''))
                     + N' '
                     + CASE
                           WHEN RIGHT(CONVERT(NVARCHAR(30), CAST(ISNULL(sol.QtyTon, 0) AS DECIMAL(12,3))), 4) = N'.000'
                             THEN LEFT(CONVERT(NVARCHAR(30), CAST(ISNULL(sol.QtyTon, 0) AS DECIMAL(12,3))), LEN(CONVERT(NVARCHAR(30), CAST(ISNULL(sol.QtyTon, 0) AS DECIMAL(12,3)))) - 4)
                           WHEN RIGHT(CONVERT(NVARCHAR(30), CAST(ISNULL(sol.QtyTon, 0) AS DECIMAL(12,3))), 2) = N'00'
                             THEN LEFT(CONVERT(NVARCHAR(30), CAST(ISNULL(sol.QtyTon, 0) AS DECIMAL(12,3))), LEN(CONVERT(NVARCHAR(30), CAST(ISNULL(sol.QtyTon, 0) AS DECIMAL(12,3)))) - 2)
                           WHEN RIGHT(CONVERT(NVARCHAR(30), CAST(ISNULL(sol.QtyTon, 0) AS DECIMAL(12,3))), 1) = N'0'
                             THEN LEFT(CONVERT(NVARCHAR(30), CAST(ISNULL(sol.QtyTon, 0) AS DECIMAL(12,3))), LEN(CONVERT(NVARCHAR(30), CAST(ISNULL(sol.QtyTon, 0) AS DECIMAL(12,3)))) - 1)
                           ELSE CONVERT(NVARCHAR(30), CAST(ISNULL(sol.QtyTon, 0) AS DECIMAL(12,3)))
                       END
                     + N' ตัน'
                FROM wf.SalesOrderLine sol
                LEFT JOIN dbo.EMGood g ON g.GoodID = sol.GoodId
                WHERE sol.SoId = @ResolvedDraftId
                  AND ISNULL(sol.IsGiveaway, 0) = 0
                  AND (ISNULL(sol.IsCouponDrawn, 0) = 1 OR ISNULL(sol.IsControlTicketDrawn, 0) = 1 OR sol.CouponReservationId IS NOT NULL)
                  AND wf.fn_ShortCutTicketGoodName(COALESCE(NULLIF(LTRIM(RTRIM(sol.GoodName)), N''), g.GoodName1, NULLIF(LTRIM(RTRIM(sol.GoodCode)), N''), N'')) <> N''
                ORDER BY sol.LineNum
                FOR XML PATH(''), TYPE
            ).value('.', 'NVARCHAR(MAX)'), 1, 2, N'');
        END;

        IF NULLIF(LTRIM(RTRIM(ISNULL(@MixedJoined, N''))), N'') IS NOT NULL
            SET @MixedText = N'รับพร้อม ' + LTRIM(RTRIM(@MixedJoined)) + N' ตัดตั๋ว';
    END;

    -- Line 1: plate + per-bill flags (<= 120 chars/line)
    SET @Plate = LTRIM(RTRIM(ISNULL(@Plate, N'')));
    IF @IsMixed = 1
    BEGIN
        SET @Plate = LTRIM(RTRIM(REPLACE(REPLACE(@Plate, N' (ตัดตั๋ว)', N''), N'(ตัดตั๋ว)', N'')));
        WHILE CHARINDEX(N'  ', @Plate) > 0
            SET @Plate = REPLACE(@Plate, N'  ', N' ');
    END
    ELSE IF @IsPureCut = 1
         AND @Plate <> N''
         AND @Plate NOT IN (N'ยังไม่ระบุรถ', N'ไม่ระบุทะเบียนรถ', N'ไม่ต้องระบุรถ', N'ตั๋วคุม')
         AND @Plate NOT LIKE N'ตั๋วคุม%'
         AND CHARINDEX(N'ตัดตั๋ว', @Plate) = 0
    BEGIN
        SET @Plate = @Plate + N' (ตัดตั๋ว)';
    END;

    SET @Flags = LTRIM(RTRIM(ISNULL(@Flags, N'')));
    SET @Line1 = CASE
        WHEN @Plate <> N'' AND @Flags <> N'' THEN @Plate + N' ' + @Flags
        WHEN @Plate <> N'' THEN @Plate
        ELSE @Flags
    END;
    IF @Line1 <> N''
        EXEC wf.usp_AppendBookingTextMax @SOID, @Line1, 120;

    -- Line 2: compact mixed cut-ticket items (+ refs if <= 120), or pure cut-ticket refs
    IF @IsMixed = 1 AND @MixedText <> N''
    BEGIN
        IF @RefText <> N'' AND LEN(@MixedText) + 1 + LEN(@RefText) <= 120
        BEGIN
            SET @Line2 = @MixedText + N' ' + @RefText;
            EXEC wf.usp_AppendBookingTextMax @SOID, @Line2, 120;
            SET @RefPlaced = 1;
        END
        ELSE
        BEGIN
            EXEC wf.usp_AppendBookingTextMax @SOID, @MixedText, 120;
        END;
    END
    ELSE IF @IsPureCut = 1 AND @RefText <> N''
    BEGIN
        EXEC wf.usp_AppendBookingTextMax @SOID, @RefText, 120;
        SET @RefPlaced = 1;
    END;

    -- Secondary Greedy Pack (<= 120 chars joined by ' / ')
    DECLARE @PackParts TABLE (Seq INT IDENTITY(1, 1), PartText NVARCHAR(MAX));

    -- 1. Unplaced @RefText
    IF @RefText <> N'' AND @RefPlaced = 0
        INSERT INTO @PackParts (PartText) VALUES (@RefText);

    -- 2. Loading order for SALE lines
    IF @FoundConfirmed = 1
    BEGIN
        SELECT @Seq = STUFF((
            SELECT N' ' + CONVERT(NVARCHAR(10), e.LoadSequence) + N'.' + wf.fn_ExtractFormulaName(COALESCE(g.GoodName1, d.GoodName, e.ExcludedGoodName, N'?'))
            FROM wf.SalesOrderLineExt e
            LEFT JOIN dbo.SODT d ON d.SOID = CONVERT(INT, @SOID) AND d.ListNo = e.ListNo
            LEFT JOIN dbo.EMGood g ON g.GoodID = COALESCE(d.GoodID, CASE WHEN ISNUMERIC(e.ExcludedGoodId) = 1 AND e.ExcludedGoodId NOT LIKE '%[^0-9]%' AND LEN(e.ExcludedGoodId) <= 10 THEN CONVERT(INT, e.ExcludedGoodId) END)
            WHERE e.SOID = @SOID AND ISNULL(e.IsGiveaway, 0) = 0 AND e.LoadSequence IS NOT NULL
            ORDER BY e.LoadSequence, e.ListNo
            FOR XML PATH(''), TYPE
        ).value('.', 'NVARCHAR(MAX)'), 1, 1, N'');
    END
    ELSE
    BEGIN
        SELECT @Seq = STUFF((
            SELECT N' ' + CONVERT(NVARCHAR(10), sol.LoadSequence) + N'.' + wf.fn_ExtractFormulaName(COALESCE(g.GoodName1, NULLIF(sol.GoodName, N''), N'?'))
            FROM wf.SalesOrderLine sol
            LEFT JOIN dbo.EMGood g ON g.GoodID = sol.GoodId
            WHERE sol.SoId = @ResolvedDraftId AND ISNULL(sol.IsGiveaway, 0) = 0 AND sol.LoadSequence IS NOT NULL
            ORDER BY sol.LoadSequence, sol.LineNum
            FOR XML PATH(''), TYPE
        ).value('.', 'NVARCHAR(MAX)'), 1, 1, N'');
    END;

    IF NULLIF(@Seq, N'') IS NOT NULL
        INSERT INTO @PackParts (PartText) VALUES (N'ขึ้นของตามลำดับ ' + @Seq);

    -- 3. Giveaways chunked <= 120 chars as 'ของแถม: ...', each chunk fed into secondary pack
    DECLARE @Gifts TABLE (Seq INT IDENTITY(1, 1), Token NVARCHAR(MAX));
    IF @FoundConfirmed = 1
    BEGIN
        INSERT INTO @Gifts (Token)
        SELECT LTRIM(RTRIM(COALESCE(NULLIF(e.GiveawayGoodName, N''), d.GoodName, N'')))
             + CASE WHEN ISNULL(e.GiveawayPieces, 0) > 0 THEN N' ' + CONVERT(NVARCHAR(10), e.GiveawayPieces) + N' ชิ้น' ELSE N'' END
        FROM wf.SalesOrderLineExt e
        LEFT JOIN dbo.SODT d ON d.SOID = CONVERT(INT, @SOID) AND d.ListNo = e.ListNo
        WHERE e.SOID = @SOID AND e.IsGiveaway = 1
        ORDER BY e.ListNo;
    END
    ELSE
    BEGIN
        INSERT INTO @Gifts (Token)
        SELECT LTRIM(RTRIM(COALESCE(NULLIF(sol.GoodName, N''), g.GoodName1, N'')))
             + CASE WHEN (CASE WHEN sol.QtyTon > 0 THEN CAST(sol.QtyTon AS INT) ELSE ISNULL(sol.QtyBag, 0) END) > 0
                    THEN N' ' + CONVERT(NVARCHAR(10), CASE WHEN sol.QtyTon > 0 THEN CAST(sol.QtyTon AS INT) ELSE ISNULL(sol.QtyBag, 0) END) + N' ชิ้น'
                    ELSE N'' END
        FROM wf.SalesOrderLine sol
        LEFT JOIN dbo.EMGood g ON g.GoodID = sol.GoodId
        WHERE sol.SoId = @ResolvedDraftId AND sol.IsGiveaway = 1
        ORDER BY sol.LineNum;
    END;

    SET @GiftBuf = N'';
    DECLARE gifts CURSOR LOCAL FAST_FORWARD FOR
        SELECT Token FROM @Gifts WHERE NULLIF(LTRIM(RTRIM(Token)), N'') IS NOT NULL ORDER BY Seq;

    OPEN gifts;
    FETCH NEXT FROM gifts INTO @Token;
    WHILE @@FETCH_STATUS = 0
    BEGIN
        SET @Token = LTRIM(RTRIM(@Token));
        IF @GiftBuf = N''
        BEGIN
            SET @GiftBuf = N'ของแถม: ' + @Token;
        END
        ELSE IF LEN(@GiftBuf) + 2 + LEN(@Token) <= 120
        BEGIN
            SET @GiftBuf = @GiftBuf + N', ' + @Token;
        END
        ELSE
        BEGIN
            INSERT INTO @PackParts (PartText) VALUES (@GiftBuf);
            SET @GiftBuf = N'ของแถม: ' + @Token;
        END;
        FETCH NEXT FROM gifts INTO @Token;
    END;
    CLOSE gifts;
    DEALLOCATE gifts;

    IF @GiftBuf <> N''
        INSERT INTO @PackParts (PartText) VALUES (@GiftBuf);

    -- 4. Deduplicated remarks (each unique part)
    SET @Bill = NULLIF(LTRIM(RTRIM(ISNULL(@Bill, N''))), N'');
    SET @Trip = NULLIF(LTRIM(RTRIM(ISNULL(@Trip, N''))), N'');
    SET @TruckLegacy = NULLIF(LTRIM(RTRIM(ISNULL(@TruckLegacy, N''))), N'');
    SET @BillLegacy = NULLIF(LTRIM(RTRIM(ISNULL(@BillLegacy, N''))), N'');

    IF @Bill IS NOT NULL
        INSERT INTO @PackParts (PartText) VALUES (@Bill);
    IF @Trip IS NOT NULL AND @Trip <> ISNULL(@Bill, N'')
        INSERT INTO @PackParts (PartText) VALUES (@Trip);
    IF @TruckLegacy IS NOT NULL AND @TruckLegacy <> ISNULL(@Bill, N'') AND @TruckLegacy <> ISNULL(@Trip, N'')
        INSERT INTO @PackParts (PartText) VALUES (@TruckLegacy);
    IF @BillLegacy IS NOT NULL AND @BillLegacy <> ISNULL(@Bill, N'') AND @BillLegacy <> ISNULL(@Trip, N'') AND @BillLegacy <> ISNULL(@TruckLegacy, N'')
        INSERT INTO @PackParts (PartText) VALUES (@BillLegacy);

    -- 5. Rebate summary
    IF @Rebate > 0
    BEGIN
        SET @Row = N'หักรีเบท = ' + CONVERT(NVARCHAR(40), CAST(@Rebate AS MONEY), 1) + N' บาท  คงเหลือชำระ = ' + CONVERT(NVARCHAR(40), CAST(@Full - @Rebate AS MONEY), 1) + N' บาท';
        INSERT INTO @PackParts (PartText) VALUES (@Row);
    END;

    -- Greedy pack parts into <= 120 chars joined by ' / '
    SET @PackBuf = N'';
    DECLARE pack_cur CURSOR LOCAL FAST_FORWARD FOR
        SELECT PartText FROM @PackParts WHERE NULLIF(LTRIM(RTRIM(PartText)), N'') IS NOT NULL ORDER BY Seq;

    OPEN pack_cur;
    FETCH NEXT FROM pack_cur INTO @Part;
    WHILE @@FETCH_STATUS = 0
    BEGIN
        SET @Part = LTRIM(RTRIM(@Part));
        IF @PackBuf = N''
        BEGIN
            SET @PackBuf = @Part;
        END
        ELSE IF LEN(@PackBuf) + 3 + LEN(@Part) <= 120
        BEGIN
            SET @PackBuf = @PackBuf + N' / ' + @Part;
        END
        ELSE
        BEGIN
            EXEC wf.usp_AppendBookingTextMax @SOID, @PackBuf, 120;
            SET @PackBuf = @Part;
        END;
        FETCH NEXT FROM pack_cur INTO @Part;
    END;
    CLOSE pack_cur;
    DEALLOCATE pack_cur;

    IF @PackBuf <> N''
        EXEC wf.usp_AppendBookingTextMax @SOID, @PackBuf, 120;

    -- Standalone Control Ticket line (preserved for wf.fn_BookingTicketNos and reports.js)
    EXEC wf.usp_WriteControlTicketRemark @SOID, @ResolvedDraftId, @Ticket;
END;
GO

ALTER PROCEDURE wf.sp_SyncDraftNative103
    @SoId INT,
    @ReservedSoid INT = NULL OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @OwnTx BIT;
    SET @OwnTx = CASE WHEN @@TRANCOUNT = 0 THEN 1 ELSE 0 END;

    BEGIN TRY
        IF @OwnTx = 1 BEGIN TRANSACTION;

        DECLARE @WfRef NVARCHAR(30), @SoPrefix NVARCHAR(5), @CustId NVARCHAR(20), @CustName NVARCHAR(200),
                @TruckPlate NVARCHAR(30), @DeliveryDate DATE, @RequestedAt DATETIME2,
                @Remark NVARCHAR(500), @SalesUserId INT, @RebateDiscountAmt DECIMAL(12,2),
                @CreditDays INT, @TruckRemark NVARCHAR(500), @BillRemark NVARCHAR(500),
                @PickupDueDate DATE, @CurrentReservedSoid INT;
        DECLARE @MaxSoid INT, @EmpID INT, @SaleAreaID INT, @DeptID INT, @Subtotal DECIMAL(18,2);
        DECLARE @NativeDocuDate DATE, @ShipDate DATE, @ValidDays INT, @ContactName VARCHAR(255);
        DECLARE @IsMixed BIT, @IsPureCut BIT, @EffectivePlate NVARCHAR(30);

        SELECT @WfRef = WfRef,
               @SoPrefix = SoPrefix,
               @CustId = CustId,
               @CustName = CustName,
               @TruckPlate = TruckPlate,
               @DeliveryDate = DeliveryDate,
               @RequestedAt = RequestedAt,
               @Remark = Remark,
               @SalesUserId = SalesUserId,
               @RebateDiscountAmt = RebateDiscountAmt,
               @CreditDays = CreditDays,
               @TruckRemark = TruckRemark,
               @BillRemark = BillRemark,
               @PickupDueDate = PickupDueDate,
               @CurrentReservedSoid = ReservedSOID
        FROM wf.SalesOrder
        WHERE Id = @SoId AND Status = 'DRAFT';

        IF @WfRef IS NULL
        BEGIN
            RAISERROR('SalesOrder draft not found', 16, 1);
            IF @OwnTx = 1 ROLLBACK TRANSACTION;
            RETURN;
        END;

        IF EXISTS (
            SELECT 1 FROM wf.SalesOrderLine WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0
            AND (ISNULL(MasterQty, 0) < 0 OR ISNULL(ChildQty, 0) < 0)
        )
            RAISERROR('Mother and trailer quantities must be nonnegative', 16, 1);

        IF EXISTS (SELECT 1 FROM wf.SalesOrderLine WHERE SoId = @SoId
                   AND (QtyTon < 0 OR PricePerTon < 0 OR (IsGiveaway = 1 AND PricePerTon <> 0)))
            RAISERROR('Native booking requires nonnegative amounts and zero-priced giveaway lines', 16, 1);

        SELECT TOP 1 @EmpID = CASE WHEN ISNUMERIC(u.EmpId) = 1 THEN CAST(u.EmpId AS INT) ELSE NULL END
        FROM wf.AppUser u
        WHERE u.Id = @SalesUserId;

        IF @EmpID IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM dbo.EMSales s WHERE s.EmpID = @EmpID)
            SET @EmpID = NULL;

        SET @Remark = LTRIM(RTRIM(@Remark));
        SET @TruckRemark = LTRIM(RTRIM(@TruckRemark));
        SET @BillRemark = LTRIM(RTRIM(@BillRemark));
        EXEC wf.usp_ValidateBookingNote @Remark;
        EXEC wf.usp_ValidateBookingNote @TruckRemark;
        EXEC wf.usp_ValidateBookingNote @BillRemark;

        DECLARE @TripNote NVARCHAR(MAX);
        SELECT @TripNote = t.TripRemark FROM wf.SalesOrder o JOIN wf.SalesTrip t ON t.TripId = o.TripId WHERE o.Id = @SoId;
        EXEC wf.usp_ValidateBookingNote @TripNote;

        SELECT @SaleAreaID = SaleAreaID FROM dbo.EMCust WHERE CustID = @CustId;
        SELECT @DeptID = DeptID FROM dbo.EMEmp WHERE EmpID = @EmpID;
        SELECT TOP 1 @ContactName = ContactName
        FROM dbo.EMCustContact
        WHERE CustID = @CustId AND IsDefault = 'Y'
        ORDER BY ListNo, ContactID;

        SET @IsMixed = CASE
            WHEN EXISTS (
                SELECT 1 FROM wf.SalesOrderLine
                WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0
                  AND ISNULL(IsCouponDrawn, 0) = 0 AND ISNULL(IsControlTicketDrawn, 0) = 0
                  AND CouponReservationId IS NULL
            ) AND EXISTS (
                SELECT 1 FROM wf.SalesOrderLine
                WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0
                  AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1 OR CouponReservationId IS NOT NULL)
            ) THEN 1 ELSE 0
        END;

        SET @IsPureCut = CASE
            WHEN NOT EXISTS (
                SELECT 1 FROM wf.SalesOrderLine
                WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0
                  AND ISNULL(IsCouponDrawn, 0) = 0 AND ISNULL(IsControlTicketDrawn, 0) = 0
                  AND CouponReservationId IS NULL
            ) AND EXISTS (
                SELECT 1 FROM wf.SalesOrderLine
                WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0
                  AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1 OR CouponReservationId IS NOT NULL)
            ) THEN 1 ELSE 0
        END;

        SET @EffectivePlate = LTRIM(RTRIM(ISNULL(@TruckPlate, N'')));
        IF @IsMixed = 1
        BEGIN
            SET @EffectivePlate = LTRIM(RTRIM(REPLACE(REPLACE(@EffectivePlate, N' (ตัดตั๋ว)', N''), N'(ตัดตั๋ว)', N'')));
            WHILE CHARINDEX(N'  ', @EffectivePlate) > 0
                SET @EffectivePlate = REPLACE(@EffectivePlate, N'  ', N' ');
        END
        ELSE IF @IsPureCut = 1
             AND @EffectivePlate <> N''
             AND @EffectivePlate NOT IN (N'ยังไม่ระบุรถ', N'ไม่ระบุทะเบียนรถ', N'ไม่ต้องระบุรถ', N'ตั๋วคุม')
             AND @EffectivePlate NOT LIKE N'ตั๋วคุม%'
             AND CHARINDEX(N'ตัดตั๋ว', @EffectivePlate) = 0
             AND LEN(@EffectivePlate) <= 20
        BEGIN
            SET @EffectivePlate = @EffectivePlate + N' (ตัดตั๋ว)';
        END;
        IF @TruckPlate IS NULL
            SET @EffectivePlate = NULL;

        SELECT @Subtotal = SUM(CAST(ROUND(QtyTon * PricePerTon, 2) AS DECIMAL(18,2)))
        FROM wf.SalesOrderLine
        WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0;
        SET @Subtotal = ISNULL(@Subtotal, 0);

        SET @NativeDocuDate = COALESCE(@DeliveryDate, CAST(DATEADD(hour, 7, GETUTCDATE()) AS DATE));
        SET @ValidDays = CASE WHEN ISNULL(@CreditDays, 0) < 0 THEN 0 ELSE ISNULL(@CreditDays, 0) END;
        SET @ShipDate = DATEADD(day, @ValidDays, @NativeDocuDate);

        SET @ReservedSoid = @CurrentReservedSoid;

        IF @ReservedSoid IS NULL
        BEGIN
            EXEC wf.usp_AllocateWinspeedId @TableName = 'SOHD', @NewId = @MaxSoid OUTPUT;
            SET @ReservedSoid = @MaxSoid;

            INSERT INTO dbo.SOHD (
                SOID, DocuNo, CustID, CustName, ContactName, DocuDate, NetAmnt, SaleAreaID, DeptID,
                SumGoodAmnt, BillAftrDiscAmnt, AppvFlag, PkgStatus, clearflag, EmpID, BrchID,
                DocuType, OnHold, StatusRemark, VatRate, VatType, GoodType, ExchRate, ClearSO, MultiCurrency,
                DocuStatus, AlertFlag, TransRegistration, Remark, CreditDays, Desc1, Desc2, Desc3, CheckAll,
                QuotStatus, VATGroupID, ValidDays, ShipDate,
                SumIncludeAmnt, BaseDiscAmnt, BillDiscAmnt, VATAmnt, MiscChargAmnt, CommissionAmnt,
                ResvAmnt1, ResvAmnt2, ResvAmnt3, ResvAmnt4, SumExcludeAmnt, TotaExcludeAmnt, TotaBaseAmnt, BillDiscFormula
            )
            VALUES (
                @ReservedSoid, @WfRef, @CustId, @CustName, @ContactName, @NativeDocuDate, @Subtotal, @SaleAreaID, @DeptID,
                @Subtotal, @Subtotal, 'W', 'N', 'N', @EmpID, '1',
                '103', 'Y', N'ฉบับร่าง Sale-App (รอยืนยันเที่ยวรถ)', 0, '3', '1', 1, 'N', 'N',
                'N', 'N', @EffectivePlate, @Remark, @CreditDays, NULL, NULL, NULL, 'Y',
                N'รอผู้ใหญ่ตัดสินใจ', 2, @ValidDays, @ShipDate,
                0, 0, 0, 0, 0, 0,
                0, 0, 0, 0, 0, 0, 0, ''
            );

            UPDATE wf.SalesOrder
            SET ReservedSOID = @ReservedSoid,
                UpdatedAt = GETUTCDATE()
            WHERE Id = @SoId;
        END
        ELSE
        BEGIN
            IF NOT EXISTS (
                SELECT 1 FROM dbo.SOHD
                WHERE SOID = @ReservedSoid AND DocuType = 103 AND ISNULL(DocuStatus, 'N') <> 'C'
            )
                RAISERROR('Reserved native 103 booking not found or already cancelled', 16, 1);

            UPDATE dbo.SOHD
            SET DocuNo = @WfRef,
                CustID = @CustId,
                CustName = @CustName,
                ContactName = @ContactName,
                DocuDate = @NativeDocuDate,
                NetAmnt = @Subtotal,
                SaleAreaID = @SaleAreaID,
                DeptID = @DeptID,
                SumGoodAmnt = @Subtotal,
                BillAftrDiscAmnt = @Subtotal,
                EmpID = @EmpID,
                OnHold = 'Y',
                StatusRemark = N'ฉบับร่าง Sale-App (รอยืนยันเที่ยวรถ)',
                TransRegistration = @EffectivePlate,
                Remark = @Remark,
                CreditDays = @CreditDays,
                ValidDays = @ValidDays,
                ShipDate = @ShipDate,
                CheckAll = 'Y'
            WHERE SOID = @ReservedSoid AND DocuType = 103;

            DELETE FROM dbo.SODTRemark WHERE SOID = @ReservedSoid;
            DELETE FROM dbo.SODT WHERE SOID = @ReservedSoid;
        END;

        INSERT INTO dbo.SODT (
            SOID, ListNo, GoodID, GoodName, InveID, LocaID,
            GoodUnitID1, GoodPrice1, GoodQty1, GoodUnitID2, GoodStockRate1, GoodQty2, GoodPrice2,
            GoodDiscAmnt, MiscChargAmnt, SumExcludeAmnt, GoodAmnt,
            DocuType, LotFlag, SerialFlag, GoodType, VatType, StockFlag, GoodFlag,
            RemaQty, ReserveQty, FreeFlag, GoodStockRate2, GoodStockUnitID, GoodStockQty,
            GoodCost, GoodRemaQty1, GoodRemaQty2, POQty, RemaQtyPkg, Expireflag, Poststock,
            RemaGoodStockQty, remaamnt, CheckFlag, MasterQty, ChildQty, AfterMarkupamnt, ShipDate
        )
        SELECT
            @ReservedSoid, ROW_NUMBER() OVER (ORDER BY sol.LineNum), sol.GoodId, COALESCE(NULLIF(sol.GoodName, ''), g.GoodName1), 1000, 1000,
            NULL, 0, 0, COALESCE(g.MainGoodUnitID, 1002), 0, sol.QtyTon, sol.PricePerTon,
            0, 0, 0, CAST(ROUND(sol.QtyTon * sol.PricePerTon, 2) AS DECIMAL(18,2)),
            '103', 'N', 'N', '1', COALESCE(g.VatType, '3'), '-1', 'G',
            sol.QtyTon, 0, 'N', 1, COALESCE(g.MainGoodUnitID, 1002), sol.QtyTon,
            0, sol.QtyTon, sol.QtyTon, sol.QtyTon, sol.QtyTon, 'N', 'N',
            sol.QtyTon, CAST(ROUND(sol.QtyTon * sol.PricePerTon, 2) AS DECIMAL(18,2)), 'Y',
            CASE WHEN sol.MasterQty IS NULL AND sol.ChildQty IS NULL THEN sol.QtyTon ELSE ISNULL(sol.MasterQty, 0) END,
            ISNULL(sol.ChildQty, 0),
            CAST(ROUND(sol.QtyTon * sol.PricePerTon, 2) AS DECIMAL(18,2)),
            @ShipDate
        FROM wf.SalesOrderLine sol
        LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = sol.GoodId
        WHERE sol.SoId = @SoId
          AND ISNULL(sol.IsGiveaway, 0) = 0
          AND (@IsMixed = 0 OR (ISNULL(sol.IsCouponDrawn, 0) = 0 AND ISNULL(sol.IsControlTicketDrawn, 0) = 0));

        DECLARE @ReservedSoidStr VARCHAR(50);
        SET @ReservedSoidStr = CONVERT(VARCHAR(50), @ReservedSoid);
        EXEC wf.usp_WriteBookingDescription @ReservedSoidStr, @SoId;

        IF @OwnTx = 1 COMMIT TRANSACTION;
    END TRY
    BEGIN CATCH
        IF @OwnTx = 1 AND @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
        DECLARE @ErrorMessage NVARCHAR(4000), @ErrorSeverity INT, @ErrorState INT;
        SELECT @ErrorMessage = ERROR_MESSAGE(), @ErrorSeverity = ERROR_SEVERITY(), @ErrorState = ERROR_STATE();
        IF @ErrorSeverity < 16 SET @ErrorSeverity = 16;
        IF @ErrorState < 1 SET @ErrorState = 1;
        RAISERROR ('%s', @ErrorSeverity, @ErrorState, @ErrorMessage);
    END CATCH
END
GO
