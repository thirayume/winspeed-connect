-- @transaction
-- Rollback for 315_compact_booking_description_3lines_and_refs.sql:
-- Restore wf.usp_WriteBookingDescription and wf.sp_SyncDraftNative103 from migration 312,
-- and drop wf.fn_ShortCutTicketGoodName, wf.usp_AppendBookingTextMax, wf.fn_BookingNoteRowsMax.
-- SQL Server 2008 R2 compatible (compat level 80). Zero dbo.* DDL.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.usp_WriteBookingDescription', 'P') IS NULL
 OR OBJECT_ID('wf.sp_SyncDraftNative103', 'P') IS NULL
    RAISERROR('MIGRATION_315_ROLLBACK_PREREQUISITE_REQUIRED', 16, 1);
GO

ALTER PROCEDURE wf.usp_WriteBookingDescription @SOID VARCHAR(50), @DraftId INT = NULL
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @Bill NVARCHAR(MAX), @Trip NVARCHAR(MAX), @TruckLegacy NVARCHAR(MAX), @BillLegacy NVARCHAR(MAX),
            @Plate NVARCHAR(MAX), @Flags NVARCHAR(MAX), @Seq NVARCHAR(MAX), @Ticket NVARCHAR(20),
            @Rebate DECIMAL(18,2), @Full DECIMAL(18,2);
    DECLARE @ResolvedDraftId INT, @FoundConfirmed BIT, @FoundDraft BIT, @IsMixed BIT;
    DECLARE @Line1 NVARCHAR(MAX), @RemarksLine NVARCHAR(MAX), @GiftBuf NVARCHAR(MAX), @Token NVARCHAR(MAX), @Row NVARCHAR(MAX);

    SET @FoundConfirmed = 0;
    SET @FoundDraft = 0;
    SET @IsMixed = 0;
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

    -- Group 1 (Line 1): plate + per-bill flags on the same line
    SET @Plate = LTRIM(RTRIM(ISNULL(@Plate, N'')));
    SET @Flags = LTRIM(RTRIM(ISNULL(@Flags, N'')));
    SET @Line1 = CASE
        WHEN @Plate <> N'' AND @Flags <> N'' THEN @Plate + N' ' + @Flags
        WHEN @Plate <> N'' THEN @Plate
        ELSE @Flags
    END;
    IF @Line1 <> N''
        EXEC wf.usp_AppendBookingText @SOID, @Line1;

    -- Group 1b (Lines 2, 3...): mixed purchase + cut-ticket remark
    -- Format matches WinSpeed native convention: 'รับพร้อม <ชื่อสินค้า/สูตร> <จำนวน> ตัน ตัดตั๋ว'
    DECLARE @CutTickets TABLE (Seq INT IDENTITY(1, 1), LineText NVARCHAR(MAX));
    IF @FoundConfirmed = 1
    BEGIN
        IF EXISTS (
            SELECT 1
            FROM dbo.SODT d
            LEFT JOIN wf.SalesOrderLineExt le ON le.SOID = CONVERT(VARCHAR(50), d.SOID) AND le.ListNo = d.ListNo
            WHERE d.SOID = CONVERT(INT, @SOID)
              AND ISNULL(le.IsGiveaway, CASE WHEN d.FreeFlag = 'Y' THEN 1 ELSE 0 END) = 0
              AND ISNULL(le.IsCouponDrawn, 0) = 0
              AND ISNULL(le.IsControlTicketDrawn, 0) = 0
        ) AND EXISTS (
            SELECT 1
            FROM wf.SalesOrderLineExt le
            WHERE le.SOID = @SOID
              AND ISNULL(le.IsGiveaway, 0) = 0
              AND (ISNULL(le.IsCouponDrawn, 0) = 1 OR ISNULL(le.IsControlTicketDrawn, 0) = 1)
              AND le.ExcludedGoodId IS NOT NULL
        )
            SET @IsMixed = 1;

        IF @IsMixed = 1
        BEGIN
            INSERT INTO @CutTickets (LineText)
            SELECT N'รับพร้อม '
                 + LTRIM(RTRIM(COALESCE(NULLIF(e.ExcludedGoodName, N''), g.GoodName1, N'')))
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
                 + N' ตัน ตัดตั๋ว'
            FROM wf.SalesOrderLineExt e
            LEFT JOIN dbo.EMGood g ON g.GoodID = CASE WHEN ISNUMERIC(e.ExcludedGoodId) = 1 AND e.ExcludedGoodId NOT LIKE '%[^0-9]%' AND LEN(e.ExcludedGoodId) <= 10 THEN CONVERT(INT, e.ExcludedGoodId) END
            WHERE e.SOID = @SOID
              AND ISNULL(e.IsGiveaway, 0) = 0
              AND (ISNULL(e.IsCouponDrawn, 0) = 1 OR ISNULL(e.IsControlTicketDrawn, 0) = 1)
              AND e.ExcludedGoodId IS NOT NULL
            ORDER BY e.ListNo;
        END;
    END
    ELSE
    BEGIN
        IF EXISTS (
            SELECT 1 FROM wf.SalesOrderLine sol
            WHERE sol.SoId = @ResolvedDraftId
              AND ISNULL(sol.IsGiveaway, 0) = 0
              AND ISNULL(sol.IsCouponDrawn, 0) = 0
              AND ISNULL(sol.IsControlTicketDrawn, 0) = 0
        ) AND EXISTS (
            SELECT 1 FROM wf.SalesOrderLine sol
            WHERE sol.SoId = @ResolvedDraftId
              AND ISNULL(sol.IsGiveaway, 0) = 0
              AND (ISNULL(sol.IsCouponDrawn, 0) = 1 OR ISNULL(sol.IsControlTicketDrawn, 0) = 1)
        )
            SET @IsMixed = 1;

        IF @IsMixed = 1
        BEGIN
            INSERT INTO @CutTickets (LineText)
            SELECT N'รับพร้อม '
                 + LTRIM(RTRIM(COALESCE(NULLIF(sol.GoodName, N''), g.GoodName1, N'')))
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
                 + N' ตัน ตัดตั๋ว'
            FROM wf.SalesOrderLine sol
            LEFT JOIN dbo.EMGood g ON g.GoodID = sol.GoodId
            WHERE sol.SoId = @ResolvedDraftId
              AND ISNULL(sol.IsGiveaway, 0) = 0
              AND (ISNULL(sol.IsCouponDrawn, 0) = 1 OR ISNULL(sol.IsControlTicketDrawn, 0) = 1)
            ORDER BY sol.LineNum;
        END;
    END;

    DECLARE cut_tickets CURSOR LOCAL FAST_FORWARD FOR
        SELECT LineText FROM @CutTickets WHERE NULLIF(LTRIM(RTRIM(LineText)), N'') IS NOT NULL ORDER BY Seq;
    OPEN cut_tickets;
    FETCH NEXT FROM cut_tickets INTO @Row;
    WHILE @@FETCH_STATUS = 0
    BEGIN
        EXEC wf.usp_AppendBookingText @SOID, @Row;
        FETCH NEXT FROM cut_tickets INTO @Row;
    END;
    CLOSE cut_tickets;
    DEALLOCATE cut_tickets;

    -- Group 2: loading order for SALE lines (including mixed cut-ticket lines that have LoadSequence)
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
    BEGIN
        SET @Seq = N'ขึ้นของตามลำดับ ' + @Seq;
        EXEC wf.usp_AppendBookingText @SOID, @Seq;
    END;

    -- Group 3: deduplicated remarks joined with ' / '
    SET @Bill = NULLIF(LTRIM(RTRIM(ISNULL(@Bill, N''))), N'');
    SET @Trip = NULLIF(LTRIM(RTRIM(ISNULL(@Trip, N''))), N'');
    SET @TruckLegacy = NULLIF(LTRIM(RTRIM(ISNULL(@TruckLegacy, N''))), N'');
    SET @BillLegacy = NULLIF(LTRIM(RTRIM(ISNULL(@BillLegacy, N''))), N'');

    SET @RemarksLine = N'';
    IF @Bill IS NOT NULL
        SET @RemarksLine = @Bill;
    IF @Trip IS NOT NULL AND @Trip <> ISNULL(@Bill, N'')
        SET @RemarksLine = CASE WHEN @RemarksLine = N'' THEN @Trip ELSE @RemarksLine + N' / ' + @Trip END;
    IF @TruckLegacy IS NOT NULL AND @TruckLegacy <> ISNULL(@Bill, N'') AND @TruckLegacy <> ISNULL(@Trip, N'')
        SET @RemarksLine = CASE WHEN @RemarksLine = N'' THEN @TruckLegacy ELSE @RemarksLine + N' / ' + @TruckLegacy END;
    IF @BillLegacy IS NOT NULL AND @BillLegacy <> ISNULL(@Bill, N'') AND @BillLegacy <> ISNULL(@Trip, N'') AND @BillLegacy <> ISNULL(@TruckLegacy, N'')
        SET @RemarksLine = CASE WHEN @RemarksLine = N'' THEN @BillLegacy ELSE @RemarksLine + N' / ' + @BillLegacy END;

    IF @RemarksLine <> N''
        EXEC wf.usp_AppendBookingText @SOID, @RemarksLine;

    -- Standalone Control Ticket line (preserved for wf.fn_BookingTicketNos and reports.js)
    EXEC wf.usp_WriteControlTicketRemark @SOID, @ResolvedDraftId, @Ticket;

    -- Group 4 (Giveaways, packed greedily <= 100 chars/line)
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
        ELSE IF LEN(@GiftBuf) + 2 + LEN(@Token) <= 100
        BEGIN
            SET @GiftBuf = @GiftBuf + N', ' + @Token;
        END
        ELSE
        BEGIN
            EXEC wf.usp_AppendBookingText @SOID, @GiftBuf;
            SET @GiftBuf = N'ของแถม: ' + @Token;
        END;
        FETCH NEXT FROM gifts INTO @Token;
    END;
    CLOSE gifts;
    DEALLOCATE gifts;

    IF @GiftBuf <> N''
        EXEC wf.usp_AppendBookingText @SOID, @GiftBuf;

    -- Group 5 (Rebate summary)
    IF @Rebate > 0
    BEGIN
        SET @Row = N'หักรีเบท = ' + CONVERT(NVARCHAR(40), CAST(@Rebate AS MONEY), 1) + N' บาท  คงเหลือชำระ = ' + CONVERT(NVARCHAR(40), CAST(@Full - @Rebate AS MONEY), 1) + N' บาท';
        EXEC wf.usp_AppendBookingText @SOID, @Row;
    END;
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
        DECLARE @IsMixed BIT;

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
            ) AND EXISTS (
                SELECT 1 FROM wf.SalesOrderLine
                WHERE SoId = @SoId AND ISNULL(IsGiveaway, 0) = 0
                  AND (ISNULL(IsCouponDrawn, 0) = 1 OR ISNULL(IsControlTicketDrawn, 0) = 1)
            ) THEN 1 ELSE 0
        END;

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
                'N', 'N', @TruckPlate, @Remark, @CreditDays, NULL, NULL, NULL, 'Y',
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
                TransRegistration = @TruckPlate,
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

IF OBJECT_ID('wf.fn_ShortCutTicketGoodName', 'FN') IS NOT NULL
    DROP FUNCTION wf.fn_ShortCutTicketGoodName;
GO

IF OBJECT_ID('wf.usp_AppendBookingTextMax', 'P') IS NOT NULL
    DROP PROCEDURE wf.usp_AppendBookingTextMax;
GO

IF OBJECT_ID('wf.fn_BookingNoteRowsMax', 'TF') IS NOT NULL
    DROP FUNCTION wf.fn_BookingNoteRowsMax;
GO
