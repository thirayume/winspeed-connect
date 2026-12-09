-- @transaction
-- Migration 313:
-- Configure official AI (119) approval signer via wf.SystemSetting ('NATIVE_AI_APPROVER_POSITION',
-- default 'EXEC-SALE') resolved through wf.usp_ResolveNativeAiApprover (fail-closed, without
-- requiring MustChangePassword = 0). Apply across all three active AI writers while keeping
-- the actual confirming/warehouse/approving operator in dbo.SMAudit.audit_username.
-- Also allow wf.usp_WriteNativeBookingApproval to re-approve WinSpeed-unapproved bookings
-- where AppvFlag = 'W' and AppvDocuNo = '' with a leftover Appvid.
-- SQL Server 2008 R2 compatible (compat level 80). Zero real staff names hardcoded.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.SystemSetting', 'U') IS NULL
 OR OBJECT_ID('wf.OrgPosition', 'U') IS NULL
 OR OBJECT_ID('wf.AppUser', 'U') IS NULL
 OR OBJECT_ID('wf.UserRole', 'U') IS NULL
 OR OBJECT_ID('wf.usp_AutoIssueBookingAI', 'P') IS NULL
 OR OBJECT_ID('wf.usp_WarehouseStartPickingIssue104', 'P') IS NULL
 OR OBJECT_ID('wf.usp_WriteNativeBookingApproval', 'P') IS NULL
 OR OBJECT_ID('wf.usp_AllocateNativeDocumentNo', 'P') IS NULL
 OR OBJECT_ID('wf.usp_AllocateWinspeedId', 'P') IS NULL
 OR OBJECT_ID('wf.fn_IsNativeDocumentTarget', 'FN') IS NULL
BEGIN
  RAISERROR('MIGRATION_313_PREREQUISITE_REQUIRED', 16, 1);
  RETURN;
END;
GO

IF NOT EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = N'NATIVE_AI_APPROVER_POSITION')
BEGIN
  INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description)
  VALUES (
    N'NATIVE_AI_APPROVER_POSITION',
    N'EXEC-SALE',
    N'รหัสตำแหน่งผังองค์กรผู้ลงนามอนุมัติเอกสาร AI (119) ใน WinSpeed (ค่าเริ่มต้น EXEC-SALE)'
  );
END;
GO

IF OBJECT_ID('wf.usp_ResolveNativeAiApprover', 'P') IS NULL
  EXEC('CREATE PROCEDURE wf.usp_ResolveNativeAiApprover AS RETURN 0;');
GO

ALTER PROCEDURE wf.usp_ResolveNativeAiApprover
  @ApproverEmpId int = NULL OUTPUT,
  @PositionCode varchar(50) = NULL OUTPUT
AS
BEGIN
  SET NOCOUNT ON;

  SET @ApproverEmpId = NULL;
  SET @PositionCode = NULL;

  DECLARE @RawPos nvarchar(200), @FoundSetting bit;
  SET @FoundSetting = 0;

  SELECT TOP 1
    @RawPos = SettingValue,
    @FoundSetting = 1
  FROM wf.SystemSetting WITH (HOLDLOCK)
  WHERE SettingKey = N'NATIVE_AI_APPROVER_POSITION';

  IF @FoundSetting = 0
  BEGIN
    SET @PositionCode = 'EXEC-SALE';
  END
  ELSE
  BEGIN
    SET @PositionCode = LTRIM(RTRIM(CONVERT(varchar(50), ISNULL(@RawPos, N''))));
    IF @PositionCode = ''
    BEGIN
      RAISERROR('ND_AI_APPROVER_UNCONFIGURED', 16, 1);
      RETURN -1;
    END;
  END;

  IF NOT EXISTS (
    SELECT 1
    FROM wf.OrgPosition WITH (HOLDLOCK)
    WHERE PositionCode = @PositionCode
      AND ISNULL(IsActive, 1) = 1
  )
  BEGIN
    RAISERROR('ND_AI_APPROVER_UNRESOLVED', 16, 1);
    RETURN -1;
  END;

  DECLARE @MatchCount int;
  SELECT
    @MatchCount = COUNT(DISTINCT e.EmpID),
    @ApproverEmpId = MIN(e.EmpID)
  FROM wf.AppUser u WITH (HOLDLOCK)
  JOIN dbo.EMEmp e WITH (HOLDLOCK)
    ON LTRIM(RTRIM(ISNULL(u.EmpId, N''))) = CONVERT(nvarchar(20), e.EmpID)
  WHERE u.PositionCode = @PositionCode
    AND ISNULL(u.IsActive, 0) = 1
    -- Deliberately do NOT filter u.MustChangePassword = 0: executive signers who have
    -- not yet logged into Sale-App still hold official WinSpeed signing authority.
    AND UPPER(ISNULL(u.Role, N'')) <> N'SEPARATION'
    AND UPPER(ISNULL(u.RoleCode, N'')) <> N'SEPARATION'
    AND NOT EXISTS (
      SELECT 1
      FROM wf.UserRole ur WITH (NOLOCK)
      WHERE ur.UserId = u.Id
        AND UPPER(ur.RoleCode) = N'SEPARATION'
    )
    AND ISNULL(e.EmpStatus, '1') = '1'
    AND e.EmpResignDate IS NULL
    AND ISNULL(e.EmpName, N'') NOT LIKE N'%ไม่ใช้%'
    AND ISNULL(e.EmpName, N'') NOT LIKE N'%ยกเลิก%';

  IF ISNULL(@MatchCount, 0) = 0
  BEGIN
    SET @ApproverEmpId = NULL;
    RAISERROR('ND_AI_APPROVER_UNRESOLVED', 16, 1);
    RETURN -1;
  END;

  IF @MatchCount > 1
  BEGIN
    SET @ApproverEmpId = NULL;
    RAISERROR('ND_AI_APPROVER_AMBIGUOUS', 16, 1);
    RETURN -1;
  END;

  RETURN 0;
END;
GO

ALTER PROCEDURE wf.usp_AutoIssueBookingAI
  @SOID int,
  @UserId int = 0,
  @AuditUser nvarchar(100) = NULL,
  @AiNo varchar(30) = NULL OUTPUT
AS
BEGIN
  SET NOCOUNT ON;
  SET ARITHABORT ON;
  SET ANSI_WARNINGS ON;

  SET @AiNo = NULL;

  IF @@TRANCOUNT = 0
  BEGIN
    RAISERROR('CONFIRM_AI_TX_REQUIRED', 16, 1);
    RETURN;
  END;

  IF wf.fn_IsNativeDocumentTarget() <> 1
  BEGIN
    SELECT CAST(NULL AS varchar(30)) AS AiNo;
    RETURN;
  END;

  DECLARE @AppvFlag char(1), @SoDocNo varchar(30), @AiApproverEmp int, @ResolveRc int, @Date datetime, @AuditAi int;

  SELECT TOP 1
    @AppvFlag = ISNULL(AppvFlag, 'W'),
    @AiNo = NULLIF(RTRIM(ISNULL(AppvDocuNo, '')), ''),
    @SoDocNo = RTRIM(DocuNo)
  FROM dbo.SOHD WITH (UPDLOCK, HOLDLOCK)
  WHERE SOID = @SOID AND DocuType = 103 AND ISNULL(DocuStatus, 'N') = 'N';

  IF @SoDocNo IS NOT NULL AND (@AppvFlag <> 'Y' OR @AiNo IS NULL)
  BEGIN
    EXEC @ResolveRc = wf.usp_ResolveNativeAiApprover @ApproverEmpId = @AiApproverEmp OUTPUT;
    IF @ResolveRc <> 0 OR @AiApproverEmp IS NULL
      RETURN;

    SET @Date = CONVERT(datetime, CONVERT(varchar(10), DATEADD(hour, 7, GETUTCDATE()), 120), 120);

    EXEC wf.usp_AllocateNativeDocumentNo '119', 'AI', @Date, @AiNo OUTPUT;

    UPDATE dbo.SOHD
    SET AppvFlag = 'Y',
        AppvDocuNo = @AiNo,
        Appvid = @AiApproverEmp,
        AppvDate = @Date
    WHERE SOID = @SOID AND DocuType = 103 AND ISNULL(DocuStatus, 'N') = 'N';

    IF OBJECT_ID('wf.usp_AllocateWinspeedId', 'P') IS NOT NULL
    BEGIN
      DECLARE @AuditName nvarchar(100);
      SET @AuditName = LTRIM(RTRIM(ISNULL(@AuditUser, N'')));
      IF @AuditName = N''
        SET @AuditName = N'wf:app';
      ELSE IF LEFT(@AuditName, 3) <> N'wf:'
        SET @AuditName = N'wf:' + @AuditName;

      EXEC wf.usp_AllocateWinspeedId @TableName = 'SMAudit', @NewId = @AuditAi OUTPUT;
      INSERT dbo.SMAudit(
        audit_id, audit_system, audit_screen, audit_datetime, audit_username,
        audit_action, audit_docuno, audit_docudate, audit_columnid, brchid,
        audit_computername, audit_query, Version
      )
      VALUES(
        @AuditAi, 990, 990000005, GETDATE(), LEFT(@AuditName, 100),
        'APPROVE', @SoDocNo, @Date, @SOID, 1,
        HOST_NAME(), N'CONFIRM_AUTO_AI', 'WF CONFIRM AI'
      );
    END;
  END;

  SELECT @AiNo AS AiNo;
END;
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

  -- Step 1: Auto-approve AI (119) on the 103 booking using configured executive signer
  IF @AppvFlag <> 'Y' OR @AiNo IS NULL
  BEGIN
    DECLARE @AiApproverEmp int, @ResolveRc int, @AuditAi int;
    EXEC @ResolveRc = wf.usp_ResolveNativeAiApprover @ApproverEmpId = @AiApproverEmp OUTPUT;
    IF @ResolveRc <> 0 OR @AiApproverEmp IS NULL
      RETURN;

    EXEC wf.usp_AllocateNativeDocumentNo '119', 'AI', @Date, @AiNo OUTPUT;
    UPDATE dbo.SOHD
    SET AppvFlag = 'Y', AppvDocuNo = @AiNo, Appvid = @AiApproverEmp, AppvDate = @Date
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

ALTER PROCEDURE wf.usp_WriteNativeBookingApproval @RequestId varchar(36),@UserId int,@ActorId int
AS
BEGIN
 SET NOCOUNT ON;SET XACT_ABORT ON;
 DECLARE @Plan xml,@Source int,@Emp int,@AiApproverEmp int,@ResolveRc int,@No varchar(30),@Date datetime,@Audit int,@User nvarchar(100),@SourceNo varchar(30);
 DECLARE @Validated int;
 EXEC @Validated=wf.usp_ReadNativeDocumentRequest @RequestId,119,@UserId,@ActorId,@Plan OUTPUT,@Source OUTPUT;
 IF @Validated<>0 RETURN;
 SELECT @Emp=e.EmpID,@User=u.Username FROM wf.AppUser u WITH(UPDLOCK,HOLDLOCK)
 JOIN dbo.EMEmp e WITH(HOLDLOCK) ON CONVERT(varchar(30),e.EmpID)=u.EmpId
 JOIN wf.NativeApproverEmployee a WITH(HOLDLOCK) ON a.EmpID=e.EmpID AND a.IsEnabled=1 WHERE u.Id=@UserId;
 IF @Emp IS NULL BEGIN RAISERROR('ND_AI_APPROVER_MAPPING_REQUIRED',16,1);RETURN;END;
 EXEC @ResolveRc=wf.usp_ResolveNativeAiApprover @ApproverEmpId=@AiApproverEmp OUTPUT;
 IF @ResolveRc<>0 OR @AiApproverEmp IS NULL RETURN;
 SELECT @SourceNo=DocuNo FROM dbo.SOHD WITH(UPDLOCK,HOLDLOCK) WHERE SOID=@Source AND DocuType=103 AND BrchID=1
  AND DocuStatus='N' AND AppvFlag='W' AND NULLIF(RTRIM(ISNULL(AppvDocuNo,'')),'') IS NULL AND OnHold='N' AND ClearSO='N';
 IF @SourceNo IS NULL OR NOT EXISTS(SELECT 1 FROM wf.NativeBookingOrigin WITH(UPDLOCK,HOLDLOCK) WHERE SOID=@Source)
  OR(EXISTS(SELECT 1 FROM dbo.SOHD h LEFT JOIN wf.SalesOrderExt e ON e.SOID=CONVERT(varchar(50),h.SOID)
    WHERE h.SOID=@Source AND(h.EmpID=@Emp OR e.SalesUserId=@UserId))
   AND NOT(wf.fn_UserHasRole(@UserId,'ADMIN')=1 AND wf.fn_UserHasRole(@ActorId,'ADMIN')=1))
  OR EXISTS(SELECT 1 FROM dbo.SODT WITH(UPDLOCK,HOLDLOCK) WHERE RefSOID=@Source)
 BEGIN RAISERROR('ND_BOOKING_SOURCE_CHANGED',16,1);RETURN;END;
 SET @Date=CONVERT(datetime,CONVERT(varchar(10),DATEADD(hour,7,GETUTCDATE()),120),120);
 EXEC wf.usp_AllocateNativeDocumentNo '119','AI',@Date,@No OUTPUT;
 UPDATE dbo.SOHD SET AppvFlag='Y',AppvDocuNo=@No,Appvid=@AiApproverEmp,AppvDate=@Date
 WHERE SOID=@Source AND AppvFlag='W' AND NULLIF(RTRIM(ISNULL(AppvDocuNo,'')),'') IS NULL;
 IF @@ROWCOUNT<>1 BEGIN RAISERROR('ND_BOOKING_SOURCE_CHANGED',16,1);RETURN;END;
 EXEC wf.usp_AllocateWinspeedId @TableName='SMAudit',@NewId=@Audit OUTPUT;
 INSERT dbo.SMAudit(audit_id,audit_system,audit_screen,audit_datetime,audit_username,audit_action,audit_docuno,audit_docudate,audit_columnid,brchid,audit_computername,audit_query,Version)
 VALUES(@Audit,990,990000005,GETDATE(),LEFT(N'wf:'+@User,100),'APPROVE',@SourceNo,@Date,@Source,1,HOST_NAME(),@RequestId,'WF NATIVE v3');
 INSERT #NativeResult(NativeId,NativeNo,FinanceId) VALUES(@Source,@No,NULL);
END;
GO
