-- @transaction
-- Migration 305: Auto-issue AI (119) approval inside wf schema stored procedure
-- Fixes UPDATE permission denied on dbo.SOHD.AppvDocuNo / AppvFlag / Appvid / AppvDate
-- when Sale-App confirms a sales order using restricted SQL app principals.
-- SQL Server 2008 R2 compatible (compat level 80); wf schema only.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.usp_AllocateNativeDocumentNo', 'P') IS NULL
 OR OBJECT_ID('wf.fn_IsNativeDocumentTarget', 'FN') IS NULL
BEGIN
  RAISERROR('CONFIRM_AI_PREREQUISITE_REQUIRED', 16, 1);
  RETURN;
END;
GO

IF OBJECT_ID('wf.usp_AutoIssueBookingAI', 'P') IS NULL
  EXEC('CREATE PROCEDURE wf.usp_AutoIssueBookingAI AS RETURN 0;');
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

  DECLARE @AppvFlag char(1), @SoEmp int, @SoDocNo varchar(30), @Emp int, @Date datetime, @AuditAi int;

  SELECT TOP 1
    @AppvFlag = ISNULL(AppvFlag, 'W'),
    @AiNo = NULLIF(RTRIM(ISNULL(AppvDocuNo, '')), ''),
    @SoEmp = EmpID,
    @SoDocNo = RTRIM(DocuNo)
  FROM dbo.SOHD WITH (UPDLOCK, HOLDLOCK)
  WHERE SOID = @SOID AND DocuType = 103 AND ISNULL(DocuStatus, 'N') = 'N';

  IF @SoDocNo IS NOT NULL AND (@AppvFlag <> 'Y' OR @AiNo IS NULL)
  BEGIN
    SELECT TOP 1 @Emp = e.EmpID
    FROM wf.AppUser u WITH (NOLOCK)
    JOIN dbo.EMEmp e WITH (NOLOCK) ON CONVERT(varchar(30), e.EmpID) = u.EmpId
    WHERE u.Id = @UserId AND u.IsActive = 1;

    SET @Emp = COALESCE(@Emp, @SoEmp);
    SET @Date = CONVERT(datetime, CONVERT(varchar(10), DATEADD(hour, 7, GETUTCDATE()), 120), 120);

    EXEC wf.usp_AllocateNativeDocumentNo '119', 'AI', @Date, @AiNo OUTPUT;

    UPDATE dbo.SOHD
    SET AppvFlag = 'Y',
        AppvDocuNo = @AiNo,
        Appvid = @Emp,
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
