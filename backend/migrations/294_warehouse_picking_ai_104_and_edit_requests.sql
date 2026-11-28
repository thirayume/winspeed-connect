-- @transaction
-- Warehouse Picking -> Auto AI (119) + Delivery Order (104/WFCoupon/202)
-- and EditRequest support for 104 documents + CANCEL requests.
-- SQL Server 2008 R2 compatible (compat level 80).
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.EditRequest', 'U') IS NULL
 OR OBJECT_ID('wf.EditReason', 'U') IS NULL
 OR OBJECT_ID('wf.usp_AllocateNativeDocumentNo', 'P') IS NULL
 OR OBJECT_ID('wf.usp_AllocateWinspeedId', 'P') IS NULL
 OR OBJECT_ID('wf.usp_AllocateCouponNo', 'P') IS NULL
 OR OBJECT_ID('wf.usp_AllocateNativeDocumentSAT', 'P') IS NULL
 OR OBJECT_ID('wf.usp_AllocateNativeDocumentVAT', 'P') IS NULL
 OR OBJECT_ID('wf.usp_AllocateNativeDocumentEventId', 'P') IS NULL
 OR OBJECT_ID('wf.fn_IsNativeDocumentTarget', 'FN') IS NULL
BEGIN
  RAISERROR('PICKING_104_PREREQUISITE_REQUIRED', 16, 1);
  RETURN;
END;
GO

IF COL_LENGTH('wf.EditRequest', 'RequestType') IS NULL
BEGIN
  ALTER TABLE wf.EditRequest
    ADD RequestType VARCHAR(20) NOT NULL
      CONSTRAINT DF_EditRequest_RequestType DEFAULT 'EDIT';
END;
GO

IF OBJECT_ID('wf.CK_EditRequest_RequestType', 'C') IS NULL
BEGIN
  ALTER TABLE wf.EditRequest
    ADD CONSTRAINT CK_EditRequest_RequestType CHECK (RequestType IN ('EDIT', 'CANCEL', 'UNLOCK'));
END;
GO

UPDATE wf.EditReason
SET AppliesTo = 'CONFIRMED,REGISTERED,LOADING,SO_CANCEL,SO_DELETE',
    RequiresHold = 1
WHERE ReasonCode = 'SO_CANCELLED';
GO

IF OBJECT_ID('wf.usp_WarehouseStartPickingIssue104', 'P') IS NULL
  EXEC('CREATE PROCEDURE wf.usp_WarehouseStartPickingIssue104 AS RETURN 0;');
GO

ALTER PROCEDURE wf.usp_WarehouseStartPickingIssue104
  @SOID int,
  @UserId int,
  @ActorId int,
  @Plan xml
AS
BEGIN
  SET NOCOUNT ON;
  SET XACT_ABORT ON;
  SET ARITHABORT ON;
  SET ANSI_WARNINGS ON;

  IF @@TRANCOUNT = 0 OR wf.fn_IsNativeDocumentTarget() <> 1
  BEGIN
    RAISERROR('ND_TARGET_NOT_READY', 16, 1);
    RETURN;
  END;

  DECLARE @Emp int, @User nvarchar(100);
  SELECT TOP 1 @Emp = e.EmpID, @User = u.Username
  FROM wf.AppUser u WITH (UPDLOCK, HOLDLOCK)
  JOIN dbo.EMEmp e WITH (HOLDLOCK) ON CONVERT(varchar(30), e.EmpID) = u.EmpId
  WHERE u.Id = @UserId
    AND u.IsActive = 1
    AND u.MustChangePassword = 0;

  IF @Emp IS NULL OR NOT EXISTS (
    SELECT 1 FROM wf.AppUser WITH (UPDLOCK, HOLDLOCK)
    WHERE Id = @ActorId AND IsActive = 1 AND MustChangePassword = 0
  )
  BEGIN
    RAISERROR('PICKING_EMP_MAPPING_REQUIRED', 16, 1);
    RETURN;
  END;

  DECLARE @SourceNo varchar(30), @CustID int, @BrchID int, @DocuStatus char(1),
          @OnHold char(1), @ClearSO char(1), @AppvFlag char(1), @AiNo varchar(30),
          @AppvDate datetime;

  SELECT
    @SourceNo = RTRIM(DocuNo),
    @CustID = CustID,
    @BrchID = BrchID,
    @DocuStatus = DocuStatus,
    @OnHold = ISNULL(OnHold, 'N'),
    @ClearSO = ISNULL(ClearSO, 'N'),
    @AppvFlag = ISNULL(AppvFlag, 'W'),
    @AiNo = NULLIF(RTRIM(ISNULL(AppvDocuNo, '')), ''),
    @AppvDate = AppvDate
  FROM dbo.SOHD WITH (UPDLOCK, HOLDLOCK)
  WHERE SOID = @SOID AND DocuType = 103 AND BrchID = 1;

  IF @SourceNo IS NULL OR @DocuStatus = 'C' OR @OnHold = 'Y' OR @ClearSO = 'Y'
  BEGIN
    RAISERROR('PICKING_BOOKING_UNAVAILABLE', 16, 1);
    RETURN;
  END;

  -- Idempotent check: if an active 104 delivery already exists for this 103 booking,
  -- ensure PkgStatus='Y' and return it without creating duplicates.
  DECLARE @ExistingDeliveryId int, @ExistingDeliveryNo varchar(30);
  SELECT TOP 1
    @ExistingDeliveryId = d.SOID,
    @ExistingDeliveryNo = RTRIM(d.DocuNo)
  FROM dbo.SOHD d WITH (UPDLOCK, HOLDLOCK)
  WHERE d.DocuType = 104
    AND ISNULL(d.DocuStatus, '') <> 'C'
    AND d.CustID = @CustID
    AND d.BrchID = @BrchID
    AND d.RefNo = COALESCE(@AiNo, @SourceNo)
  ORDER BY d.SOID DESC;

  IF @ExistingDeliveryId IS NOT NULL
  BEGIN
    UPDATE dbo.SOHD
    SET PkgStatus = 'Y'
    WHERE SOID = @SOID AND ISNULL(PkgStatus, 'N') <> 'Y';

    SELECT
      @SOID AS BookingSOID,
      @AiNo AS AiNo,
      @ExistingDeliveryId AS DeliverySOID,
      @ExistingDeliveryNo AS DeliveryNo,
      CAST(NULL AS int) AS FinanceSOInvID,
      CAST(1 AS bit) AS AlreadyIssued;
    RETURN;
  END;

  IF @DocuStatus <> 'N'
  BEGIN
    RAISERROR('PICKING_BOOKING_UNAVAILABLE', 16, 1);
    RETURN;
  END;

  IF @Plan IS NULL
  BEGIN
    RAISERROR('ND_PLAN_UNAVAILABLE', 16, 1);
    RETURN;
  END;

  DECLARE @Date datetime;
  SET @Date = CONVERT(datetime, CONVERT(varchar(10), DATEADD(hour, 7, GETUTCDATE()), 120), 120);

  -- Step 1: Auto-approve AI (119) on the 103 booking if not yet approved
  IF @AppvFlag <> 'Y' OR @AiNo IS NULL
  BEGIN
    DECLARE @AuditAi int;
    EXEC wf.usp_AllocateNativeDocumentNo '119', 'AI', @Date, @AiNo OUTPUT;
    UPDATE dbo.SOHD
    SET AppvFlag = 'Y', AppvDocuNo = @AiNo, Appvid = @Emp, AppvDate = @Date
    WHERE SOID = @SOID AND DocuType = 103 AND DocuStatus = 'N';
    IF @@ROWCOUNT <> 1
    BEGIN
      RAISERROR('PICKING_BOOKING_UNAVAILABLE', 16, 1);
      RETURN;
    END;
    SET @AppvDate = @Date;

    EXEC wf.usp_AllocateWinspeedId @TableName = 'SMAudit', @NewId = @AuditAi OUTPUT;
    INSERT dbo.SMAudit(
      audit_id, audit_system, audit_screen, audit_datetime, audit_username,
      audit_action, audit_docuno, audit_docudate, audit_columnid, brchid,
      audit_computername, audit_query, Version
    )
    VALUES(
      @AuditAi, 990, 990000005, GETDATE(), LEFT(N'wf:' + @User, 100),
      'APPROVE', @SourceNo, @Date, @SOID, 1,
      HOST_NAME(), N'PICKING_AUTO_AI', 'WF PICKING AI'
    );
  END;

  -- Step 2: Issue full 104 + WFCoupon + 202 + VTVAT + SMAudit + SMEvent
  DECLARE @Book varchar(2), @Series char(1),
          @Gross decimal(18,4), @Discount decimal(18,4), @Base decimal(18,4),
          @Tax decimal(18,4), @Rate decimal(8,4), @Net decimal(18,4);

  SET @Book = @Plan.value('(/plan/@book)[1]', 'varchar(2)');
  SET @Series = CASE @Book WHEN 'I' THEN 'C' WHEN 'K' THEN 'D' END;
  SET @Gross = @Plan.value('(/plan/@gross)[1]', 'decimal(18,4)');
  SET @Discount = @Plan.value('(/plan/@discount)[1]', 'decimal(18,4)');
  SET @Base = @Plan.value('(/plan/@taxBase)[1]', 'decimal(18,4)');
  SET @Tax = @Plan.value('(/plan/@tax)[1]', 'decimal(18,4)');
  SET @Rate = @Plan.value('(/plan/@vatRate)[1]', 'decimal(8,4)');
  SET @Net = @Plan.value('(/plan/@net)[1]', 'decimal(18,4)');

  IF @Series IS NULL
   OR NOT EXISTS (
     SELECT 1 FROM dbo.SOHD h WITH (UPDLOCK, HOLDLOCK)
     WHERE h.SOID = @SOID AND h.DocuType = 103 AND h.BrchID = 1
       AND h.AppvFlag = 'Y' AND NULLIF(RTRIM(ISNULL(h.AppvDocuNo, '')), '') IS NOT NULL
       AND h.DocuStatus = 'N' AND ISNULL(h.OnHold, 'N') = 'N' AND ISNULL(h.ClearSO, 'N') = 'N'
       AND LEFT(LTRIM(RTRIM(h.DocuNo)), 1) = @Book
       AND h.SumGoodAmnt = @Gross AND ISNULL(h.BillDiscAmnt, 0) = @Discount
       AND h.BillAftrDiscAmnt = @Base AND ISNULL(h.VatAmnt, 0) = @Tax AND h.NetAmnt = @Net
       AND ISNULL(h.VatRate, 0) = @Rate AND ISNULL(h.ExchRate, 1) = 1
       AND ISNULL(h.MiscChargAmnt, 0) = 0 AND ISNULL(h.CommissionAmnt, 0) = 0 AND ISNULL(h.BaseDiscAmnt, 0) = 0
   )
   OR @Gross < 0 OR @Discount < 0 OR @Discount > @Gross OR @Base <> @Gross - @Discount
   OR @Net <> @Base + @Tax OR @Tax <> ROUND(@Base * @Rate / 100.0, 2)
   OR EXISTS (SELECT 1 FROM dbo.SODT WITH (UPDLOCK, HOLDLOCK) WHERE RefSOID = @SOID)
   OR EXISTS (SELECT 1 FROM dbo.SOHD WITH (UPDLOCK, HOLDLOCK) WHERE RefSOID = @SOID)
  BEGIN
    RAISERROR('ND_DELIVERY_SOURCE_CHANGED', 16, 1);
    RETURN;
  END;

  DECLARE @Lines TABLE(
    [LineNo] int PRIMARY KEY,
    GoodId int,
    Qty decimal(18,4),
    Price decimal(18,4),
    Gross decimal(18,4),
    Discount decimal(18,4),
    TaxBase decimal(18,4),
    Pack decimal(18,4),
    Sacks int
  );

  INSERT @Lines
  SELECT
    n.value('@lineNo', 'int'),
    n.value('@goodId', 'int'),
    n.value('@quantity', 'decimal(18,4)'),
    n.value('@price', 'decimal(18,4)'),
    n.value('@gross', 'decimal(18,4)'),
    n.value('@discount', 'decimal(18,4)'),
    n.value('@taxBase', 'decimal(18,4)'),
    n.value('@packKg', 'decimal(18,4)'),
    n.value('@sacks', 'int')
  FROM @Plan.nodes('/plan/line') t(n);

  IF NOT EXISTS (SELECT 1 FROM @Lines)
   OR (SELECT COUNT(*) FROM @Lines) <> (SELECT COUNT(*) FROM dbo.SODT WITH (UPDLOCK, HOLDLOCK) WHERE SOID = @SOID)
   OR @Gross <> (SELECT SUM(Gross) FROM @Lines)
   OR @Discount <> (SELECT SUM(Discount) FROM @Lines)
   OR @Base <> (SELECT SUM(TaxBase) FROM @Lines)
   OR EXISTS (
     SELECT 1 FROM @Lines p
     LEFT JOIN dbo.SODT l WITH (UPDLOCK, HOLDLOCK) ON l.SOID = @SOID AND l.ListNo = p.[LineNo]
     LEFT JOIN dbo.EMGood g WITH (HOLDLOCK) ON g.GoodID = l.GoodID
     LEFT JOIN dbo.EMGoodUnit u WITH (HOLDLOCK) ON u.GoodUnitID = l.GoodUnitID2
     WHERE l.SOID IS NULL OR l.DocuType <> 103
       OR p.Qty <= 0 OR p.Pack <= 0 OR p.Sacks <= 0 OR p.Qty * 1000 <> p.Pack * p.Sacks
       OR l.GoodID <> p.GoodId OR l.GoodQty2 <> p.Qty OR l.RemaQty <> p.Qty
       OR l.GoodPrice2 <> p.Price OR l.GoodAmnt <> p.Gross
       OR p.Gross <> CONVERT(decimal(18,4), p.Qty * p.Price)
       OR p.Discount < 0 OR p.Discount > p.Gross OR p.TaxBase <> p.Gross - p.Discount
       OR g.GoodWeight <> p.Pack OR g.ExpnID IS NULL
       OR u.GoodUnitCode <> N'ตัน' OR ISNULL(l.GoodStockRate2, 0) <> 1
       OR l.GoodStockQty <> p.Qty OR ISNULL(l.LotFlag, 'N') <> 'N' OR ISNULL(l.SerialFlag, 'N') <> 'N'
       OR ISNULL(l.GoodDiscAmnt, 0) <> 0 OR ISNULL(l.RefSOID, 0) <> 0 OR ISNULL(l.FreeFlag, 'N') = 'Y'
       OR (p.Price = 0 AND NOT EXISTS (
         SELECT 1 FROM wf.RebateTicketRedemptionReceipt tr WITH (UPDLOCK, HOLDLOCK)
         JOIN wf.RebateTicketReceiptState ts WITH (UPDLOCK, HOLDLOCK)
           ON ts.ReceiptId = tr.Id AND ts.Status = 'RESERVED'
         WHERE tr.BookingSOID = @SOID AND tr.BookingLineNo = p.[LineNo] AND tr.Treatment = 'ZERO'
       ))
   )
  BEGIN
    RAISERROR('ND_DELIVERY_LINES_CHANGED', 16, 1);
    RETURN;
  END;

  IF (SELECT COUNT(*) FROM dbo.EMPeriod WITH (UPDLOCK, HOLDLOCK)
      WHERE PeriodType = 'N' AND CloseStatus = 'N' AND @Date BETWEEN BeginDate AND EndDate) <> 1
  BEGIN
    RAISERROR('ND_PERIOD_UNAVAILABLE', 16, 1);
    RETURN;
  END;

  DECLARE @Period int, @New int, @Finance int, @Global int, @VatId int, @Audit int, @Event int,
          @DeliveryNo varchar(30), @CouponNo varchar(25), @Coupon int;

  SELECT @Period = PeriodID FROM dbo.EMPeriod
  WHERE PeriodType = 'N' AND CloseStatus = 'N' AND @Date BETWEEN BeginDate AND EndDate;

  EXEC wf.usp_AllocateNativeDocumentNo '104', @Book, @Date, @DeliveryNo OUTPUT;
  EXEC wf.usp_AllocateWinspeedId @TableName = 'SOHD', @NewId = @New OUTPUT;
  EXEC wf.usp_AllocateWinspeedId @TableName = 'SOInvHD', @NewId = @Finance OUTPUT;
  EXEC wf.usp_AllocateNativeDocumentSAT @GlobalFlag = 202, @Username = @User, @NewId = @Global OUTPUT;
  EXEC wf.usp_AllocateNativeDocumentVAT @NewId = @VatId OUTPUT;
  EXEC wf.usp_AllocateWinspeedId @TableName = 'SMAudit', @NewId = @Audit OUTPUT;
  EXEC wf.usp_AllocateNativeDocumentEventId @NewId = @Event OUTPUT;

  INSERT dbo.SOHD(
    SOID, SaleAreaID, EmpID, BrchID, CustID, DocuNo, DocuType, DocuDate, ValidDays, OnHold,
    VatRate, VatType, GoodType, CreditDays, ExchRate, ShipDate, SumIncludeAmnt, SumExcludeAmnt, SumGoodAmnt,
    BaseDiscAmnt, BillDiscFormula, BillDiscAmnt, BillAftrDiscAmnt, TotaExcludeAmnt, TotaBaseAmnt, VATAmnt, NetAmnt,
    DocuStatus, CustPONo, RefNo, RefDate, CommissionAmnt, ClearSO, FromFlag, MiscChargAmnt, MultiCurrency, CustName,
    ResvAmnt1, ResvAmnt2, ResvAmnt3, ResvAmnt4, VATGroupID, QuotStatus, AppvFlag, PkgStatus, Refeflag, CouponFlag, ContactName
  )
  SELECT
    @New, SaleAreaID, EmpID, BrchID, CustID, @DeliveryNo, 104, @Date, ValidDays, OnHold,
    VatRate, VatType, GoodType, CreditDays, ExchRate, ShipDate, SumIncludeAmnt, SumExcludeAmnt, SumGoodAmnt,
    BaseDiscAmnt, BillDiscFormula, BillDiscAmnt, BillAftrDiscAmnt, TotaExcludeAmnt, TotaBaseAmnt, VATAmnt, NetAmnt,
    'Y', ISNULL(CustPONo, ''), @AiNo, COALESCE(@AppvDate, @Date), CommissionAmnt, ClearSO, 103, MiscChargAmnt, MultiCurrency, CustName,
    ResvAmnt1, ResvAmnt2, ResvAmnt3, ResvAmnt4, VATGroupID, QuotStatus, 'W', 'N', Refeflag, 'Y', ContactName
  FROM dbo.SOHD WHERE SOID = @SOID;

  INSERT dbo.SODT(
    DocuType, GoodID, GoodName, InveID, LocaID, GoodPrice1, GoodQty1, GoodUnitID2,
    GoodStockRate1, GoodQty2, GoodPrice2, GoodStockRate2, MiscChargAmnt, SumExcludeAmnt, ShipDate, RefListNo,
    RemaBefoQty, GoodType, GoodStockUnitID, GoodStockQty, GoodCost, VatType, StockFlag, GoodFlag, RemaQty,
    GoodDiscAmnt, LotFlag, SerialFlag, GoodAmnt, ResvAmnt2, ResvAmnt1, ReserveQty, ListNo, SOID, RefSOID,
    GoodRemaQty1, GoodRemaQty2, MarkUpAmnt, CommisAmnt, Refno, POQty, RemaQtyPkg, Expireflag, PostStock, AfterMarkupamnt, RemaGoodStockQty, RemaAmnt
  )
  SELECT
    104, GoodID, GoodName, InveID, LocaID, GoodPrice1, GoodQty1, GoodUnitID2, 1, GoodQty2, GoodPrice2, GoodStockRate2, MiscChargAmnt, SumExcludeAmnt, ShipDate, ListNo,
    0, GoodType, GoodStockUnitID, GoodStockQty, GoodCost, VatType, StockFlag, GoodFlag, GoodQty2, GoodDiscAmnt, LotFlag, SerialFlag, GoodAmnt, 0, 0, ReserveQty, ListNo, @New, @SOID,
    GoodRemaQty1, 0, 0, 0, @AiNo, POQty, RemaQtyPkg, Expireflag, PostStock, AfterMarkupamnt, RemaGoodStockQty, RemaAmnt
  FROM dbo.SODT WHERE SOID = @SOID;

  INSERT dbo.SOHDRemark(ListNo, SOID, Remark)
  SELECT ListNo, @New, Remark FROM dbo.SOHDRemark WHERE SOID = @SOID;

  DECLARE @Line int, @Pack decimal(18,4), @Sacks int, @Qty decimal(18,4);
  DECLARE coupons CURSOR LOCAL FAST_FORWARD FOR
    SELECT [LineNo], Pack, Sacks, Qty FROM @Lines ORDER BY [LineNo];
  OPEN coupons;
  FETCH NEXT FROM coupons INTO @Line, @Pack, @Sacks, @Qty;
  WHILE @@FETCH_STATUS = 0
  BEGIN
    EXEC wf.usp_AllocateWinspeedId @TableName = 'WFCoupon', @NewId = @Coupon OUTPUT;
    EXEC wf.usp_AllocateCouponNo @Series = @Series, @DocuDate = @Date, @BrchID = '1', @CouponNo = @CouponNo OUTPUT;
    INSERT dbo.WFCoupon(
      CouponID, GoodID, InveID, LocaID, GoodUnitID, GoodPrice, DocuID, RefListNo,
      Docutype, Listno, CouponNo, SONo, ContainQty, GoodQty, SackQty, RemaQty, GoodName
    )
    SELECT
      @Coupon, GoodID, InveID, LocaID, GoodUnitID2, GoodPrice2, @New, ListNo,
      104, 1, @CouponNo, @DeliveryNo, @Pack, GoodQty2, @Sacks, GoodQty2, GoodName
    FROM dbo.SODT WHERE SOID = @SOID AND ListNo = @Line;
    FETCH NEXT FROM coupons INTO @Line, @Pack, @Sacks, @Qty;
  END;
  CLOSE coupons;
  DEALLOCATE coupons;

  UPDATE d SET RemaQty = 0
  FROM dbo.SODT d
  JOIN @Lines l ON l.[LineNo] = d.ListNo
  WHERE d.SOID = @SOID AND d.RemaQty = l.Qty;
  IF @@ROWCOUNT <> (SELECT COUNT(*) FROM @Lines)
  BEGIN
    RAISERROR('ND_DELIVERY_SOURCE_CHANGED', 16, 1);
    RETURN;
  END;

  UPDATE dbo.SOHD SET DocuStatus = 'Y', PkgStatus = 'Y'
  WHERE SOID = @SOID AND DocuStatus = 'N';
  IF @@ROWCOUNT <> 1
  BEGIN
    RAISERROR('ND_DELIVERY_SOURCE_CHANGED', 16, 1);
    RETURN;
  END;

  INSERT dbo.Define_104(ID) VALUES(@New);
  INSERT dbo.SMSat(GlobalID, GlobalFlag, DocuDate, UserName)
  VALUES(@Global, 202, GETDATE(), LEFT(N'wf:' + @User, 255));

  INSERT dbo.SOInvHD(
    SaleAreaID, SOInvID, CustID, ARID, BrchID, EmpID, VATGroupID, ExchRate, PostID, DocuDate, DocuNo,
    VATType, VATRate, GoodType, CreditDays, PrintTime, CreditEndDate, SumIncludeAmnt, SumExcludeAmnt, SumGoodAmnt,
    BaseDiscAmnt, BillDiscFormula, BillDiscAmnt, BillAftrDiscAmnt, AdvnAmnt, AftrAdvnAmnt, TotaExcludeAmnt, TotaBaseAmnt,
    VATAmnt, NetAmnt, CommisAmnt, DocuStatus, MiscChargAmnt, PostGL, CustPONo, DueDate, Docutype, InvNo, InvDate, DocuFlag,
    MultiCurrency, RemaAmnt, BillAmnt, StockEffc, LastInvAmnt, CurrentInvAmnt, Sign, ResvAmnt1, ResvAmnt2, ResvAmnt3, ResvAmnt4,
    CutAdvnFlag, SONo, ReplaceFlag, LastRevExchRate, CustName, AdvnGainLost, sumbaseadvance, CouponFlag, ContactName
  )
  SELECT
    SaleAreaID, @Finance, CustID, CustID, BrchID, EmpID, VATGroupID, 1, @Global, @Date, @DeliveryNo,
    VATType, @Rate, GoodType, CreditDays, 0, DATEADD(day, CreditDays, @Date), 0, @Gross, @Gross,
    0, ISNULL(BillDiscFormula, ''), @Discount, @Base, 0, @Base, 0, @Base,
    @Tax, @Net, 0, 'N', 0, 'N', ISNULL(CustPONo, ''), DATEADD(day, CreditDays, @Date), 202, @DeliveryNo, @Date, 'N',
    'N', @Net, 0, 'N', 0, 0, 1, @Net, 0, 0, 0,
    'N', @DeliveryNo, 'N', 1, CustName, 0, 0, 'Y', ContactName
  FROM dbo.SOHD WHERE SOID = @New;

  INSERT dbo.SOInvDT(SOInvID, ListNo, ExpnID, GoodAmnt, VATType, TotaExcludeAmnt, Docutype, RefID, RefListNo)
  SELECT @Finance, l.[LineNo], g.ExpnID, l.TaxBase, CASE WHEN @Rate > 0 THEN h.VatType ELSE '2' END, l.TaxBase, 202, @New, l.[LineNo]
  FROM @Lines l
  JOIN dbo.EMGood g ON g.GoodID = l.GoodId
  JOIN dbo.SOHD h ON h.SOID = @New;

  IF @Rate > 0
  BEGIN
    UPDATE f SET VatRate = @Rate, VATGroupID = h.VATGroupID
    FROM dbo.SOInvDT f
    JOIN dbo.SOHD h ON h.SOID = @New
    WHERE f.SOInvID = @Finance;
  END;

  INSERT dbo.VTVAT(InvNo, InvDate, DocuNo, DocuDate, Remark, BaseAmnt, VatType, VatRate, VatAmnt, PercentClm, ClmAmnt, PeriodID, TaxType, FromFlag, IsLocked, ListNo, VATID, BrchID, VATGroupID, FromID)
  SELECT @DeliveryNo, @Date, @DeliveryNo, @Date, CustName, @Base, CASE WHEN @Rate > 0 THEN VatType ELSE '2' END, @Rate, @Tax, 0, 0, @Period, '1', 202, 'Y', 1, @VatId, 1, VATGroupID, @Global
  FROM dbo.SOHD WHERE SOID = @New;

  INSERT dbo.SMAudit(audit_id, audit_system, audit_screen, audit_datetime, audit_username, audit_action, audit_docuno, audit_docudate, audit_columnid, brchid, audit_computername, audit_refid, version, audit_query)
  VALUES(@Audit, 3, 2098003049, GETDATE(), LEFT(N'wf:' + @User, 100), 'INSERT', @DeliveryNo, @Date, @New, 1, HOST_NAME(), @Audit, 'WF PICKING 104', N'SOID=' + CONVERT(nvarchar(20), @SOID));

  INSERT dbo.SMEvent(eventid, docudate, docuno, code, c_v_name, amount, vat, totalamnt, username, objectid, brchid, docuid, c_v_id, systemid)
  SELECT @Event, @Date, @DeliveryNo, c.CustCode, h.CustName, 0, @Tax, @Net, LEFT(N'wf:' + @User, 100), 2098003049, 1, @New, h.CustID, 3
  FROM dbo.SOHD h JOIN dbo.EMCust c ON c.CustID = h.CustID WHERE h.SOID = @SOID;

  SELECT
    @SOID AS BookingSOID,
    @AiNo AS AiNo,
    @New AS DeliverySOID,
    @DeliveryNo AS DeliveryNo,
    @Finance AS FinanceSOInvID,
    CAST(0 AS bit) AS AlreadyIssued;
END;
GO
