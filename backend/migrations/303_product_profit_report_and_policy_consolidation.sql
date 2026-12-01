-- @transaction
-- Migration 303: Product Profit Analysis Report + Approval Policy Consolidation & RBAC
-- 1. Create wf.ProfitReportExpense for App-So monthly Selling/Admin/Other expenses & produced-tonnage source
-- 2. Seed landscape report template TPL_PROFIT_ANALYSIS + ReportTemplateAssignment for product-profit-analysis
-- 3. Insert product-profit-analysis right after unbilled-103-by-trip if REPORT_CFG_* rows exist
-- 4. Grant policy.manage to MANAGER, C_LEVEL, ADMIN (via wf.RolePermissionGrant303) & clean ApprovalPolicy note text
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.ProfitReportExpense', 'U') IS NULL
BEGIN
  CREATE TABLE wf.ProfitReportExpense (
    Id                 INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_ProfitReportExpense PRIMARY KEY CLUSTERED,
    PeriodYear         INT               NOT NULL,
    PeriodMonth        TINYINT           NOT NULL,
    SellingExpenseAmt  DECIMAL(18,2)     NOT NULL CONSTRAINT DF_ProfitReportExpense_Selling DEFAULT (0),
    AdminExpenseAmt    DECIMAL(18,2)     NOT NULL CONSTRAINT DF_ProfitReportExpense_Admin   DEFAULT (0),
    OtherExpenseAmt    DECIMAL(18,2)     NOT NULL CONSTRAINT DF_ProfitReportExpense_Other   DEFAULT (0),
    ProducedTonsSource VARCHAR(30)       NOT NULL CONSTRAINT DF_ProfitReportExpense_Src     DEFAULT ('AUTO_705_BAGGED'),
    ProducedTonsManual DECIMAL(18,4)     NULL,
    Note               NVARCHAR(500)     NULL,
    UpdatedBy          INT               NULL,
    UpdatedAt          DATETIME          NOT NULL CONSTRAINT DF_ProfitReportExpense_UpdatedAt DEFAULT (GETUTCDATE()),
    CONSTRAINT UQ_ProfitReportExpense_Period UNIQUE (PeriodYear, PeriodMonth),
    CONSTRAINT CK_ProfitReportExpense_Year   CHECK (PeriodYear >= 2000 AND PeriodYear <= 2200),
    CONSTRAINT CK_ProfitReportExpense_Month  CHECK (PeriodMonth >= 1 AND PeriodMonth <= 12),
    CONSTRAINT CK_ProfitReportExpense_Src    CHECK (ProducedTonsSource IN ('AUTO_705_BAGGED', 'AUTO_705_ALL', 'MANUAL'))
  );
END;
GO

IF OBJECT_ID('wf.ReportTemplate', 'U') IS NOT NULL
   AND OBJECT_ID('wf.ReportTemplateAssignment', 'U') IS NOT NULL
   AND OBJECT_ID('wf.ReportHeaderMaster', 'U') IS NOT NULL
BEGIN
  DECLARE @HeaderId INT;
  SELECT TOP 1 @HeaderId = t.HeaderId
  FROM wf.ReportTemplate t
  JOIN wf.ReportHeaderMaster h ON h.HeaderId = t.HeaderId AND h.IsActive = 1
  WHERE t.IsActive = 1
  ORDER BY CASE WHEN t.TemplateCode = 'TPL_FINANCIAL_REBATE' THEN 0
                WHEN t.TemplateCode = 'TPL_STANDARD_TABLE' THEN 1
                ELSE 2 END, t.TemplateId ASC;

  IF @HeaderId IS NULL
    SELECT TOP 1 @HeaderId = HeaderId FROM wf.ReportHeaderMaster WHERE IsActive = 1 ORDER BY HeaderId ASC;

  IF @HeaderId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM wf.ReportTemplate WHERE TemplateCode = 'TPL_PROFIT_ANALYSIS')
  BEGIN
    INSERT INTO wf.ReportTemplate (
      TemplateCode, TemplateName, HeaderId, ReportCategory,
      Orientation, PaperSize, ShowPageNumber, ShowSignatures,
      SignatureSalesLabel, SignatureApprovedLabel, SignatureWarehouseLabel,
      Version, IsActive, CreatedBy, UpdatedBy
    )
    VALUES (
      'TPL_PROFIT_ANALYSIS',
      N'แม่แบบรายงานวิเคราะห์กำไรของสินค้า (A4 แนวนอน)',
      @HeaderId,
      'finance',
      'landscape',
      'A4',
      1, 0,
      N'ผู้จัดทำ',
      N'ผู้ตรวจสอบ/บัญชี',
      N'ผู้บริหารอนุมัติ',
      1, 1, 'SYSTEM', 'SYSTEM'
    );
  END;

  DECLARE @ProfitTplId INT;
  SELECT TOP 1 @ProfitTplId = TemplateId FROM wf.ReportTemplate WHERE TemplateCode = 'TPL_PROFIT_ANALYSIS' AND IsActive = 1;
  IF @ProfitTplId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM wf.ReportTemplateAssignment WHERE ReportKey = 'product-profit-analysis')
  BEGIN
    INSERT INTO wf.ReportTemplateAssignment (ReportKey, TemplateId, IsActive, UpdatedBy)
    VALUES ('product-profit-analysis', @ProfitTplId, 1, 'SYSTEM');
  END;
END;
GO

IF OBJECT_ID('wf.SystemSetting', 'U') IS NOT NULL
BEGIN
  IF EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = 'REPORT_CFG_unbilled-103-by-trip')
     AND NOT EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = 'REPORT_CFG_product-profit-analysis')
  BEGIN
    DECLARE @RawVal NVARCHAR(400) = (SELECT TOP 1 SettingValue FROM wf.SystemSetting WHERE SettingKey = 'REPORT_CFG_unbilled-103-by-trip');
    DECLARE @Pos INT = CHARINDEX('"order":', ISNULL(@RawVal, N''));
    IF @Pos > 0
    BEGIN
      DECLARE @Tail NVARCHAR(400) = LTRIM(SUBSTRING(@RawVal, @Pos + 8, 50));
      DECLARE @Comma INT = CHARINDEX(',', @Tail);
      DECLARE @Brace INT = CHARINDEX('}', @Tail);
      DECLARE @EndPos INT = CASE
        WHEN @Comma > 0 AND (@Brace = 0 OR @Comma < @Brace) THEN @Comma
        WHEN @Brace > 0 THEN @Brace
        ELSE LEN(@Tail) + 1
      END;
      DECLARE @OrderStr NVARCHAR(20) = LTRIM(RTRIM(SUBSTRING(@Tail, 1, @EndPos - 1)));
      IF ISNUMERIC(@OrderStr) = 1 AND CHARINDEX('.', @OrderStr) = 0
      BEGIN
        DECLARE @AfterOrder INT = CAST(@OrderStr AS INT);
        DECLARE @NewOrder INT = @AfterOrder + 1;
        INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
        VALUES (
          'REPORT_CFG_product-profit-analysis',
          N'{"order":' + CAST(@NewOrder AS NVARCHAR(20)) + N',"enabled":true,"isoStamp":null}',
          N'Report catalog config for product-profit-analysis',
          GETUTCDATE()
        );
      END;
    END;
  END;
END;
GO

IF OBJECT_ID('wf.RoleProfile', 'U') IS NOT NULL AND OBJECT_ID('wf.RolePermission', 'U') IS NOT NULL
BEGIN
  IF OBJECT_ID('wf.RolePermissionGrant303', 'U') IS NULL
    CREATE TABLE wf.RolePermissionGrant303 (
      RoleCode       VARCHAR(30) NOT NULL,
      PermissionCode VARCHAR(80) NOT NULL,
      CONSTRAINT PK_RolePermissionGrant303 PRIMARY KEY (RoleCode, PermissionCode)
    );

  INSERT INTO wf.RolePermissionGrant303 (RoleCode, PermissionCode)
  SELECT p.Code, g.PermissionCode
  FROM wf.RoleProfile p
  JOIN (
    SELECT 'MANAGER' AS BaseRole, 'policy.manage' AS PermissionCode
    UNION ALL SELECT 'C_LEVEL', 'policy.manage'
    UNION ALL SELECT 'ADMIN',   'policy.manage'
  ) g ON g.BaseRole = p.BaseRole
  WHERE p.Code = p.BaseRole
    AND NOT EXISTS (SELECT 1 FROM wf.RolePermission r WHERE r.RoleCode = p.Code AND r.PermissionCode = g.PermissionCode)
    AND NOT EXISTS (SELECT 1 FROM wf.RolePermissionGrant303 s WHERE s.RoleCode = p.Code AND s.PermissionCode = g.PermissionCode);

  INSERT INTO wf.RolePermission (RoleCode, PermissionCode)
  SELECT s.RoleCode, s.PermissionCode
  FROM wf.RolePermissionGrant303 s
  WHERE NOT EXISTS (SELECT 1 FROM wf.RolePermission r WHERE r.RoleCode = s.RoleCode AND r.PermissionCode = s.PermissionCode);
END;
GO

IF OBJECT_ID('wf.ApprovalPolicy', 'U') IS NOT NULL
BEGIN
  UPDATE wf.ApprovalPolicy
  SET Note = N'เคลมรีเบท <= 50,000'
  WHERE CaseType = 'REBATE_CLAIM' AND MaxAmount = 50000 AND Note LIKE N'เคลมรีเบท ? 50,000%';
END;
GO
